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
// 읽기 전용이다 — 쓰기 SQL 이 없다.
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
  return { adj, between: (a, b) => pairs.get(pairKey(a, b)) ?? [], hubCandidates };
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
  /** 최단 경로 위의 노드 → 끝까지 남은 걸음. */
  left: Map<string, number>;
}

/** 한쪽 끝에서 `limit` 걸음까지. 링크 허브는 반대쪽 끝일 때만 밟고, 거기서 더 뻗지 않는다. */
function walk(index: PathIndex, hubs: ReadonlySet<string>, start: string, other: string, limit: number, stopAt: string | null): Map<string, number> {
  const dist = new Map<string, number>([[start, 0]]);
  let ring = [start];
  for (let d = 0; d < limit && ring.length > 0; d++) {
    const next: string[] = [];
    for (const at of ring) {
      if (at !== start && hubs.has(at)) continue; // 끝점인 허브에서 더 뻗지 않는다
      for (const n of index.adj.get(at) ?? []) {
        if (dist.has(n)) continue;
        if (hubs.has(n) && n !== other) continue;
        dist.set(n, d + 1);
        next.push(n);
      }
    }
    if (stopAt !== null && dist.has(stopAt)) break; // 그 겹에서 닿았다 — 더 깊이 갈 까닭이 없다
    ring = next;
  }
  return dist;
}

/** ② 두 끝에서 걷는다 — 시작에서 끝이 닿는 겹까지, 끝에서 그 길이만큼. 닿지 않으면 null. */
export function pathDag(index: PathIndex, hubs: ReadonlySet<string>, from: string, to: string, maxHops: number): PathDag | null {
  const ahead = walk(index, hubs, from, to, maxHops, to);
  const hops = ahead.get(to);
  if (hops === undefined) return null;
  const back = walk(index, hubs, to, from, hops, null);
  const left = new Map<string, number>();
  for (const [id, d] of back) {
    const a = ahead.get(id);
    if (a !== undefined && a + d === hops) left.set(id, d);
  }
  return { hops, left };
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
  const byLeft: string[][] = [];
  for (const [id, d] of dag.left) (byLeft[d] ??= []).push(id);
  const best = new Map<string, Partial[]>([[to, [{ confirmed: 0, fallback: 0, names: [nameOf(to)], nodes: [to], edges: [] }]]]);
  for (let d = 1; d <= dag.hops; d++) {
    for (const at of byLeft[d] ?? []) {
      const found: Partial[] = [];
      for (const n of index.adj.get(at) ?? []) {
        if (dag.left.get(n) !== d - 1) continue;
        const rep = index.between(at, n)[0];
        if (rep === undefined) continue;
        for (const tail of best.get(n) ?? []) {
          found.push({
            confirmed: tail.confirmed + (rep.by === "user" ? 1 : 0),
            fallback: tail.fallback + (rep.fallback ? 1 : 0),
            names: [nameOf(at), ...tail.names],
            nodes: [at, ...tail.nodes],
            edges: [rep, ...tail.edges],
          });
        }
      }
      found.sort(partialOrder);
      best.set(at, found.slice(0, limit));
    }
  }
  return (best.get(from) ?? []).map((p) => ({ nodes: p.nodes, edges: p.edges }));
}

/** 뽑힌 관계의 온 칸 — 호출자가 id 로 다시 읽어 넘긴다. */
export interface PathFullEdge {
  confidence: number;
  excerpt: string | null;
  srcLost: boolean;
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
  for (const id of new Set(picked.flatMap((p) => p.edges.map((e) => e.id)))) {
    const r = all(store, "SELECT confidence, excerpt, src_lost FROM edges WHERE id = ?", [id])[0];
    if (r !== undefined) full.set(id, { confidence: r.confidence as number, excerpt: (r.excerpt as string | null) ?? null, srcLost: r.src_lost === 1 });
  }
  return { from: from.name, to: to.name, maxHops, paths: shapePaths(index, picked, nameOf, (id) => full.get(id), familyOf), reason: null };
}
