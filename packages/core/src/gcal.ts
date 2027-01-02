// Google Calendar 수집 어댑터 경계 (ISSUE-1281) — Calendar API `events.list` 하나의 읽기 표면이다.
// Drive · OneDrive 수집과 같은 꼴로 #55 수집 경계(SourceReader)에 꽂힌다 — 이 모듈은 변환 · 판정만 들고,
// HTTP 는 허브 어댑터(gcal-http.ts), 자격증명 · 스코프 규율은 금고가 진다.
//
// 쓰기 일절 비범위 — 이 경계에는 쓰기 연산 자체가 없다.
//
// ⭐ 판정 (Henry 2026-12-06 — #1281 기본값 넷):
//    ① 참석자는 **표시 이름만** — 이메일은 받지도 싣지도 않는다(어댑터가 `fields` 로 이메일 칸을 요청조차
//       하지 않고, 이 모듈의 꼴에도 이메일 칸이 없다). 표시 이름이 없는 참석자는 뺀다.
//    ② 창 = 지난 12개월 + 앞으로 3개월. 반복 일정은 `singleEvents` 로 펴 창 안의 회차만.
//    ③ 공유 표시 거부 — 노트 경로의 소스 id 로 가른다(tracker-paths.ts — 본인 금고 소스 목록. 워크스페이스에서도
//       조직 금고 길이 없다: 캘린더는 사람마다의 것이다).
//    ④ 설명이 비고 다른 참석자가 없는 일정(개인 블록 — 「집중」 · 「점심」)은 들이지 않는다(건너뛴 수로만).
//
// ⭐ 본인의 기본 캘린더만 읽는다(변호사 답 2026-12-30). 동료가 공유해 준 캘린더는 읽지 않지만, 초대를 받아 내 캘린더에 들어온
//    일정은 주최자가 남이어도 내 일정이다(Henry 2026-12-30). 워크스페이스로는 `skipsAtWork` 의 일정을 뺀다 — 개인은 거르지 않는다.
//
// ⭐ 증분: `syncToken` 은 **싼 무변 판정**에만 쓴다(Drive 의 변경 수 · Dropbox 의 continue 와 같은 결). 무엇이든
//    바뀌었으면 창 전체를 다시 목록으로 받아 수정 시각(`updated`)이 known 과 다른 일정만 본문을 싣는다 — 목록이
//    곧 존재의 정본이라 취소 · 창 밖으로 나간 일정은 목록에서 빠져 지워진다(AC4). 토큰이 만료되면(410) 지름길
//    없이 전량으로 접는다(AC5 — 목록이 정본이라 잘못 지울 길이 없다).
import type { CollectState, VaultFileStat } from "./collect.js";
import { OWN_CALENDAR } from "./calendar-ids.js";
import { oneNoteHtmlToMd } from "./onenote.js";
import { GCAL_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다
import { participationOf, selfIf, VIEWER_SELF, type Participation } from "./tracker-participation.js";
import { privateEventTitle } from "./private-title.js";
import { sourceEntryPath, sourceIssueMd, sourceKnownStats, wikiSafeName, type SourceReader } from "./sources.js";

export class GcalError extends Error {
  constructor(readonly problems: string[]) {
    super(`Google Calendar 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "GcalError";
  }
}

/** 요청 스코프의 전부 — 읽기 하나: 쓰기 · 캘린더 전체(`calendar`) 0 (금고 허용목록과 같은 값). */
export const GCAL_INGEST_SCOPES = GCAL_ALLOWED_SCOPES;

/** 호출 간격 바닥 — 사용자 분당 600(= 100ms)보다 넉넉하게. */
export const GCAL_MIN_INTERVAL_MS = 150;
/** 429/503 지수 후퇴 — 바닥 1s, 2배씩, 최대 3회 뒤 그대로 던진다. Retry-After 가 있으면 그것이 우선이다. */
export const GCAL_BACKOFF_BASE_MS = 1000;
export const GCAL_BACKOFF_MAX_RETRIES = 3;

/** 창 (판정 ②) — 지난 12개월 · 앞으로 3개월. 일 단위로 센다(달력 달이 아니라 고정 길이 — 결정론). */
export const GCAL_WINDOW_PAST_DAYS = 365;
export const GCAL_WINDOW_FUTURE_DAYS = 92;
const DAY_MS = 24 * 60 * 60 * 1000;

export class GcalApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GcalApiError";
  }
}

/** 후퇴 대상 — 스로틀 429 · 과부하 503. 권한 403 · 토큰 만료 410 은 재시도가 무의미하다. */
export function isGcalBackoffTarget(e: unknown): boolean {
  return e instanceof GcalApiError && (e.status === 429 || e.status === 503);
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface GcalPerson {
  displayName?: string | null;
  /** 이 연결의 나인가 — Google 이 주는 불리언. 참여 대조의 재료다(이메일로 대조하지 않는다). */
  self?: boolean;
  /** 회의실 · 장비 — 사람이 아니다. */
  resource?: boolean;
  /** 참석 응답 — `needsAction` · `declined` · `tentative` · `accepted`. 거절(`declined`)한 사람은 없는 사람으로 친다. */
  responseStatus?: string;
}

/**
 * 거절하지 않은 참석자 (#1281 후속) — 초대는 참석이 아니다. 거절한 사람을 `참석자:` 줄에 걸면 그래프가 그
 * 사람과 미팅을 잇고, 전문가 찾기가 그 미팅을 참여로 센다. 미응답 · 미정은 남긴다(참석했을 수 있다 — 거르는
 * 것은 「안 왔다」가 확실한 쪽뿐이다).
 */
function notDeclined(people: readonly GcalPerson[]): GcalPerson[] {
  return people.filter((p) => p.responseStatus !== "declined");
}

export interface GcalTime {
  /** RFC3339 — 시각이 있는 일정. */
  dateTime?: string;
  /** YYYY-MM-DD — 종일 일정. */
  date?: string;
}

export interface GcalEvent {
  id: string;
  status?: string;
  summary?: string | null;
  description?: string | null;
  location?: string | null;
  start?: GcalTime;
  end?: GcalTime;
  /** RFC3339 — 마지막 수정 시각. 증분의 mtime 이다. */
  updated?: string;
  organizer?: GcalPerson;
  attendees?: GcalPerson[];
  /** 본인이 비공개로 표시한 일정. */
  hidden?: boolean;
  /** 부재중 · 근무지 표시처럼 회의가 아닌 일정. */
  away?: boolean;
}

export interface GcalEventsPage {
  items: GcalEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface GcalListOptions {
  /** 증분 — 있으면 창(timeMin/timeMax)을 싣지 않는다(Google 이 함께 받지 않는다). */
  syncToken?: string;
  timeMin?: string;
  timeMax?: string;
  pageToken?: string;
}

export interface GcalIngestClient {
  /** 한 쪽 — 쪽 넘김은 코어가 한다. 410 = syncToken 만료(GcalApiError). */
  listEvents(calendarId: string, options: GcalListOptions): Promise<GcalEventsPage>;
}

// ---- 노트 꼴 ----

/** 노트 경로의 꼴 — API 소스 공통: `<일정id>/<제목>.md`. */
export function gcalFilePath(event: { id: string; title: string }): string {
  return sourceEntryPath({ id: event.id, title: event.title });
}

export function gcalTitle(event: Pick<GcalEvent, "summary">): string {
  const t = (event.summary ?? "").trim();
  return t === "" ? "제목 없는 일정" : t;
}

/** 표시 이름이 있는 사람만 (판정 ①) — 회의실 · 장비 제외. 이름 자리에 이메일 주소가 온 사람도 뺀다(ISSUE-2071). */
function namesOf(people: readonly GcalPerson[]): string[] {
  const out: string[] = [];
  for (const p of people) {
    if (p.resource === true) continue;
    const name = wikiSafeName(p.displayName ?? "");
    if (name !== "" && !/\S@\S/.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** 다른 사람이 있는가 — 나 · 회의실을 뺀 참석자. 주최자가 남이면 그도 센다. */
function hasOthers(event: GcalEvent): boolean {
  const others = notDeclined(event.attendees ?? []).filter((p) => p.self !== true && p.resource !== true);
  return others.length > 0 || (event.organizer !== undefined && event.organizer.self === false);
}

/** 개인 블록 (판정 ④) — 설명이 비고 다른 사람이 없다. */
export function isPersonalBlock(event: GcalEvent): boolean {
  return (event.description ?? "").trim() === "" && !hasOthers(event);
}

/**
 * 워크스페이스로 들이지 않는 일정 — 비공개 · 부재중 · 나 혼자인 일정(설명이 있어도) · 내가 거절한 초대 · 민감한 낱말이 든 제목.
 * 수락했거나 아직 답하지 않은 초대는 주최자가 누구든 남는다.
 */
export function skipsAtWork(event: GcalEvent): boolean {
  if (event.hidden === true || event.away === true || !hasOthers(event)) return true;
  if ((event.attendees ?? []).some((p) => p.self === true && p.responseStatus === "declined")) return true;
  return privateEventTitle(event.summary ?? "");
}

/** 시각 줄 — 같은 날이면 `2026-11-03 10:00–11:00 (+09:00)`, 종일이면 `2026-11-03 (종일)`. */
export function gcalWhen(start: GcalTime | undefined, end: GcalTime | undefined): string {
  if (start?.date !== undefined) {
    // 종일 일정의 end.date 는 다음 날(배타)이다 — 하루짜리면 끝을 적지 않는다.
    const last = end?.date === undefined ? start.date : shiftDate(end.date, -1);
    return last === start.date ? `${start.date} (종일)` : `${start.date} ~ ${last} (종일)`;
  }
  const s = splitDateTime(start?.dateTime);
  const e = splitDateTime(end?.dateTime);
  if (s === null) return "";
  if (e === null) return `${s.date} ${s.time}${s.zone}`;
  if (e.date === s.date) return `${s.date} ${s.time}–${e.time}${s.zone}`;
  return `${s.date} ${s.time} ~ ${e.date} ${e.time}${s.zone}`;
}

function splitDateTime(v: string | undefined): { date: string; time: string; zone: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(v ?? "");
  if (m === null) return null;
  const zone = m[3] === undefined ? "" : m[3] === "Z" ? " (UTC)" : ` (${m[3]})`;
  return { date: m[1] as string, time: m[2] as string, zone };
}

function shiftDate(ymd: string, days: number): string {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isNaN(t) ? ymd : new Date(t + days * DAY_MS).toISOString().slice(0, 10);
}

/** 설명은 Google 이 html 로 줄 때가 있다 — 태그가 보이면 OneNote · Paper 와 같은 변환기로 푼다. */
function descriptionMd(raw: string): string {
  const text = raw.trim();
  return /<[a-z][^>]*>/i.test(text) ? oneNoteHtmlToMd(text) : text;
}

/** 일정 → 노트 본문. 주최자는 `작성` 메타 줄(#856), 참석자는 위키링크 한 줄이다. */
export function gcalEventMd(event: GcalEvent): string {
  const lines: string[] = [];
  const when = gcalWhen(event.start, event.end);
  if (when !== "") lines.push(`일시: ${when}`);
  const where = (event.location ?? "").trim();
  if (where !== "") lines.push(`장소: ${where}`);
  const attendees = namesOf(notDeclined(event.attendees ?? []));
  if (attendees.length > 0) lines.push(`참석자: ${attendees.map((n) => `[[${n}]]`).join(" · ")}`);
  const desc = descriptionMd(event.description ?? "");
  if (desc !== "") lines.push("", desc);
  const organizer = namesOf(event.organizer === undefined ? [] : [event.organizer])[0] ?? null;
  return sourceIssueMd({ author: organizer, body: lines.join("\n") }, []);
}

// ---- 당김 ----

export interface GcalPulledEvent {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 일정은 본문을 다시 만들지 않는다. */
  md: string | null;
  /** 호출자의 참여 꼴 — 주최자 · 참석자면 강, 아니면 없음(이 소스는 댓글이 없다). */
  participation?: Participation;
}

export type GcalPull =
  | { unchanged: true; cursor: string | null; events: []; skippedBinaries: 0 }
  | {
      unchanged: false;
      /** 다음 무변 판정의 재료 — Google 이 주지 않으면 null(다음 당김도 전량 목록이다). */
      cursor: string | null;
      events: GcalPulledEvent[];
      /** 들이지 않은 일정 수(개인 블록 · 워크스페이스에서 뺀 일정) — 제목 · 내용은 나르지 않는다. */
      skippedBinaries: number;
      viewerKnown: true;
    };

export interface GcalKnown {
  cursor: string | null;
  events: Record<string, number>;
}

const MAX_PAGES = 200; // 250건 × 200쪽 = 5만 — 창 15개월에 닿을 수 없는 바닥(쪽 넘김 고장의 무한 루프 방지)

async function allPages(
  client: GcalIngestClient,
  calendarId: string,
  options: Omit<GcalListOptions, "pageToken">,
): Promise<{ items: GcalEvent[]; nextSyncToken: string | null }> {
  const items: GcalEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const got = await client.listEvents(calendarId, { ...options, ...(pageToken === undefined ? {} : { pageToken }) });
    items.push(...got.items);
    if (got.nextPageToken === undefined || got.nextPageToken === "") {
      return { items, nextSyncToken: got.nextSyncToken ?? null };
    }
    pageToken = got.nextPageToken;
  }
  throw new GcalError(["일정 목록의 쪽이 끝나지 않는다 — 응답이 어긋난다"]);
}

export async function pullGcalChanges(
  client: GcalIngestClient,
  calendarId: string,
  known: GcalKnown,
  nowMs: number,
  /** 워크스페이스로 가져오는가 — `skipsAtWork` 의 일정을 더 뺀다. */
  atWork = false,
): Promise<GcalPull> {
  if (calendarId !== OWN_CALENDAR) throw new GcalError(["본인의 기본 캘린더만 가져온다 — 다시 연결해 주세요"]);
  // 싼 무변 판정 — 바뀐 것이 0 이면 창 목록을 받지 않는다. 만료(410)면 전량으로 접는다(AC5).
  let deltaToken: string | null = null;
  if (known.cursor !== null) {
    try {
      const delta = await allPages(client, calendarId, { syncToken: known.cursor });
      if (delta.items.length === 0) return { unchanged: true, cursor: delta.nextSyncToken ?? known.cursor, events: [], skippedBinaries: 0 };
      deltaToken = delta.nextSyncToken;
    } catch (e) {
      if (!(e instanceof GcalApiError) || e.status !== 410) throw e;
    }
  }
  const listed = await allPages(client, calendarId, {
    timeMin: new Date(nowMs - GCAL_WINDOW_PAST_DAYS * DAY_MS).toISOString(),
    timeMax: new Date(nowMs + GCAL_WINDOW_FUTURE_DAYS * DAY_MS).toISOString(),
  });
  const events: GcalPulledEvent[] = [];
  let skipped = 0;
  for (const event of listed.items) {
    if (typeof event.id !== "string" || event.id === "") throw new GcalError(["일정 id 가 없다: 목록 응답이 어긋난다"]);
    if (event.status === "cancelled") continue; // 목록에서 빠진 것과 같다 — 지워진다(AC4)
    if (isPersonalBlock(event) || (atWork && skipsAtWork(event))) {
      skipped += 1;
      continue;
    }
    const mtime = Date.parse(event.updated ?? "");
    if (Number.isNaN(mtime)) throw new GcalError([`일정 수정 시각이 날짜가 아니다: ${event.id}`]);
    const changed = known.events[event.id] !== mtime;
    // 참여 꼴 — 주최자 · 참석자의 `self` 불리언으로 가른다(표시 이름으로 대조하지 않는다).
    const participation = participationOf(
      VIEWER_SELF,
      [selfIf(event.organizer?.self), ...notDeclined(event.attendees ?? []).map((a) => selfIf(a.self))],
      [],
    );
    events.push({
      id: event.id,
      title: gcalTitle(event),
      mtime,
      md: changed ? gcalEventMd(event) : null,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { unchanged: false, cursor: listed.nextSyncToken ?? deltaToken, events, skippedBinaries: skipped, viewerKnown: true };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function gcalKnownOf(state: CollectState, sourceId: string): GcalKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, events: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function gcalPulledReader(pull: GcalPull): SourceReader {
  if (pull.unchanged) {
    throw new GcalError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  const byPath = new Map(pull.events.map((e) => [gcalFilePath({ id: e.id, title: e.title }), e]));
  return {
    async list(): Promise<VaultFileStat[]> {
      return [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
    },
    async read(path: string): Promise<string> {
      const e = byPath.get(path);
      if (!e || e.md === null) {
        throw new GcalError([`본문이 실려 오지 않은 일정이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return e.md;
    },
  };
}
