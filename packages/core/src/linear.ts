// Linear 수집 어댑터 경계 (ISSUE-1129 — moayo-hq#279 C안 편입 ③) — GitLab 수집(gitlab.ts)과 같은 꼴:
// 읽기 연산뿐인 경계(쓰기 연산 자체가 없다), HTTP 는 허브 어댑터(linear-http.ts), 자격증명·스코프
// 규율은 금고가 진다. 닻은 팀 하나다(워크스페이스 전역은 최소 스코프 초과).
//
// 증분: 이슈의 `updatedAt` 이 커서다. 커서가 있으면 그 뒤 변경분만 묻고, 0건이면 전량 목록 없이
// 끝난다. 변경이 있으면 전량을 다시 목록해 부재 = 삭제의 재대조(#55) 한 꼴로 통일한다 — 본문과
// 댓글은 수정 시각이 known 과 다른 이슈에만 실린다.
//
// ⚠️ 댓글만 달린 이슈가 `updatedAt` 을 올리는지는 실왕복으로 확인하지 못했다. 올리지 않으면 새 댓글이
//    다음 본문 수정 때까지 늦게 들어온다 — 첫 연결에서 볼 것(`deploy/oauth-apps.md`).
//
// 문서(Document)는 이 모듈에 없다 — 팀이 아니라 프로젝트에 매달려 닻(팀 하나)으로 범위를 닫을 수
// 없고, 스키마를 실왕복으로 확인하지 못했다. 재론 = 닻을 프로젝트까지 넓힐 때.
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { assertPersonalSolo, type PersonalSoloFacts } from "./personal-solo.js";
import { LINEAR_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다

export class LinearError extends Error {
  constructor(readonly problems: string[]) {
    super(`Linear 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "LinearError";
  }
}

/** 요청 스코프의 전부 — `read` 하나: write·admin 은 요청 밖이라 부여 즉시 거부다. */
export const LINEAR_INGEST_SCOPES = LINEAR_ALLOWED_SCOPES;

/** 호출 간격 바닥 — OAuth 앱 사용자당 시간당 5,000요청(= 720ms)보다 느슨하게 걷지 않는다. */
export const LINEAR_MIN_INTERVAL_MS = 750;
/** 429 지수 후퇴 — 바닥 1s, 2배씩, 최대 3회 뒤 그대로 던진다. Retry-After 가 있으면 그것이 우선이다. */
export const LINEAR_BACKOFF_BASE_MS = 1000;
export const LINEAR_BACKOFF_MAX_RETRIES = 3;

export class LinearApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LinearApiError";
  }
}

/** 후퇴 대상 — 429 뿐이다(어댑터가 본문의 RATELIMITED 도 429 로 세운다). */
export function isLinearBackoffTarget(e: unknown): boolean {
  return e instanceof LinearApiError && e.status === 429;
}

// ---- 닻 — 팀 id (UUID) ----

const TEAM_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 꼴 밖이면 null — 호출자가 422 로 세운다. GraphQL 변수로만 흐르지만 꼴은 여기서 닫는다. */
export function parseLinearTeamId(raw: string): string | null {
  const trimmed = raw.trim();
  return TEAM_ID_SHAPE.test(trimmed) ? trimmed.toLowerCase() : null;
}

// ---- 클라이언트 경계 — 읽기 연산 둘뿐이다 ----

export interface LinearIssueEntry {
  /** 이슈 UUID — 팀을 옮겨도 변하지 않는다(`ENG-12` 같은 식별자는 옮기면 바뀐다). */
  id: string;
  /** 사람이 읽는 식별자 — `ENG-12`. 제목 앞에 붙는다. */
  identifier: string;
  title: string;
  /** RFC3339 — 커서의 재료다. */
  updatedAt: string;
  /** 목록 응답에 본문이 동승한다 — 항목별 본문 호출 0. */
  descriptionMd: string | null;
  author?: string | null;
  assignees?: string[];
  /** 작성자·담당자의 사용자 id (ISSUE-1177) — 참여 대조의 재료다. 표시 이름으로 대조하지 않는다. */
  authorId?: string | null;
  assigneeIds?: string[];
}

export interface LinearIssueComment {
  author: string | null;
  authorId?: string | null;
  createdAt: string;
  bodyMd: string;
}

export interface LinearIngestClient {
  /** updatedAfter 가 null 이면 전량, 아니면 그 이후 변경분만 — 페이지 소비는 어댑터 몫. */
  listIssues(teamId: string, updatedAfter: string | null): Promise<LinearIssueEntry[]>;
  /** 댓글 — **변경 이슈에만** 불린다. */
  listIssueComments(issueId: string): Promise<LinearIssueComment[]>;
  /** 이 연결의 나 (ISSUE-1177) — 사용자 id. 선택 구현: 없으면 참여 꼴을 싣지 않는다. */
  viewerId?(): Promise<string | null>;
  /**
   * 구독자의 사용자 id (ISSUE-1177 — 협업자 칸). **바뀐 이슈 중 작성자·담당자가 내가 아닌 것에만**
   * 불린다. 목록 질의에 얹지 않고 따로 묻는다 — 이 질의가 거절돼도 수집은 선다(구독자 0 으로 본다).
   */
  listIssueSubscriberIds?(issueId: string): Promise<string[]>;
  /** 혼자 쓰는 도구 길의 조건 사실 (ISSUE-1605) — 선택 구현: 없거나 던지면 「확인하지 못했다」다. */
  personalFacts?(teamId: string): Promise<PersonalSoloFacts>;
}

export interface LinearPullOptions {
  /** 혼자 쓰는 도구 길 (ISSUE-1605) — 조건을 먼저 확인하고 본인이 쓴 글만 읽는다. */
  personal?: boolean;
  /** 회사나 기관 이메일의 계정에 대한 처분 권한 확인을 연결 때 받았다 — 없으면 그런 계정에서 멈춘다. */
  ownerAttested?: boolean;
}

export interface LinearPulledItem {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 항목은 본문도 댓글도 다시 나르지 않는다. */
  md: string | null;
  /** 호출자의 참여 꼴 (ISSUE-1177) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface LinearPull {
  /** 다음 known.cursor — 이번 목록의 최대 updatedAt (이슈 0 이면 이전 값 유지). */
  cursor: string | null;
  /** true 면 변경분 0 — 전량 목록 없이 끝났다. */
  unchanged: boolean;
  items: LinearPulledItem[];
  /** 이 연결의 나를 알았는가 (ISSUE-1177) — 무변 묶음에는 없다. */
  viewerKnown?: boolean;
  /** 접근권 상실 (ISSUE-1175) — 항목 0 · 커서 없음과 함께 선다: 대조가 그 팀 유래를 전부 걷는다. */
  accessLost?: true;
  /** 혼자 쓰는 도구 길 (ISSUE-1605) — 본인이 쓰지 않아 건너뛴 이슈와 댓글의 수. */
  othersSkipped?: number;
  /** 읽지 않고 그대로 두는 항목 — 전에 가져온 것은 지우지 않는다. */
  kept?: string[];
}

export interface LinearKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228) — 가져온 것이 없어도 같은 답을 「여전히 못 들어간다」로 읽는다. */
  accessLost?: boolean;
}

const itemId = (issueId: string): string => `i-${issueId}`;

/** 팀이 안 보인다 — 어댑터가 `Entity not found` 를 404 로 세운다(실측 #1175: 팀에서 빠짐 = 없는 팀과 같은 답). */
const isLinearNotFound = (e: unknown): boolean => e instanceof LinearApiError && e.status === 404;

/**
 * 접근권 상실 판정 (ISSUE-1175 · 실호출 2026-12-06) — Linear 는 비공개 팀에서 빠진 사람에게 `200 +
 * "Entity not found: Team"`(없는 팀과 같은 답)을, 죽은 키에 401 을 준다. 팀 질의의 404 하나로 지우지 않는다:
 *   ① 지울 것이 있다(known 에 항목) — 처음부터 못 읽은 팀은 실패로 드러나야 한다(#1173 AC4)
 *   ② 토큰이 살아 있다 — 「나」가 읽힌다. 죽었으면 401 이 먼저 나가 재연결 안내로 간다
 * 팀 질의 자체가 확인이라 지름길 비용은 그대로다 — 404 를 만난 뒤에만 「나」를 한 번 묻는다(AC4).
 * ⚠️ 팀 삭제도 같은 꼴이다. 원본에 없으면 지우는 것이 「부재 = 삭제」(#55)다. 비공개 팀은 내게 배정된
 *    이슈도 함께 닫으므로(실측) Asana 의 「배정된 것만 받기」(#1173 AC5)는 Linear 에 없다.
 */
async function linearAccessLost(client: LinearIngestClient, known: LinearKnown, e: unknown): Promise<boolean> {
  if (!isLinearNotFound(e)) return false;
  if (Object.keys(known.files ?? {}).length === 0 && known.accessLost !== true) return false;
  return (await viewerIdOf(client)) !== null;
}

export async function pullLinearChanges(
  client: LinearIngestClient,
  anchor: string,
  known: LinearKnown,
  options: LinearPullOptions = {},
): Promise<LinearPull> {
  const teamId = parseLinearTeamId(anchor);
  if (teamId === null) throw new LinearError(["가져올 팀의 꼴이 어긋난다 — 다시 연결해 주세요"]);
  // 혼자 쓰는 도구 길 (ISSUE-1605) — 조건 확인이 첫 문이다: 깨졌거나 확인하지 못하면 여기서 멈추고 본문 요청은 0 이다.
  const mine = options.personal === true ? await assertPersonalSolo(client.personalFacts?.bind(client), teamId, options.ownerAttested === true) : null;
  const knownFiles = known.files ?? {};
  let issues: LinearIssueEntry[];
  try {
    if (typeof known.cursor === "string") {
      const delta = await client.listIssues(teamId, known.cursor);
      if (delta.length === 0) return { cursor: known.cursor, unchanged: true, items: [] };
    }
    issues = await client.listIssues(teamId, null);
  } catch (e) {
    if (await linearAccessLost(client, known, e)) {
      return { cursor: null, unchanged: false, items: [], viewerKnown: true, accessLost: true };
    }
    throw e;
  }
  const me = await viewerIdOf(client);
  const items: LinearPulledItem[] = [];
  let cursor = typeof known.cursor === "string" ? known.cursor : null;
  let cursorMs = cursor === null ? Number.NEGATIVE_INFINITY : Date.parse(cursor);
  let othersSkipped = 0;
  const kept: string[] = [];
  for (const issue of issues) {
    const mtime = Date.parse(issue.updatedAt);
    if (Number.isNaN(mtime)) throw new LinearError([`이슈 수정 시각이 날짜가 아니다: ${itemId(issue.id)}`]);
    if (mtime > cursorMs || Number.isNaN(cursorMs)) {
      cursor = issue.updatedAt;
      cursorMs = mtime;
    }
    if (mine !== null && issue.authorId !== mine) {
      // 본인이 쓰지 않은 이슈(다른 계정 · 자동 연동은 작성자가 비어 온다) — 본문도 댓글도 읽지 않는다.
      // 전에 가져온 것은 그대로 둔다(이미 만든 그래프는 남는다 — #1459).
      othersSkipped += 1;
      if (knownFiles[itemId(issue.id)] !== undefined) kept.push(itemId(issue.id));
      continue;
    }
    let md: string | null = null;
    const strong: (string | null | undefined)[] = [issue.authorId, ...(issue.assigneeIds ?? [])];
    let commenters: (string | null | undefined)[] | null = null;
    if (knownFiles[itemId(issue.id)] !== mtime) {
      const all = await client.listIssueComments(issue.id);
      const comments = mine === null ? all : all.filter((c) => c.authorId === mine);
      othersSkipped += all.length - comments.length;
      md = sourceIssueMd({ author: issue.author, assignees: issue.assignees, body: issue.descriptionMd }, comments);
      commenters = comments.map((c) => c.authorId);
      // 구독자 — 이미 강이면 묻지 않는다. 거절·단절은 구독자 0 으로 접는다(수집을 세우지 않는다).
      if (me !== null && client.listIssueSubscriberIds !== undefined && participationOf(me, strong, null) !== "strong") {
        try {
          strong.push(...(await client.listIssueSubscriberIds(issue.id)));
        } catch {
          // 구독자를 못 읽었다 — 작성자·담당자·댓글만으로 판정한다.
        }
      }
    }
    const participation = participationOf(me, strong, commenters);
    items.push({
      id: itemId(issue.id),
      title: `${issue.identifier} ${issue.title}`.trim(),
      mtime,
      md,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { cursor, unchanged: false, items, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function linearKnownOf(state: CollectState, sourceId: string): LinearKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function linearPulledReader(pull: LinearPull, state?: CollectState, sourceId = "linear"): SourceReader {
  if (pull.unchanged) {
    throw new LinearError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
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
        throw new LinearError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
