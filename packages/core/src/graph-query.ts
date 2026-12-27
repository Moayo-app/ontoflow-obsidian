// 그래프 조회 판정 (#75) — 외부 LLM 이 올라타는 읽기 표면의 의미론: 검색·이웃·부분 그래프.
// 읽기 전용 모듈이다 — 쓰기 SQL 이 한 줄도 없다 (MCP AC2 의 구조적 재료). 투영·수집과
// 같은 정본(GraphStore)을 읽으므로 SQLite·PG(작업본 복원) 어느 쪽이든 의미가 같다.
import { isLinkHubNode } from "./map-shape.js";
import { parseNodeProps, type NodeHit, type NodeProps } from "./node-props.js";
import { projectionDataFor, type ProjectionData } from "./project.js";
import { SUPERCLASSES, SYSTEM_META_VERBS, type Registry, type Superclass } from "./registry.js";

const familyRank = (family: Superclass): number => SUPERCLASSES.indexOf(family);
import type { GraphStore } from "./store.js";
import { isUnshareableNotePath, sourceKindOfNote } from "./tracker-paths.js";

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

const escapeLike = (q: string): string => q.replace(/[\\%_]/g, (c) => `\\${c}`);

// 정의는 `node-props.ts` 에 산다 — pg-store 가 이 모듈을 타입으로도 물지 않게(옵시디언 공개 미러의
// 빌드 폐쇄에 질의 층이 딸려 가지 않는다 · 플러그인 1.1.5 조립 예행에서 실측).
export type { NodeHit } from "./node-props.js";

/** 이름·별칭 부분 일치 검색 — 정확 일치 > 차수 > 이름 순. 빈 질의는 빈 결과다. */
export function searchNodes(store: GraphStore, query: string, limit = 20): NodeHit[] {
  const q = query.trim();
  if (q.length === 0) return [];
  const like = `%${escapeLike(q)}%`;
  const rows = all(
    store,
    `SELECT n.id, n.name, n.kind, n.props,
            (SELECT COUNT(*) FROM edges e WHERE e.s = n.id OR e.o = n.id) AS degree
     FROM nodes n
     WHERE n.name LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM aliases a WHERE a.node_id = n.id AND a.alias LIKE ? ESCAPE '\\')
     ORDER BY (n.name = ?) DESC, degree DESC, n.name
     LIMIT ?`,
    [like, like, q, Math.max(1, Math.min(limit, 100))],
  );
  return rows.map((r) => ({
    name: r.name as string,
    kind: r.kind as string,
    degree: r.degree as number,
    props: parseNodeProps(r.props as string | null),
    aliases: all(store, "SELECT alias FROM aliases WHERE node_id = ? ORDER BY alias", [r.id]).map(
      (a) => a.alias as string,
    ),
  }));
}

/** 출처 노트 — 노드에 닿은 엣지들의 src_note 상위 몇 (ISSUE-561): 원문 바로가기의 재료.
 * 이름 또는 별칭으로 찾는다 — 검색 히트가 별칭으로 와도 원문이 선다. */
export function sourceNotesOf(store: GraphStore, name: string, limit = 3): string[] {
  const q = name.trim();
  if (q.length === 0) return [];
  const rows = all(
    store,
    `SELECT DISTINCT e.src_note AS note FROM edges e
     WHERE e.src_note IS NOT NULL
       AND (e.s IN (SELECT id FROM nodes WHERE name = ? UNION SELECT node_id FROM aliases WHERE alias = ?)
         OR e.o IN (SELECT id FROM nodes WHERE name = ? UNION SELECT node_id FROM aliases WHERE alias = ?))
     ORDER BY note LIMIT ?`,
    [q, q, q, q, Math.max(1, Math.min(limit, 10))],
  );
  return rows.map((r) => r.note as string);
}

export interface NeighborEdge {
  s: string;
  v: string;
  o: string;
  /** 조회 노드 기준 방향 — out: 조회 노드가 주어, in: 목적어. */
  direction: "out" | "in";
  confidence: number;
  by: "auto" | "user";
  fallback: boolean;
  srcNote: string | null;
  /**
   * 근거 발췌 (ISSUE-876) — 그 관계가 적힌 원문 줄(위키링크 엣지만). 외부 LLM 이 원문을 열지
   * 않고 「정말 그렇게 적혀 있나」를 교차 확인하는 재료다. 추출 엣지·옛 엣지는 null 이다.
   */
  excerpt: string | null;
  /** 출처 노트가 사라진 사용자 확정 엣지 — 엣지·발췌는 남고 이 표시가 함께 선다. */
  srcLost: boolean;
  /** 동료가 공유한 관계 (ISSUE-1840) — 내 것에는 칸이 없다. 출처 · 발췌는 늘 비어 있다. */
  theirs?: true;
}

export interface Neighborhood {
  /** 정규명 — 별칭으로 물어도 정규명으로 돌아온다. null = 그런 노드가 없다. */
  node: string | null;
  aliases: string[];
  edges: NeighborEdge[];
  /**
   * 노드 속성 (#679 ①) — 이 노드 **자체**의 키-값. 이웃(엣지)과 나란히 서지만 다른 축이다:
   * 엣지는 노드 사이의 사실, 속성은 그 노드의 값이다. 노드가 없으면 빈 객체다.
   */
  props: NodeProps;
}

/** 한 노드의 이웃 — 이름 또는 별칭으로 찾고, 양방향 엣지를 동사와 함께 돌려준다. */
export function neighborsOf(store: GraphStore, name: string): Neighborhood {
  const q = name.trim();
  const row =
    all(store, "SELECT id, name, props FROM nodes WHERE name = ?", [q])[0] ??
    all(store, "SELECT n.id, n.name, n.props FROM nodes n JOIN aliases a ON a.node_id = n.id WHERE a.alias = ?", [
      q,
    ])[0];
  if (row === undefined) return { node: null, aliases: [], edges: [], props: {} };
  const aliases = all(store, "SELECT alias FROM aliases WHERE node_id = ? ORDER BY alias", [row.id]).map(
    (a) => a.alias as string,
  );
  const peers = peerIds(store);
  const edges = all(
    store,
    `SELECT e.id AS id, ns.name AS s, e.v AS v, no.name AS o, e.confidence AS confidence, e.by AS by,
            e.fallback AS fallback, e.src_note AS src_note, e.excerpt AS excerpt, e.src_lost AS src_lost
     FROM edges e JOIN nodes ns ON ns.id = e.s JOIN nodes no ON no.id = e.o
     WHERE e.s = ? OR e.o = ?
     ORDER BY e.v, ns.name, no.name`,
    [row.id, row.id],
  ).map(
    (r): NeighborEdge => ({
      s: r.s as string,
      v: r.v as string,
      o: r.o as string,
      direction: (r.s as string) === (row.name as string) ? "out" : "in",
      confidence: r.confidence as number,
      by: r.by as "auto" | "user",
      fallback: (r.fallback as number) === 1,
      srcNote: (r.src_note as string | null) ?? null,
      excerpt: (r.excerpt as string | null) ?? null,
      srcLost: (r.src_lost as number) === 1,
      ...(peers.has(r.id as string) ? { theirs: true as const } : {}),
    }),
  );
  return { node: row.name as string, aliases, edges, props: parseNodeProps(row.props as string | null) };
}

export interface MapNode {
  name: string;
  kind: string;
  degree: number;
  /**
   * 「링크로만 커진 허브」 꼴 (#649) — 판정 정본은 `map-shape.ts` 하나다. 참이면 화면이
   * 전용 꼴·별도 라벨 예산으로 그린다: 차수는 그대로 실어 보내고(엣지는 받는다) 가르는
   * 일은 표현 층이 한다.
   */
  linkHub: boolean;
  /**
   * 이 노드에 닿은 관계의 소스 종류 (ISSUE-1496) — 상한 밖 노드로 뻗는 관계까지 센 **전 엣지** 기준,
   * 사전순. 접두 없는 노트와 출처 없는 관계는 `notes` 다. ⛔ 종류뿐이다 — 노트 이름·경로는 싣지 않는다.
   */
  sources: string[];
  /** 공유 표시된 노드이거나 공유로 나가는 관계의 끝점 (ISSUE-1496 — 판정은 `sharedProjection` 과 같다). */
  shared: boolean;
  /** 내 그래프에는 없고 동료가 공유한 개념 (ISSUE-1840) — 내 것에는 칸이 없다. */
  theirs?: true;
}

/** 접두 없는 노트·출처 없는 관계의 소스 종류 (ISSUE-1496). */
export const MAP_SOURCE_NOTES = "notes";

/** 폴백 관계의 상위분류 — 등록부의 폴백 동사가 사는 자리와 같다. */
const FALLBACK_SUPERCLASS: Superclass = "연관";

export interface MapEdge {
  s: string;
  v: string;
  o: string;
  confidence: number;
  by: "auto" | "user";
  fallback: boolean;
  /** 이 관계의 소스 종류 (ISSUE-1496) — `MapNode.sources` 와 같은 낱말. */
  src: string;
  /** 공유로 나가는 관계인가 (ISSUE-1496). */
  shared: boolean;
  /**
   * 이 관계의 상위분류 (ISSUE-1502) — 등록부가 그 동사에 매긴 값이다. 폴백 관계는 「연관」이다(동사 칸이 무엇이든).
   * 등록부를 받지 못했거나 그 동사가 등록부에 없으면(지워진 동사) null — 어느 상위분류로도 세지 않는다.
   */
  family: Superclass | null;
  /** 동료가 공유한 관계 (ISSUE-1840) — 내 것에는 칸이 없다. */
  theirs?: true;
}

export interface GraphMap {
  nodes: MapNode[];
  /** 포함된 노드 **사이**의 엣지만 — 상한 밖 노드로 뻗는 엣지는 싣지 않는다(이웃 뷰 몫). */
  edges: MapEdge[];
  /** 그래프 전체 노드 수 — nodes.length 와의 차가 잘림 수다 (#286 AC3). */
  totalNodes: number;
}

/** 공유 표시의 두 집합 (ISSUE-1496) — `sharedProjection`(org-graph.ts)과 같은 거름: 공유할 수 없는
 *  출처(트래커·문서류)의 옛 행은 뺀다. 공유 표가 없는 옛 작업본은 빈 집합이다 — 오류가 아니다. */
function shareSets(store: GraphStore): { notes: Set<string>; nodes: Set<string> } {
  const notes = new Set<string>();
  const nodes = new Set<string>();
  let rows: Record<string, unknown>[] = [];
  try {
    rows = all(store, "SELECT kind, ref FROM shares", []);
  } catch {
    return { notes, nodes };
  }
  for (const r of rows) {
    if (r.kind === "node") nodes.add(r.ref as string);
    else if (!isUnshareableNotePath(r.ref as string)) notes.add(r.ref as string);
  }
  return { notes, nodes };
}

/** SQLite 의 글자 순서(코드포인트)와 같은 비교 — JS 의 `<` 는 이모지를 전각 글자보다 앞에 세운다. */
function order(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const sx = x >= 0xd800 && x <= 0xdfff;
    const sy = y >= 0xd800 && y <= 0xdfff;
    return sx === sy ? x - y : sx ? (y >= 0xe000 ? 1 : x - y) : x >= 0xe000 ? -1 : x - y;
  }
  return a.length - b.length;
}

/** 큰 표를 훑는 자리 — 행을 칸의 배열로 준다. 이름 붙은 객체를 행마다 짓지 않아 빠르다. */
function* tuples(store: GraphStore, sql: string): Generator<unknown[]> {
  const stmt = store.db.prepare(sql);
  try {
    while (stmt.step()) yield stmt.get();
  } finally {
    stmt.free();
  }
}

/** 동료의 공유분을 얹은 작업본(`overlayPeers` — ISSUE-1840)에서 얹힌 행의 id. 얹지 않은 작업본은 빈 집합이다. */
export function peerIds(store: GraphStore): ReadonlySet<string> {
  const has = all(store, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'peer_rows'", []).length > 0;
  return new Set(has ? all(store, "SELECT id FROM peer_rows", []).map((r) => r.id as string) : []);
}

/** 전체 지도가 싣는 개념의 상한 (ISSUE-1853). */
export const MAP_WHOLE_NODES = 60_000;

/** 메모리맵 전역 투영 (#286 AC1·AC3) — 차수 상위 limit 노드와 그 사이 엣지. 초과분은 totalNodes 와의 차로만 드러난다. */
export function mapOf(store: GraphStore, limit = 500, registry: Registry | null = null, pick: readonly string[] | null = null, whole = false): GraphMap {
  // `whole` (ISSUE-1853) — 모든 개념을 싣는다. 상한은 `MAP_WHOLE_NODES` 이고, 넘는 몫은 totalNodes 와의 차로 드러난다.
  // `pick` (ISSUE-1513) — 노드 id 를 주면 차수 상위 대신 그 노드들을 싣는다(칸 · 셈은 같다). 묶음이 새로 세운 것만 받는 길이다.
  // 동사 → 상위분류 (ISSUE-1502) — 표 하나를 한 번 세운다(관계마다 등록부를 뒤지지 않는다). system 동사(#1044)는
  // 사용자 등록부에 없어도 저장되므로 함께 싣되, 같은 id 는 사용자 등록부가 이긴다.
  const familyOf = new Map<string, Superclass>();
  if (registry !== null) {
    for (const v of SYSTEM_META_VERBS) familyOf.set(v.id, v.superclass);
    for (const v of registry.verbs) familyOf.set(v.id, v.superclass);
  }
  const cap = whole ? MAP_WHOLE_NODES : pick !== null ? Math.max(1, pick.length) : Math.max(1, Math.min(limit, 2000));
  // 표를 한 번씩만 훑고 셈은 여기서 한다 (ISSUE-546 · ISSUE-1856) — 노드별 상관 서브쿼리는 O(노드×엣지)라 라우트를 504 로
  // 보냈고, 집계마다 표를 다시 훑고 이름을 관계마다 다시 읽는 꼴은 전체 지도에서 셈이 세 배로 늘었다.
  const peers = peerIds(store);
  const shares = shareSets(store);
  interface Row {
    id: string;
    name: string;
    kind: string;
    degree: number;
    outgoing: number;
    typed: number;
    /** 들어오는 관계를 낸 서로 다른 개념 — 링크로만 커진 이름의 판정 재료다. */
    from: Set<string> | null;
    kinds: Set<string> | null;
    shared: boolean;
  }
  const byId = new Map<string, Row>();
  for (const [id, name, kind] of tuples(store, "SELECT id, name, kind FROM nodes")) {
    byId.set(id as string, {
      id: id as string,
      name: name as string,
      kind: kind as string,
      degree: 0,
      outgoing: 0,
      typed: 0,
      from: null,
      kinds: null,
      shared: shares.nodes.has(id as string),
    });
  }
  const totalNodes = byId.size;
  const kindOf = (srcNote: unknown): string =>
    typeof srcNote === "string" ? (sourceKindOfNote(srcNote) ?? MAP_SOURCE_NOTES) : MAP_SOURCE_NOTES;
  const ties: { s: Row; o: Row; note: string | null; edge: MapEdge }[] = [];
  for (const [id, sid, oid, v, confidence, fallback, by, srcNote, srcLost] of tuples(
    store,
    "SELECT id, s, o, v, confidence, fallback, by, src_note, src_lost FROM edges",
  )) {
    const s = byId.get(sid as string);
    const o = byId.get(oid as string);
    const loose = fallback === 1;
    if (s !== undefined) {
      s.degree++;
      s.outgoing++;
    }
    if (o !== undefined && sid !== oid) {
      o.degree++; // 자기 지시 관계는 한 번만 센다
      if (fallback === 0) o.typed++;
      (o.from ??= new Set()).add(sid as string);
    }
    // 소스 종류 · 「내가 공유한 것」은 내 관계로만 센다 (ISSUE-1840)
    const theirs = peers.has(id as string);
    const src = theirs ? "" : kindOf(srcNote);
    const shared =
      !theirs &&
      (typeof srcNote === "string"
        ? srcLost === 0 && shares.notes.has(srcNote)
        : shares.nodes.has(sid as string) && shares.nodes.has(oid as string));
    if (!theirs) {
      for (const end of [s, o]) {
        if (end === undefined) continue;
        (end.kinds ??= new Set()).add(src);
        if (shared) end.shared = true;
      }
    }
    if (s === undefined || o === undefined) continue;
    ties.push({
      s,
      o,
      note: srcNote as string | null,
      edge: {
        s: s.name,
        v: v as string,
        o: o.name,
        confidence: confidence as number,
        by: by as "auto" | "user",
        fallback: loose,
        src,
        shared,
        family: loose ? FALLBACK_SUPERCLASS : (familyOf.get(v as string) ?? null),
        ...(theirs ? { theirs: true as const } : {}),
      },
    });
  }
  const only = pick === null ? null : new Set(pick);
  const pool = whole || only === null ? [...byId.values()] : [...byId.values()].filter((r) => only.has(r.id));
  // 전체에서 pick 은 거르는 것이 아니라 앞에 세우는 것이다 — 먼저 보일 500개에 동료의 몫이 남는다 (ISSUE-1840).
  const ahead = (r: Row): number => (whole && only !== null && only.has(r.id) ? 0 : 1);
  pool.sort((a, b) => ahead(a) - ahead(b) || b.degree - a.degree || order(a.name, b.name));
  const rows = pool.slice(0, cap);
  const inMap = new Set(rows);
  return {
    nodes: rows.map((r) => ({
      name: r.name,
      kind: r.kind,
      degree: r.degree,
      // 판정은 `map-shape.ts` 한 자리다 — 여기는 셈을 넘기는 자리일 뿐이다 (#649).
      linkHub: isLinkHubNode({ kind: r.kind, outgoing: r.outgoing, incomingTyped: r.typed, sources: r.from?.size ?? 0 }),
      sources: r.kinds === null ? [] : [...r.kinds].sort(),
      shared: r.shared,
      ...(peers.has(r.id) ? { theirs: true as const } : {}),
    })),
    edges: ties
      .filter((t) => inMap.has(t.s) && inMap.has(t.o))
      .sort(
        (a, b) =>
          order(a.edge.v, b.edge.v) ||
          order(a.edge.s, b.edge.s) ||
          order(a.edge.o, b.edge.o) ||
          // 같은 관계가 여러 노트에서 왔다 — 출처 없는 것 먼저, 그다음 노트 이름 순.
          (a.note === null || b.note === null ? Number(a.note !== null) - Number(b.note !== null) : order(a.note, b.note)),
      )
      .map((t) => t.edge),
    totalNodes,
  };
}

/**
 * 전체 지도의 전송 꼴 (ISSUE-1853) — 되풀이되는 낱말(종류 · 동사 · 소스 · 상위분류)은 표로 한 번만 싣고, 개념과 관계는
 * 숫자 줄로 싣는다. 푸는 쪽은 콘솔의 `mapUnpack` 이다. 이름은 개념마다 하나뿐이라 관계는 그 번호로 가리킨다.
 */
export interface MapPack {
  names: string[];
  words: string[];
  sourceSets: string[][];
  /** 개념마다 넷 — 종류(words) · 관계 수 · 표시(1 링크로만 커진 이름 · 2 공유 · 4 동료) · 소스 묶음(sourceSets). */
  nodes: number[];
  /** 관계마다 여섯 — s · 동사(words) · o · 표시(1 사용자 확정 · 2 폴백 · 4 공유 · 8 동료) · 소스(words) · 상위분류(words, 없으면 -1). */
  edges: number[];
}

export function packMap(map: GraphMap): MapPack {
  const words: string[] = [];
  const wordAt = new Map<string, number>();
  const word = (w: string): number => {
    let at = wordAt.get(w);
    if (at === undefined) {
      wordAt.set(w, (at = words.length));
      words.push(w);
    }
    return at;
  };
  const sourceSets: string[][] = [];
  const setAt = new Map<string, number>();
  const at = new Map(map.nodes.map((n, i) => [n.name, i]));
  const nodes: number[] = [];
  for (const n of map.nodes) {
    const key = JSON.stringify(n.sources);
    let set = setAt.get(key);
    if (set === undefined) {
      setAt.set(key, (set = sourceSets.length));
      sourceSets.push(n.sources);
    }
    nodes.push(word(n.kind), n.degree, (n.linkHub ? 1 : 0) | (n.shared ? 2 : 0) | (n.theirs === true ? 4 : 0), set);
  }
  const edges: number[] = [];
  for (const e of map.edges) {
    const flags = (e.by === "user" ? 1 : 0) | (e.fallback ? 2 : 0) | (e.shared ? 4 : 0) | (e.theirs === true ? 8 : 0);
    edges.push(at.get(e.s) as number, word(e.v), at.get(e.o) as number, flags, word(e.src), e.family === null ? -1 : word(e.family));
  }
  return { names: map.nodes.map((n) => n.name), words, sourceSets, nodes, edges };
}

// ---- 자라는 지도 (ISSUE-1513) — 묶음이 새로 세운 관계와 그 양 끝 노드를 지도의 칸으로 싣는다 ----

/** 한 번에 싣는 노드 상한 — 넘으면 싣지 않고 `stale` 로 알린다(받는 쪽이 지도를 다시 그린다). */
export const GROWN_MAX_NODES = 600;

export interface Grown {
  nodes: MapNode[];
  /** 실린 노드 **사이**의 관계 — 새 관계와, 같은 노드 사이에 이미 있던 관계가 함께 온다(받는 쪽이 겹치는 것을 거른다). */
  edges: MapEdge[];
  totalNodes: number;
  /** 너무 많아 싣지 않았다. */
  stale: boolean;
}

/** 관계 id 들의 양 끝 노드와 그 사이의 관계. 이미 사라진 id 는 건너뛴다. 노드 칸은 `mapOf` 와 같다. */
export function grownOf(store: GraphStore, edgeIds: readonly string[], registry: Registry | null = null): Grown {
  const totalNodes = all(store, "SELECT COUNT(*) AS c FROM nodes", [])[0]?.c as number;
  const want = new Set(edgeIds);
  const ends = new Set<string>();
  if (want.size > 0) {
    for (const e of all(store, "SELECT id, s, o FROM edges", [])) {
      if (!want.has(e.id as string)) continue;
      ends.add(e.s as string);
      ends.add(e.o as string);
    }
  }
  if (ends.size === 0) return { nodes: [], edges: [], totalNodes, stale: false };
  if (ends.size > GROWN_MAX_NODES) return { nodes: [], edges: [], totalNodes, stale: true };
  const map = mapOf(store, ends.size, registry, [...ends]);
  return { nodes: map.nodes, edges: map.edges, totalNodes, stale: false };
}

// ---- 이어지는 길의 지도 재료 (ISSUE-1504) — 경로 위 노드와 그 사이의 관계를 지도의 칸으로 싣는다 ----

/** 경로들이 지나는 이름의 노드와 그 사이의 관계. 지도에 없는 노드를 더하는 재료다(받는 쪽이 겹치는 것을 거른다). */
export function pathMapOf(store: GraphStore, names: readonly string[], registry: Registry | null = null): { nodes: MapNode[]; edges: MapEdge[] } {
  const want = [...new Set(names)];
  if (want.length === 0) return { nodes: [], edges: [] };
  const ids = all(store, `SELECT id FROM nodes WHERE name IN (${want.map(() => "?").join(",")})`, want).map((r) => r.id as string);
  if (ids.length === 0) return { nodes: [], edges: [] };
  const map = mapOf(store, ids.length, registry, ids);
  return { nodes: map.nodes, edges: map.edges };
}

// ---- 지도 펼치기 (ISSUE-1505) — 한 노드에 닿은 관계를 종류 · 방향별로 세고, 지도에 더할 이웃의 재료를 싣는다 ----

/** 이웃이 이 수를 넘으면 종류를 고르지 않은 응답은 수와 차수 상위 일부만 싣는다. */
export const EXPANSION_WIDE_NEIGHBORS = 2000;
/** 넓은 노드의 종류를 고르지 않은 응답이 싣는 이웃 수. */
export const EXPANSION_WIDE_SHOWN = 200;

export interface ExpansionGroup {
  /** 상위분류 — 등록부에 없는 동사는 null 이다(폴백 관계는 「연관」). */
  family: Superclass | null;
  /** 초점에서 나가는 관계인가 들어오는 관계인가. */
  direction: "out" | "in";
  /** 관계 수. */
  count: number;
  /** 동사별 관계 수 — 수가 큰 순, 같으면 동사 순. */
  verbs: { v: string; count: number }[];
}

export interface ExpansionEdge extends MapEdge {
  direction: "out" | "in";
}

export interface Expansion {
  /** 정규명. null = 그런 노드가 없다. */
  node: string | null;
  /** 닿은 관계 수 (자기 자신을 가리키는 관계는 세지 않는다 — 펼칠 이웃이 없다). */
  total: number;
  /** 이웃 노드 수 — 관계가 여럿이어도 한 번 센다. */
  neighbors: number;
  groups: ExpansionGroup[];
  /** 실린 이웃 — 차수가 큰 순, 같으면 이름 순. 지도의 노드와 같은 칸이다. */
  nodes: MapNode[];
  /** 실린 이웃과 초점 사이의 관계. */
  edges: ExpansionEdge[];
  /** 실리지 않은 이웃이 있다 — 종류를 골라 다시 받는다. */
  truncated: boolean;
}

/** 종류 · 방향의 키 — 응답의 묶음과 `families` 인자가 같은 꼴을 쓴다. */
export const expansionKey = (family: string | null, direction: "out" | "in"): string => `${family ?? ""}|${direction}`;

/**
 * 한 노드의 펼칠 이웃 (ISSUE-1505). ⭐ 한 패스다(#546 규율) — 엣지 표를 한 번 읽어 묶음 수와 이웃의 차수 ·
 * 꼴 셈 · 소스 종류 · 공유를 함께 세고, 이웃의 이름 · 종류는 한 번의 조회로 받는다. 이웃마다의 조회가 없다.
 * `families` 를 주면 그 종류 · 방향의 이웃만 싣는다(묶음 수는 늘 전체 기준이다).
 */
export function expansionOf(
  store: GraphStore,
  name: string,
  registry: Registry | null = null,
  families: readonly string[] | null = null,
): Expansion {
  const none: Expansion = { node: null, total: 0, neighbors: 0, groups: [], nodes: [], edges: [], truncated: false };
  const q = name.trim();
  const row =
    all(store, "SELECT id, name FROM nodes WHERE name = ?", [q])[0] ??
    all(store, "SELECT n.id, n.name FROM nodes n JOIN aliases a ON a.node_id = n.id WHERE a.alias = ?", [q])[0];
  if (row === undefined) return none;
  const focus = row.id as string;
  const familyOf = new Map<string, Superclass>();
  if (registry !== null) {
    for (const v of SYSTEM_META_VERBS) familyOf.set(v.id, v.superclass);
    for (const v of registry.verbs) familyOf.set(v.id, v.superclass);
  }
  const familyAt = (v: string, fallback: unknown): Superclass | null =>
    fallback === 1 ? FALLBACK_SUPERCLASS : (familyOf.get(v) ?? null);
  const scan = all(store, "SELECT id, s, o, v, confidence, by, fallback, src_note, src_lost FROM edges", []);
  const peers = peerIds(store);
  // ① 초점에 닿은 관계 — 묶음 수와 이웃 집합.
  const groups = new Map<string, { family: Superclass | null; direction: "out" | "in"; count: number; verbs: Map<string, number> }>();
  const keysAt = new Map<string, Set<string>>(); // 이웃 → 닿은 묶음 키
  const touching: Record<string, unknown>[] = [];
  for (const e of scan) {
    const out = e.s === focus;
    if (!out && e.o !== focus) continue;
    if (e.s === e.o) continue;
    const direction = out ? "out" : "in";
    const family = familyAt(e.v as string, e.fallback);
    const key = expansionKey(family, direction);
    let g = groups.get(key);
    if (g === undefined) groups.set(key, (g = { family, direction, count: 0, verbs: new Map() }));
    g.count++;
    g.verbs.set(e.v as string, (g.verbs.get(e.v as string) ?? 0) + 1);
    const other = (out ? e.o : e.s) as string;
    let keys = keysAt.get(other);
    if (keys === undefined) keysAt.set(other, (keys = new Set()));
    keys.add(key);
    touching.push(e);
  }
  // ② 이웃의 차수 · 꼴 셈 · 소스 종류 · 공유 — 같은 줄들을 한 번 더 훑는다(조회는 늘지 않는다).
  const shares = shareSets(store);
  const kindOf = (srcNote: unknown): string =>
    typeof srcNote === "string" ? (sourceKindOfNote(srcNote) ?? MAP_SOURCE_NOTES) : MAP_SOURCE_NOTES;
  const edgeShared = (e: Record<string, unknown>): boolean =>
    typeof e.src_note === "string"
      ? e.src_lost === 0 && shares.notes.has(e.src_note)
      : shares.nodes.has(e.s as string) && shares.nodes.has(e.o as string);
  interface Tally { degree: number; outgoing: number; typed: number; from: Set<string>; kinds: Set<string>; shared: boolean }
  const tally = new Map<string, Tally>();
  for (const id of keysAt.keys()) {
    tally.set(id, { degree: 0, outgoing: 0, typed: 0, from: new Set(), kinds: new Set(), shared: shares.nodes.has(id) });
  }
  for (const e of scan) {
    const s = tally.get(e.s as string);
    const o = e.o === e.s ? undefined : tally.get(e.o as string);
    if (s === undefined && o === undefined) continue;
    const theirs = peers.has(e.id as string);
    const kind = kindOf(e.src_note);
    const shared = !theirs && edgeShared(e);
    if (s !== undefined) {
      s.degree++;
      s.outgoing++;
      if (!theirs) s.kinds.add(kind);
      if (shared) s.shared = true;
    }
    if (o !== undefined) {
      o.degree++;
      o.from.add(e.s as string);
      if (e.fallback === 0) o.typed++;
      if (!theirs) o.kinds.add(kind);
      if (shared) o.shared = true;
    }
  }
  // ③ 실을 이웃을 고른다 — 차수 상위부터. 이름 · 종류는 여기서 한 번에 받는다.
  const want = families === null ? null : new Set(families);
  let chosen = [...keysAt.keys()];
  if (want !== null) chosen = chosen.filter((id) => [...(keysAt.get(id) ?? [])].some((k) => want.has(k)));
  const cap = want === null && keysAt.size > EXPANSION_WIDE_NEIGHBORS ? EXPANSION_WIDE_SHOWN : EXPANSION_WIDE_NEIGHBORS;
  const named = new Map<string, { name: string; kind: string }>();
  for (const n of all(store, "SELECT id, name, kind FROM nodes", [])) {
    if (tally.has(n.id as string) || n.id === focus) named.set(n.id as string, { name: n.name as string, kind: n.kind as string });
  }
  const nameOf = (id: string): string => named.get(id)?.name ?? id;
  chosen.sort((a, b) => (tally.get(b)?.degree ?? 0) - (tally.get(a)?.degree ?? 0) || (nameOf(a) < nameOf(b) ? -1 : 1));
  const matched = chosen.length;
  chosen = chosen.slice(0, cap);
  const carried = new Set(chosen);
  const edges: ExpansionEdge[] = [];
  for (const e of touching) {
    const out = e.s === focus;
    const other = (out ? e.o : e.s) as string;
    if (!carried.has(other)) continue;
    const family = familyAt(e.v as string, e.fallback);
    if (want !== null && !want.has(expansionKey(family, out ? "out" : "in"))) continue;
    edges.push({
      s: nameOf(e.s as string),
      v: e.v as string,
      o: nameOf(e.o as string),
      confidence: e.confidence as number,
      by: e.by as "auto" | "user",
      fallback: e.fallback === 1,
      src: peers.has(e.id as string) ? "" : kindOf(e.src_note),
      shared: !peers.has(e.id as string) && edgeShared(e),
      family,
      direction: out ? "out" : "in",
      ...(peers.has(e.id as string) ? { theirs: true as const } : {}),
    });
  }
  edges.sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : a.s < b.s ? -1 : a.s > b.s ? 1 : a.o < b.o ? -1 : a.o > b.o ? 1 : 0));
  const order = (g: { family: Superclass | null; direction: string }): number =>
    (g.family === null ? 99 : familyRank(g.family)) * 2 + (g.direction === "out" ? 0 : 1);
  return {
    node: row.name as string,
    total: touching.length,
    neighbors: keysAt.size,
    groups: [...groups.values()]
      .sort((a, b) => order(a) - order(b))
      .map((g) => ({
        family: g.family,
        direction: g.direction,
        count: g.count,
        verbs: [...g.verbs.entries()].map(([v, count]) => ({ v, count })).sort((a, b) => b.count - a.count || (a.v < b.v ? -1 : 1)),
      })),
    nodes: chosen.map((id) => {
      const t = tally.get(id) as Tally;
      const kind = named.get(id)?.kind ?? "";
      return {
        name: nameOf(id),
        kind,
        degree: t.degree,
        linkHub: isLinkHubNode({ kind, outgoing: t.outgoing, incomingTyped: t.typed, sources: t.from.size }),
        sources: [...t.kinds].sort(),
        shared: t.shared,
        ...(peers.has(id) ? { theirs: true as const } : {}),
      };
    }),
    edges,
    truncated: matched > chosen.length || (want === null && cap === EXPANSION_WIDE_SHOWN),
  };
}

/** 노트 부분 그래프의 엣지 + 근거 발췌 (ISSUE-876). */
export interface NoteSubgraph extends Omit<ProjectionData, "edges"> {
  edges: (ProjectionData["edges"][number] & { excerpt: string | null })[];
}

/**
 * MCP `note_subgraph` 의 자리 (ISSUE-876) — 투영 데이터(정규명·별칭·이 노트 출처의 엣지)에 엣지마다
 * 근거 발췌를 붙인다. ⚠️ `projectionDataFor` 자체는 건드리지 않는다 — 그것은 옵시디언 frontmatter
 * 투영의 재료라 칸이 늘면 모든 노트가 다시 쓰일 수 있다. 읽기 표면만 넓힌다.
 */
export function noteSubgraphOf(store: GraphStore, notePath: string): NoteSubgraph {
  const data = projectionDataFor(store, notePath);
  const excerpts = new Map(
    all(
      store,
      `SELECT ns.name AS s, e.v AS v, no.name AS o, e.excerpt AS excerpt
       FROM edges e JOIN nodes ns ON ns.id = e.s JOIN nodes no ON no.id = e.o
       WHERE e.src_note = ? AND e.excerpt IS NOT NULL`,
      [notePath],
    ).map((r) => [`${r.s as string}\u0000${r.v as string}\u0000${r.o as string}`, r.excerpt as string]),
  );
  return {
    ...data,
    edges: data.edges.map((e) => ({
      ...e,
      excerpt: excerpts.get(`${e.s ?? data.node}\u0000${e.v}\u0000${e.to}`) ?? null,
    })),
  };
}
