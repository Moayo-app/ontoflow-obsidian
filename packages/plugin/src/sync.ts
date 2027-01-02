// 수집 배선 (F1) — 옵시디언 vault 이벤트 → 코어 수집 → 허브 왕복 → 정본 반영 (AC1).
// 합성(#59) 트리거도 여기 산다 — 수집 완료 → 소스 단위 합성 갱신.
// 허브가 안 닿으면 추출 몫만 보류 큐에 쌓인다 — 철회·위키링크 폴백·타이핑 제안은 로컬 즉시다 (#12 AC5).
import { HubClientError, type Extractor, type HubClient } from "./hub-client.js";
import { reportCopy } from "./locale-text.js";
import { PLUGIN_STRINGS, type PluginLocale } from "./strings.js";
import type { ByoEndpoint } from "./settings.js";
import { loadRegistryFile, saveRegistryFile } from "./registry-io.js";
import { PERSONAL_MOVES, pendingMoves, queueMoves, settleMoves } from "./note-moves.js";
import {
  captureToInbox,
  saveResurfaceState,
  renderResurfaceReport,
  loadResurfaceState,
  isReportDue,
  isSourceNotePath,
  journalRewind,
  loadRewindJournal,
  rewindCollectState,
  settleRewind,
  findGaps,
  findContradictions,
  enqueueInferences,
  deltaSince,
  RESURFACE_NOTE_ID,
  OnboardingError,
  abortInitialIndex,
  applyPatch,
  collectDelete,
  collectRename,
  collectWrite,
  enqueueHold,
  enqueueMerges,
  enqueueTypings,
  loadCollectState,
  loadDictionary,
  loadHoldQueue,
  loadOnboarding,
  dumpCanonical,
  loadReviewQueue,
  loadSynthesisState,
  restoreCanonical,
  observeVerbs,
  resolveSourceMeta,
  openAiCompatEngine,
  processIncremental,
  processReindex,
  saveSynthesisState,
  synthesisInputFor,
  writeSynthesisNote,
  missingEdges,
  notesWithRelations,
  retractExtracted,
  wholeNoteChange,
  wikilinkAddsOf,
  collectProjectionEdits,
  parseProjection,
  projectionDataFor,
  rebuild,
  scratchStore,
  reconcile,
  recordAliases,
  recordIndexProgress,
  resolveHome,
  dropNoteShares,
  listShares,
  departNotes,
  departReview,
  departuresOf,
  markSourceLost,
  settleChanges,
  type NoteDeparture,
  vacatedPaths,
  saveCollectState,
  saveHoldQueue,
  saveOnboarding,
  saveReviewQueue,
  startInitialIndex,
  type CanonicalDump,
  type CollectedChange,
  type EdgeWrite,
  type ContextEdge,
  type Engine,
  type EngineFetchLike,
  type FileIo,
  type GraphStore,
  type HeldNote,
  type MergeProposal,
  type NoteMove,
  type PromotionCandidate,
  type PatchResult,
  type Registry,
  type ReindexNote,
  type VaultReader,
} from "./core.js";

export type VaultEvent =
  | { kind: "write"; path: string; content: string; stat: { mtime: number; size: number } }
  | { kind: "rename"; from: string; to: string; content: string; stat: { mtime: number; size: number } }
  | { kind: "delete"; path: string };

// 수집 제외 루트 — 지정 홈(#31)과 합성 자리(#59): 합성 자리 제외가 메아리 차단의 자리 축이고,
// 마커(#55 isMachineAuthored)가 내용 축이다 — 이중 방어.
async function excludedRoots(io: FileIo, vaultDir: string): Promise<string[]> {
  const home = await resolveHome(io, vaultDir);
  const synthesis = await loadSynthesisState(io, vaultDir);
  return [synthesis.dir, ...(home.rel !== null && home.rel !== "" ? [home.rel] : [])];
}

/** 수집 선택지 — rewind: PG 정본 모드에서 손댄 경로를 되감기 장부에 적는다 (ISSUE-939). */
export interface CollectOptions {
  rewind?: boolean;
}

// 이벤트 묶음을 순서대로 수집 상태에 통과시킨다 (#439 ②) — 상태 적재·저장이 묶음당 1회라
// 저장 폭풍(자동 저장)에서 collect.json 재직렬화가 이벤트 수만큼 돌지 않는다. 산출 없는
// 이벤트(무변·비대상)는 결과에서 빠진다.
// ⚠️ 호출 전 가드가 계약이다 (#439 ①): 처리가 설 수 없는 자리(store 준비 전)에서 부르면
// 상태가 「이미 본 것」으로 박혀 재시작 reconcile 로도 되줍지 못한다 — 그때는 부르지 말고
// 이벤트를 대기열에 둬라(상태 미기록이면 다음 따라잡기가 같은 변경을 다시 줍는다).
export async function collectEvents(
  io: FileIo,
  vaultDir: string,
  events: readonly VaultEvent[],
  opts: CollectOptions = {},
): Promise<CollectedChange[]> {
  if (events.length === 0) return [];
  const excluded = await excludedRoots(io, vaultDir);
  const state = await loadCollectState(io, vaultDir);
  const prior = opts.rewind === true ? { ...state.files } : null;
  const changes: CollectedChange[] = [];
  for (const event of events) {
    const change =
      event.kind === "write"
        ? collectWrite(state, event.path, event.content, event.stat, excluded)
        : event.kind === "rename"
          ? collectRename(state, event.from, event.to, event.content, event.stat, excluded)
          : collectDelete(state, event.path);
    if (change !== null) changes.push(change);
  }
  if (prior !== null) await journalRewind(io, vaultDir, prior, state, changes); // 장부가 상태보다 먼저 (ISSUE-939)
  await saveCollectState(io, vaultDir, state);
  return settleChanges(changes);
}

// 이벤트 하나 — 묶음의 특수형. 산출이 없으면(무변·비대상) null 이다.
export async function collectEvent(
  io: FileIo,
  vaultDir: string,
  event: VaultEvent,
): Promise<CollectedChange | null> {
  return (await collectEvents(io, vaultDir, [event]))[0] ?? null;
}

// ---- 이벤트 디바운스 (#439 ②) — 판정은 순수, 타이머 배선은 main 몫 ----

/** 조용 창 — 마지막 이벤트 뒤 이만큼 조용하면 묶음을 민다 (자동 저장 간격보다 길게). */
export const EVENT_QUIET_MS = 3_000;
/** 최대 대기 — 연속 저장(타이핑 중 자동 저장)이 조용 창을 영원히 미루지 못하게 하는 상한. */
export const EVENT_MAX_WAIT_MS = 30_000;

/** 다음 플러시까지의 지연 — 조용 창과 「첫 적체로부터의 상한」 중 먼저 오는 쪽이다. */
export function nextFlushDelay(firstQueuedAt: number, now: number): number {
  return Math.max(0, Math.min(EVENT_QUIET_MS, firstQueuedAt + EVENT_MAX_WAIT_MS - now));
}

/**
 * 묶음에서 승격 관찰(ObservedNote)을 뽑는다 — 경로별 마지막 원문만 남긴다: 같은 노트의
 * 중간 저장본은 승격 판정(블록 디프)에 의미가 없고, rename 은 원문을 새 경로로 옮기며,
 * delete 는 관찰을 걷는다(철회는 수집 산출 쪽 몫 — 기존 onEvent 의 「삭제는 관찰 0」 그대로).
 */
export function observedFromEvents(events: readonly VaultEvent[]): ObservedNote[] {
  const latest = new Map<string, string>();
  for (const event of events) {
    if (event.kind === "write") {
      latest.set(event.path, event.content);
    } else if (event.kind === "rename") {
      latest.delete(event.from);
      latest.set(event.to, event.content);
    } else {
      latest.delete(event.path);
    }
  }
  return [...latest.entries()].map(([path, content]) => ({ path, content }));
}

/** 따라잡기에서 다시 읽힌 노트의 현재 원문(투영 블록 포함) — 승격(ISSUE-451)의 입력. */
export interface ObservedNote {
  path: string;
  content: string;
}

export interface CatchUpResult {
  changes: CollectedChange[];
  observed: ObservedNote[];
}

// 따라잡기 — 플러그인이 꺼져 있던 동안의 변경을 스냅샷 대조로 줍는다 (코어 reconcile 의 영속 배선).
// 수집 산출(changes)과 별도로, stat 이 어긋나 다시 읽힌 파일의 **원문**을 observed 로 돌려준다
// (ISSUE-451): 수집 상태의 body 는 투영 제거본이라 블록 편집 판정에 쓸 수 없고, reconcile 은
// 원문을 버린다 — 블록만 고친 노트는 changes 0 으로 끝나 그 편집이 다음 재투영에 되덮인다.
// 선별은 reconcile 의 상태 갱신을 그대로 비춘다(제외 루트·기계 저작 문서·삭제는 상태에 남지
// 않아 자동 탈락) — 재독 비용은 stat 변경 파일 수에 비례, 무변 파일 재독 0 은 무변이다 (AC6).
export async function catchUp(
  io: FileIo,
  vaultDir: string,
  reader: VaultReader,
  opts: CollectOptions = {},
): Promise<CatchUpResult> {
  const excluded = await excludedRoots(io, vaultDir);
  const state = await loadCollectState(io, vaultDir);
  const prior = opts.rewind === true ? { ...state.files } : null;
  const before = new Map(Object.entries(state.files).map(([p, f]) => [p, `${f.mtime}:${f.size}`]));
  const changes = await reconcile(reader, state, excluded);
  const observed: ObservedNote[] = [];
  for (const [path, f] of Object.entries(state.files)) {
    if (before.get(path) === `${f.mtime}:${f.size}`) continue;
    observed.push({ path, content: await reader.read(path) });
  }
  // 저장은 재독 뒤에 — 재독이 중간에 던지면 상태도 안 선다: 다음 시작이 같은 변경을 다시 줍는다.
  if (prior !== null) await journalRewind(io, vaultDir, prior, state, changes); // 장부가 상태보다 먼저 (ISSUE-939)
  await saveCollectState(io, vaultDir, state);
  return { changes, observed };
}

// ---- PG 정본 (#63) — 「보관은 PG, 판정은 작업본」: 정본은 사용자 PG, 로컬 파일(graph.sqlite·
// registry.yml)은 세션 작업 사본이다 — 시작 시 PG 가 덮고(정본 승), 변경 뒤 flush 가 되민다 ----

export interface PgCanonicalHandle {
  store: GraphStore;
  registry: Registry;
  /** 낙관적 잠금 카운터 — flush 가 가드로 걸고 +1 로 돌아온다. */
  rev: number;
}

/** 시작 적재 — PG 덤프로 작업본을 세우고, 등록부 작업 사본(registry.yml)을 갱신한다. */
export async function loadPgCanonical(io: FileIo, vaultDir: string, hub: HubClient): Promise<PgCanonicalHandle> {
  const dump = await hub.canonicalLoad();
  const { store, registry } = await restoreCanonical(io, dump);
  const home = await resolveHome(io, vaultDir);
  store.path = `${home.dir}/graph.sqlite`; // 로컬 사본 자리 — 정본은 PG, 이 파일은 캐시다
  await saveRegistryFile(io, vaultDir, registry); // 등록부 작업 사본 — 정본은 덤프(PG) 쪽 (AC4)
  return { store, registry, rev: dump.rev };
}

/**
 * 변경 반영 — 작업본(그래프 + 등록부 사본)을 덤프로 떠서 PG 에 민다. rev 가드 불일치(409)는
 * 그대로 던진다 — 재적재·되감기는 flushPgCanonicalWithRewind 가 잇는다 (AC5: 반쪽 커밋 0, 임의 병합 0).
 */
export async function flushPgCanonical(
  io: FileIo,
  vaultDir: string,
  hub: HubClient,
  store: GraphStore,
  rev: number,
): Promise<number> {
  const moved = await pendingMoves(io, vaultDir, PERSONAL_MOVES); // 덤프보다 먼저 읽는다 — 그 뒤의 이름 변경은 다음 반영의 몫이다
  const registry = await loadRegistryFile(io, vaultDir);
  const { rev: next } = await hub.canonicalFlush(dumpCanonical(store, registry, rev), moved);
  await settleMoves(io, vaultDir, PERSONAL_MOVES, moved);
  return next;
}

// ---- 409 되감기 (ISSUE-939 — #936 D3b·D3c) — 허브가 먼저 쓰면(자동 당김·콘솔 평결) rev 가드
// 409 다. 전에는 알림뿐이었다: rev 가 고정돼 그 세션의 반영은 전부 409 였고, 재시작 때 PG 가
// 작업본을 덮었는데 수집 상태는 이미 전송 전에 저장돼 있어(#439 ①) 그 세션 추출분이 영구 유실이었다.
// 이제 409 → PG 재적재 → 반영 못 한 경로를 수집 상태에서 되감기 → 따라잡기가 다시 줍고 재처리 →
// 다시 반영이다. 재처리는 추출을 다시 부르지만 같은 달 같은 노트는 무소비다(#193 유지권).
// 「임의 병합 0」(#63 AC5)은 그대로다 — 작업본은 PG 의 것으로 갈아 끼우고 내 변경은 처음부터 다시 처리한다 ----

/** 409 회복 상한 — 회복마다 재적재·재처리가 돈다. 허브가 계속 앞서면 여기서 멈추고 장부를 남긴다(재시작이 되감는다). */
export const CONFLICT_RETRIES = 2;

export function isRevConflict(e: unknown): boolean {
  return e instanceof HubClientError && e.status === 409;
}

/** 수집 산출·관찰이 손댄 경로 — 반영이 서면 장부에서 걷을 몫이다. */
export function touchedPaths(changes: readonly CollectedChange[], observed: readonly ObservedNote[]): string[] {
  const out = new Set<string>();
  for (const c of changes) {
    out.add(c.note);
    if (c.renamedFrom !== undefined) out.add(c.renamedFrom);
  }
  for (const o of observed) out.add(o.path);
  return [...out];
}

export interface RewoundBatch {
  changes: CollectedChange[];
  observed: ObservedNote[];
  /**
   * 되감아 다시 주운 디프가 **그대로** 보류 큐에 있는 노트 — 그 추출은 보류 큐가 쥐고 있으니
   * 다시 보내지 않고 로컬 효과(위키링크·철회)만 다시 세운다. 영구 보류(#852)도 여기 든다 —
   * 결정론이라 다시 보내면 같은 보류를 또 낸다.
   */
  alreadyHeld: Set<string>;
  /** 이 창에서 노트가 떠난 경로 — 순변경이 「수정」이나 무변으로 보여도 공유 표시를 거둔다. */
  vacated: string[];
}

/** 보낼 몫 — 보류 큐가 이미 쥔 디프는 뺀다 (재전송 0 · ISSUE-939). */
export function withoutHeld(changes: readonly CollectedChange[], alreadyHeld: ReadonlySet<string>): CollectedChange[] {
  return alreadyHeld.size === 0 ? [...changes] : changes.filter((c) => !alreadyHeld.has(c.note));
}

/**
 * 되감기 + 따라잡기 — 장부의 경로를 손대기 전으로 돌리고 따라잡기가 다시 줍는다(다시 주운 경로는
 * 다시 장부에 선다). 재적재 직후(409 회복)와 PG 모드 시작(지난 세션이 반영 못 하고 끝난 몫)이 쓴다.
 */
export async function rewindAndCatchUp(io: FileIo, vaultDir: string, reader: VaultReader): Promise<RewoundBatch> {
  await rewindCollectState(io, vaultDir);
  const { changes, observed } = await catchUp(io, vaultDir, reader, { rewind: true });
  const queued = new Set(
    (await loadHoldQueue(io, vaultDir)).items.flatMap((c) => (c.diff === null ? [] : [`${c.note}\u0000${c.diff}`])),
  );
  const alreadyHeld = new Set(
    changes.filter((c) => c.diff !== null && queued.has(`${c.note}\u0000${c.diff}`)).map((c) => c.note),
  );
  return { changes, observed, alreadyHeld, vacated: (await loadRewindJournal(io, vaultDir)).vacated ?? [] };
}

export interface CanonicalFlushResult {
  /** 마지막 작업본과 rev — 409 회복이 돌았으면 재적재본이다(호출자가 갈아 낀다 — AC4: 고정 rev 0). */
  store: GraphStore;
  rev: number;
  /** 409 회복 횟수 — 0 이면 첫 반영이 섰다. */
  reloads: number;
  /** null = 반영이 섰다. 아니면 마지막 실패(회복 상한 초과 포함) — 장부가 남아 재시작이 되감는다. */
  error: unknown;
}

/**
 * PG 정본 반영 + 409 회복. `reprocess` 는 다시 주운 몫을 새 작업본에 처리하는 호출자 몫이다(main 의
 * processChanges — 추출·보류·고지 배선이 거기 산다). 반영이 서면 `settle`(이 반영이 실은 경로)과
 * 회복이 다시 주운 경로의 장부를 걷는다.
 */
export async function flushPgCanonicalWithRewind(
  io: FileIo,
  vaultDir: string,
  hub: HubClient,
  reader: VaultReader,
  store: GraphStore,
  rev: number,
  reprocess: (store: GraphStore, batch: RewoundBatch) => Promise<void>,
  settle: Iterable<string> = [],
): Promise<CanonicalFlushResult> {
  const toSettle = new Set(settle);
  let reloads = 0;
  for (;;) {
    try {
      const next = await flushPgCanonical(io, vaultDir, hub, store, rev);
      await settleRewind(io, vaultDir, toSettle);
      return { store, rev: next, reloads, error: null };
    } catch (e) {
      if (!isRevConflict(e) || reloads >= CONFLICT_RETRIES) return { store, rev, reloads, error: e };
    }
    reloads += 1;
    try {
      const handle = await loadPgCanonical(io, vaultDir, hub);
      store = handle.store;
      rev = handle.rev;
      const batch = await rewindAndCatchUp(io, vaultDir, reader);
      for (const p of [...touchedPaths(batch.changes, batch.observed), ...batch.vacated]) toSettle.add(p);
      await reprocess(store, batch);
    } catch (e) {
      return { store, rev, reloads, error: e };
    }
  }
}

// ---- 워크스페이스 투영 (ISSUE-365 · ISSUE-939 D3c) — 멤버 스키마는 작성자가 둘이다(내 투영 · 허브
// 당김). 투영은 기억한 멤버 스키마(base) 위에 내 몫만 갈아 끼우고(mergeProjectionDump), 409 면 base 를
// 다시 적재해 같은 합치기를 한다 — 전량 치환 재반영은 허브의 조직 소스 엣지를 지웠고 hub_pull_state 는
// 치환 밖이라 다시 들어오지 않았다 ----

/**
 * 투영 합치기 — 멤버 스키마(base) 위에 **내 몫만** 갈아 끼운다. 내 그래프(ours)에 있는 노트와
 * `owns` 가 참인 노트는 ours 가 정본이고(지운 노트는 지워진 채로), 그 밖의 노트 엣지·공유 표시는
 * base 것이 남는다. 노드는 이름으로 잇는다: 두 작업본은 같은 이름에 각자 다른 id(ulid)를 낸다.
 * 출처 없는 엣지(src_note null)는 ours 몫이다 — 옛 전량 치환과 같은 판정.
 * ⚠️ 자리가 플러그인인 이유 (층 경계 ISSUE-237 AC11) — 이 합치기는 개인 그래프를 멤버 스키마로
 * 나르는 투영(ISSUE-365)의 몸이다. 코어 pg-store 에 두-덤프 합치기 수출을 세우면 허브가 부를 수
 * 있는 개인→워크스페이스 길이 하나 는다 — 그 길은 멤버 자신의 클라이언트에만 둔다.
 */
export function mergeProjectionDump(
  base: CanonicalDump,
  ours: CanonicalDump,
  owns: (note: string) => boolean,
): CanonicalDump {
  const ourNotes = new Set(ours.edges.flatMap((e) => (e.src_note === null ? [] : [e.src_note])));
  const theirs = (note: string | null): note is string => note !== null && !ourNotes.has(note) && !owns(note);
  const keptEdges = base.edges.filter((e) => theirs(e.src_note));
  const ourIdByName = new Map(ours.nodes.map((n) => [n.name, n.id]));
  const ourIds = new Set(ours.nodes.map((n) => n.id));
  const needed = new Set<string>();
  for (const e of keptEdges) needed.add(e.s).add(e.o);
  for (const n of base.nodes) if (theirs(n.path)) needed.add(n.id); // 허브 몫 노트의 파일 노드
  const idMap = new Map<string, string>();
  const addedNodes: CanonicalDump["nodes"] = [];
  for (const n of base.nodes) {
    if (!needed.has(n.id)) continue;
    const ourId = ourIdByName.get(n.name);
    if (ourId !== undefined) {
      idMap.set(n.id, ourId); // 같은 이름 — 내 노드로 잇는다(속성·별칭은 내 것이 정본)
    } else if (!ourIds.has(n.id)) {
      idMap.set(n.id, n.id);
      addedNodes.push(n);
    }
  }
  const addedIds = new Set(addedNodes.map((n) => n.id));
  const edges = [
    ...ours.edges,
    ...keptEdges.flatMap((e) => {
      const s = idMap.get(e.s);
      const o = idMap.get(e.o);
      return s === undefined || o === undefined ? [] : [{ ...e, s, o }];
    }),
  ];
  const pair = (d: { a: string; b: string }) => `${d.a}\u0000${d.b}`;
  const ourPairs = new Set(ours.distinctions.map(pair));
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    ...ours,
    rev: base.rev, // 가드는 base 를 읽은 시점의 rev 다
    nodes: [...ours.nodes, ...addedNodes].sort(byId),
    aliases: [...ours.aliases, ...base.aliases.filter((a) => addedIds.has(a.node_id))],
    edges: edges.sort(byId),
    // 분리 판정은 「합치지 말라」는 사실이라 합집합이 안전하다
    distinctions: [...ours.distinctions, ...base.distinctions.filter((d) => !ourPairs.has(pair(d)))],
    shares: [
      ...(ours.shares ?? []),
      ...(base.shares ?? []).filter((sh) => (sh.kind === "note" ? theirs(sh.ref) : addedIds.has(sh.ref))),
    ],
  };
}

/**
 * 내 몫 판정 — vault 노트(소스 접두 없음)·내 파일 소스·이번 창에 내가 지운 소스 노트. 그 밖의 소스
 * 노트(조직 API 소스·수신함 캡처)는 내 그래프에 없으면 허브 몫이다(내 그래프에 있으면 합치기가
 * 내 판을 쓴다).
 */
export function workspaceOwnership(
  fileSourceIds: readonly string[],
  retracted: ReadonlySet<string>,
): (note: string) => boolean {
  const files = new Set(fileSourceIds);
  return (note) => !isSourceNotePath(note) || files.has(note.split(":/")[0] ?? "") || retracted.has(note);
}

/** 투영 한 판 — 돌려주는 덤프가 다음 투영의 base 다(반영된 rev 를 실었다). 실패는 그대로 던진다. */
export async function projectWorkspace(
  hub: HubClient,
  store: GraphStore,
  registry: Registry,
  base: CanonicalDump | null,
  owns: (note: string) => boolean,
  moved: readonly NoteMove[] = [],
): Promise<CanonicalDump> {
  let current = base ?? (await hub.workspaceLoad());
  for (let reloads = 0; ; reloads += 1) {
    const merged = mergeProjectionDump(current, dumpCanonical(store, registry, current.rev), owns);
    try {
      const { rev } = await hub.workspaceFlush(merged, moved);
      return { ...merged, rev };
    } catch (e) {
      if (!isRevConflict(e) || reloads >= CONFLICT_RETRIES) throw e;
      current = await hub.workspaceLoad(); // 409 — 다시 적재해 같은 합치기 (전량 치환 재반영 0)
    }
  }
}

// ---- 합성 트리거 (#59) — 수집 완료 → 소스 단위 합성 갱신 ----

/**
 * 소스 하나의 합성 한 판 (AC1) — `§23` 동의 전이면 시작 0 (AC5: 합성도 추출 처리의 연장,
 * 허브 게이트와 이중 방어). 그래프에서 소스 부분 그래프를 떠서 허브 판정을 받고, 기계
 * 자리에 쓴다 — 쓰기 목적지는 기계 자리의 소스별 고정 경로 하나뿐이다 (AC2).
 */
export async function runSynthesis(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  hub: HubClient,
  sourceId: string,
  now: string,
  locale: PluginLocale,
): Promise<{ path: string; title: string; md: string }> {
  const onboarding = await loadOnboarding(io, vaultDir);
  if (onboarding.consent === null) {
    throw new OnboardingError(["`§23` 별도 동의 전이다 — 합성도 추출 처리의 연장이다 (AC5)"], [{ code: "consentMissing" }]);
  }
  const input = synthesisInputFor(store, sourceId);
  const note = await hub.synthesize(input, locale);
  const state = await loadSynthesisState(io, vaultDir);
  const written = await writeSynthesisNote(io, vaultDir, state, sourceId, note, now);
  await saveSynthesisState(io, vaultDir, written.state);
  // 출고 표면 (ISSUE-372) — 호출자가 API 목적지(synthesizeTo)로 이어 보낼 수 있게 내용도 돌려준다.
  return { path: written.path, title: note.title, md: note.md };
}

// PG 수집함 비우기 (#81 · #439 ③) — 원격 MCP 캡처분이 vault 수집함(md)으로 내려와 다음 수집에
// 합류한다. 2단이다: 받기(peek — 서버는 지우지 않는다) → vault 파일 확정 → 삭제 확인(ack —
// 파일로 선 id 만). 중간 실패·응답 유실 시 캡처는 서버에 남아 다음 드레인이 다시 받는다 —
// 소실 0, 중복 허용(at-least-once: 같은 캡처가 vault 수집함에 두 번 설 수는 있다).
export async function drainPgInbox(
  io: FileIo,
  vaultDir: string,
  hub: HubClient,
  now: string,
): Promise<{ written: string[] }> {
  const { notes } = await hub.canonicalPeekInbox();
  const written: string[] = [];
  const landed: string[] = [];
  try {
    for (const note of notes) {
      const { path } = await captureToInbox(io, vaultDir, { title: note.title, md: note.md }, now);
      written.push(path);
      landed.push(note.id);
    }
  } finally {
    // 파일로 선 것만 확정한다 — 쓰기 루프가 중간에 던져도 선 몫의 삭제는 확정하고 던진다.
    if (landed.length > 0) await hub.canonicalAckInbox(landed);
  }
  return { written };
}

// ---- 재부상 한 판 (#80) — 수집 사이클 편승: 주기가 지났으면(또는 강제) 판정 → 리뷰 큐 적재 →
// 리포트 노트(기계 자리 — #59 의미론 그대로). 판정은 전부 코어 결정론 연산이라 허브 왕복 0 이다.
export interface ResurfaceOutcome {
  /** null = 할 말이 없어 리포트를 만들지 않았다 (AC4). */
  reportPath: string | null;
  queued: number;
}

/** 한국어가 아닌 화면에서 새로 만드는 주간 리포트의 파일 이름 — 소스 id 로는 쓸 수 없는 꼴(대문자 · 공백)이라 정리된 노트의 파일과 겹치지 않는다. */
export const REPORT_FILE_NAME_EN = "OntoFlow weekly report";

export async function runResurface(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  now: string,
  force: boolean,
  locale: PluginLocale,
): Promise<ResurfaceOutcome | null> {
  const state = await loadResurfaceState(io, vaultDir);
  if (!force && !isReportDue(state, now)) return null;

  const contradictions = findContradictions(store, registry);
  const gaps = findGaps(store);
  const { queue, added } = enqueueInferences(await loadReviewQueue(io, vaultDir), [...contradictions, ...gaps]);
  await saveReviewQueue(io, vaultDir, queue);

  // 리포트에는 판정 대기분만 싣는다 — 사용자가 「유지·확인」 한 발견을 매주 다시 들이밀면
  // 그게 곧 잡음이다 (판정 존중). 미해소 pending 은 다시 실린다 — 리마인드는 재부상의 일이다.
  const pending = new Set(queue.inferences.filter((i) => i.status === "pending").map((i) => i.fingerprint));
  const delta = deltaSince(store, state.lastUlid);
  const md = renderResurfaceReport({
    periodFrom: state.lastReportAt,
    periodTo: now,
    delta,
    contradictions: contradictions.filter((f) => pending.has(f.fingerprint)),
    gaps: gaps.filter((f) => pending.has(f.fingerprint)),
    newlyQueued: added,
  }, reportCopy(locale, registry));
  let reportPath: string | null = null;
  if (md !== null) {
    const synthesis = await loadSynthesisState(io, vaultDir);
    // 파일 이름은 새로 만들 때만 화면 언어를 탄다 (ISSUE-1793) — 이미 선 리포트는 기록된 경로에 이어 쓴다.
    const label = locale === "ko" ? RESURFACE_NOTE_ID : REPORT_FILE_NAME_EN;
    const note = { title: PLUGIN_STRINGS[locale].reportTitle, md };
    const written = await writeSynthesisNote(io, vaultDir, synthesis, RESURFACE_NOTE_ID, note, now, label);
    await saveSynthesisState(io, vaultDir, written.state);
    reportPath = written.path;
  }
  await saveResurfaceState(io, vaultDir, {
    ...state,
    lastReportAt: now,
    lastUlid: delta.maxUlid,
  });
  return { reportPath, queued: added };
}

const zeroPatch = (): PatchResult => ({ added: 0, updated: 0, skipped: 0, retracted: 0 });

export interface LocalEffects {
  patch: PatchResult;
  retractedNotes: string[];
  /** 노트가 지워지거나 이름이 바뀌어 공유 표시를 거둔 경로 — 호출자가 알린다. */
  unshared: string[];
  typingsQueued: number;
}

// ---- 투영 편집 승격 (#10 AC18·AC3 — ISSUE-430) ----
// 유일한 양방향 표면의 읽는 쪽 절반: 사용자가 frontmatter `ontoflow:` 블록을 고치면 그 디프가
// by:user 패치로 정본에 승격된다. 수집 산출과 **독립**으로 이벤트 원문에서 돌아야 한다 —
// 블록만 고친 저장은 본문(투영 제거본)이 무변이라 collectWrite 가 null 을 돌려주는데, 바로 그
// 저장이 손실 지점이었다(수집은 블록째 벗기고, 다음 재투영이 정본 값으로 되덮었다).
export async function promoteProjectionEdits(
  store: GraphStore,
  registry: Registry,
  notePath: string,
  content: string,
): Promise<PatchResult | null> {
  let observed: ReturnType<typeof parseProjection>;
  try {
    observed = parseProjection(content);
  } catch {
    return null; // 손상 블록 — 편집 판정 불가: 승격 없이 둔다(재투영이 블록을 되세운다)
  }
  if (observed === null) return null; // 블록 없음 = 아직 투영 전 — 편집이 아니다
  const edits = collectProjectionEdits(notePath, projectionDataFor(store, notePath), observed);
  if (edits.add.length === 0 && edits.retract.length === 0) return null;
  return applyPatch(store, registry, edits);
}

/**
 * 이미 남은 것의 정리 (ISSUE-1409) — vault 에 없는 노트의 공유 표시를 거두고, 그 노트의 관계는 출처 소실로 표시해
 * 공유에서만 뺀다(소스 노트는 vault 파일이 아니라 빼고 본다). 이 판 이전에는 노트를 지우거나 이름을 바꿔도 표시가
 * 남았고, 이름을 바꾼 노트의 관계는 옛 경로에 남았다. ⚠️ 이미 같은 경로에 새 노트가 선 것은 구별할 수 없어 남는다.
 * 아직 안 내려온 노트를 잘못 보았어도, 그 노트가 오면 수집이 같은 관계를 다시 말해 출처가 돌아온다.
 */
export async function clearMissingNotes(store: GraphStore, reader: VaultReader): Promise<{ unshared: string[]; lost: number }> {
  const present = new Set((await reader.list()).map((f) => f.path));
  if (present.size === 0) return { unshared: [], lost: 0 }; // 빈 목록은 vault 가 아직 안 선 것일 수 있다
  const gone = (note: string): boolean => !isSourceNotePath(note) && !present.has(note);
  const unshared = await dropNoteShares(
    store,
    listShares(store).flatMap((s) => (s.kind === "note" && gone(s.ref) ? [s.ref] : [])),
  );
  return { unshared, lost: await markSourceLost(store, gone) };
}

/** 보류 큐도 떠난 경로를 비운다 — 재시도의 추출 결과가 옛 경로에 쓰이지 않게. 지운 노트의 몫은 보내지 않는다. */
async function departQueues(io: FileIo, vaultDir: string, departures: readonly NoteDeparture[]): Promise<void> {
  const hold = await loadHoldQueue(io, vaultDir);
  if (hold.items.length > 0) {
    let items = hold.items;
    for (const { from, to } of departures) {
      items = items.flatMap((c) => (c.note !== from ? [c] : to === null ? [] : [{ ...c, note: to }]));
    }
    await saveHoldQueue(io, vaultDir, { ...hold, items });
  }
  await saveReviewQueue(io, vaultDir, departReview(await loadReviewQueue(io, vaultDir), departures));
}

// 허브 없이 끝나는 효과 — 철회·위키링크 폴백 엣지·타이핑 제안. 수집 직후 항상 돈다.
export async function applyLocal(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  collected: readonly CollectedChange[],
  vacated: readonly string[] = [],
  /** 이름 변경을 알릴 자리 (ISSUE-1683) — 개인 데이터베이스 · 워크스페이스. */
  tellMoves: readonly string[] = [],
): Promise<LocalEffects> {
  const unshared = await dropNoteShares(store, [...vacatedPaths(collected), ...vacated]);
  // 소스 메타 줄 해석 (ISSUE-856) — 확정 원문은 그 동사로 직발행(타이핑 제안 0), 미확정은 현행
  // 폴백 + 원문 관측. 허브 당김(pull.ts)과 같은 함수다 — 결정론 · 엔진 0 · 크레딧 0.
  const { changes, observations } = resolveSourceMeta(collected, registry);
  // 떠난 경로를 먼저 비우고 새 관계를 올린다 — 올릴 것은 전부 지금 서 있는 노트의 것이다(settleChanges).
  const departures = departuresOf(changes);
  await queueMoves(io, vaultDir, tellMoves, departures);
  await departNotes(store, departures);
  if (departures.length > 0) await departQueues(io, vaultDir, departures);
  const retractedNotes = departures.flatMap((d) => (d.to === null ? [d.from] : []));
  const add = changes.flatMap((c) => c.wikilinkAdds);
  // 이름 변경의 옛 링크는 departNotes 가 이미 걷었다 — 여기서 또 걷으면 옛 경로에 새로 선 노트의 링크가 지워진다.
  const retract = changes.flatMap((c) => (c.renamedFrom === undefined ? c.wikilinkRetracts : []));
  const patch =
    add.length + retract.length > 0 ? await applyPatch(store, registry, { add, retract }) : zeroPatch();
  const typings = changes.flatMap((c) => c.typingProposals);
  if (typings.length + observations.length > 0) {
    const queue = await loadReviewQueue(io, vaultDir);
    await saveReviewQueue(io, vaultDir, observeVerbs(enqueueTypings(queue, typings), observations));
  }
  return { patch, retractedNotes, unshared, typingsQueued: typings.length };
}

export interface HubDispatch {
  patch: PatchResult;
  held: HeldNote[];
  verbObservations: number;
  /** 정규화 산출 반영분 — 별칭 박제 수·S2 병합 제안 수 (#47). */
  aliasesRecorded: number;
  mergesQueued: number;
  /**
   * 거래 고지 (ISSUE-362 — #193 AC12 의 「API 응답」 채널): 서버가 200 에 실어 보낸
   * usage-80·usage-100 꼴. 호출자(플러그인 main)가 Notice 로 세운다 — 버리면 고지 의무 반쪽이다.
   */
  notices: string[];
}

// 허브 정규화 산출의 정본 반영 — 별칭은 박제, 임계 미만 제안은 S2 로. 별칭이 그새 다른
// 노드에 매였으면(사전 송신 뒤의 사용자 편집) 그 쌍만 버린다 — 사용자 편집 항상 승.
async function applyNormalization(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  aliases: readonly { node: string; alias: string }[],
  merges: readonly MergeProposal[],
): Promise<{ aliasesRecorded: number; mergesQueued: number }> {
  let recorded = 0;
  for (const pair of aliases) {
    try {
      await recordAliases(store, [pair]);
      recorded += 1;
    } catch {
      // 충돌 쌍만 건너뛴다 — 나머지 반영은 계속된다
    }
  }
  if (merges.length > 0) {
    const queue = await loadReviewQueue(io, vaultDir);
    await saveReviewQueue(io, vaultDir, enqueueMerges(queue, merges));
  }
  return { aliasesRecorded: recorded, mergesQueued: merges.length };
}

// 승격 후보 적재 (ISSUE-857) — 추출이 연관으로 접은 엣지에 기계가 댄 닫힌 동사 후보를 S2
// 타이핑 제안으로 세운다. 정본은 건드리지 않는다(자동 적용 0 — #80 AC2). 옛 허브 응답에는
// 필드가 없다 — 부재는 빈 목록이다.
async function queuePromotions(
  io: FileIo,
  vaultDir: string,
  promotions: readonly PromotionCandidate[] | undefined,
): Promise<void> {
  if (promotions === undefined || promotions.length === 0) return;
  const queue = await loadReviewQueue(io, vaultDir);
  await saveReviewQueue(io, vaultDir, enqueueTypings(queue, promotions));
}

// ---- BYO 추출 (#88) — 추출만 사용자 엔드포인트로: 코어 process*(정규화 포함)를 플러그인이
// 로컬 엔진으로 그대로 돌린다. 허브 왕복 0 이 구조다 — 본문·자격증명이 기기를 떠나지 않는다
// (AC1·AC4). 추출 외 허브 왕복(합성·PG 정본·수집함)은 각자 경로 그대로다 ----

export function byoExtractor(engine: Engine): Extractor {
  return {
    extractIncremental: (call) => processIncremental(engine, call),
    extractReindex: (call) => processReindex(engine, call),
  };
}

// BYO 가 서 있으면 로컬 추출기, 아니면 허브 — 미설정 기본값은 기존 경로 무변이다 (AC3).
export function extractorFor(
  byo: ByoEndpoint | null,
  hub: Extractor,
  fetchFn: EngineFetchLike,
): Extractor {
  if (byo === null) return hub;
  return byoExtractor(openAiCompatEngine({ baseUrl: byo.url, model: byo.model, apiKey: byo.apiKey }, fetchFn));
}

// 본문 디프 → 증분 추출(API1 — 허브 또는 BYO 로컬) → 정본 패치 + 동사 관측 접수. 추출기가 안
// 닿으면 그대로 던진다 — 호출자가 보류 큐로 잇는다. `§23` 동의 전이면 호출 자체가 없다 (AC2 의 이중 방어).
export async function sendToHub(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  hub: Extractor,
  changes: readonly CollectedChange[],
): Promise<HubDispatch> {
  const onboarding = await loadOnboarding(io, vaultDir);
  if (onboarding.consent === null) {
    throw new OnboardingError(["`§23` 별도 동의 전이다 — 추출 처리 0 (AC2)"], [{ code: "consentMissing" }]);
  }
  const diffs = changes
    .filter((c): c is CollectedChange & { diff: string } => c.diff !== null)
    .map((c) => ({ note: c.note, diff: c.diff }));
  if (diffs.length === 0) {
    return { patch: zeroPatch(), held: [], verbObservations: 0, aliasesRecorded: 0, mergesQueued: 0, notices: [] };
  }
  // 문맥 = 이 노트 출처의 기존 엣지 (projectionDataFor 의 모든 엣지는 (s ?? node) -[v]-> to 꼴이다).
  const context: ContextEdge[] = diffs.flatMap(({ note }) => {
    const data = projectionDataFor(store, note);
    return data.edges.map((e) => ({ s: e.s ?? data.node, v: e.v, o: e.to, note }));
  });
  // 별칭 사전 동봉 — 허브 정규화(#47)의 입력: 사전 히트는 판정 호출 0 이다.
  const res = await hub.extractIncremental({
    registry,
    changes: diffs,
    context,
    dictionary: loadDictionary(store),
  });
  const patch =
    res.add.length + res.retract.length > 0
      ? await applyPatch(store, registry, { add: res.add, retract: res.retract })
      : zeroPatch();
  if (res.proposals.length > 0) {
    const queue = await loadReviewQueue(io, vaultDir);
    await saveReviewQueue(io, vaultDir, observeVerbs(queue, res.proposals));
  }
  const normalized = await applyNormalization(io, vaultDir, store, res.aliases, res.merges);
  await queuePromotions(io, vaultDir, res.promotions);
  // 고지 운반 (ISSUE-362) — 응답 타입 밖의 동반 필드다(BYO 로컬 추출은 지갑이 없어 늘 빈 목록).
  const notices = (res as { notices?: unknown }).notices;
  return {
    patch,
    held: res.held,
    verbObservations: res.proposals.length,
    ...normalized,
    notices: Array.isArray(notices) ? notices.filter((n): n is string => typeof n === "string") : [],
  };
}

/** 한 번의 전송이 남긴 것 — 묶음으로 나눠 보낸 결과 (ISSUE-1514). */
export interface BatchedDispatch {
  /** 끝난 묶음들의 합. */
  dispatch: HubDispatch;
  /** 끝난 묶음에 실린 변경. */
  sent: CollectedChange[];
  /** 보내지 못한 변경 — 멈췄거나 한 묶음이 실패했다. 호출자가 보류 큐로 잇는다. */
  rest: CollectedChange[];
  /** 실패한 묶음의 오류. 멈춘 것은 오류가 아니다. */
  error: unknown;
  stopped: boolean;
}

/**
 * 증분 전송을 묶음으로 나눈다 (ISSUE-1514). 묶음마다 추출 → 정본 반영이 끝나고 `afterBatch` 가 불린다(저장 · 진행 표시).
 * 묶음 사이에서 `stop` 을 읽는다: 멈추면 끝난 묶음은 남고 나머지는 `rest` 로 돌아간다. 한 묶음이 실패하면 그 묶음부터가
 * `rest` 다 — 앞의 묶음은 이미 반영됐다.
 */
export async function sendToHubInBatches(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  hub: Extractor,
  changes: readonly CollectedChange[],
  opts: {
    batchNotes?: number;
    stop?: () => boolean;
    afterBatch?: (batch: readonly CollectedChange[], dispatch: HubDispatch, done: number, total: number) => Promise<void>;
  } = {},
): Promise<BatchedDispatch> {
  const size = Math.max(1, Math.floor(opts.batchNotes ?? INDEX_BATCH_NOTES));
  const total = changes.length;
  const sum: HubDispatch = { patch: zeroPatch(), held: [], verbObservations: 0, aliasesRecorded: 0, mergesQueued: 0, notices: [] };
  const sent: CollectedChange[] = [];
  for (let from = 0; from < total; from += size) {
    if (from > 0 && opts.stop?.() === true) return { dispatch: sum, sent, rest: changes.slice(from), error: null, stopped: true };
    const batch = changes.slice(from, from + size);
    let dispatch: HubDispatch;
    try {
      dispatch = await sendToHub(io, vaultDir, store, registry, hub, batch);
    } catch (error) {
      return { dispatch: sum, sent, rest: changes.slice(from), error, stopped: false };
    }
    sum.patch.added += dispatch.patch.added;
    sum.patch.updated += dispatch.patch.updated;
    sum.patch.skipped += dispatch.patch.skipped;
    sum.patch.retracted += dispatch.patch.retracted;
    sum.held.push(...dispatch.held);
    sum.verbObservations += dispatch.verbObservations;
    sum.aliasesRecorded += dispatch.aliasesRecorded;
    sum.mergesQueued += dispatch.mergesQueued;
    for (const n of dispatch.notices) if (!sum.notices.includes(n)) sum.notices.push(n);
    sent.push(...batch);
    await opts.afterBatch?.(batch, dispatch, Math.min(total, from + size), total);
  }
  return { dispatch: sum, sent, rest: [], error: null, stopped: false };
}

// ---- 오프라인 보류 (#12 AC5) — 추출 몫만 쌓는다: 로컬 효과는 applyLocal 이 이미 반영했다 ----

export async function holdForLater(
  io: FileIo,
  vaultDir: string,
  changes: readonly CollectedChange[],
): Promise<void> {
  let queue = await loadHoldQueue(io, vaultDir);
  for (const c of changes) queue = enqueueHold(queue, c);
  await saveHoldQueue(io, vaultDir, queue);
}

// 200 응답의 보류분 재큐 (ISSUE-850) — 수집 상태는 전송 전에 저장되므로(위 saveCollectState),
// 응답 held 를 버리면 그 디프는 전체 재색인 전까지 영영 재추출되지 않는다. 보낸 changes 에서
// 보류 노트만 역대조해 보류 큐로 되돌린다 — 큐는 디프 사슬이라(enqueueHold) 응답만으로 항목을
// 지어낼 수 없고, changes 에 없는 보류 노트는 수에서 빠진다.
export async function reholdFromDispatch(
  io: FileIo,
  vaultDir: string,
  changes: readonly CollectedChange[],
  held: readonly HeldNote[],
): Promise<number> {
  if (held.length === 0) return 0;
  const notes = new Set(held.map((h) => h.note));
  const toHold = changes.filter((c) => notes.has(c.note));
  if (toHold.length > 0) await holdForLater(io, vaultDir, toHold);
  return toHold.length;
}

/**
 * 보류분 재시도. 큐는 결과가 정본에 선 뒤에 `settleHeld` 가 걷는다 — 먼저 비우면 보내는 중에 앱이
 * 닫힌 몫이 사라진다. 지갑은 묶음 단위로 거절하므로(402) 앞쪽 절반씩 줄여 들어가는 만큼 보낸다:
 * 그러지 않으면 첫 색인 보류가 지갑보다 많은 무료 계정의 큐는 한 건도 나가지 못한다.
 */
export async function sendHeld(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  hub: Extractor,
  items: readonly CollectedChange[],
): Promise<{ sent: CollectedChange[]; dispatch: HubDispatch }> {
  for (let n = items.length; ; n = Math.floor(n / 2)) {
    const sent = items.slice(0, n);
    try {
      return { sent, dispatch: await sendToHub(io, vaultDir, store, registry, hub, sent) };
    } catch (e) {
      if (n <= 1 || !(e instanceof HubClientError && e.status === 402)) throw e;
    }
  }
}

/** 보낸 몫을 큐에서 걷는다. 다시 보류된 노트는 뒤로 남는다. 돌려주는 수는 다시 보류된 건수다. */
export async function settleHeld(
  io: FileIo,
  vaultDir: string,
  sent: readonly CollectedChange[],
  held: readonly HeldNote[],
): Promise<number> {
  const key = (c: CollectedChange) => `${c.note}\u0000${c.diff ?? ""}`;
  const done = new Set(sent.map(key)); // 자리가 아니라 내용으로 — 보내는 동안 큐가 자랄 수 있다
  const queue = await loadHoldQueue(io, vaultDir);
  await saveHoldQueue(io, vaultDir, { ...queue, items: queue.items.filter((c) => !done.has(key(c))) });
  return reholdFromDispatch(io, vaultDir, sent, held);
}

// ---- 최초 색인 (S1 의 끝) — vault 전량 → 재색인 API2 → 정본 원자 교체 (AC10 경로) ----

/** 정본 meta 의 표식 — vault 위키링크가 전량 관계로 섰다. 그래프와 같은 저장에 실려 PG 정본에도 따라간다. */
const VAULT_LINKS_META = "vault_links";

const markVaultLinks = (store: GraphStore): void => {
  store.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, '1')", [VAULT_LINKS_META]);
};

type CollectedFiles = Awaited<ReturnType<typeof loadCollectState>>["files"];

/**
 * 노트 전문의 위키링크 가운데 아직 없는 것을 관계로 세운다. 사람이 정한 관계는 지나간다(missingEdges).
 * 타이핑 카드가 있는 링크는 증분이 이미 다룬 것이라, 지금 없으면 사람이 지운 것이다 — 되살리지 않는다.
 * 카드는 새로 세우지 않는다: vault 의 링크 수만큼 검토함이 한꺼번에 찬다(#90 의 첫 색인 부하 그대로).
 */
async function addMissingLinks(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  files: CollectedFiles,
): Promise<number> {
  const key = (s: string, o: string, note: string | null) => [s, o, note].join("\u0000");
  const handled = new Set((await loadReviewQueue(io, vaultDir)).typings.map((t) => key(t.s, t.o, t.note)));
  const links = Object.entries(files)
    .flatMap(([note, f]) => wikilinkAddsOf(note, f.body))
    .filter((e) => !handled.has(key(e.s, e.o, e.src.note)));
  markVaultLinks(store); // 아래 저장 한 번에 관계와 표식이 함께 선다
  return (await applyPatch(store, registry, { add: missingEdges(store, links), retract: [] })).added;
}

/** 전 노트가 보류다 — 색인이 서지 않았다. 완료로 찍으면 무료 「최초 색인 1회」 대신 크레딧으로 다시 보내게 된다. */
export class IndexAllHeldError extends Error {
  constructor(readonly held: number) {
    super(`노트 ${held}건이 전부 보류됐다`);
    this.name = "IndexAllHeldError";
  }
}

/** 지난 세션이 첫 색인 도중에 끝났으면 시작 전으로 돌린다 — 표식이 남으면 「색인 시작」이 영영 안 열린다. */
export async function resetInterruptedIndex(io: FileIo, vaultDir: string): Promise<boolean> {
  const state = await loadOnboarding(io, vaultDir);
  if (state.indexing === null || state.completedAt !== null) return false;
  if ((await loadIndexRun(io, vaultDir)) !== null) return false; // 진행 기록이 있으면 지우지 않는다 — 이어서 한다 (ISSUE-1514)
  await saveOnboarding(io, vaultDir, abortInitialIndex(state));
  return true;
}

export interface InitialIndexResult {
  store: GraphStore;
  total: number;
  held: HeldNote[];
  /** 같은 결과를 다른 작업본에 세운다 — PG 반영이 409 로 재적재됐을 때의 다시 하기. */
  apply: (work: GraphStore) => Promise<void>;
}

export async function runInitialIndex(
  io: FileIo,
  vaultDir: string,
  reader: VaultReader,
  registry: Registry,
  hub: Extractor,
  now: string,
  /**
   * 지금 열린 정본 — 별칭 사전(#47)의 출처이자 교체본의 바탕이다: 사람이 정한 관계·별칭과 다른 소스의
   * 관계는 그대로 가고, 새로 추출한 노트의 자동 관계만 바뀐다. 추출이 길어 교체 시점에 다시 읽는다.
   */
  current: () => GraphStore | null = () => null,
  /** 묶음으로 나눠 보낸다 (ISSUE-1514) — 없으면 호출 하나의 옛 꼴이다(주행 단위 장부를 모르는 허브). */
  run: IndexRunOptions | null = null,
): Promise<InitialIndexResult> {
  if (run !== null) return runBatchedIndex(io, vaultDir, reader, registry, hub, now, current, run);
  // AC2 — 동의(와 선행 단계) 전이면 수집 적재조차 시작하지 않는다: 관문을 먼저 지난다.
  // (전이 자체는 노트 수가 확정된 뒤 실제 수로 다시 한다 — 여기서는 관문 판정만 빌린다.)
  startInitialIndex(await loadOnboarding(io, vaultDir), 0);

  // 수집 상태를 전량으로 세운다 — 이후 증분 수집의 기준점. 변경 목록 자체는 버린다:
  // 재색인이 어차피 전량을 본다. catchUp 이 아니라 reconcile 직행이다 — 전량 적재에서
  // 승격 관찰(ISSUE-451)의 원문 재독까지 하면 전 파일을 두 번 읽는다.
  {
    const excluded = await excludedRoots(io, vaultDir);
    const state = await loadCollectState(io, vaultDir);
    await reconcile(reader, state, excluded);
    await saveCollectState(io, vaultDir, state);
  }
  const seeded = await loadCollectState(io, vaultDir);
  const notes: ReindexNote[] = Object.entries(seeded.files).map(([note, f]) => ({ note, body: f.body }));

  let onboarding = startInitialIndex(await loadOnboarding(io, vaultDir), notes.length);
  await saveOnboarding(io, vaultDir, onboarding);

  try {
    const before = current();
    const res = await hub.extractReindex({
      registry,
      notes,
      ...(before === null ? {} : { dictionary: loadDictionary(before) }),
    });
    const heldNotes = new Set(res.held.map((h) => h.note));
    if (notes.length > 0 && notes.every((n) => heldNotes.has(n.note)) && res.held.some((h) => h.permanent !== true)) {
      throw new IndexAllHeldError(notes.length);
    }
    // 추출이 도는 동안의 편집은 증분이 이미 처리했다 — 지금의 수집 상태로 본다.
    const { files } = await loadCollectState(io, vaultDir);

    // 보류 큐가 교체보다 먼저다. 사이에 죽으면 정본은 옛것이고 완료 표식이 없어 색인을 다시 돌리며,
    // 그때 같은 노트의 항목을 갈아 끼워 겹치지 않는다. 거꾸로면 완료된 그래프에서 보류 노트만 사라진다.
    if (heldNotes.size > 0) {
      const queue = await loadHoldQueue(io, vaultDir);
      const requeued = Object.entries(files).flatMap(([note, f]) => (heldNotes.has(note) ? [wholeNoteChange(note, f.body)] : []));
      await saveHoldQueue(io, vaultDir, { ...queue, items: [...queue.items.filter((c) => !heldNotes.has(c.note)), ...requeued] });
    }

    const apply = async (work: GraphStore): Promise<void> => {
      // 보류 노트는 새 결과가 없고, 도는 동안 고친 노트는 증분의 결과가 더 새것이다 — 둘은 걷지 않는다.
      await retractExtracted(
        work,
        (note) => note in seeded.files && !heldNotes.has(note) && files[note]?.body === seeded.files[note]?.body,
      );
      const add = res.edges.filter((e) => e.src.note === null || e.src.note in files); // 도는 동안 지운 노트는 뺀다
      await applyPatch(work, registry, { add, retract: [] });
      // 별칭이 링크보다 먼저다 — 링크가 별칭 이름으로 노드를 만들면 그 별칭은 충돌로 버려진다.
      await applyNormalization(io, vaultDir, work, res.aliases, res.merges);
      await addMissingLinks(io, vaultDir, work, registry, files);
    };
    const store = await rebuild(io, vaultDir, res.versions, apply, current());
    if (res.proposals.length > 0) {
      const queue = await loadReviewQueue(io, vaultDir);
      await saveReviewQueue(io, vaultDir, observeVerbs(queue, res.proposals));
    }
    await queuePromotions(io, vaultDir, res.promotions); // 승격 후보 (ISSUE-857) — 최초 색인 길에도 선다
    // 진행률은 한 호출이라 한 번에 닿는다 — 호출 단위 세분화는 허브 조립(#43) 뒤 몫: 재색인
    // 분할은 「최초 색인 1회」 과금 표식·원자 교체 의미론과 함께 움직여야 해 여기서 하지 않는다.
    onboarding = recordIndexProgress(onboarding, notes.length, now);
    await saveOnboarding(io, vaultDir, onboarding);
    return { store, total: notes.length, held: res.held, apply };
  } catch (e) {
    // 실패 원복 (ISSUE-431) — 시작 표식이 남으면 「색인 시작」 버튼이 영구 비활성(막다른 길):
    // 시작 전으로 되돌리고 던진다 — 사유 Notice 와 재시도는 호출자(온보딩 모달) 몫이다.
    await saveOnboarding(io, vaultDir, abortInitialIndex(await loadOnboarding(io, vaultDir)));
    throw e;
  }
}

// ---- 묶음으로 나눈 첫 색인 (ISSUE-1514) — 묶음마다 결과를 곁에 적고, 끊기면 남은 노트부터 잇는다 ----
//
// 열린 정본은 주행이 끝날 때까지 그대로다(투영 · 로컬 MCP 가 반쯤 빈 그래프를 읽지 않는다). 묶음의 결과는
// 그래프 홈의 `index-run/` 에 묶음마다 한 파일로 쌓이고, 주행이 끝나면 한 번에 정본으로 바꿔 끼운 뒤 지운다.
// 진행 기록(`run.json`)은 판 · 전체 목록 · 끝난 노트를 든다. 본문은 적지 않는다: 끝난 노트는 본문의 지문만 남긴다.

/** 한 묶음의 노트 수 — 허브의 가져오기와 같은 기본값이다(ISSUE-1512). */
export const INDEX_BATCH_NOTES = 50;
const INDEX_RUN_DIR = "index-run";
const INDEX_RUN_SCHEMA = 1;

export interface IndexRunRecord {
  schema: typeof INDEX_RUN_SCHEMA;
  /** 이 주행을 연 기기 — 동기화된 vault 에서 다른 기기는 잇지 않는다. */
  device: string;
  startedAt: string;
  /** 판 — 등록부 버전과 추출 지시문 버전. 지시문 버전은 첫 묶음의 응답이 알려 준다. */
  registry: number;
  prompt: string | null;
  /** 주행의 전체 노트(정렬) — 분모이자 묶음의 순서다. */
  notes: string[];
  /** 끝난 노트 → 처리한 본문의 지문. 그 뒤 고친 노트는 지문이 달라 다시 처리한다. */
  done: Record<string, string>;
  /** 끝난 노트 → 그 노트를 마지막으로 처리한 묶음 번호. 고쳐서 다시 처리한 노트의 옛 묶음 결과는 쓰지 않는다. */
  at: Record<string, number>;
  /** 보류로 돌아온 노트 — 주행 끝에 재시도 큐로 간다. */
  held: HeldNote[];
  /** 곁에 쌓인 묶음 파일의 수. */
  batches: number;
}

interface IndexRunBatch {
  edges: EdgeWrite[];
  aliases: { node: string; alias: string }[];
  merges: MergeProposal[];
  proposals: Parameters<typeof observeVerbs>[1];
  promotions: PromotionCandidate[];
}

export interface IndexRunOptions {
  /** 이 기기의 표지. */
  device: string;
  /** 한 묶음의 노트 수. */
  batchNotes?: number;
  /** 묶음 사이에서 읽는다 — true 면 거기서 멈춘다(끝난 묶음은 남는다). */
  stop?: () => boolean;
  /** 묶음이 끝날 때마다 — 끝난 수와 전체 수. */
  onProgress?: (done: number, total: number) => void;
}

/** 사용자가 멈췄다 — 진행 기록은 남아 있고 다음에 이어진다. */
export class IndexRunStopped extends Error {
  constructor(
    readonly done: number,
    readonly total: number,
  ) {
    super(`색인을 멈췄다 (${String(done)}/${String(total)})`);
    this.name = "IndexRunStopped";
  }
}

/** 다른 기기가 연 주행이 있다 — 이 기기는 잇지 않는다. */
export class IndexRunElsewhere extends Error {
  constructor() {
    super("다른 기기에서 진행 중인 색인이 있다");
    this.name = "IndexRunElsewhere";
  }
}

/** 본문의 지문 — 암호 용도가 아니다: 「그 뒤 고쳤는가」만 가른다. 길이를 함께 실어 충돌을 줄인다. */
export function bodyMark(body: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b + c, 0x85ebca6b) >>> 0;
  }
  return `${String(body.length)}.${a.toString(36)}.${b.toString(36)}`;
}

async function indexRunDir(io: FileIo, vaultDir: string): Promise<string> {
  return `${(await resolveHome(io, vaultDir)).dir}/${INDEX_RUN_DIR}`;
}

export async function loadIndexRun(io: FileIo, vaultDir: string): Promise<IndexRunRecord | null> {
  const text = await io.readText(`${await indexRunDir(io, vaultDir)}/run.json`);
  if (text === null) return null;
  try {
    const doc = JSON.parse(text) as Partial<IndexRunRecord>;
    if (doc.schema !== INDEX_RUN_SCHEMA || typeof doc.device !== "string" || !Array.isArray(doc.notes)) return null;
    return {
      schema: INDEX_RUN_SCHEMA,
      device: doc.device,
      startedAt: typeof doc.startedAt === "string" ? doc.startedAt : "",
      registry: typeof doc.registry === "number" ? doc.registry : -1,
      prompt: typeof doc.prompt === "string" ? doc.prompt : null,
      notes: doc.notes.filter((n): n is string => typeof n === "string"),
      done: typeof doc.done === "object" && doc.done !== null ? doc.done : {},
      at: typeof doc.at === "object" && doc.at !== null ? doc.at : {},
      held: Array.isArray(doc.held) ? doc.held : [],
      batches: typeof doc.batches === "number" && doc.batches >= 0 ? Math.floor(doc.batches) : 0,
    };
  } catch {
    return null; // 깨진 기록은 없는 것이다 — 새 주행이 열린다
  }
}

async function saveIndexRun(io: FileIo, vaultDir: string, record: IndexRunRecord): Promise<void> {
  const dir = await indexRunDir(io, vaultDir);
  await io.mkdir(dir);
  // 쓰다 죽어도 옛 기록이 온전하다 — 곁에 쓰고 바꿔 끼운다.
  await io.writeText(`${dir}/run.json.tmp`, JSON.stringify(record));
  await io.rename(`${dir}/run.json.tmp`, `${dir}/run.json`);
}

/** 진행 기록과 곁의 묶음 파일을 지운다. 기록이 아는 수보다 하나 더 지운다 — 기록 직전에 죽은 묶음 파일까지. */
export async function clearIndexRun(io: FileIo, vaultDir: string): Promise<void> {
  const dir = await indexRunDir(io, vaultDir);
  const record = await loadIndexRun(io, vaultDir);
  const upTo = (record?.batches ?? 0) + 1;
  for (let k = 1; k <= upTo; k++) await io.remove(`${dir}/b${String(k)}.json`);
  await io.remove(`${dir}/run.json.tmp`);
  await io.remove(`${dir}/run.json`);
  // 빈 폴더는 둔다 — 옵시디언의 파일 지우기는 폴더를 받지 않는다.
}

async function loadRunBatch(io: FileIo, dir: string, k: number): Promise<IndexRunBatch | null> {
  const text = await io.readText(`${dir}/b${String(k)}.json`);
  if (text === null) return null;
  try {
    return JSON.parse(text) as IndexRunBatch;
  } catch {
    return null;
  }
}

/** 남은 노트 — 목록의 순서 그대로: 지금 vault 에 있고, 아직 안 했거나 그 뒤 고친 것. */
export function indexRunRemaining(record: IndexRunRecord, files: Record<string, { body: string }>): string[] {
  return record.notes.filter((note) => {
    const file = files[note];
    return file !== undefined && record.done[note] !== bodyMark(file.body);
  });
}

async function runBatchedIndex(
  io: FileIo,
  vaultDir: string,
  reader: VaultReader,
  registry: Registry,
  hub: Extractor,
  now: string,
  current: () => GraphStore | null,
  run: IndexRunOptions,
): Promise<InitialIndexResult> {
  startInitialIndex(await loadOnboarding(io, vaultDir), 0); // 관문 — 동의 전이면 아무것도 읽지 않는다
  const dir = await indexRunDir(io, vaultDir);
  const size = Math.max(1, Math.floor(run.batchNotes ?? INDEX_BATCH_NOTES));

  let record = await loadIndexRun(io, vaultDir);
  if (record !== null && record.device !== run.device) throw new IndexRunElsewhere();
  if (record !== null && record.registry !== registry.version) {
    // 판이 바뀌었다 — 옛 판의 결과에 새 판의 결과를 잇지 않는다.
    await clearIndexRun(io, vaultDir);
    record = null;
  }
  if (record === null) {
    // 새 주행 — 수집 상태를 전량으로 세운다(이후 증분의 기준점). 목록은 경로 순이다.
    const excluded = await excludedRoots(io, vaultDir);
    const state = await loadCollectState(io, vaultDir);
    await reconcile(reader, state, excluded);
    await saveCollectState(io, vaultDir, state);
    record = {
      schema: INDEX_RUN_SCHEMA,
      device: run.device,
      startedAt: now,
      registry: registry.version,
      prompt: null,
      notes: Object.keys(state.files).sort(),
      done: {},
      at: {},
      held: [],
      batches: 0,
    };
    await saveIndexRun(io, vaultDir, record);
  }
  let rec: IndexRunRecord = record;
  const total = rec.notes.length;
  // 진행 표시는 끝나기 전에는 전체에 닿지 않는다 — 닿으면 완료로 찍힌다.
  const progress = async (at: IndexRunRecord): Promise<void> => {
    const done = Math.min(Object.keys(at.done).length, Math.max(0, total - 1));
    await saveOnboarding(io, vaultDir, recordIndexProgress(startInitialIndex(await loadOnboarding(io, vaultDir), total), done, now));
    run.onProgress?.(Object.keys(at.done).length, total);
  };
  await progress(rec);

  try {
    // 다음 묶음의 별칭 사전 — 열린 정본의 사본에 앞 묶음들의 결과를 얹은 것. 열린 정본은 건드리지 않는다.
    const work = await scratchStore(io, current());
    const layer = async (batch: IndexRunBatch): Promise<void> => {
      if (batch.edges.length > 0) await applyPatch(work, registry, { add: batch.edges, retract: [] });
      for (const pair of batch.aliases) {
        try {
          await recordAliases(work, [pair]);
        } catch {
          // 충돌 쌍은 건너뛴다 — 끝의 반영도 같은 쌍을 버린다
        }
      }
    };
    for (let k = 1; k <= rec.batches; k++) {
      const stored = await loadRunBatch(io, dir, k);
      if (stored !== null) await layer(stored);
    }

    for (;;) {
      const { files } = await loadCollectState(io, vaultDir);
      const remaining = indexRunRemaining(rec, files);
      if (remaining.length === 0) break;
      if (run.stop?.() === true) throw new IndexRunStopped(Object.keys(rec.done).length, total);
      const notes: ReindexNote[] = remaining.slice(0, size).map((note) => ({ note, body: (files[note] as { body: string }).body }));
      const res = await hub.extractReindex({
        registry,
        notes,
        dictionary: loadDictionary(work),
        // 주행의 분모는 첫 묶음에만 싣는다 — 허브가 한 번만 읽는다(ISSUE-1511).
        ...(rec.batches === 0 ? { runNotes: rec.notes } : {}),
      });
      if (rec.prompt !== null && res.versions.prompt !== rec.prompt) {
        // 끊긴 사이에 지시문 판이 바뀌었다 — 처음부터 다시 한다. 방금 받은 묶음도 새 주행이 다시 받는다.
        await clearIndexRun(io, vaultDir);
        return await runBatchedIndex(io, vaultDir, reader, registry, hub, now, current, run);
      }
      const batch: IndexRunBatch = {
        edges: res.edges,
        aliases: res.aliases,
        merges: res.merges,
        proposals: res.proposals,
        promotions: res.promotions ?? [],
      };
      const k = rec.batches + 1;
      await io.mkdir(dir);
      await io.writeText(`${dir}/b${String(k)}.json`, JSON.stringify(batch));
      const sent = new Set(notes.map((n) => n.note));
      const done = { ...rec.done };
      const at = { ...rec.at };
      for (const n of notes) {
        done[n.note] = bodyMark(n.body);
        at[n.note] = k;
      }
      rec = {
        ...rec,
        prompt: res.versions.prompt,
        done,
        at,
        held: [...rec.held.filter((h) => !sent.has(h.note)), ...res.held],
        batches: k,
      };
      await saveIndexRun(io, vaultDir, rec); // 묶음 파일이 먼저, 기록이 나중 — 사이에 죽으면 그 묶음을 다시 한다
      await layer(batch);
      await progress(rec);
    }

    // ---- 끝 — 한 번에 바꿔 끼운다 ----
    const ended = rec;
    const heldNotes = new Set(ended.held.map((h) => h.note));
    if (total > 0 && ended.notes.every((n) => heldNotes.has(n)) && ended.held.some((h) => h.permanent !== true)) {
      await clearIndexRun(io, vaultDir);
      throw new IndexAllHeldError(total);
    }
    const batches: IndexRunBatch[] = [];
    const edges: EdgeWrite[] = [];
    for (let k = 1; k <= ended.batches; k++) {
      const stored = await loadRunBatch(io, dir, k);
      if (stored === null) continue;
      batches.push(stored);
      // 노트의 관계는 그 노트를 마지막으로 처리한 묶음의 것만 쓴다 — 고치기 전 본문의 결과가 섞이지 않는다.
      for (const e of stored.edges) if (e.src.note === null || ended.at[e.src.note] === k) edges.push(e);
    }
    const { files } = await loadCollectState(io, vaultDir);
    // 이 주행의 결과가 지금 본문의 것인 노트 — 그 뒤 고친 노트는 증분의 결과가 더 새것이라 건드리지 않는다.
    const fresh = (note: string): boolean => files[note] !== undefined && ended.done[note] === bodyMark((files[note] as { body: string }).body);

    // 보류 큐가 교체보다 먼저다(사이에 죽으면 정본은 옛것이고 주행이 남아 다시 끝낸다).
    if (heldNotes.size > 0) {
      const queue = await loadHoldQueue(io, vaultDir);
      const requeued = Object.entries(files).flatMap(([note, f]) => (heldNotes.has(note) ? [wholeNoteChange(note, f.body)] : []));
      await saveHoldQueue(io, vaultDir, { ...queue, items: [...queue.items.filter((c) => !heldNotes.has(c.note)), ...requeued] });
    }
    const aliases = batches.flatMap((b) => b.aliases);
    const merges = batches.flatMap((b) => b.merges);
    const apply = async (target: GraphStore): Promise<void> => {
      await retractExtracted(target, (note) => fresh(note) && !heldNotes.has(note));
      const add = edges.filter((e) => e.src.note === null || fresh(e.src.note));
      await applyPatch(target, registry, { add, retract: [] });
      await applyNormalization(io, vaultDir, target, aliases, merges);
      await addMissingLinks(io, vaultDir, target, registry, files);
    };
    const store = await rebuild(io, vaultDir, { registry: ended.registry, prompt: ended.prompt ?? "" }, apply, current());
    const proposals = batches.flatMap((b) => b.proposals);
    if (proposals.length > 0) {
      const queue = await loadReviewQueue(io, vaultDir);
      await saveReviewQueue(io, vaultDir, observeVerbs(queue, proposals));
    }
    await queuePromotions(io, vaultDir, batches.flatMap((b) => b.promotions));
    await saveOnboarding(io, vaultDir, recordIndexProgress(startInitialIndex(await loadOnboarding(io, vaultDir), total), total, now));
    await clearIndexRun(io, vaultDir); // 곁의 파일과 진행 기록을 남기지 않는다
    run.onProgress?.(total, total);
    return { store, total, held: ended.held, apply };
  } catch (e) {
    // 「색인 시작」이 다시 열리게 표식을 걷는다. 진행 기록은 남는다 — 다음이 이어서 한다.
    await saveOnboarding(io, vaultDir, abortInitialIndex(await loadOnboarding(io, vaultDir)));
    throw e;
  }
}

/**
 * 지난 세션이 남긴 첫 색인을 본다 (ISSUE-1514). 진행 기록이 이 기기의 것이고 판이 같으면 그대로 둔다(잇는다).
 * 판이 바뀌었으면 기록을 지운다. 기록 없이 표식만 남았으면(나누지 않은 옛 꼴) 시작 전으로 돌린다.
 */
export async function inspectInterruptedIndex(
  io: FileIo,
  vaultDir: string,
  registryVersion: number,
  device: string,
): Promise<{ state: "none" | "reset" | "resumable" | "elsewhere"; done: number; total: number }> {
  const record = await loadIndexRun(io, vaultDir);
  const onboarding = await loadOnboarding(io, vaultDir);
  const dangling = onboarding.indexing !== null && onboarding.completedAt === null;
  if (record === null) {
    if (dangling) await saveOnboarding(io, vaultDir, abortInitialIndex(onboarding));
    return { state: dangling ? "reset" : "none", done: 0, total: 0 };
  }
  const counts = { done: Object.keys(record.done).length, total: record.notes.length };
  if (record.device !== device) return { state: "elsewhere", ...counts };
  if (dangling) await saveOnboarding(io, vaultDir, abortInitialIndex(onboarding)); // 단추는 다시 열린다 — 기록이 이어 준다
  if (record.registry !== registryVersion) {
    await clearIndexRun(io, vaultDir);
    return { state: "reset", done: 0, total: 0 };
  }
  return { state: "resumable", ...counts };
}

// ---- 이미 첫 색인을 마친 사용자 (ISSUE-1411) — 링크는 자동으로 채우고(엔진 0 · 크레딧 0), 노트는 사용자가 부를 때만 다시 보낸다 ----

/**
 * 추출한 관계가 없는 노트 — 옛 첫 색인이 흘린 보류 노트가 여기 든다. 보류 기록이 남아 있지 않아 원래
 * 관계가 없는 노트와 가를 수 없고, 다시 보내면 크레딧이 든다: 그래서 자동으로 보내지 않는다.
 */
async function bareNotes(io: FileIo, vaultDir: string, store: GraphStore): Promise<CollectedChange[]> {
  const { files } = await loadCollectState(io, vaultDir);
  const skip = notesWithRelations(store);
  for (const c of (await loadHoldQueue(io, vaultDir)).items) skip.add(c.note);
  return Object.entries(files).flatMap(([note, f]) =>
    skip.has(note) || f.body.trim() === "" ? [] : [wholeNoteChange(note, f.body)],
  );
}

/**
 * 관계 없는 노트를 보류 큐에 세운다 — 보내는 것은 재시도 길 하나다. 돌려주는 수는 세운 노트 수다.
 * null = 첫 색인 전이라 세우지 않았다: 동의 전 전송(AC2)과, 무료인 첫 색인 대신 크레딧을 쓰는 일을 막는다.
 */
export async function holdBareNotes(io: FileIo, vaultDir: string, store: GraphStore): Promise<number | null> {
  if ((await loadOnboarding(io, vaultDir)).completedAt === null) return null;
  const changes = await bareNotes(io, vaultDir, store);
  if (changes.length > 0) await holdForLater(io, vaultDir, changes);
  return changes.length;
}

/** 빠진 위키링크 보충 — 정본마다 한 번. null = 할 일이 없다(첫 색인 전이거나 이미 섰다). */
export async function backfillVaultLinks(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
): Promise<{ added: number; bare: number } | null> {
  if ((await loadOnboarding(io, vaultDir)).completedAt === null) return null;
  if (store.db.exec(`SELECT 1 FROM meta WHERE key = '${VAULT_LINKS_META}'`).length > 0) return null;
  const { files } = await loadCollectState(io, vaultDir);
  const added = await addMissingLinks(io, vaultDir, store, registry, files);
  return { added, bare: (await bareNotes(io, vaultDir, store)).length };
}
