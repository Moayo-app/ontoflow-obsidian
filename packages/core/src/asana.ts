// Asana 수집 어댑터 경계 (ISSUE-1128 — moayo-hq#279 C안 편입 ②) — Linear·GitLab 수집과 같은 꼴:
// 읽기 연산뿐인 경계(쓰기 연산 자체가 없다), HTTP 는 허브 어댑터(asana-http.ts), 자격증명·스코프
// 규율은 금고가 진다. 닻은 프로젝트 하나다(워크스페이스 전역은 최소 스코프 초과).
//
// ⭐ 증분이 다른 이슈 소스와 **다른 꼴**이다. Asana 는 댓글이 달려도 작업의 `modified_at` 을 올리지
//    않는다(문서: 연결된 것의 변경은 반영하지 않는다). 대신 목록의 `modified_since` 는 댓글 추가를
//    「수정」으로 친다. 그래서:
//    ① 커서는 수정 시각의 최댓값이 아니라 **지난 수집의 시작 시각**이다(여유 60초를 뺀다 — 시계 차).
//    ② 「바뀐 작업」은 `modified_since` 가 돌려준 집합이다 — 수정 시각 대조가 아니다.
//    ③ 노트의 수정 스탬프는 `modified_at` 과 마지막 댓글 시각 중 늦은 쪽이다 — 댓글만 달려도 스탬프가
//       움직여 재수집(#55 스탯 대조)이 본문을 다시 읽는다.
//    변경이 있으면 전량을 다시 목록해 부재 = 삭제의 재대조 한 꼴로 통일한다.
//
// 하위 작업은 읽지 않는다 — 프로젝트의 작업 목록에 오르는 것(최상위 작업)만 노트가 된다. 하위 작업의
// 변경은 상위의 수정으로 치지 않아 증분이 따로 서야 하고, 그것은 재론이다.
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { assertPersonalSolo, type PersonalSoloFacts } from "./personal-solo.js";
import { ASANA_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다

export class AsanaError extends Error {
  constructor(readonly problems: string[]) {
    super(`Asana 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "AsanaError";
  }
}

/** 요청 스코프의 전부 — 읽기 넷: write·delete 는 요청 밖이라 부여 즉시 거부다. */
export const ASANA_INGEST_SCOPES = ASANA_ALLOWED_SCOPES;

/** 호출 간격 바닥 — 무료 도메인의 토큰당 분당 150요청(= 400ms)보다 느슨하게 걷지 않는다. */
export const ASANA_MIN_INTERVAL_MS = 450;
/** 429 지수 후퇴 — 바닥 1s, 2배씩, 최대 3회 뒤 그대로 던진다. Retry-After 가 있으면 그것이 우선이다. */
export const ASANA_BACKOFF_BASE_MS = 1000;
export const ASANA_BACKOFF_MAX_RETRIES = 3;
/** 커서의 여유 — 허브와 Asana 의 시계 차만큼 겹쳐 묻는다(겹친 작업은 스탬프가 같아 다시 읽지 않는다). */
export const ASANA_CURSOR_OVERLAP_MS = 60_000;

export class AsanaApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AsanaApiError";
  }
}

/** 후퇴 대상 — 429 뿐이다: 그 밖은 재시도 폭주의 입구라 즉시 실패다. */
export function isAsanaBackoffTarget(e: unknown): boolean {
  return e instanceof AsanaApiError && e.status === 429;
}

// ---- 닻 — 프로젝트 gid (숫자 문자열) ----

const GID_SHAPE = /^\d{1,32}$/;

/** 꼴 밖이면 null — 호출자가 422 로 세운다. 꼴 검사는 URL 경로·쿼리 주입을 막는 문이기도 하다. */
export function parseAsanaGid(raw: string): string | null {
  const trimmed = raw.trim();
  return GID_SHAPE.test(trimmed) ? trimmed : null;
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface AsanaTaskEntry {
  gid: string;
  name: string;
  /** RFC3339 — 작업 자체의 수정 시각. 댓글은 이것을 올리지 않는다. */
  modifiedAt: string;
  /** 목록 응답에 설명이 동승한다 — 항목별 본문 호출 0. */
  notes: string | null;
  /** 만든 사람 — 목록은 gid 만 준다. 이름은 `userName` 이 푼다. */
  createdByGid?: string | null;
  assignees?: string[];
  /** 담당자·협업자(followers)의 사용자 gid (ISSUE-1177) — 참여 대조의 재료다. 만든 사람은 `createdByGid`. */
  assigneeGids?: string[];
  followerGids?: string[];
}

export interface AsanaTaskComment {
  author: string | null;
  authorGid?: string | null;
  createdAt: string;
  bodyMd: string;
}

export interface AsanaIngestClient {
  /** modifiedSince 가 null 이면 전량, 아니면 그 뒤 수정분(댓글 추가 포함)만 — 페이지 소비는 어댑터 몫. */
  listTasks(projectGid: string, modifiedSince: string | null): Promise<AsanaTaskEntry[]>;
  /** 댓글(stories 중 comment_added) — **바뀐 작업에만** 불린다. */
  listTaskComments(taskGid: string): Promise<AsanaTaskComment[]>;
  /** 사용자 이름 — 바뀐 작업의 만든 사람에만 불린다. 없으면 작성 줄 없이 간다. */
  userName?(userGid: string): Promise<string | null>;
  /** 이 연결의 나 (ISSUE-1177) — 사용자 gid. 선택 구현: 없으면 참여 꼴을 싣지 않는다. */
  viewerId?(): Promise<string | null>;
  /**
   * 그 프로젝트에서 **내게 배정된** 작업 (ISSUE-1173 AC5 · #1167 AC7) — 프로젝트 멤버가 아닐 때의 길이다.
   * 목록 꼴 · modifiedSince 의미는 `listTasks` 와 같다. 선택 구현: 없으면 이 길이 없다(403 은 종전대로).
   */
  listMyTasks?(projectGid: string, modifiedSince: string | null): Promise<AsanaTaskEntry[]>;
  /** 혼자 쓰는 도구 길의 조건 사실 (ISSUE-1692) — 선택 구현: 없거나 던지면 「확인하지 못했다」다. */
  personalFacts?(projectGid: string): Promise<PersonalSoloFacts>;
}

export interface AsanaPullOptions {
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 조건을 먼저 확인하고 본인이 쓴 작업과 댓글만 읽는다. */
  personal?: boolean;
  ownerAttested?: boolean;
}

export interface AsanaPulledItem {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 항목은 설명도 댓글도 다시 나르지 않는다. */
  md: string | null;
  /** 호출자의 참여 꼴 (ISSUE-1177) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface AsanaPull {
  /** 다음 known.cursor — 이번 수집의 시작 시각에서 여유를 뺀 값. */
  cursor: string | null;
  /** true 면 변경분 0 — 전량 목록 없이 끝났다. */
  unchanged: boolean;
  items: AsanaPulledItem[];
  /** 이 연결의 나를 알았는가 (ISSUE-1177) — 무변 묶음에는 없다. */
  viewerKnown?: boolean;
  /** 접근권 상실 (ISSUE-1175 AC1) — 항목 0 · 커서 없음과 함께 선다: 대조가 그 프로젝트 유래를 전부 걷는다. */
  accessLost?: true;
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 본인이 쓰지 않아 건너뛴 작업과 댓글의 수. */
  othersSkipped?: number;
  /** 읽지 않고 그대로 두는 항목 — 전에 가져온 것은 지우지 않는다. */
  kept?: string[];
}

export interface AsanaKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228) — 가져온 것이 없어도 같은 답을 「여전히 못 들어간다」로 읽는다. */
  accessLost?: boolean;
}

const itemId = (taskGid: string): string => `t-${taskGid}`;

/**
 * 배정 작업 길의 커서 표지 (ISSUE-1173 AC5) — 두 길(프로젝트 전체 · 내게 배정된 것)은 목록이 달라서 한
 * 길의 커서로 다른 길의 변경분을 물으면 안 된다: 멤버에서 빠진 첫 주행은 배정 밖 작업을 지워야 하고,
 * 다시 멤버가 된 첫 주행은 그동안 안 바뀐 작업도 들여야 한다. 길이 바뀌면 커서 없이 전량을 묻는다.
 */
export const ASANA_MINE_CURSOR_PREFIX = "mine:";

type AsanaRoute = "project" | "mine";

export async function pullAsanaChanges(
  client: AsanaIngestClient,
  anchor: string,
  known: AsanaKnown,
  /** 이번 수집의 시작 시각(RFC3339) — 다음 커서의 재료다. */
  now: string,
  options: AsanaPullOptions = {},
): Promise<AsanaPull> {
  // 혼자 쓰는 도구 길 (ISSUE-1692) — 조건 확인이 첫 문이다: 깨졌거나 확인하지 못하면 여기서 멈추고 목록 · 본문 요청은 0 이다.
  // 그 길은 프로젝트 전체 길 하나뿐이다 — 혼자 쓰는 곳에서 403 이 나면 실패로 둔다(배정 작업 길 · 접근권 상실로 접지 않는다).
  if (options.personal === true) {
    const projectGid = parseAsanaGid(anchor);
    if (projectGid === null) throw new AsanaError(["가져올 프로젝트의 꼴이 어긋난다 — 다시 연결해 주세요"]);
    const mine = await assertPersonalSolo(client.personalFacts?.bind(client), projectGid, options.ownerAttested === true);
    return pullAsanaChangesOrThrow(client, anchor, known, now, "project", mine);
  }
  try {
    return await pullAsanaChangesOrThrow(client, anchor, known, now, "project");
  } catch (e) {
    if (!(await asanaProjectClosed(client, anchor, now, e))) throw e;
    // 프로젝트는 닫혔지만 원본이 배정한 작업은 열어 준다(실측 #1180: 배정 작업 200 · 그 댓글 200 · 배정
    // 밖 작업 403). 원본이 그 사람에게 보여 주는 것 그대로가 범위다(#1167 결정) — 그 작업만 받는다.
    if (client.listMyTasks !== undefined) {
      const mine = await pullAsanaChangesOrThrow(client, anchor, known, now, "mine");
      if (mine.unchanged || mine.items.length > 0) return mine;
    }
    // 배정된 것도 없다 — 접근권 상실이다. 지울 것이 있을 때만 빈 전량으로 접는다: 처음부터 못 읽은
    // 프로젝트는 실패로 드러나야 한다(#1173 AC4). 걷힌 적이 있는 연결은 같은 답을 조용히 넘긴다(#1228).
    if (Object.keys(known.files ?? {}).length === 0 && known.accessLost !== true) throw e;
    return { cursor: null, unchanged: false, items: [], viewerKnown: true, accessLost: true };
  }
}

const isAsana403 = (e: unknown): boolean => e instanceof AsanaApiError && e.status === 403;

/**
 * 프로젝트가 닫혔다 (ISSUE-1175 AC1 · 실호출 #1180) — Asana 는 비공개 프로젝트의 비멤버에게 **403** 을,
 * 죽은 토큰에 401 을 준다(실측 2026-12-05 — GitHub · GitLab 의 404 와 다르다). 403 하나로 판정하지 않는다:
 *   ① 토큰이 살아 있다 — 「나」가 읽힌다. 죽었으면 여기서 401 이 나가 재연결 안내로 간다(AC2)
 *   ② 프로젝트의 작업 목록이 **다시 물어도** 403 이다 — 한 작업의 댓글만 막힌 경우를 가른다
 * 확인 호출은 403 을 만난 뒤에만 돈다 — 평소의 지름길 비용은 그대로다(AC4).
 * ⚠️ 404(프로젝트 삭제)는 재지 않았다 — 여기서 가르지 않는다(실패로 남는다 · 삭제 0).
 */
async function asanaProjectClosed(client: AsanaIngestClient, anchor: string, now: string, e: unknown): Promise<boolean> {
  if (!isAsana403(e)) return false;
  const projectGid = parseAsanaGid(anchor);
  if (projectGid === null || client.viewerId === undefined) return false;
  if ((await client.viewerId()) === null) return false;
  try {
    // 본문을 나르지 않는 창 — 「지금」 이후 수정분: 보이면 0건, 안 보이면 403.
    await client.listTasks(projectGid, now);
    return false;
  } catch (again) {
    if (!isAsana403(again)) throw again;
    return true;
  }
}

/** known.cursor 를 길과 시각으로 가른다 — 다른 길의 커서는 없는 것으로 본다(전량). */
function cursorFor(route: AsanaRoute, cursor: string | null): string | null {
  if (typeof cursor !== "string") return null;
  const mine = cursor.startsWith(ASANA_MINE_CURSOR_PREFIX);
  if (mine !== (route === "mine")) return null;
  return mine ? cursor.slice(ASANA_MINE_CURSOR_PREFIX.length) : cursor;
}

async function pullAsanaChangesOrThrow(
  client: AsanaIngestClient,
  anchor: string,
  known: AsanaKnown,
  now: string,
  route: AsanaRoute,
  /** 혼자 쓰는 도구 길의 나 — null 이면 그 길이 아니다. */
  mine: string | null = null,
): Promise<AsanaPull> {
  const projectGid = parseAsanaGid(anchor);
  if (projectGid === null) throw new AsanaError(["가져올 프로젝트의 꼴이 어긋난다 — 다시 연결해 주세요"]);
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new AsanaError(["수집 시작 시각이 날짜가 아니다"]);
  const list = (since: string | null): Promise<AsanaTaskEntry[]> =>
    route === "project" ? client.listTasks(projectGid, since) : (client.listMyTasks as NonNullable<AsanaIngestClient["listMyTasks"]>)(projectGid, since);
  const nextCursor = (route === "mine" ? ASANA_MINE_CURSOR_PREFIX : "") + new Date(nowMs - ASANA_CURSOR_OVERLAP_MS).toISOString();
  const knownFiles = known.files ?? {};
  const since = cursorFor(route, known.cursor);

  let touched: Set<string> | null = null; // null = 첫 수집: 전부 바뀐 것으로 본다
  if (since !== null) {
    const delta = await list(since);
    // 변경분 0 — 커서는 그대로 둔다(무변 묶음은 수집 상태를 쓰지 않는다. 다음에 같은 창을 다시 묻는다).
    if (delta.length === 0) return { cursor: known.cursor, unchanged: true, items: [] };
    touched = new Set(delta.map((t) => t.gid));
  }

  const tasks = await list(null);
  const me = await viewerIdOf(client);
  const names = new Map<string, string | null>();
  const items: AsanaPulledItem[] = [];
  let othersSkipped = 0;
  const kept: string[] = [];
  for (const task of tasks) {
    const id = itemId(task.gid);
    const modified = Date.parse(task.modifiedAt);
    if (Number.isNaN(modified)) throw new AsanaError([`작업 수정 시각이 날짜가 아니다: ${id}`]);
    const before = knownFiles[id];
    const strong = [task.createdByGid, ...(task.assigneeGids ?? []), ...(task.followerGids ?? [])];
    if (touched !== null && !touched.has(task.gid) && before !== undefined) {
      const kept = participationOf(me, strong, null);
      items.push({ id, title: task.name, mtime: before, md: null, ...(kept === undefined ? {} : { participation: kept }) }); // 무변 — 스탬프를 그대로 든다
      continue;
    }
    if (mine !== null && task.createdByGid !== mine) {
      // 본인이 만들지 않은 작업 — 본문도 댓글도 읽지 않는다. 전에 가져온 것은 그대로 둔다(이미 만든 그래프는 남는다 — #1459).
      othersSkipped += 1;
      if (before !== undefined) kept.push(id);
      continue;
    }
    const all = await client.listTaskComments(task.gid);
    const comments = mine === null ? all : all.filter((c) => c.authorGid === mine);
    othersSkipped += all.length - comments.length;
    let mtime = modified;
    for (const c of all) {
      const at = Date.parse(c.createdAt);
      if (!Number.isNaN(at) && at > mtime) mtime = at;
    }
    let md: string | null = null;
    if (before !== mtime) {
      let author: string | null = null;
      const by = task.createdByGid ?? null;
      if (by !== null && client.userName !== undefined) {
        if (!names.has(by)) names.set(by, await client.userName(by));
        author = names.get(by) ?? null;
      }
      md = sourceIssueMd({ author, assignees: task.assignees, body: task.notes }, comments);
    }
    const participation = participationOf(
      me,
      strong,
      comments.map((c) => c.authorGid),
    );
    items.push({ id, title: task.name, mtime, md, ...(participation === undefined ? {} : { participation }) });
  }
  return { cursor: nextCursor, unchanged: false, items, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function asanaKnownOf(state: CollectState, sourceId: string): AsanaKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function asanaPulledReader(pull: AsanaPull, state?: CollectState, sourceId = "asana"): SourceReader {
  if (pull.unchanged) {
    throw new AsanaError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  const byPath = new Map(pull.items.map((f) => [sourceEntryPath({ id: f.id, title: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      const listed = [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
      // 혼자 쓰는 도구 길이 건너뛴 작업(ISSUE-1692) — 전에 가져온 것은 지우지 않는다.
      const keep = state === undefined ? [] : keptEntryStats(state, sourceId, pull.kept).filter((k) => !byPath.has(k.path));
      return [...listed, ...keep];
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new AsanaError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
