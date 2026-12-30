// PostgreSQL 단방향 출고 (F10 · API3) — 주문형: 플러그인이 정본 델타와 투영 상태를 올리면
// 허브가 금고의 접속정보로 쓰고 버퍼를 버린다 (보관 0 — 스펙 AC30). 되읽기 0 (스펙 AC27):
// PgClient 경계는 쓰기 전용 트랜잭션 연산 하나뿐이다 — 단방향의 구조 증명. Notion 과 달리
// 원격 id 를 받을 일이 없다: 테이블 PK 가 정본 id 그 자체라 멱등 upsert 가 공짜다 (AC1).
//
// 상시 돌봄 외부 표면 상한 2 의 둘째 자리(PG 방언) — 방언은 이 모듈의 SQL 상수에만 산다.
// 전 문장이 `ontoflow` 스키마 한정이다 (AC3 · 스펙 AC35): 다른 스키마를 만지는 구문 자체가 없다.
import { superclassByVerb, type Registry } from "./registry.js";
import {
  edgeLocalId,
  nodeLocalId,
  type GraphStore,
  type ProjectionFailure,
  type ProjectionOutcome,
} from "./store.js";

export class PostgresError extends Error {
  constructor(readonly problems: string[]) {
    super(`PostgreSQL 투영 거부:\n- ${problems.join("\n- ")}`);
    this.name = "PostgresError";
  }
}

/** 지원 최저 PG 버전 (이슈 #15 정책) — 방언 확장은 칼 ② 판정 선행. */
export const PG_MIN_VERSION = 14;

// ---- 방언 표면 — 스펙 「PostgreSQL 출고 DDL」 + 멱등 upsert · id 지정 삭제뿐 ----

// 뼈대 — 스펙 DDL 그대로. IF NOT EXISTS 라 매 출고에 실어도 멱등이다: 무상태 허브에는
// 「첫 출고」 판단 자리가 없고, 빈 대상 DB 의 첫 출고가 공짜로 선다 (AC4).
export const PG_DDL: readonly string[] = [
  "CREATE SCHEMA IF NOT EXISTS ontoflow",
  `CREATE TABLE IF NOT EXISTS ontoflow.nodes(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]', props JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ontoflow.edges(
  id TEXT PRIMARY KEY, s TEXT NOT NULL, v TEXT NOT NULL, o TEXT NOT NULL,
  superclass TEXT NOT NULL, confidence REAL NOT NULL, fallback BOOLEAN NOT NULL,
  src_note TEXT, updated_at TIMESTAMPTZ NOT NULL
)`,
];

export const PG_UPSERT_NODE = `INSERT INTO ontoflow.nodes(id, name, kind, aliases, props, updated_at)
VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind,
  aliases = EXCLUDED.aliases, props = EXCLUDED.props, updated_at = EXCLUDED.updated_at`;

export const PG_UPSERT_EDGE = `INSERT INTO ontoflow.edges(id, s, v, o, superclass, confidence, fallback, src_note, updated_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT (id) DO UPDATE SET s = EXCLUDED.s, v = EXCLUDED.v, o = EXCLUDED.o,
  superclass = EXCLUDED.superclass, confidence = EXCLUDED.confidence,
  fallback = EXCLUDED.fallback, src_note = EXCLUDED.src_note, updated_at = EXCLUDED.updated_at`;

// 삭제는 우리 매핑의 id 지정뿐이다 — 사용자가 넣은 임의 행에 닿는 구문이 없다 (AC5).
export const PG_DELETE_NODE = "DELETE FROM ontoflow.nodes WHERE id = $1";
export const PG_DELETE_EDGE = "DELETE FROM ontoflow.edges WHERE id = $1";

// ---- 정본 델타 (플러그인 면) — 투영 상태와의 대조로 만든다 ----

export interface PgNodeRow {
  id: string;
  name: string;
  kind: "file" | "concept";
  aliases: string[];
  /** 정본의 props JSON 텍스트 그대로 — ::jsonb 캐스트는 SQL 이 진다. */
  props: string;
}

export interface PgEdgeRow {
  id: string;
  s: string; // 노드 id — PG 쪽에서 SQL 조인이 바로 선다
  o: string;
  verb: string;
  superclass: string; // 등록부 기준 — 소비 쪽이 동사를 몰라도 구조로 읽는다
  confidence: number;
  fallback: boolean;
  srcNote: string | null;
}

export interface PostgresDelta {
  /** 정본 전량 — upsert 가 멱등이라 변경 감지 없이 전부 싣는다 (Notion 과 같은 결정). */
  nodes: PgNodeRow[];
  edges: PgEdgeRow[];
  /** 정본에서 사라진 매핑 — 삭제 대상. "edge:" < "node:" 정렬이라 엣지가 노드보다 먼저다. */
  removals: { localId: string; remoteId: string }[];
}

const hasText = (row: unknown, keys: readonly string[]): boolean =>
  typeof row === "object" && row !== null && keys.every((k) => typeof (row as Record<string, unknown>)[k] === "string");

/**
 * 요청에 실려 온 값이 이 목적지의 델타인가 (ISSUE-2101). 플러그인 1.2.4 까지는 Notion 델타를 보냈다 — 그 행에는
 * `id` · `s` · `o` · `props` 가 없어 INSERT 가 전부 NULL 로 나갔다. 고쳐 받지 않고 거른다: 속성과 출처 노트가
 * 실려 오지 않아, 받으면 서버 동기화가 이미 채운 칸을 빈 값으로 덮는다.
 */
export function isPostgresDelta(delta: unknown): delta is PostgresDelta {
  const { nodes, edges, removals } = (delta ?? {}) as Partial<Record<keyof PostgresDelta, unknown>>;
  return (
    Array.isArray(nodes) && nodes.every((n) => hasText(n, ["id", "name", "kind", "props"])) &&
    Array.isArray(edges) && edges.every((e) => hasText(e, ["id", "s", "o", "verb"])) &&
    Array.isArray(removals) && removals.every((r) => hasText(r, ["localId", "remoteId"]))
  );
}

function allRows(store: GraphStore, sql: string): Record<string, unknown>[] {
  const stmt = store.db.prepare(sql);
  const out: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) out.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return out;
}

export function computePostgresDelta(
  store: GraphStore,
  registry: Registry,
  mapping: Record<string, string>,
): PostgresDelta {
  const superclass = superclassByVerb(registry);

  const nodes = allRows(store, "SELECT id, name, kind, props FROM nodes ORDER BY name").map(
    (r): PgNodeRow => ({
      id: r.id as string,
      name: r.name as string,
      kind: r.kind as "file" | "concept",
      aliases: [],
      props: r.props as string,
    }),
  );
  const byNodeId = new Map(nodes.map((n) => [n.id, n]));
  for (const r of allRows(store, "SELECT node_id, alias FROM aliases ORDER BY alias")) {
    byNodeId.get(r.node_id as string)?.aliases.push(r.alias as string);
  }

  const problems: string[] = [];
  const edges = allRows(
    store,
    "SELECT id, s, v, o, confidence, fallback, src_note FROM edges ORDER BY id",
  ).map((r): PgEdgeRow => {
    const verb = r.v as string;
    if (!superclass.has(verb)) problems.push(`정본의 동사가 등록부에 없습니다: ${verb}`);
    return {
      id: r.id as string,
      s: r.s as string,
      o: r.o as string,
      verb,
      superclass: superclass.get(verb) ?? "",
      confidence: r.confidence as number,
      fallback: (r.fallback as number) === 1,
      srcNote: (r.src_note as string | null) ?? null,
    };
  });
  if (problems.length > 0) throw new PostgresError([...new Set(problems)]);

  const live = new Set([...nodes.map((n) => nodeLocalId(n.id)), ...edges.map((e) => edgeLocalId(e.id))]);
  const removals = Object.keys(mapping)
    .filter((localId) => !live.has(localId))
    .sort() // "edge:" < "node:" — 엣지 삭제가 노드보다 먼저 선다
    .map((localId) => ({ localId, remoteId: mapping[localId] as string }));

  return { nodes, edges, removals };
}

// ---- 허브 면 (무상태) — POST /v1/project/postgres 의 판정 ----

export interface PgStatement {
  sql: string;
  params: readonly unknown[];
  /** 실패 기록이 가리킬 항목 — DDL 문장에는 없다. */
  localId?: string;
}

// 전송 오류 — 어댑터가 던진다. status 0 = 접속·전송 단절 (AC2 의 「PG 접속 불가」), 그 밖은
// 어댑터 분류 코드. failedIndex 는 멈춘 문장의 자리 — 실패 기록의 localId 가 된다.
export class PgApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly failedIndex?: number,
  ) {
    super(message);
    this.name = "PgApiError";
  }
}

// 쓰기 전용·단일 연산 — 문장 전부를 한 트랜잭션으로, 전부 아니면 전무. 롤백은 어댑터 계약이고
// 실패는 PgApiError 로 던진다. 읽기 연산이 없는 것이 되읽기 0 의 구조 증명이다 (스펙 AC27).
export interface PgClient {
  transact(statements: readonly PgStatement[]): Promise<void>;
}

// 무상태 — 등록부·델타·매핑 전부 요청에 실려 온다. 접속정보는 이 입력에 없다:
// 어댑터(금고 → PG 커넥션 조립)가 들고, 판정은 결과값 밖에 아무것도 남기지 않는다.
export interface PostgresProjectionInput {
  registry: Registry;
  delta: PostgresDelta;
  mapping: Record<string, string>;
}

export interface PostgresProjectionResult {
  written: { upsertedNodes: number; upsertedEdges: number; deleted: number };
  /** 매핑에 없던 항목 — remoteId 는 곧 정본 id 다 (PK 를 우리가 정하므로). */
  newMappings: { localId: string; remoteId: string }[];
  /** 덮어쓰기분 — synced_at 갱신 대상. */
  syncedLocalIds: string[];
  /** 삭제 완료분 — 매핑 삭제 대상. 이미 없던 행의 DELETE 도 무해라 항상 전량이다. */
  removedLocalIds: string[];
  /** 트랜잭션 중단 — 전부 롤백됐으므로 부분 반영이 없다. null 이면 완주다. */
  failure: ProjectionFailure | null;
}

function validateInput(input: PostgresProjectionInput): void {
  const verbs = superclassByVerb(input.registry);
  const unknown = [
    ...new Set(input.delta.edges.filter((e) => !verbs.has(e.verb)).map((e) => e.verb)),
  ];
  if (unknown.length > 0) {
    throw new PostgresError(unknown.map((v) => `델타의 동사가 등록부 밖입니다: ${JSON.stringify(v)}`));
  }
}

// 출고 한 번의 문장 전부 — 뼈대 → 노드 upsert → 엣지 upsert → 매핑 기준 삭제(엣지 먼저).
// 순수·결정적이다: 같은 입력은 같은 문장이고, 감사·어댑터 테스트가 이 목록을 그대로 쓴다.
export function buildPostgresStatements(input: PostgresProjectionInput, now: string): PgStatement[] {
  const statements: PgStatement[] = PG_DDL.map((sql) => ({ sql, params: [] }));
  for (const n of input.delta.nodes) {
    statements.push({
      sql: PG_UPSERT_NODE,
      params: [n.id, n.name, n.kind, JSON.stringify(n.aliases), n.props, now],
      localId: nodeLocalId(n.id),
    });
  }
  for (const e of input.delta.edges) {
    statements.push({
      sql: PG_UPSERT_EDGE,
      params: [e.id, e.s, e.verb, e.o, e.superclass, e.confidence, e.fallback, e.srcNote, now],
      localId: edgeLocalId(e.id),
    });
  }
  for (const r of input.delta.removals) {
    statements.push({
      sql: r.localId.startsWith("edge:") ? PG_DELETE_EDGE : PG_DELETE_NODE,
      params: [r.remoteId],
      localId: r.localId,
    });
  }
  return statements;
}

// 출고 판정 — 한 트랜잭션의 전부 아니면 전무라 Notion 식 항목 보류·재개 커서가 없다:
// 실패면 매핑 변화 0 으로 기록만 남기고, 다음 출고가 같은 전량을 다시 민다 (멱등이라 무해).
// 원격에서 사용자가 지운 행도 upsert 가 되살린다 — 단방향의 끝 집행.
export async function projectToPostgres(
  client: PgClient,
  input: PostgresProjectionInput,
  now: () => string = () => new Date().toISOString(),
): Promise<PostgresProjectionResult> {
  validateInput(input);
  const result: PostgresProjectionResult = {
    written: { upsertedNodes: 0, upsertedEdges: 0, deleted: 0 },
    newMappings: [],
    syncedLocalIds: [],
    removedLocalIds: [],
    failure: null,
  };
  const { nodes, edges, removals } = input.delta;
  if (nodes.length === 0 && edges.length === 0 && removals.length === 0) {
    return result; // 빈 델타 — 호출 0
  }

  const at = now();
  const statements = buildPostgresStatements(input, at);
  try {
    await client.transact(statements);
  } catch (e) {
    if (!(e instanceof PgApiError)) throw e; // 그 밖의 예외는 버그라 그대로 던진다
    result.failure = {
      at,
      localId:
        e.failedIndex === undefined
          ? "(접속)"
          : statements[e.failedIndex]?.localId ?? "(뼈대)",
      status: e.status,
    };
    return result; // 롤백됐으니 매핑 변화도 0 이다 — 정본 불변·유실 0 (AC2)
  }

  for (const n of nodes) {
    const localId = nodeLocalId(n.id);
    if (input.mapping[localId] === undefined) result.newMappings.push({ localId, remoteId: n.id });
    else result.syncedLocalIds.push(localId);
    result.written.upsertedNodes++;
  }
  for (const e of edges) {
    const localId = edgeLocalId(e.id);
    if (input.mapping[localId] === undefined) result.newMappings.push({ localId, remoteId: e.id });
    else result.syncedLocalIds.push(localId);
    result.written.upsertedEdges++;
  }
  result.removedLocalIds = removals.map((r) => r.localId);
  result.written.deleted = removals.length;
  return result;
}

// 출고 결과 → 투영 상태 반영분 (store.recordProjectionResult 의 입력).
export function toProjectionOutcome(result: PostgresProjectionResult): ProjectionOutcome {
  return {
    newMappings: result.newMappings,
    syncedLocalIds: result.syncedLocalIds,
    removedLocalIds: result.removedLocalIds,
    failure: result.failure,
  };
}
