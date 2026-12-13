// GitHub 수집 어댑터 경계 (ISSUE-313 — moayo-hq#279 B안 편입 ②) — #312 GitLab 과 같은 꼴:
// 읽기 연산뿐인 경계(쓰기 연산 자체가 없다), HTTP 는 허브 어댑터(github-http.ts), 자격증명·
// 스코프 규율은 #60 금고가 진다. 닻은 저장소 전체 이름(owner/repo) 하나다 — 계정·조직 전역은
// 최소 스코프 초과다. 이슈만 들인다 — 토론(Discussions)은 별도 권한 + GraphQL 전용이라 핀된
// 최소 스코프(Issues:read+Metadata:read) 밖이고(#218 큐 명칭도 「GitHub Issues」), PR·코드는
// 비범위라 어댑터가 거른다.
//
// 증분 (AC1): 이슈는 `updated_at` 커서 하나다 — GitLab 의 위키 같은 무시각 결이 없어 더 싸다.
// GitHub `since` 는 포함 경계라 커서 자신이 되돌아온다 — 델타 판정은 코어가 `>` 로 거른다.
//
// 1비트 (AC2 — #215 판정): `visibility` 는 **문자열**(public|private|internal)로 보존만 한다 —
// 불린은 private/internal 을 합쳐서 금지다. private→공유 매핑은 기각됐다(1인 private 리포의
// 사적 노트를 잘못 존속시킨다) — 공유는 구성원 직접 표시만(#218 최종 모델)이고, 이 모듈 산출
// 어디에도 공유 기록 꼴이 없는 것이 구조 증명이다.
//
// 소유자 종속 (AC3 — #218 ⚠️): 조직 연결 토큰은 연결한 사람을 탄다 — 그가 떠나면 토큰이 죽는다.
// 매 수집의 첫 문이 저장소 메타데이터 호출이라, 자격 상실은 **항상 명시 오류**로 선다 — 빈
// 성공으로 위장될 자리가 구조적으로 없다 (조용한 빈 수집 금지). 예외 하나(ISSUE-1175): 그 사람만
// 저장소에서 빠진 것이 앱 설치로 확실히 갈릴 때는 빈 전량으로 답해 그 저장소 유래를 걷는다
// (`githubAccessLost` — 명시 표지 `accessLost` 를 싣는다: 조용한 빈 수집이 아니라 이름 붙은 삭제다).
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { assertPersonalRepo, type PersonalRepoFacts } from "./personal-repos.js";
import { GITHUB_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다

export class GitHubError extends Error {
  constructor(readonly problems: string[]) {
    super(`GitHub 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "GitHubError";
  }
}

/** 자격 상실의 명시면 (AC3) — 서버 라우트가 이 꼴만 재연결 안내 상태코드로 번역한다. */
export class GitHubAuthError extends GitHubError {
  constructor(problems: string[]) {
    super(problems);
    this.name = "GitHubAuthError";
  }
}

// ---- 스코프 핀 · 레이트리밋 · 후퇴 (어댑터 집행 — #62 와 같은 규율) ----

/** 요청 스코프의 전부 — 읽기 둘: 쓰기 급(repo·issues:write)은 요청 밖이라 부여 즉시 422 다 (AC4). */
export const GITHUB_INGEST_SCOPES = GITHUB_ALLOWED_SCOPES;

export const GITHUB_MIN_INTERVAL_MS = 200;
export const GITHUB_BACKOFF_BASE_MS = 1000;
export const GITHUB_BACKOFF_MAX_RETRIES = 3;

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

/**
 * 후퇴 대상 판정 — 429, 그리고 Retry-After 가 실린 403(GitHub 2차 리밋의 꼴)뿐이다.
 * Retry-After 없는 403 은 권한 문제라 후퇴가 아니라 즉시 실패다 (재시도 폭주 입구 차단).
 */
export function isGitHubBackoffTarget(e: unknown): boolean {
  if (!(e instanceof GitHubApiError)) return false;
  return e.status === 429 || (e.status === 403 && e.retryAfterMs !== undefined);
}

// ---- 클라이언트 경계 — 읽기 연산 둘뿐이다 ----

export interface GitHubRepoInfo {
  /** public | private | internal — 문자열 그대로 (#215: 불린 금지). */
  visibility: string;
}

export interface GitHubIssueEntry {
  number: number;
  title: string;
  /** RFC3339 updated_at — 커서의 재료다. */
  updatedAt: string;
  /** 목록 응답에 본문이 동승한다 — 항목별 본문 호출 0 이 이 API 의 값이다. */
  bodyMd: string | null;
  /** 작성자·담당자 로그인 (ISSUE-529) — 목록 응답 동승분: 추가 호출 0. 구 클라이언트는 부재. */
  author?: string | null;
  assignees?: string[];
  /** 작성자·담당자의 사용자 id (ISSUE-1177) — 참여 대조의 재료다. 로그인으로 대조하지 않는다. */
  authorId?: string | null;
  assigneeIds?: string[];
}

/** 이슈 코멘트 한 건 (ISSUE-529) — 결의·판정이 코멘트에 사는 운영 꼴의 수집 재료. */
export interface GitHubIssueComment {
  author: string | null;
  authorId?: string | null;
  /** RFC3339 created_at — 코멘트 절의 시각 표기. */
  createdAt: string;
  bodyMd: string;
}

export interface GitHubIngestClient {
  /** 저장소 메타데이터 — 가시성의 자리이자 매 수집의 자격 검증 문이다 (AC3 구조면). */
  getRepo(repoFullName: string): Promise<GitHubRepoInfo>;
  /** since 가 null 이면 전량 — PR 행 제외·페이지 소비는 어댑터 몫. since 는 포함 경계일 수 있다. */
  listIssues(repoFullName: string, since: string | null): Promise<GitHubIssueEntry[]>;
  /** 이슈 코멘트 (ISSUE-529) — **변경 이슈에만** 불린다(코멘트 활동도 updated_at 을 올리므로
   * 기존 커서가 변경을 공짜로 잡는다). 선택 구현 — 없으면 코멘트 절 없이 간다(구 가짜·구 조립). */
  listComments?(repoFullName: string, issueNumber: number): Promise<GitHubIssueComment[]>;
  /** 이 연결의 나 (ISSUE-1177) — 사용자 id. 선택 구현: 없으면 참여 꼴을 싣지 않는다. */
  viewerId?(): Promise<string | null>;
  /** 이 사용자 토큰에 보이는 앱 설치 (ISSUE-1175) — 주인 계정과 저장소 범위만. 접근권 상실 판정의
   * 재료다. 선택 구현: 없으면 404 는 종전대로 재연결 안내다. */
  listInstallations?(): Promise<GitHubInstallation[]>;
  /** 개인 저장소 길의 사실 (ISSUE-1548) — 소유자 · 포크 · 협업자 수 · 공개 범위. 선택 구현: 없으면 「확인하지 못했다」다. */
  personalFacts?(repoFullName: string): Promise<PersonalRepoFacts>;
}

/** 앱 설치 한 건 (ISSUE-1175) — `GET /user/installations` 의 `account.login` · `repository_selection`. */
export interface GitHubInstallation {
  owner: string;
  /** `all` 이면 그 계정의 모든 저장소가 앱에 열려 있다 · `selected` 면 고른 저장소만. */
  selection: string;
}

const issueId = (number: number): string => `i-${number}`;

// ---- 이슈 → 노트 md 합성 (ISSUE-529) ----
// 메타데이터는 **위키링크 줄**로 선다: 수집의 위키링크 승격(설계 결정 ⓓ — related-to·fallback·
// origin wikilink·엔진 0)이 그대로 사람 엣지를 만든다 — 새 와이어·동사·스키마 0. 더 정밀한
// 동사(작성했다/맡고 있다)는 커스텀 동사 의식(AI 제안 + 사용자 확정)의 몫으로 남긴다.
// 코멘트 본문은 노트에 실려 추출 재료가 된다 — 「결의·판정이 코멘트에 산다」(모아요 자신의
// 운영 꼴)가 본문만 먹던 갭의 수리다.

/** 합성 본체는 sources.ts 공용 (ISSUE-529 벤더 확장) — GitLab·Jira 와 한 꼴이다. */
export function issueNoteMd(issue: GitHubIssueEntry, comments: readonly GitHubIssueComment[]): string {
  return sourceIssueMd({ author: issue.author, assignees: issue.assignees, body: issue.bodyMd }, comments);
}

// ---- 커서 증분 (AC1) ----

export interface GitHubPulledItem {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 항목은 본문을 다시 나르지 않는다. */
  md: string | null;
  /** 메타데이터 보존 (AC2) — 공유 비트가 아니다: 공유는 구성원 직접 표시만이 만든다. */
  visibility: string;
  /** 호출자의 참여 꼴 (ISSUE-1177) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface GitHubPull {
  /** 다음 known.cursor — 이번 목록의 최대 updated_at (이슈 0 이면 이전 값 유지). */
  cursor: string | null;
  /** true 면 커서 이후 델타 0 — 전량 목록 없이 끝났다 (AC1 의 싼 문). */
  unchanged: boolean;
  items: GitHubPulledItem[];
  /** 이 연결의 나를 알았는가 (ISSUE-1177) — 무변 묶음에는 없다. */
  viewerKnown?: boolean;
  /** 접근권 상실 (ISSUE-1175) — 그 사람만 저장소에서 빠졌다: 빈 전량이라 그 저장소 유래가 지워진다. */
  accessLost?: true;
  /** 개인 저장소 길에서 건너뛴 다른 사람의 글 수 (ISSUE-1548) — 이슈와 댓글. 본문은 싣지 않았다. */
  othersSkipped?: number;
  /** 읽지 않았지만 지우지도 않는 항목 id (ISSUE-1548) — 전에 가져온 남의 글(과 GitLab 위키). 이미 만든 그래프는 남는다. */
  kept?: string[];
}

/** 가져오는 방식 (ISSUE-1548) — `personal` 이면 조건을 먼저 확인하고 본인이 쓴 이슈 · 댓글만 싣는다. */
export interface GitHubPullOptions {
  personal?: boolean;
}

export interface GitHubKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있다 (ISSUE-1228) — 가져온 것이 없어도 같은 404 를 빈 전량으로 접는다. */
  accessLost?: boolean;
}

/**
 * 허브 면의 증분 판정 — ⓪ 저장소 호출이 첫 문이다: 가시성을 얻고, 자격 상실(401 · Retry-After
 * 없는 403 · 404)을 **명시 오류**로 세운다 — 소유자 퇴장이 빈 수집으로 위장될 길이 없다 (AC3).
 * ① 커서가 있으면 since 델타로 무변을 싸게 가린다 (포함 경계 보정은 여기 `>` 가 진다).
 * ② 변경이 있거나 첫 수집이면 전량 재목록 — 부재 = 삭제의 재대조(#55) 한 꼴로 통일한다
 * (Dropbox·GitLab 과 같은 결정). 본문은 스탯 대조로 변경분만 실린다.
 */
export async function pullGitHubChanges(
  client: GitHubIngestClient,
  repoFullName: string,
  known: GitHubKnown,
  options: GitHubPullOptions = {},
): Promise<GitHubPull> {
  // 개인 저장소 길 (ISSUE-1548) — 조건 확인이 첫 문이다: 깨졌거나 확인하지 못하면 여기서 멈추고 본문 요청은 0 이다.
  const mine = options.personal === true ? await assertPersonalRepo(client.personalFacts?.bind(client), repoFullName) : null;
  let repo: GitHubRepoInfo;
  try {
    repo = await client.getRepo(repoFullName);
  } catch (e) {
    if (await githubAccessLost(client, repoFullName, known, e)) {
      return { cursor: null, unchanged: false, items: [], viewerKnown: true, accessLost: true };
    }
    if (e instanceof GitHubApiError && (e.status === 401 || e.status === 404 || (e.status === 403 && e.retryAfterMs === undefined))) {
      // 404 의 가장 흔한 꼴은 「비공개 저장소 + 앱 미설치」다 (ISSUE-501) — 설치 길을 먼저
      // 가리키고, 소유자 퇴장(워크스페이스 토큰은 연결 소유자를 탄다)은 그다음 안내다.
      throw new GitHubAuthError([
        `연결 자격이 저장소에 닿지 않습니다 (${e.status}) — 비공개 저장소는 OntoFlow 허브 GitHub 앱이 그 저장소에 설치되어 있어야 보입니다: github.com/apps/ontoflow-hub/installations/new 에서 저장소를 더해 주세요. 설치 뒤에도 계속되면 연결 소유자의 자격이 끊긴 것입니다 — 콘솔에서 GitHub 를 다시 연결해 주세요`,
      ]);
    }
    throw e;
  }
  if (known.cursor !== null) {
    const cursor = known.cursor;
    const delta = (await client.listIssues(repoFullName, cursor)).filter((i) => i.updatedAt > cursor);
    if (delta.length === 0) return { cursor, unchanged: true, items: [] };
  }
  const issues = await client.listIssues(repoFullName, null);
  const me = await viewerIdOf(client);
  const items: GitHubPulledItem[] = [];
  let cursor = known.cursor;
  let othersSkipped = 0;
  const kept: string[] = [];
  for (const issue of issues) {
    const mtime = Date.parse(issue.updatedAt);
    if (Number.isNaN(mtime)) throw new GitHubError([`이슈 수정 시각이 날짜가 아니다: ${issueId(issue.number)}`]);
    if (cursor === null || issue.updatedAt > cursor) cursor = issue.updatedAt;
    if (mine !== null && issue.authorId !== mine) {
      // 다른 사람이 쓴 이슈 — 본문도 댓글도 읽지 않는다. 전에 가져온 것은 그 스탬프 그대로 두어 지우지도 않는다
      // (이미 만든 그래프는 남는다 — #1459): 대조가 `kept` 로 옛 파일을 그대로 둔다.
      othersSkipped += 1;
      if (known.files[issueId(issue.number)] !== undefined) kept.push(issueId(issue.number));
      continue;
    }
    // 코멘트는 변경 이슈에만 (ISSUE-529) — 무변 항목은 본문도 코멘트도 다시 나르지 않는다.
    const changed = known.files[issueId(issue.number)] !== mtime;
    let md: string | null = null;
    let commenters: (string | null | undefined)[] | null = null;
    if (changed) {
      const all =
        client.listComments === undefined ? [] : await client.listComments(repoFullName, issue.number);
      const comments = mine === null ? all : all.filter((c) => c.authorId === mine);
      othersSkipped += all.length - comments.length;
      md = issueNoteMd(issue, comments);
      commenters = comments.map((c) => c.authorId);
    }
    const participation = participationOf(me, [issue.authorId, ...(issue.assigneeIds ?? [])], commenters);
    items.push({
      id: issueId(issue.number),
      title: issue.title,
      mtime,
      md,
      visibility: repo.visibility,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { cursor, unchanged: false, items, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

/**
 * 접근권 상실 판정 (ISSUE-1175 AC1 · 실호출 2026-12-05 #1175) — GitHub 은 비공개 저장소의 비협업자에게도,
 * **앱이 그 저장소에 설치되지 않은** 사용자에게도 같은 404 를 준다(#313 · #501). 그래서 404 하나로 지우지
 * 않고, 사용자 토큰에 보이는 앱 설치를 묻는다 — 셋이 다 서야 한다:
 *   ① 지울 것이 있다(known 에 항목) — 처음부터 못 읽은 저장소는 실패로 드러나야 한다(#1173 AC4)
 *   ② 토큰이 살아 있다 — 「나」가 읽힌다. 죽었으면 종전대로 재연결 안내다(AC2)
 *   ③ 저장소 주인 계정의 설치가 보이고 범위가 **all** 이다 — 앱은 그 계정의 모든 저장소에 열려 있으니
 *      404 는 앱이 아니라 사람 쪽이다. `selected` 면 「고르지 않은 저장소」와 갈리지 않는다(실측: 협업자인데
 *      404 · 설치는 selected 로 보임). 설치가 안 보이면(그 계정의 어느 저장소에도 접근이 없다 · 앱 제거)
 *      역시 갈리지 않는다 — 둘 다 종전대로 재연결 안내다.
 * 확인 호출은 404 를 만난 뒤에만 돈다 — 평소의 지름길 비용은 그대로다(AC4).
 * ⚠️ 저장소 삭제 · 이름 변경도 같은 꼴이다. 원본에 없으면 지우는 것이 「부재 = 삭제」(#55)다.
 */
async function githubAccessLost(
  client: GitHubIngestClient,
  repoFullName: string,
  known: GitHubKnown,
  e: unknown,
): Promise<boolean> {
  if (!(e instanceof GitHubApiError) || e.status !== 404) return false;
  if (Object.keys(known.files ?? {}).length === 0 && known.accessLost !== true) return false;
  if (client.listInstallations === undefined) return false;
  if ((await viewerIdOf(client)) === null) return false;
  const owner = repoFullName.split("/")[0]?.toLowerCase() ?? "";
  let installations: GitHubInstallation[];
  try {
    installations = await client.listInstallations();
  } catch {
    return false;
  }
  return installations.some((i) => i.owner.toLowerCase() === owner && i.selection === "all");
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function githubKnownOf(state: CollectState, sourceId: string): GitHubKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function githubPulledReader(pull: GitHubPull, state?: CollectState, sourceId = "github"): SourceReader {
  if (pull.unchanged) {
    throw new GitHubError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  const byPath = new Map(pull.items.map((f) => [sourceEntryPath({ id: f.id, title: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      const listed = [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
      const keep = state === undefined ? [] : keptEntryStats(state, sourceId, pull.kept).filter((k) => !byPath.has(k.path));
      return [...listed, ...keep];
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new GitHubError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
