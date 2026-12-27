// 이어지는 길 (ISSUE-1504) — 두 이름이 그래프에서 어떻게 이어지는지: 방향을 무시한 최단 경로, 길이가 같은 것까지 최대 셋.
//
// 판정은 이 파일 한 벌이다. 읽는 자리만 둘이다:
//   · 작업본(SQLite) — `pathsBetween` (콘솔 밖의 로컬 MCP · 시험).
//   · 사용자 PG — pg-store.ts 의 `pathsBetweenPg` (허브 라우트 · 원격 MCP). 전체를 메모리에 올리지 않는다:
//     걷는 데 쓰는 가벼운 칸만 읽고, 뽑힌 경로의 관계만 발췌까지 다시 읽는다.
// 그래서 걷기는 **세 단계의 순수 함수**로 나뉜다 — 단계 사이에 호출자가 필요한 것만 더 읽는다.
//   ① `pathIndex`  가벼운 관계 줄 → 인접표 + 링크 허브 후보(종류를 물어야 확정된다)
//   ② `pathDag`    두 끝에서 걸어 최단 길이와 그 길 위의 노드를 낸다(이름을 물어야 순서가 선다)
//   ③ `pickPaths`  이름 순서까지 넣어 앞의 셋을 고른다
//
// ⛔ 같은 분류의 형제는 잇지 않는다 (ISSUE-1665). 「A 사례다 장애」 · 「B 사례다 장애」는 A 와 B 가 같은 종류일 뿐
//    이어진 것이 아니다 — 길의 중간 노드 N 에 **N 을 목적어로 둔 분류 관계로 들어와 또 그런 관계로 나가는** 걸음 쌍만 막는다.
//    계층 사슬(A 종류다 B 종류다 C) · N 의 다른 관계 · N 이 끝인 길은 그대로다. 사촌(A 종류다 N 종류다 M, B 종류다 M)은
//    M 에서 막힌다 — 같은 상위 종류에 매달린 형제라서다. 노드 하나를 빼는 링크 허브(#1504)와 달리
//    걸음 쌍의 일이라, 걷기의 자리가 노드가 아니라 「노드 + 분류로만 들어왔는가」다. 분류를 골라 물으면(`families` 에
//    분류) 묻는 사람이 분류의 길을 원하는 것이라 막지 않는다.
// 읽기 전용이다 — 쓰기 SQL 이 없다.
import { peerIds } from "./graph-query.js";
import { isLinkHubNode, LINK_HUB_MIN_SOURCES } from "./map-shape.js";
import { SYSTEM_META_VERBS, type Registry, type Superclass } from "./registry.js";
import type { GraphStore } from "./store.js";

/** 홉 상한의 기본값과 천장 — 넘겨도 천장으로 깎는다. */
export const PATH_DEFAULT_HOPS = 6;
export const PATH_MAX_HOPS = 10;
/** 길이가 같은 경로를 몇까지 싣는가. */
export const PATH_MAX_PATHS = 3;

const FALLBACK_SUPERCLASS: Superclass = "연관";

/** 걷는 데 쓰는 칸 — 발췌 · 확신도는 없다(뽑힌 것만 다시 읽는다). */
export interface PathLightEdge {
  id: string;
  s: string;
  o: string;
  v: string;
  by: "auto" | "user";
  fallback: boolean;
  srcNote: string | null;
}

export interface PathOptions {
  /** 홉 상한 — 기본 6 · 천장 10. */
  maxHops?: number;
  /** 이 상위분류의 관계만 걷는다. 비었으면 전부. */
  families?: readonly string[];
  /** 관계 하나를 걸어도 되는가 — AI 연결 키의 범위가 여기로 든다. 거부된 관계는 없는 것으로 친다. */
  allow?: (edge: PathLightEdge) => boolean;
}

/** 경로가 비었을 때의 까닭 — 닫힌 목록. 오류가 아니다. */
export type PathReason = "from_not_found" | "to_not_found" | "same_node" | "not_connected";

export interface PathStep {
  s: string;
  v: string;
  o: string;
  /** 걷는 방향과 관계의 방향이 같은가 — 참이면 앞 노드가 주어다. */
  forward: boolean;
  confidence: number;
  by: "auto" | "user";
  fallback: boolean;
  /** 상위분류 — 등록부에 없는 동사는 null. */
  family: Superclass | null;
  srcNote: string | null;
  excerpt: string | null;
  srcLost: boolean;
  /** 같은 두 노드 사이에 걸을 수 있는 다른 관계 수 — 실린 것은 그중 하나다. */
  others: number;
  /** 동료가 공유한 관계 (ISSUE-1840) — 내 것에는 칸이 없다. */
  theirs?: true;
}

export interface GraphPath {
  /** 시작부터 끝까지의 정규명. */
  nodes: string[];
  /** 이웃한 두 노드 사이의 관계 — nodes 보다 하나 적다. */
  steps: PathStep[];
}

export interface PathsBetween {
  /** 정규명 — 별칭으로 물어도 정규명으로 돌아온다. null = 그런 노드가 없다. */
  from: string | null;
  to: string | null;
  /** 실제로 쓴 홉 상한. */
  maxHops: number;
  paths: GraphPath[];
  reason: PathReason | null;
}

/** 홉 상한을 1~10 의 정수로 맞춘다. */
export function clampHops(maxHops: unknown): number {
  if (typeof maxHops !== "number" || !Number.isFinite(maxHops)) return PATH_DEFAULT_HOPS;
  return Math.max(1, Math.min(PATH_MAX_HOPS, Math.floor(maxHops)));
}

/** 동사 → 상위분류. 폴백 관계는 동사와 무관하게 「연관」이다. */
export function pathFamilyOf(registry: Registry | null): (edge: { v: string; fallback: boolean }) => Superclass | null {
  const families = new Map<string, Superclass>();
  if (registry !== null) {
    for (const v of SYSTEM_META_VERBS) families.set(v.id, v.superclass);
    for (const v of registry.verbs) families.set(v.id, v.superclass);
  }
  return (edge) => (edge.fallback ? FALLBACK_SUPERCLASS : (families.get(edge.v) ?? null));
}

export interface PathIndex {
  /** 걸을 수 있는 이웃. */
  adj: Map<string, Set<string>>;
  /** 두 노드 사이의 걸을 수 있는 관계 — 대표가 맨 앞이다. */
  between(a: string, b: string): PathLightEdge[];
  /** 꼴 셈으로는 링크 허브인 노드 — 종류가 개념이어야 확정된다. */
  hubCandidates: string[];
  /** `into` 를 목적어로 둔 분류 관계인가 — 형제 걸음을 막는 데 쓴다. 분류를 골라 물으면 늘 거짓이다. */
  classInto(edge: PathLightEdge, into: string): boolean;
  /** 두 노드 사이에 분류 관계가 하나라도 있는가 — 없으면 걸음 쌍을 따질 것이 없다(빠른 길). */
  hasClass(a: string, b: string): boolean;
}

/** 걷는 자리 — 노드와, 그 노드에 분류 관계(노드가 목적어)로만 들어왔는가. */
const stateKey = (id: string, byClass: boolean): string => (byClass ? `${id}\u0000c` : id);

/**
 * `at`(분류로만 들어왔으면 `byClass`)에서 `n` 으로 걸어 `n` 에 `arrive` 꼴로 닿게 하는 관계 — 대표가 맨 앞이다.
 * 분류로만 들어온 자리에서는 그 자리를 목적어로 둔 분류 관계로 나가지 못한다.
 */
function stepEdges(index: PathIndex, at: string, byClass: boolean, n: string, arrive: boolean): PathLightEdge[] {
  if (!index.hasClass(at, n)) return arrive ? [] : index.between(at, n);
  return index.between(at, n).filter((e) => (!byClass || !index.classInto(e, at)) && index.classInto(e, n) === arrive);
}

/** `stepEdges` 가 비지 않는가 — 배열을 만들지 않는다(걷기의 안쪽 고리). */
function canStep(index: PathIndex, at: string, byClass: boolean, n: string, arrive: boolean): boolean {
  if (!index.hasClass(at, n)) return !arrive;
  for (const e of index.between(at, n)) if ((!byClass || !index.classInto(e, at)) && index.classInto(e, n) === arrive) return true;
  return false;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** 대표 관계의 순서 — 확정 먼저 · 폴백 나중 · 동사 · 출처 · id. */
function edgeOrder(a: PathLightEdge, b: PathLightEdge): number {
  if (a.by !== b.by) return a.by === "user" ? -1 : 1;
  if (a.fallback !== b.fallback) return a.fallback ? 1 : -1;
  if (a.v !== b.v) return a.v < b.v ? -1 : 1;
  const an = a.srcNote ?? "";
  const bn = b.srcNote ?? "";
  if (an !== bn) return an < bn ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * ① 인접표. 링크 허브의 꼴은 걸러진 종류와 무관하게 **보이는 관계 전부**로 센다 — 종류를 골랐다고 허브가
 * 허브가 아니게 되지 않는다. `allow` 가 거부한 관계는 어느 셈에도 들지 않는다.
 */
export function pathIndex(
  edges: readonly PathLightEdge[],
  familyOf: (edge: PathLightEdge) => Superclass | null,
  opts: PathOptions = {},
): PathIndex {
  const want = opts.families === undefined || opts.families.length === 0 ? null : new Set<string>(opts.families);
  const classEdges = new Set<string>();
  const classPairs = new Set<string>();
  const siblingRule = want === null || !want.has("분류");
  const adj = new Map<string, Set<string>>();
  const pairs = new Map<string, PathLightEdge[]>();
  const shape = new Map<string, { outgoing: number; typed: number; from: Set<string> }>();
  const shapeAt = (id: string) => {
    let s = shape.get(id);
    if (s === undefined) shape.set(id, (s = { outgoing: 0, typed: 0, from: new Set() }));
    return s;
  };
  const link = (a: string, b: string): void => {
    let set = adj.get(a);
    if (set === undefined) adj.set(a, (set = new Set()));
    set.add(b);
  };
  for (const e of edges) {
    if (opts.allow !== undefined && !opts.allow(e)) continue;
    shapeAt(e.s).outgoing++;
    const o = shapeAt(e.o);
    o.from.add(e.s);
    if (!e.fallback) o.typed++;
    if (e.s === e.o) continue;
    if (want !== null) {
      const family = familyOf(e);
      if (family === null || !want.has(family)) continue;
    }
    if (siblingRule && !e.fallback && familyOf(e) === "분류") {
      classEdges.add(e.id);
      classPairs.add(pairKey(e.s, e.o));
    }
    link(e.s, e.o);
    link(e.o, e.s);
    const key = pairKey(e.s, e.o);
    const list = pairs.get(key);
    if (list === undefined) pairs.set(key, [e]);
    else list.push(e);
  }
  for (const list of pairs.values()) if (list.length > 1) list.sort(edgeOrder);
  const hubCandidates: string[] = [];
  for (const [id, s] of shape) {
    if (s.outgoing === 0 && s.typed === 0 && s.from.size >= LINK_HUB_MIN_SOURCES) hubCandidates.push(id);
  }
  return {
    adj,
    between: (a, b) => pairs.get(pairKey(a, b)) ?? [],
    hubCandidates,
    classInto: (e, into) => e.o === into && classEdges.has(e.id),
    hasClass: (a, b) => classPairs.size > 0 && classPairs.has(pairKey(a, b)),
  };
}

/** 후보 가운데 종류가 개념인 것 — 판정은 지도의 것과 같은 함수다. */
export function linkHubsAmong(candidates: readonly string[], kindOf: (id: string) => string | undefined): Set<string> {
  const hubs = new Set<string>();
  for (const id of candidates) {
    // 후보는 이미 「주어 0 · 타이핑 0 · 출처 여럿」을 지났다 — 남은 것은 종류다.
    if (isLinkHubNode({ kind: kindOf(id) ?? "", outgoing: 0, incomingTyped: 0, sources: LINK_HUB_MIN_SOURCES })) hubs.add(id);
  }
  return hubs;
}

export interface PathDag {
  /** 최단 길이. */
  hops: number;
  /** 최단 경로 위의 노드 → 끝까지 남은 걸음(그 노드가 놓인 자리 가운데 하나). 이름을 물을 노드 목록이다. */
  left: Map<string, number>;
  /** 최단 경로 위의 걷는 자리(`stateKey`) → 끝까지 남은 걸음. */
  states: Map<string, number>;
}

/**
 * ② 시작에서 끝이 닿는 겹까지 걷고(링크 허브는 끝일 때만 밟고 거기서 더 뻗지 않는다), 그 겹에서 거슬러 최단 경로 위의
 * 자리만 남긴다. 닿지 않으면 null.
 */
export function pathDag(index: PathIndex, hubs: ReadonlySet<string>, from: string, to: string, maxHops: number): PathDag | null {
  type State = { id: string; byClass: boolean };
  const depth = new Map<string, number>([[stateKey(from, false), 0]]);
  const layers: State[][] = [[{ id: from, byClass: false }]];
  const nexts = (st: State, onEach: (n: State) => void): void => {
    if (st.id !== from && hubs.has(st.id)) return; // 끝점인 허브에서 더 뻗지 않는다
    for (const n of index.adj.get(st.id) ?? []) {
      if (hubs.has(n) && n !== to) continue;
      if (canStep(index, st.id, st.byClass, n, false)) onEach({ id: n, byClass: false });
      if (canStep(index, st.id, st.byClass, n, true)) onEach({ id: n, byClass: true });
    }
  };
  let hops: number | null = null;
  for (let d = 0; d < maxHops && hops === null; d++) {
    const next: State[] = [];
    for (const st of layers[d] as State[]) {
      nexts(st, (n) => {
        const key = stateKey(n.id, n.byClass);
        if (depth.has(key)) return;
        depth.set(key, d + 1);
        next.push(n);
      });
    }
    if (next.length === 0) break;
    layers.push(next);
    if (next.some((n) => n.id === to)) hops = d + 1; // 그 겹에서 닿았다 — 더 깊이 갈 까닭이 없다
  }
  if (hops === null) return null;
  const states = new Map<string, number>();
  const left = new Map<string, number>();
  const keep = (st: State, d: number): void => {
    states.set(stateKey(st.id, st.byClass), d);
    if (!left.has(st.id)) left.set(st.id, d);
  };
  for (const st of layers[hops] as State[]) if (st.id === to) keep(st, 0);
  for (let d = hops - 1; d >= 0; d--) {
    for (const st of layers[d] as State[]) {
      let on = false;
      nexts(st, (n) => {
        if (states.get(stateKey(n.id, n.byClass)) === hops - d - 1) on = true;
      });
      if (on) keep(st, hops - d);
    }
  }
  return { hops, left, states };
}

export interface PickedPath {
  nodes: string[];
  /** 걸음마다의 대표 관계. */
  edges: PathLightEdge[];
}

interface Partial {
  confirmed: number;
  fallback: number;
  names: string[];
  nodes: string[];
  edges: PathLightEdge[];
}

function partialOrder(a: Partial, b: Partial): number {
  if (a.confirmed !== b.confirmed) return b.confirmed - a.confirmed; // 확정 관계가 많은 경로 먼저
  if (a.fallback !== b.fallback) return a.fallback - b.fallback; // 폴백이 적은 경로 먼저
  for (let i = 0; i < a.names.length; i++) {
    const x = a.names[i] as string;
    const y = b.names[i] as string;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * ③ 앞의 `limit` 개. 끝에서부터 노드마다 「여기서 끝까지」의 앞 몇 개만 들고 거슬러 온다 — 같은 머리를 붙여도
 * 순서가 바뀌지 않는 기준이라(셈은 더해지고 이름은 뒤에 이어진다) 전부를 늘어놓지 않아도 같은 답이다.
 */
export function pickPaths(index: PathIndex, dag: PathDag, from: string, to: string, nameOf: (id: string) => string, limit = PATH_MAX_PATHS): PickedPath[] {
  const byLeft: { id: string; byClass: boolean }[][] = [];
  for (const [key, d] of dag.states) {
    const byClass = key.endsWith("\u0000c");
    (byLeft[d] ??= []).push({ id: byClass ? key.slice(0, -2) : key, byClass });
  }
  const tip = (): Partial[] => [{ confirmed: 0, fallback: 0, names: [nameOf(to)], nodes: [to], edges: [] }];
  const best = new Map<string, Partial[]>();
  for (const st of byLeft[0] ?? []) best.set(stateKey(st.id, st.byClass), tip());
  for (let d = 1; d <= dag.hops; d++) {
    for (const at of byLeft[d] ?? []) {
      const found: Partial[] = [];
      for (const n of index.adj.get(at.id) ?? []) {
        for (const arrive of [false, true]) {
          const nk = stateKey(n, arrive);
          if (dag.states.get(nk) !== d - 1) continue;
          const rep = stepEdges(index, at.id, at.byClass, n, arrive)[0];
          if (rep === undefined) continue;
          for (const tail of best.get(nk) ?? []) {
            found.push({
              confirmed: tail.confirmed + (rep.by === "user" ? 1 : 0),
              fallback: tail.fallback + (rep.fallback ? 1 : 0),
              names: [nameOf(at.id), ...tail.names],
              nodes: [at.id, ...tail.nodes],
              edges: [rep, ...tail.edges],
            });
          }
        }
      }
      found.sort(partialOrder);
      // 같은 노드 줄이 두 꼴(분류로 · 아니게)로 닿을 수 있다 — 앞선 것 하나만 둔다.
      const seen = new Set<string>();
      best.set(stateKey(at.id, at.byClass), found.filter((p) => !seen.has(p.nodes.join("\u0000")) && seen.add(p.nodes.join("\u0000"))).slice(0, limit));
    }
  }
  return (best.get(stateKey(from, false)) ?? []).map((p) => ({ nodes: p.nodes, edges: p.edges }));
}

/** 뽑힌 관계의 온 칸 — 호출자가 id 로 다시 읽어 넘긴다. */
export interface PathFullEdge {
  confidence: number;
  excerpt: string | null;
  srcLost: boolean;
  theirs?: boolean;
}

/** 뽑힌 경로를 응답의 꼴로 — 이름 · 온 칸 · 상위분류를 붙인다. */
export function shapePaths(
  index: PathIndex,
  picked: readonly PickedPath[],
  nameOf: (id: string) => string,
  fullOf: (edgeId: string) => PathFullEdge | undefined,
  familyOf: (edge: PathLightEdge) => Superclass | null,
): GraphPath[] {
  return picked.map((p) => ({
    nodes: p.nodes.map(nameOf),
    steps: p.edges.map((e, i): PathStep => {
      const full = fullOf(e.id);
      return {
        s: nameOf(e.s),
        v: e.v,
        o: nameOf(e.o),
        forward: e.s === p.nodes[i],
        confidence: full?.confidence ?? 0,
        by: e.by,
        fallback: e.fallback,
        family: familyOf(e),
        srcNote: e.srcNote,
        excerpt: full?.excerpt ?? null,
        srcLost: full?.srcLost ?? false,
        others: index.between(e.s, e.o).length - 1,
        ...(full?.theirs === true ? { theirs: true as const } : {}),
      };
    }),
  }));
}

function all(store: GraphStore, sql: string, params: unknown[]): Record<string, unknown>[] {
  const stmt = store.db.prepare(sql);
  const out: Record<string, unknown>[] = [];
  try {
    stmt.bind(params as never);
    while (stmt.step()) out.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return out;
}

/** 작업본에서 — 이름 또는 별칭 둘 사이의 경로. 이어지지 않아도 오류가 아니다(`reason`). */
export function pathsBetween(
  store: GraphStore,
  a: string,
  b: string,
  opts: PathOptions & { registry?: Registry | null } = {},
): PathsBetween {
  const maxHops = clampHops(opts.maxHops);
  const find = (name: string): { id: string; name: string } | null => {
    const q = name.trim();
    const row =
      all(store, "SELECT id, name FROM nodes WHERE name = ?", [q])[0] ??
      all(store, "SELECT n.id, n.name FROM nodes n JOIN aliases a ON a.node_id = n.id WHERE a.alias = ? ORDER BY a.node_id LIMIT 1", [q])[0];
    return row === undefined ? null : { id: row.id as string, name: row.name as string };
  };
  const from = find(a);
  const to = find(b);
  const none = (reason: PathReason): PathsBetween => ({ from: from?.name ?? null, to: to?.name ?? null, maxHops, paths: [], reason });
  if (from === null) return none("from_not_found");
  if (to === null) return none("to_not_found");
  if (from.id === to.id) return none("same_node");
  const familyOf = pathFamilyOf(opts.registry ?? null);
  const light = all(store, "SELECT id, s, o, v, by, fallback, src_note FROM edges", []).map(
    (r): PathLightEdge => ({
      id: r.id as string,
      s: r.s as string,
      o: r.o as string,
      v: r.v as string,
      by: r.by as "auto" | "user",
      fallback: r.fallback === 1,
      srcNote: (r.src_note as string | null) ?? null,
    }),
  );
  const index = pathIndex(light, familyOf, opts);
  const nodes = new Map(all(store, "SELECT id, name, kind FROM nodes", []).map((r) => [r.id as string, { name: r.name as string, kind: r.kind as string }]));
  const hubs = linkHubsAmong(index.hubCandidates, (id) => nodes.get(id)?.kind);
  const dag = pathDag(index, hubs, from.id, to.id, maxHops);
  if (dag === null) return none("not_connected");
  const nameOf = (id: string): string => nodes.get(id)?.name ?? id;
  const picked = pickPaths(index, dag, from.id, to.id, nameOf);
  const full = new Map<string, PathFullEdge>();
  const peers = peerIds(store);
  for (const id of new Set(picked.flatMap((p) => p.edges.map((e) => e.id)))) {
    const r = all(store, "SELECT confidence, excerpt, src_lost FROM edges WHERE id = ?", [id])[0];
    if (r !== undefined) full.set(id, { confidence: r.confidence as number, excerpt: (r.excerpt as string | null) ?? null, srcLost: r.src_lost === 1, theirs: peers.has(id) });
  }
  return { from: from.name, to: to.name, maxHops, paths: shapePaths(index, picked, nameOf, (id) => full.get(id), familyOf), reason: null };
}
