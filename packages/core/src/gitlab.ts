// GitLab 수집 어댑터 경계 (ISSUE-312 — moayo-hq#279 B안 편입 ①) — #62 Dropbox 와 같은 꼴:
// 읽기 연산뿐인 경계(쓰기 연산 자체가 없다 — AC3 의 구조면), HTTP 는 허브 어댑터
// (gitlab-http.ts), 자격증명·스코프 규율은 #60 금고가 진다. 닻은 프로젝트 전체 경로 하나다
// (인스턴스 전역은 최소 스코프 초과 — 그룹 수집은 비범위·재론).
//
// 증분의 두 결 (AC1): 이슈는 `updated_at` 커서가 공짜지만 **위키 목록에는 타임스탬프가 없다**
// — 그래서 위키는 내용 해시를 mtime 자리에 쓴다: 무변 내용은 같은 스탬프라 재수집 0 이고,
// 결정적이라 재현 가능하다. 삭제는 #55 재대조(목록 부재 = 삭제)가 가린다 — 둘 다 전량
// 목록을 돌려주는 이유다.
//
// 1비트 (AC2 — #218 최종 모델 정합): 공유는 구성원 직접 표시·기본 비공유가 정본이라 소스
// ACL 유도 자동 공유가 애초에 없다. `confidential` 은 **메타데이터로 보존**만 한다 — 이
// 모듈 산출 어디에도 공유 기록 꼴이 없는 것이 구조 증명이다.
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { assertPersonalRepo, type PersonalRepoFacts } from "./personal-repos.js";
import { GITLAB_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다

export class GitLabError extends Error {
  constructor(readonly problems: string[]) {
    super(`GitLab 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "GitLabError";
  }
}

// ---- 스코프 핀 · 레이트리밋 · 후퇴 (어댑터 집행 — #62 와 같은 규율) ----

/** 요청 스코프의 전부 — `read_api` 하나: 쓰기 급(`api`)은 요청 밖이라 부여 즉시 422 다 (AC3). */
export const GITLAB_INGEST_SCOPES = GITLAB_ALLOWED_SCOPES;

export const GITLAB_MIN_INTERVAL_MS = 200;
export const GITLAB_BACKOFF_BASE_MS = 1000;
export const GITLAB_BACKOFF_MAX_RETRIES = 3;

export class GitLabApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitLabApiError";
  }
}

/** 후퇴 대상 판정 — 429 뿐이다: 그 밖은 재시도 폭주의 입구라 즉시 실패다. */
export function isGitLabBackoffTarget(e: unknown): boolean {
  return e instanceof GitLabApiError && e.status === 429;
}

// ---- 클라이언트 경계 — 읽기 연산 둘뿐이다 ----

export interface GitLabIssueEntry {
  iid: number;
  title: string;
  /** RFC3339 updated_at — 이슈 커서의 재료다. */
  updatedAt: string;
  confidential: boolean;
  /** 목록 응답에 본문이 동승한다 — 항목별 본문 호출 0 이 이 API 의 값이다. */
  descriptionMd: string | null;
  /** 작성자·담당자 username (ISSUE-529) — 목록 응답 동승분: 추가 호출 0. 구 클라이언트는 부재. */
  author?: string | null;
  assignees?: string[];
  /** 작성자·담당자의 사용자 id (ISSUE-1177) — 참여 대조의 재료다. 표시 이름으로 대조하지 않는다. */
  authorId?: string | null;
  assigneeIds?: string[];
}

/** 이슈 노트(코멘트) 한 건 (ISSUE-529) — 시스템 노트(라벨 변경 류) 제외는 클라이언트 몫이다. */
export interface GitLabIssueNote {
  author: string | null;
  authorId?: string | null;
  createdAt: string;
  bodyMd: string;
}

export interface GitLabWikiPage {
  slug: string;
  title: string;
  /** markdown 외 포맷(rdoc·asciidoc·org)은 코어가 거른다 — 건수만 센다. */
  format: string;
  md: string;
}

export interface GitLabIngestClient {
  /** updatedAfter 가 null 이면 전량, 아니면 그 이후 변경분만 — 페이지 소비는 어댑터 몫. */
  listIssues(projectPath: string, updatedAfter: string | null): Promise<GitLabIssueEntry[]>;
  /** 위키 전량(본문 동승) — 목록에 시각이 없어 증분 문이 따로 없다. */
  listWikiPages(projectPath: string): Promise<GitLabWikiPage[]>;
  /** 이슈 노트 (ISSUE-529) — **변경 이슈에만** 불린다(노트 활동도 updated_at 을 올리므로 기존
   * 커서가 변경을 공짜로 잡는다). 선택 구현 — 없으면 코멘트 절 없이 간다(구 가짜·구 조립). */
  listIssueNotes?(projectPath: string, iid: number): Promise<GitLabIssueNote[]>;
  /** 프로젝트의 공개 범위 public | internal | private (ISSUE-1443). */
  projectVisibility?(projectPath: string): Promise<string | null>;
  /** 이 연결의 나 (ISSUE-1177) — 사용자 id. 선택 구현: 없으면 참여 꼴을 싣지 않는다. */
  viewerId?(): Promise<string | null>;
  /** 개인 저장소 길의 사실 (ISSUE-1548) — 선택 구현: 없으면 「확인하지 못했다」다. */
  personalFacts?(projectPath: string): Promise<PersonalRepoFacts>;
}

// ---- 위키 스탬프 — 내용 해시(FNV-1a 32bit)를 mtime 자리에 쓴다: 결정적·무변 재수집 0 ----

export function gitlabContentStamp(md: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < md.length; i += 1) {
    h ^= md.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const issueId = (iid: number): string => `i-${iid}`;
const wikiId = (slug: string): string => `w-${slug}`;

// ---- 커서 증분 (AC1) ----

export interface GitLabPulledItem {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 항목은 본문을 다시 나르지 않는다. */
  md: string | null;
  /** 메타데이터 보존 (AC2) — 공유 비트가 아니다: 공유는 구성원 직접 표시만이 만든다. */
  confidential: boolean;
  /** 호출자의 참여 꼴 (ISSUE-1177) — 이슈에만 선다(위키는 문서다). 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface GitLabPull {
  /** 다음 known.cursor — 이번 목록의 최대 updated_at (이슈 0 이면 이전 값 유지). */
  cursor: string | null;
  /** true 면 이슈 델타 0 + 위키 무변 — 전량 목록 없이 끝났다 (AC1 의 싼 문). */
  unchanged: boolean;
  items: GitLabPulledItem[];
  /** markdown 외 위키 건수 — 이름·내용은 나르지 않는다 (zero-retention 지표 규율). */
  skippedNonMarkdown: number;
  /** 이 연결의 나를 알았는가 (ISSUE-1177) — 무변 묶음에는 없다. */
  viewerKnown?: boolean;
  /** 접근권 상실 (ISSUE-1175 AC1) — 항목 0 · 커서 없음과 함께 선다: 대조가 그 프로젝트 유래를 전부 걷는다. */
  accessLost?: true;
  /** 개인 저장소 길에서 건너뛴 다른 사람의 글 수 (ISSUE-1548). */
  othersSkipped?: number;
  /** 읽지 않았지만 지우지도 않는 항목 id (ISSUE-1548) — 전에 가져온 남의 글(과 GitLab 위키). 이미 만든 그래프는 남는다. */
  kept?: string[];
}

/** 가져오는 방식 (ISSUE-1548) — `personal` 이면 조건을 먼저 확인하고, 위키는 읽지 않고, 본인이 쓴 이슈 · 댓글만 싣는다. */
export interface GitLabPullOptions {
  personal?: boolean;
}

export interface GitLabKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228) — 가져온 것이 없어도 같은 답을 「여전히 못 들어간다」로 읽는다. */
  accessLost?: boolean;
}

function wikiItems(
  pages: GitLabWikiPage[],
  known: GitLabKnown,
): { items: GitLabPulledItem[]; skipped: number; unchanged: boolean } {
  const items: GitLabPulledItem[] = [];
  let skipped = 0;
  for (const page of pages) {
    if (page.format !== "markdown") {
      skipped += 1;
      continue;
    }
    const stamp = gitlabContentStamp(page.md);
    items.push({
      id: wikiId(page.slug),
      title: page.title,
      mtime: stamp,
      md: known.files[wikiId(page.slug)] === stamp ? null : page.md,
      confidential: false,
    });
  }
  const current = new Set(items.map((i) => i.id));
  const removed = Object.keys(known.files).some((id) => id.startsWith("w-") && !current.has(id));
  const changed = removed || items.some((i) => i.md !== null);
  return { items, skipped, unchanged: !changed };
}

/**
 * 허브 면의 증분 판정 — ① 커서가 있으면 이슈 델타 + 위키 스탬프 대조로 무변을 싸게 가린다.
 * ② 변경이 있거나 첫 수집이면 이슈 전량 재목록 — 부재 = 삭제의 재대조(#55) 한 꼴로 통일한다
 * (Dropbox 와 같은 결정). 본문은 스탯 대조로 변경분만 실린다.
 */
export async function pullGitLabChanges(
  client: GitLabIngestClient,
  projectPath: string,
  known: GitLabKnown,
  options: GitLabPullOptions = {},
): Promise<GitLabPull> {
  if (options.personal === true) {
    // 조건 확인이 첫 문이다 — 깨졌거나 확인하지 못하면 여기서 멈춘다. 접근권 상실 판정(위키 탐침)은 이 길에 없다.
    const mine = await assertPersonalRepo(client.personalFacts?.bind(client), projectPath);
    return pullGitLabChangesOrThrow(client, projectPath, known, mine);
  }
  try {
    return await pullGitLabChangesOrThrow(client, projectPath, known, null);
  } catch (e) {
    if (await gitlabAccessLost(client, projectPath, known, e)) {
      return { cursor: null, unchanged: false, items: [], skippedNonMarkdown: 0, viewerKnown: true, accessLost: true };
    }
    throw e;
  }
}

/** 확인 호출의 커서 — 어떤 이슈도 걸리지 않는 먼 시각: 본문을 나르지 않고 「프로젝트가 보이는가」만 묻는다. */
const GITLAB_ACCESS_PROBE_CURSOR = "9999-01-01T00:00:00Z";

const isGitLab404 = (e: unknown): boolean => e instanceof GitLabApiError && e.status === 404;

/**
 * 접근권 상실 판정 (ISSUE-1175 AC1 · 실호출 #1180) — GitLab 은 비공개 프로젝트의 비멤버에게 404 를,
 * 죽은 토큰에 401 을 준다(실측 2026-12-05). 404 하나로 지우지 않는다 — 셋이 다 서야 한다:
 *   ① 지울 것이 있다(known 에 항목) — 처음부터 못 읽은 프로젝트는 실패로 드러나야 한다(#1173 AC4)
 *   ② 토큰이 살아 있다 — 「나」가 읽힌다. 죽었으면 여기서 401 이 나가 재연결 안내로 간다(AC2)
 *   ③ 위키와 이슈 **둘 다** 404 다 — 위키만 꺼진 프로젝트 · 한 이슈의 노트만 사라진 경합을 가른다
 * 확인 호출은 404 를 만난 뒤에만 돈다 — 평소의 지름길 비용은 그대로다(AC4).
 * ⚠️ 프로젝트 삭제 · 경로 변경도 같은 꼴이다. 원본에 없으면 지우는 것이 「부재 = 삭제」(#55)다.
 */
async function gitlabAccessLost(
  client: GitLabIngestClient,
  projectPath: string,
  known: GitLabKnown,
  e: unknown,
): Promise<boolean> {
  if (!isGitLab404(e)) return false;
  if (Object.keys(known.files ?? {}).length === 0 && known.accessLost !== true) return false;
  if (client.viewerId === undefined) return false;
  if ((await client.viewerId()) === null) return false;
  for (const probe of [
    () => client.listWikiPages(projectPath),
    () => client.listIssues(projectPath, GITLAB_ACCESS_PROBE_CURSOR),
  ]) {
    try {
      await probe();
      return false;
    } catch (again) {
      if (!isGitLab404(again)) throw again;
    }
  }
  return true;
}

async function pullGitLabChangesOrThrow(
  client: GitLabIngestClient,
  projectPath: string,
  known: GitLabKnown,
  mine: string | null,
): Promise<GitLabPull> {
  // 개인 저장소 길은 위키를 읽지 않는다 (ISSUE-1548 — 문서는 작성자를 가를 수 없다).
  const wikis = mine === null ? wikiItems(await client.listWikiPages(projectPath), known) : { items: [], skipped: 0, unchanged: true };
  if (known.cursor !== null) {
    const delta = await client.listIssues(projectPath, known.cursor);
    if (delta.length === 0 && wikis.unchanged) {
      return { cursor: known.cursor, unchanged: true, items: [], skippedNonMarkdown: wikis.skipped };
    }
  }
  const issues = await client.listIssues(projectPath, null);
  const me = await viewerIdOf(client);
  const items: GitLabPulledItem[] = [...wikis.items];
  let cursor = known.cursor;
  let othersSkipped = 0;
  // 위키는 이 길에서 읽지 않는다 — 전에 가져온 것은 그대로 둔다.
  const kept: string[] = mine === null ? [] : Object.keys(known.files ?? {}).filter((id) => id.startsWith("w-"));
  for (const issue of issues) {
    const mtime = Date.parse(issue.updatedAt);
    if (Number.isNaN(mtime)) throw new GitLabError([`이슈 수정 시각이 날짜가 아니다: ${issueId(issue.iid)}`]);
    if (cursor === null || issue.updatedAt > cursor) cursor = issue.updatedAt;
    if (mine !== null && issue.authorId !== mine) {
      // 다른 사람이 쓴 이슈 — 읽지 않는다. 전에 가져온 것은 그 스탬프 그대로 두어 지우지 않는다.
      othersSkipped += 1;
      if (known.files[issueId(issue.iid)] !== undefined) kept.push(issueId(issue.iid));
      continue;
    }
    // 노트는 변경 이슈에만 (ISSUE-529) — 무변 항목은 본문도 코멘트도 다시 나르지 않는다.
    const changed = known.files[issueId(issue.iid)] !== mtime;
    let md: string | null = null;
    let commenters: (string | null | undefined)[] | null = null;
    if (changed) {
      const all = client.listIssueNotes === undefined ? [] : await client.listIssueNotes(projectPath, issue.iid);
      const notes = mine === null ? all : all.filter((n) => n.authorId === mine);
      othersSkipped += all.length - notes.length;
      md = sourceIssueMd({ author: issue.author, assignees: issue.assignees, body: issue.descriptionMd }, notes);
      commenters = notes.map((n) => n.authorId);
    }
    const participation = participationOf(me, [issue.authorId, ...(issue.assigneeIds ?? [])], commenters);
    items.push({
      id: issueId(issue.iid),
      title: issue.title,
      mtime,
      md,
      confidential: issue.confidential,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { cursor, unchanged: false, items, skippedNonMarkdown: wikis.skipped, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function gitlabKnownOf(state: CollectState, sourceId: string): GitLabKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function gitlabPulledReader(pull: GitLabPull, state?: CollectState, sourceId = "gitlab"): SourceReader {
  if (pull.unchanged) {
    throw new GitLabError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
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
        throw new GitLabError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
