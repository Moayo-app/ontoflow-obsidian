// API 소스 오케스트레이션 (ISSUE-364) — 「연결은 되는데 아무것도 들어오지 않는다」의 반대편:
// 연결된 API 소스(허브 금고의 수집 자격증명)를 플러그인 수집 사이클이 당겨 오는 공통 배선이다.
//
// 구조: 소스별 어댑터(onenote.ts·notion-ingest.ts·…)는 이미 셋을 다 가진다 — known(증분 선별
// 재료)·허브 pull 라우트·pulledReader(SourceReader 조립). 이 모듈은 그 아홉을 한 꼴로 묶고,
// 수집 상태(sources.json — #55 와 같은 자리)를 돌리는 루프 하나만 더한다. 전송(pull)은 주입이다 —
// 코어는 허브 클라이언트를 모른다 (플러그인 main 이 조립, 테스트는 가짜).
//
// 트리거 (이 티켓 ② 당시 「멤버 세션(플러그인)이 오케스트레이터 — 허브 타이머 비채택」 · ISSUE-937
// 교정): 플러그인 수집 사이클은 이제 동인 **하나**다. 허브가 같은 소스를 콘솔 버튼(#628)과 자동
// 가져오기 틱(ISSUE-516 — 하루 1회 · 개인·소속 워크스페이스 문맥 전부)으로도 당기고, 허브 쪽
// 산출은 사용자 PG 에 선다(허브 저장 자리 0 — 보관 0 무변). 워크스페이스 소스(관리자가 금고에 연결)는
// 어느 동인이든 workspaceId 문맥으로 같은 길을 당긴다 — 산출이 멤버 그래프에 서고 공유 표시·
// 투영이 합집합으로 나른다 (#53·#214).
// ⚠️ 트래커 소스는 예외다 (ISSUE-1173): 워크스페이스 문맥에서도 관리자의 금고가 아니라 멤버 본인의
// 금고로 당기고, 대상은 본인 금고의 닻과 워크스페이스 프리셋의 교집합이다 (workspace-sources.ts).
import { confluenceKnownOf, confluencePulledReader, jiraKnownOf, jiraPulledReader } from "./atlassian.js";
import { dropboxKnownOf, dropboxPulledReader } from "./dropbox.js";
import { evernoteKnownOf, evernotePulledReader } from "./evernote.js";
import { gcalKnownOf, gcalPulledReader } from "./gcal.js";
import { gdriveKnownOf, gdrivePulledReader, type GDrivePulledTable } from "./gdrive.js";
import { oneDriveKnownOf, oneDrivePulledReader } from "./onedrive.js";
import { githubKnownOf, githubPulledReader } from "./github.js";
import { gitlabKnownOf, gitlabPulledReader } from "./gitlab.js";
import { linearKnownOf, linearPulledReader } from "./linear.js";
import { asanaKnownOf, asanaPulledReader } from "./asana.js";
import { boardKnownOf, boardPulledReader } from "./board-sources.js";
import { notionKnownStatsOf, notionPulledReader } from "./notion-ingest.js";
import { oneNotePulledReader } from "./onenote.js";
import {
  collectSource,
  loadSourceStates,
  saveSourceStates,
  sourceKnownStats,
  type SourceReader,
} from "./sources.js";
import { emptyCollectState, type CollectState, type CollectedChange } from "./collect.js";
import { attachSourceMeta, isSourceMetaSource } from "./source-meta.js";
import type { FileIo } from "./store.js";

/** 허브 수집 라우트의 꼬리 이름 — 수집 상태의 소스 id 로도 그대로 쓴다 (경로 접두 `<kind>:/`). */
export const API_SOURCE_KINDS = [
  "onenote",
  "notion",
  "evernote",
  "gdrive",
  "onedrive",
  "dropbox",
  "gitlab",
  "github",
  "linear",
  "asana",
  "jira",
  "confluence",
  "gcal",
  // 업무 보드 셋 (#1385 · #1386 · #1387) — 커서가 없다: 목록 전체의 수정 시각을 견준다 (board-sources.ts).
  "trello",
  "dooray",
  "clickup",
  "mscal", // Outlook 캘린더 (ISSUE-2071) — 노트 꼴은 gcal 과 같고 커서가 없다.
  "teams", // ISSUE-1404 — 같은 수집기. 커서는 마지막으로 확인한 날이다(하루 한 번).
  "msmail", // ISSUE-2091 — 회사 메일(Outlook)
] as const;
export type ApiSourceKind = (typeof API_SOURCE_KINDS)[number];

export function isApiSourceKind(v: unknown): v is ApiSourceKind {
  return typeof v === "string" && (API_SOURCE_KINDS as readonly string[]).includes(v);
}

/**
 * 금고 목적지 → 당길 수 있는 소스 kind — 허브 `POST /v1/ingest/sources` 가 이 사상으로 답한다.
 * atlassian 자격 하나가 jira·confluence 둘을 당기는 것(#314 — 한 자격의 묶음)이 유일한 1:2 다.
 */
export const INGEST_DESTINATION_KINDS: Readonly<Record<string, readonly ApiSourceKind[]>> = {
  onenote: ["onenote"],
  "notion-ingest": ["notion"],
  evernote: ["evernote"],
  gdrive: ["gdrive"],
  onedrive: ["onedrive"],
  gcal: ["gcal"],
  mscal: ["mscal"],
  dropbox: ["dropbox"],
  gitlab: ["gitlab"],
  linear: ["linear"],
  asana: ["asana"],
  github: ["github"],
  atlassian: ["jira", "confluence"],
  trello: ["trello"],
  dooray: ["dooray"],
  clickup: ["clickup"],
  teams: ["teams"],
  msmail: ["msmail"],
};

/** 주입되는 전송 — 허브 `POST /v1/ingest/<kind>` 한 번: known 을 싣고 pull 결과(JSON)를 받는다.
 * anchor 는 복수 닻 kind(지금은 github — ISSUE-482)만 싣는다: 어느 저장소의 pull 인지다. */
export type IngestPull = (kind: ApiSourceKind, known: unknown, anchor?: string) => Promise<unknown>;

interface Adapter {
  known(state: CollectState, sourceId: string): unknown;
  reader(doc: unknown, state: CollectState, sourceId: string): SourceReader;
}

const BOARD_ADAPTER: Adapter = {
  known: (state, id) => boardKnownOf(state, id),
  reader: (doc, state, id) => boardPulledReader(doc as Parameters<typeof boardPulledReader>[0], state, id),
};

const CALENDAR_ADAPTER: Adapter = {
  known: (state, id) => gcalKnownOf(state, id),
  reader: (doc) => gcalPulledReader(doc as Parameters<typeof gcalPulledReader>[0]),
};

// 응답은 각 어댑터의 *Pull 꼴(JSON 왕복 안전)이다 — 여기서의 cast 는 그 계약의 표면화일 뿐,
// 꼴이 어긋난 응답은 reader 적재 단계가 명시 오류로 세운다 (조용한 0 수집 없음).
const ADAPTERS: Readonly<Record<ApiSourceKind, Adapter>> = {
  onenote: {
    known: (state, id) => sourceKnownStats(state, id),
    reader: (doc) => oneNotePulledReader(doc as Parameters<typeof oneNotePulledReader>[0]),
  },
  notion: {
    known: (state, id) => sourceKnownStats(state, id),
    reader: (doc, state, id) => notionPulledReader(doc as Parameters<typeof notionPulledReader>[0], state, id),
  },
  evernote: {
    known: (state, id) => evernoteKnownOf(state, id),
    reader: (doc) => evernotePulledReader(doc as Parameters<typeof evernotePulledReader>[0]),
  },
  gdrive: {
    known: (state, id) => gdriveKnownOf(state, id),
    reader: (doc) => gdrivePulledReader(doc as Parameters<typeof gdrivePulledReader>[0]),
  },
  gcal: CALENDAR_ADAPTER,
  mscal: CALENDAR_ADAPTER,
  onedrive: {
    known: (state, id) => oneDriveKnownOf(state, id),
    reader: (doc) => oneDrivePulledReader(doc as Parameters<typeof oneDrivePulledReader>[0]),
  },
  dropbox: {
    known: (state, id) => dropboxKnownOf(state, id),
    reader: (doc) => dropboxPulledReader(doc as Parameters<typeof dropboxPulledReader>[0]),
  },
  gitlab: {
    known: (state, id) => gitlabKnownOf(state, id),
    reader: (doc, state, id) => gitlabPulledReader(doc as Parameters<typeof gitlabPulledReader>[0], state, id),
  },
  linear: {
    known: (state, id) => linearKnownOf(state, id),
    reader: (doc, state, id) => linearPulledReader(doc as Parameters<typeof linearPulledReader>[0], state, id),
  },
  asana: {
    known: (state, id) => asanaKnownOf(state, id),
    reader: (doc, state, id) => asanaPulledReader(doc as Parameters<typeof asanaPulledReader>[0], state, id),
  },
  github: {
    known: (state, id) => githubKnownOf(state, id),
    reader: (doc, state, id) => githubPulledReader(doc as Parameters<typeof githubPulledReader>[0], state, id),
  },
  jira: {
    known: (state, id) => jiraKnownOf(state, id),
    reader: (doc, state, id) => jiraPulledReader(doc as Parameters<typeof jiraPulledReader>[0], state, id),
  },
  confluence: {
    known: (state, id) => confluenceKnownOf(state, id),
    reader: (doc, state, id) => confluencePulledReader(doc as Parameters<typeof confluencePulledReader>[0], state, id),
  },
  trello: BOARD_ADAPTER,
  dooray: BOARD_ADAPTER,
  clickup: BOARD_ADAPTER,
  teams: BOARD_ADAPTER,
  msmail: BOARD_ADAPTER,
};

/**
 * API 소스 한 종의 따라잡기 수집 — known 을 싣고 허브에서 당겨, 같은 reconcile(디프·위키링크
 * 폴백·메아리 차단)에 태운다. 수집 상태는 파일 소스와 같은 sources.json 에 kind 이름의 소스로
 * 산다 — 연결 사실(금고)이 분모이고(#74 AC4 승계) 플러그인 설정 목록에는 오르지 않는다.
 * 산출은 vault 수집과 같은 CollectedChange[] — 호출자가 같은 파이프라인에 태운다.
 *
 * ⭐ 건너뛴 수를 **함께** 낸다 (ISSUE-672 ⓑ): 전에는 어댑터가 세어 pull 응답에 싣고도 여기서
 *    버려져, 화면이 「무엇이 안 들어왔는지」를 말할 수 없었다. 이름·내용은 여전히 나르지
 *    않는다 — 건수뿐이다(저장하지 않음 지표 규율).
 */
export interface ApiSourceCollected {
  changes: CollectedChange[];
  /** 들이지 못한 파일 수 — 이미지·표(#679)·상한 초과·글자 0. 이름도 이유도 나르지 않는다. */
  skipped: number;
  /**
   * 접근권을 잃었다 (ISSUE-1228) — 원본이 「토큰은 살아 있는데 가져올 대상이 안 보인다」로 답해 당김이 빈
   * 전량으로 접은 묶음이다(GitLab 404 · Asana 403 · Dropbox 409 path/not_found). `changes` 의 삭제가 그
   * 결과다. 부르는 쪽이 「왜 지워졌는지」를 말할 재료이고, 표지뿐이다(대상 이름은 나르지 않는다).
   */
  accessLost?: true;
  /**
   * 바뀐 표 (ISSUE-1272) — `{ tables: true }` 로 부른 호출자에게만 실린다(지금은 Drive). 노트가 아니라 노드 +
   * 속성의 재료라 `changes` 에 들지 않는다(#679 경계) — 그래프에 앉히는 것은 호출자 몫이다.
   */
  tables?: GDrivePulledTable[];
  /**
   * 이번 목록에 있는 표 전부의 파일 id (ISSUE-1272 AC3) — 전체 목록을 걸은 주행에만 실린다(커서 지름길에는 없다).
   * 호출자가 사라진 파일의 기록(선택 · 미리보기)을 치우는 재료다.
   */
  tableIds?: string[];
  /**
   * 사람에게 한 줄씩 말할 것 (ISSUE-1270) — 어댑터가 싣는 것만(지금은 OneDrive 의 상한 넘은 Loop 파일).
   * 실패가 아니라 안내다: 주행은 끝까지 가고 부르는 쪽이 문제 줄에 덧붙인다.
   */
  notices?: string[];
}

/** 표를 받는 소스 (ISSUE-1272) — 표를 노드 + 속성으로 앉힐 수 있는 호출자(허브 가져오기)만 옵트인한다. */
const TABLE_KINDS: ReadonlySet<ApiSourceKind> = new Set(["gdrive"]);

/** 수집 선택 — 표를 받는 호출자만 쓴다 (ISSUE-1272). */
export interface ApiSourceCollectOptions {
  /** 표를 노드 재료로 받는다 — `TABLE_KINDS` 의 소스에만 걸린다. */
  tables?: boolean;
  /** 사람이 고른 표 선택 (AC3) — 파일 id → 시트 이름 → 선택. 꼴 검사는 어댑터가 한다(맞지 않으면 기본값). */
  tableChoices?: Record<string, Record<string, unknown>>;
  /** 선택이 바뀌어 이번에 다시 읽을 표의 파일 id (AC3) — 스탯이 같아도 읽는다. */
  tableRefresh?: string[];
  /** 첫 단계만 읽은 Notion 페이지를 다시 읽는다 (ISSUE-2002) — 그 추출을 무료로 세는 호출자(허브 가져오기)만 켠다. */
  notionReread?: boolean;
}

/**
 * 증분 커서를 수집 상태에 남기는 소스 (ISSUE-1142). 어댑터의 pull 은 처음부터 다음 커서를 돌려줬지만
 * 저장하는 곳이 없어 `known.cursor` 가 늘 null 이었고, 「바뀐 것 없음」 지름길이 한 번도 서지 않았다.
 * Evernote(`syncState` 는 참고값 — 목록 1호출이 바닥)와 Confluence(`resumeCursor` 는 429 중단 뒤의
 * 이어받기 자리)는 커서 지름길이 없어 여기 없다. OneNote·Notion·OneDrive 는 커서 꼴이 없다.
 */
const CURSOR_KINDS: ReadonlySet<ApiSourceKind> = new Set(["github", "gitlab", "jira", "linear", "asana", "gdrive", "dropbox", "gcal", "teams"]);
/**
 * 그중 커서가 **수정 시각**인 소스 — 원본에서 지워진 항목은 「이 시각 뒤에 바뀐 것」 질의에 잡히지 않는다.
 * 그래서 지름길이 연속으로 이만큼 서면 한 번은 커서 없이 전체 목록을 대조한다(목록 부재 = 삭제 · 같은 시각
 * 경계에서 놓친 수정도 이때 주워진다). Drive(changes)·Dropbox(continue)는 공급자 커서가 삭제도 세어 바닥이 없다.
 * Google Calendar(ISSUE-1281)는 공급자 커서(syncToken)지만 **창이 시간에 따라 움직인다** — 아무것도 안 바뀌어도
 * 창 밖으로 나간 일정 · 창 안으로 들어온 일정이 생긴다. 그래서 같은 바닥을 탄다.
 */
const TIMESTAMP_CURSOR_KINDS: ReadonlySet<ApiSourceKind> = new Set(["github", "gitlab", "jira", "linear", "asana", "gcal"]);
export const CURSOR_FULL_RECONCILE_EVERY = 8;

export async function collectApiSource(
  io: FileIo,
  vaultDir: string,
  kind: ApiSourceKind,
  pull: IngestPull,
  instance?: ApiSourceInstance,
  options: ApiSourceCollectOptions = {},
): Promise<ApiSourceCollected> {
  const adapter = ADAPTERS[kind];
  const sourceId = instance?.sourceId ?? kind;
  const states = await loadSourceStates(io, vaultDir);
  const state = states.sources[sourceId] ?? emptyCollectState();
  states.sources[sourceId] = state;
  // 전체 대조 바닥 (ISSUE-1142) — 수정 시각 커서 소스가 지름길로만 연속 N회 닫혔으면 이번은 커서 없이 묻는다.
  if (TIMESTAMP_CURSOR_KINDS.has(kind) && (state.cursorSkips ?? 0) >= CURSOR_FULL_RECONCILE_EVERY) delete state.cursor;
  // 새로 받은 원문이 있으면 커서 없이 전체를 대조한다 (ISSUE-2008) — 새로 받은 뒤 원본에서 지워진 글은 커서 질의에 잡히지 않는다.
  if (state.fresh !== undefined) delete state.cursor;
  // 어느 대상의 것인지 모르는 커서는 보내지 않는다 (ISSUE-1372) — 전체 목록을 한 번 걷는다.
  if (CURSOR_KINDS.has(kind) && state.cursorTarget === undefined) delete state.cursor;
  // 걷힌 적이 있는 연결 (ISSUE-1228) — known 에 표지를 얹는다: 당김이 같은 답을 오류가 아니라 빈 전량으로 접는다.
  // 표를 받는 호출자 (ISSUE-1272) — 표 스탯이 아직 없는 장부(이 기능 전의 상태)는 커서를 버리고 한 번 전체를
  // 걷는다: 커서 지름길이 「바뀐 것 없음」으로 닫으면 폴더에 이미 있던 표가 영영 들어오지 않는다.
  const takesTables = options.tables === true && TABLE_KINDS.has(kind);
  if (takesTables && state.tables === undefined) delete state.cursor;
  // 선택이 바뀐 표 (ISSUE-1272 AC3) — 그 파일의 스탯을 빼고 커서를 버린다: 파일이 그대로여도 이번 가져오기가 새 선택으로
  // 다시 읽는다(커서 지름길이 「바뀐 것 없음」으로 닫으면 사람이 고른 것이 다음 파일 수정까지 미뤄진다).
  const refresh = takesTables ? (options.tableRefresh ?? []) : [];
  const tableStatsKnown = { ...(state.tables ?? {}) };
  for (const id of refresh) delete tableStatsKnown[id];
  if (refresh.length > 0) delete state.cursor;
  const baseStats = kind === "notion" && options.notionReread === true ? notionKnownStatsOf(state, sourceId) : adapter.known(state, sourceId);
  const knownStats =
    takesTables && typeof baseStats === "object" && baseStats !== null
      ? { ...baseStats, tables: tableStatsKnown, ...(options.tableChoices === undefined ? {} : { tableChoices: options.tableChoices }) }
      : baseStats;
  const marks = {
    ...(state.accessLost === true ? { accessLost: true } : {}),
    ...(CURSOR_KINDS.has(kind) && state.cursor !== undefined ? { cursorTarget: state.cursorTarget } : {}),
  };
  const known = Object.keys(marks).length > 0 && typeof knownStats === "object" && knownStats !== null ? { ...knownStats, ...marks } : knownStats;
  const doc = await pull(kind, known, instance?.anchor);
  // 커서는 대상의 표지와 함께 온 것만 남긴다 (ISSUE-1372) — 표지를 싣지 않는 옛 허브에서는 커서 없이 매번 전체를 걷는다.
  const target = (doc as { cursorTarget?: unknown }).cursorTarget;
  const nextCursor = CURSOR_KINDS.has(kind) && typeof target === "string" ? (doc as { cursor?: unknown }).cursor : undefined;
  if (typeof target === "string") state.cursorTarget = target;
  else delete state.cursorTarget;
  // 사본의 표지 (ISSUE-2006) — 답이 온 당김만 여기 닿는다: 실패한 당김은 옛 표지를 남겨 새 연결이 옛 사본을 읽지 못한다.
  const copiesOf = (doc as { copiesOf?: unknown }).copiesOf;
  const checkedOn = (doc as { checkedOn?: unknown }).checkedOn;
  const remarked = state.copiesOf !== copiesOf || state.checkedOn !== checkedOn;
  if (typeof copiesOf === "string") state.copiesOf = copiesOf;
  else delete state.copiesOf;
  if (typeof checkedOn === "string") state.checkedOn = checkedOn;
  else delete state.checkedOn;
  delete state.fresh; // 이번 대조가 더 새것이다 (ISSUE-2008) — 「바뀐 것 없음」도 마지막 가져오기와 같다는 답이다
  // 무변 묶음 (증분의 싼 문 — ISSUE-482 에서 공통화): reader 는 무변을 명시 거부하므로(빈 목록
  // = 전체 삭제 오판 방지) 여기서 변경 0 으로 닫는다 — 파일 상태 무변, reconcile 비진입.
  // 커서는 여기서도 쓴다 (ISSUE-1142): Drive·Dropbox 는 무변 응답이 **새** 커서를 싣고 온다.
  // 전에는 이 throw 가 「수집 실패」 Notice 로 새던 잠복 소음이기도 했다.
  if (typeof doc === "object" && doc !== null && (doc as { unchanged?: unknown }).unchanged === true) {
    if (CURSOR_KINDS.has(kind)) {
      if (typeof nextCursor === "string") state.cursor = nextCursor;
      state.cursorSkips = (state.cursorSkips ?? 0) + 1;
    }
    if (CURSOR_KINDS.has(kind) || remarked) await saveSourceStates(io, vaultDir, states);
    return { changes: [], skipped: 0 };
  }
  // 건너뛴 수는 어댑터가 센 값이다 — 가진 어댑터만(Drive·Dropbox) 싣는다.
  const counted = (doc as { skippedBinaries?: unknown }).skippedBinaries;
  // 안내 줄 (ISSUE-1270) — 문자열 배열일 때만 나른다(허브 응답이 어긋나도 화면에 이상한 것을 싣지 않는다).
  const said = (doc as { notices?: unknown }).notices;
  const notices = Array.isArray(said) ? said.filter((n): n is string => typeof n === "string") : [];
  // 메타 줄 합성 소스 (ISSUE-856) — 대조 전 본문을 떠 둔다: 사라진 메타 링크의 원문은 옛 본문에만 있다.
  const metaSource = isSourceMetaSource(sourceId);
  const before = metaSource ? new Map(Object.entries(state.files).map(([p, f]) => [p, f.body])) : null;
  const collected = await collectSource(
    adapter.reader(doc, state, sourceId),
    { id: sourceId, kind: "md", root: instance?.root ?? `api:${kind}` },
    state,
  );
  const changes = before === null ? collected : attachSourceMeta(collected, before, state);
  // 전체 대조가 끝났다 — 다음 커서를 남기고 바닥 셈을 비운다 (ISSUE-1142 · Asana 는 #1128 부터 이 길이었다).
  // 커서가 오지 않았으면(항목 0 · 커서 꼴이 없는 소스) 옛 커서를 지운다: 낡은 커서로 지름길을 타지 않는다.
  if (typeof nextCursor === "string") state.cursor = nextCursor;
  else if (CURSOR_KINDS.has(kind)) delete state.cursor;
  delete state.cursorSkips;
  const replies = (doc as { replies?: unknown }).replies;
  if (typeof replies === "object" && replies !== null) state.replies = replies as Record<string, string>;
  else delete state.replies;
  // 접근권 상실의 기억 (ISSUE-1228) — 잃은 묶음이면 적고, 전체 대조가 평소대로 끝났으면(다시 보인다) 지운다.
  const lost = (doc as { accessLost?: unknown }).accessLost === true;
  if (lost) state.accessLost = true;
  else delete state.accessLost;
  // 표 스탯 (ISSUE-1272) — 이번 목록에 있는 표 전부. 다음 당김은 스탯이 같은 표를 받지도 읽지도 않는다.
  const tableStats = (doc as { tableStats?: unknown }).tableStats;
  const tables = (doc as { tables?: unknown }).tables;
  if (takesTables && typeof tableStats === "object" && tableStats !== null) state.tables = tableStats as Record<string, number>;
  await saveSourceStates(io, vaultDir, states);
  return {
    changes,
    skipped: typeof counted === "number" ? counted : 0,
    ...(lost ? { accessLost: true as const } : {}),
    ...(notices.length === 0 ? {} : { notices }),
    ...(takesTables && Array.isArray(tables) ? { tables: tables as GDrivePulledTable[] } : {}),
    ...(takesTables && typeof tableStats === "object" && tableStats !== null ? { tableIds: Object.keys(tableStats) } : {}),
  };
}

/**
 * 이번 주행이 접근권 상실로 지웠다 (ISSUE-1228) — 「왜 지워졌는지」 안내를 세울 때다. 표지만으로는 아니다:
 * 걷힌 뒤의 주행도 표지를 싣지만 지울 것이 없어 조용해야 한다(대상을 못 바꾸는 멤버에게 매번 뜨지 않는다).
 * 허브 당김과 플러그인이 같은 판정을 쓴다.
 */
export function removedByAccessLoss(r: Pick<ApiSourceCollected, "changes" | "accessLost">): boolean {
  return r.accessLost === true && r.changes.some((c) => c.kind === "deleted");
}

// ---- 복수 닻 (ISSUE-482) — 저장소 = 소스: known·커서·경로가 소스 id 층에서 공짜로 갈린다 ----

/**
 * 소스 걷어 내기 (ISSUE-1174) — 더는 당길 수 없게 된 소스의 수집 상태를 지우고, 그 소스가 남긴
 * 노트 전부를 삭제 변경으로 돌려준다(빈 목록과의 대조 = 전량 부재). 반영은 평소의 삭제와 같은
 * 길을 탄다 — 노트 철회가 그 노트 유래 엣지를 걷는다. 상태가 없는 id 는 무연산이다.
 */
export async function retireApiSources(
  io: FileIo,
  vaultDir: string,
  retired: (sourceId: string) => boolean,
): Promise<CollectedChange[]> {
  const states = await loadSourceStates(io, vaultDir);
  const ids = Object.keys(states.sources).filter(retired);
  if (ids.length === 0) return [];
  const changes: CollectedChange[] = [];
  for (const id of ids) {
    const state = states.sources[id] ?? emptyCollectState();
    const metaSource = isSourceMetaSource(id);
    const before = metaSource ? new Map(Object.entries(state.files).map(([p, f]) => [p, f.body])) : null;
    const gone = await collectSource(
      { list: async () => [], read: async () => null } as unknown as SourceReader,
      { id, kind: "md", root: `api:${id}` },
      state,
    );
    changes.push(...(before === null ? gone : attachSourceMeta(gone, before, state)));
    delete states.sources[id];
  }
  await saveSourceStates(io, vaultDir, states);
  return changes;
}

/** 복수 닻 kind 의 소스 한 벌 — sourceId 가 수집 상태의 키이자 vault 경로 접두의 뿌리다. */
export interface ApiSourceInstance {
  anchor: string;
  sourceId: string;
  root: string;
}

/** 승계 닻은 소스 id `"github"`(옛 경로·과금 장부 그대로), 나머지는 저장소별 id 다. */
export function githubSourceInstances(anchors: readonly string[], primary: string): ApiSourceInstance[] {
  return anchors.map((anchor) => {
    if (anchor === primary) return { anchor, sourceId: "github", root: "api:github" };
    const sourceId = `github--${githubAnchorSlug(anchor)}`;
    return { anchor, sourceId, root: `api:${sourceId}` };
  });
}

/** 저장소 이름 → 소스 id 조각 — 소문자 슬러그 + 해시4(대소문자·특수문자 접힘의 충돌 봉합).
 * `.` 시작 마디(isSourceCollectable 의 숨김 필터)와 `/` 가 슬러그에서 접히므로 경로 지뢰가 없다. */
export function githubAnchorSlug(anchor: string): string {
  const slug = anchor.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  let h = 5381;
  for (let i = 0; i < anchor.length; i++) h = ((h * 33) ^ anchor.charCodeAt(i)) >>> 0;
  return `${slug === "" ? "repo" : slug}-${h.toString(16).padStart(4, "0").slice(-4)}`;
}

/**
 * GitHub 전 저장소 수집 (ISSUE-482) — 저장소별 소스를 차례로 당기고 **오류를 격리**한다:
 * 한 저장소의 자격 상실(404·권한)이 나머지 수집을 세우지 않는다. 실패 저장소는 그 소스의
 * reconcile 자체가 돌지 않으므로 기존 항목이 삭제로 오판될 길이 없고(조용한 빈 수집 아님 —
 * problems 가 저장소명을 전부 나열한다), 성공분은 그대로 파이프라인에 탄다.
 */
export async function collectGitHubSources(
  io: FileIo,
  vaultDir: string,
  anchors: readonly string[],
  primary: string,
  pull: IngestPull,
): Promise<{
  changes: CollectedChange[];
  problems: string[];
  /** 실패한 저장소와 그 오류 — 화면이 제 언어로 말할 재료 (ISSUE-1793). `problems` 와 같은 순서다. */
  failures: { anchor: string; error: unknown }[];
  accessLost: string[];
  notices: string[];
}> {
  const failures: { anchor: string; error: unknown }[] = [];
  const notices: string[] = [];
  const changes: CollectedChange[] = [];
  const problems: string[] = [];
  // 접근권을 잃어 이번에 지운 저장소 (ISSUE-1175) — 안내는 부르는 쪽 몫이다. 지운 것이 있을 때만 싣는다:
  // 그 뒤의 주행은 지울 것이 없어 조용하다(#1228).
  const accessLost: string[] = [];
  for (const instance of githubSourceInstances(anchors, primary)) {
    try {
      const r = await collectApiSource(io, vaultDir, "github", pull, instance);
      changes.push(...r.changes);
      if (removedByAccessLoss(r)) accessLost.push(instance.anchor);
      for (const n of r.notices ?? []) notices.push(`${instance.anchor}: ${n}`); // ISSUE-1548 — 건너뛴 남의 글 수
    } catch (e) {
      problems.push(`${instance.anchor}: ${(e as Error).message}`);
      failures.push({ anchor: instance.anchor, error: e });
    }
  }
  return { changes, problems, failures, accessLost, notices };
}
