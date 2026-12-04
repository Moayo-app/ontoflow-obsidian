// PG 정본 (ISSUE-63) — 사용자 소유 PostgreSQL 을 정본 꼴로 승격한다 (#53 2차 결의 ②).
// 꼴: 「보관은 PG, 판정은 기존 작업본」 — 연산은 전부 기존 sql.js 판정 엔진(store.ts 등)의
// 메모리 작업본에서 돌고, 이 모듈은 PG ↔ 작업본의 적재(load)·반영(flush)만 든다. SQLite
// 정본과 같은 코드가 돌아서 등가(AC1)가 구조로 성립하고, 충돌 규칙(사용자 편집 항상 승 —
// AC2)도 applyPatch 그대로다.
//
// 경계: 이 모듈은 투영 클라이언트(postgres.ts — 쓰기 전용, 되읽기 0 구조 증명)와 물리적으로
// 분리된 **정본 경계**다 — 정본 조회는 되읽기가 아니라 정본의 본령이다. 두 모듈은 서로를
// 모른다. 스키마 분리(#53 조직 결의 ⓒ): 개인 `ontoflow`, 조직 구성원 `ontoflow_<구성원>` —
// 자리만 조직, 정본은 개인 소유 그대로.
//
// ⭕ 예외 하나 (ISSUE-1082): 원격 MCP 의 읽기 도구는 전량 적재를 타지 않는다 — 이 파일 끝의 「부분 적재」 절이
// 그 질문이 닿는 부분만 읽어 **부분 덤프**를 만들고, 같은 `restoreCanonical` · 같은 판정 엔진이 그 위에서
// 돈다. 쓰기 길(flush)은 rev 가드 전량 치환이 계약이라 그대로다.
//
// 반쪽 커밋 0 (AC5): flush 는 rev 낙관적 잠금 가드를 단 단일 트랜잭션 — 가드 불일치·전송
// 실패는 전량 롤백 + 명시 오류다. 모아요 보관 0 (AC3): 적재·반영 전부 사용자 PG 와 허브
// 처리 버퍼 사이만 오간다 — 허브에 앉는 영속 상태가 없다.
// noteName — 투영(project.ts)의 「경로 → 노트 이름」과 같은 식이다. 정본 경계는 투영 모듈을 모르므로 수집 쪽 것을 쓴다
// (두 식이 갈리면 부분 적재 등가 시험이 선다 — 이름으로 찾는 노트).
import { noteName } from "./collect.js";
import type { NodeHit } from "./node-props.js";
import { parseNodeProps } from "./node-props.js";
import { isIdentifierPrefixVariant } from "./normalize.js";
import { parseRegistry, serializeRegistry, SEED_REGISTRY, type Registry } from "./registry.js";
import { openWorkingStore, type FileIo, type GraphStore } from "./store.js";

export class PgStoreError extends Error {
  constructor(
    readonly status: number,
    readonly problems: string[],
  ) {
    super(`PG 정본 거부 (${status}):\n- ${problems.join("\n- ")}`);
    this.name = "PgStoreError";
  }
}

// ---- 스키마 이름 (#53 조직 결의 ⓒ) ----

/**
 * 개인 `ontoflow` 또는 조직 구성원 `ontoflow_<구성원>` — 그 밖은 최소 스코프 초과다.
 * ⚠️ 하이픈 불허 (#426) — 스키마는 SQL 에 비인용 식별자로 보간되는데 PostgreSQL 비인용
 * 식별자는 하이픈을 받지 않는다. 계정 id(UUID)의 하이픈은 memberSchema 가 접는다.
 */
export const CANONICAL_SCHEMA_SHAPE = /^ontoflow(_[a-z0-9][a-z0-9_]{0,60})?$/;

export function assertCanonicalSchema(schema: string): void {
  if (!CANONICAL_SCHEMA_SHAPE.test(schema)) {
    throw new PgStoreError(422, [
      `정본 스키마는 ontoflow 또는 ontoflow_<구성원> 꼴이어야 한다: ${JSON.stringify(schema)}`,
    ]);
  }
}

// ---- 멤버 스키마 (ISSUE-234 AC1) — 합류 확정(동의 포함) 시점의 자리 만들기 ----

/** 조직 공용 스키마 (#191 ② — 등록부·사건 로그의 자리). 멤버 스키마가 아니다. */
export const ORG_SCHEMA = "ontoflow_org";

/**
 * 업무 레코드 그래프 스키마 (ISSUE-926 · #912 — 워크스페이스 소유 자리). 워크스페이스 사용자
 * 데이터베이스 안의 예약 이름이다 — 멤버 스키마(`ontoflow_<계정>`)도 공용 `ontoflow_org` 도 아니다.
 * 계정 id 는 UUID 라 이 이름으로 접힐 수 없지만, ORG_SCHEMA 와 같은 결로 memberSchema 가 막는다.
 */
export const BUSINESS_GRAPH_SCHEMA = "ontoflow_business_records";

/**
 * 계정 id → 멤버 스키마 이름. 규칙은 CANONICAL_SCHEMA_SHAPE 하나 + 공용 자리 예약이다.
 * 계정 id 는 UUID(하이픈 포함)라 그대로는 비인용 식별자가 못 된다 — 하이픈만 `_` 로 접는다
 * (#426 · 스키마 모양 결의 #53 ⓒ 무변). UUID 에는 `_` 가 없어 접힘이 충돌을 만들지 않는다.
 */
export function memberSchema(accountId: string): string {
  const id = accountId.trim().toLowerCase().replace(/-/g, "_");
  const schema = `ontoflow_${id}`;
  if (id.length === 0 || !CANONICAL_SCHEMA_SHAPE.test(schema)) {
    throw new PgStoreError(422, [`멤버 스키마를 만들 수 없는 계정 id 다: ${JSON.stringify(accountId)}`]);
  }
  if (schema === ORG_SCHEMA) {
    throw new PgStoreError(422, [`예약된 자리다 — ${ORG_SCHEMA} 는 조직 공용 스키마라 멤버가 쓸 수 없다`]);
  }
  if (schema === BUSINESS_GRAPH_SCHEMA) {
    throw new PgStoreError(422, [`예약된 자리다 — ${BUSINESS_GRAPH_SCHEMA} 는 업무 레코드 그래프라 멤버가 쓸 수 없다`]);
  }
  return schema;
}

// ---- PG 세션 경계 — 정본이므로 읽기·쓰기 둘 다 있다 (투영 PgClient 와 별개 인터페이스) ----

export interface PgStatement {
  sql: string;
  params?: unknown[];
}

export interface PgCanonicalSession {
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  /**
   * 단일 트랜잭션 — 전부 아니면 전무. guard 가 있으면 트랜잭션 안에서 먼저 돌려
   * 행이 0 이면 전량 롤백하고 409 로 던진다 (rev 낙관적 잠금 — AC5).
   */
  transact(statements: readonly PgStatement[], guard?: PgStatement): Promise<void>;
}

// ---- 정본 덤프 — PG ↔ 작업본의 운반 꼴 ----

export const CANONICAL_DUMP_SCHEMA = 1;

export interface CanonicalDump {
  schema: typeof CANONICAL_DUMP_SCHEMA;
  /** 낙관적 잠금 카운터 — flush 는 이 값을 가드로 걸고 +1 한다. */
  rev: number;
  /** 동사 등록부 — 정본의 일부로 PG 에 산다 (AC4). vault 파일은 세션 작업 사본일 뿐이다. */
  registryYml: string;
  nodes: { id: string; name: string; kind: string; path: string | null; props: string }[];
  aliases: { node_id: string; alias: string }[];
  edges: {
    id: string;
    s: string;
    v: string;
    o: string;
    confidence: number;
    fallback: number;
    by: string;
    src_note: string | null;
    src_lost: number;
    origin: string;
    /**
     * 근거 발췌 (ISSUE-876) — 위키링크 엣지의 원문 줄. 옛 덤프(옛 플러그인)엔 칸 자체가 없다:
     * 부재는 「모른다」이지 「없다」가 아니라서, flush 가 PG 에 있던 값을 잇는다.
     */
    excerpt?: string | null;
  }[];
  distinctions: { a: string; b: string }[];
  projections: { dest: string; local_id: string; remote_id: string; synced_at: string }[];
  meta: { key: string; value: string }[];
  /** 공유 1비트 (ISSUE-234 · #191 ⑦) — 판단 레이어라 정본에 산다. 옛 덤프엔 없다: 부재 = 공유 0. */
  shares?: { kind: string; ref: string; shared_at: string }[];
}

function rows(store: GraphStore, sql: string): Record<string, unknown>[] {
  const stmt = store.db.prepare(sql);
  try {
    const out: Record<string, unknown>[] = [];
    while (stmt.step()) out.push(stmt.getAsObject());
    return out;
  } finally {
    stmt.free();
  }
}

/** 작업본 → 덤프 — 결정적 순서(키 정렬)라 같은 상태는 같은 덤프다. */
export function dumpCanonical(store: GraphStore, registry: Registry, rev: number): CanonicalDump {
  return {
    schema: CANONICAL_DUMP_SCHEMA,
    rev,
    registryYml: serializeRegistry(registry),
    nodes: rows(store, "SELECT id, name, kind, path, props FROM nodes ORDER BY id") as CanonicalDump["nodes"],
    aliases: rows(store, "SELECT node_id, alias FROM aliases ORDER BY node_id, alias") as CanonicalDump["aliases"],
    edges: rows(
      store,
      "SELECT id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt FROM edges ORDER BY id",
    ) as CanonicalDump["edges"],
    distinctions: rows(store, "SELECT a, b FROM distinctions ORDER BY a, b") as CanonicalDump["distinctions"],
    projections: rows(
      store,
      "SELECT dest, local_id, remote_id, synced_at FROM projections ORDER BY dest, local_id",
    ) as CanonicalDump["projections"],
    meta: rows(store, "SELECT key, value FROM meta ORDER BY key") as CanonicalDump["meta"],
    shares: rows(store, "SELECT kind, ref, shared_at FROM shares ORDER BY kind, ref") as CanonicalDump["shares"],
  };
}

// ---- 정본 행 검증 (ISSUE-569) — 닫힌 enum·범위를 작업본 DDL(store.ts 의 CHECK)과 한 벌로
// 미리 검사한다. 정본 PG 는 사용자 소유·사용자 편집 항상 승이라 비정형 행이 손편집 한 줄로
// 들어올 수 있는데, PG 쪽 DDL 엔 CHECK 가 없어 flush 는 받아 두고, 모든 읽기(지도·인사이트·
// 검색)가 작업본 INSERT 의 CHECK 에서 맨 500 으로 죽었다. 수리는 「두 문이 같은 잣대」 —
// flush 는 쓰기 전에, restore 는 작업본을 세우기 전에 같은 검사로 행을 짚어 422 를 낸다.

/**
 * 수신함 캡처 본문의 상한 (보안 리뷰 P6 ③). 1MB — 긴 회의록·웹 클립 한 장을 넉넉히 덮고,
 * 제공 자리(모아요 공유 Postgres)를 한 호출로 채울 수는 없는 자리다. 전송단 상한(32MB)은
 * 「더 크게는 못 보낸다」만 말하므로 여기가 캡처의 문이다.
 */
const INBOX_MD_CHARS_CAP = 1_000_000;

const NODE_KINDS = new Set(["file", "concept"]);
const EDGE_BY = new Set(["auto", "user"]);
const EDGE_ORIGINS = new Set(["extract", "wikilink", "manual"]);
const PROJECTION_DESTS = new Set(["notion", "postgres"]);
const SHARE_KINDS = new Set(["note", "node"]);
/** 문제 행 나열 상한 — 전부 실으면 손편집 대량 오염에서 응답이 로그가 된다. */
const ROW_PROBLEM_CAP = 8;

export function assertCanonicalRows(dump: CanonicalDump): void {
  const problems: string[] = [];
  for (const n of dump.nodes) {
    if (!NODE_KINDS.has(n.kind)) {
      problems.push(`nodes id=${n.id}: kind '${n.kind}' — 'file' 또는 'concept' 만 받는다`);
    }
  }
  for (const e of dump.edges) {
    if (!(typeof e.confidence === "number" && e.confidence >= 0 && e.confidence <= 1)) {
      problems.push(`edges id=${e.id}: confidence '${String(e.confidence)}' — 0~1 범위여야 한다`);
    }
    if (!EDGE_BY.has(e.by)) problems.push(`edges id=${e.id}: by '${e.by}' — 'auto' 또는 'user' 만 받는다`);
    if (!EDGE_ORIGINS.has(e.origin)) {
      problems.push(`edges id=${e.id}: origin '${e.origin}' — 'extract'·'wikilink'·'manual' 만 받는다`);
    }
  }
  for (const pr of dump.projections) {
    if (!PROJECTION_DESTS.has(pr.dest)) {
      problems.push(`projections local_id=${pr.local_id}: dest '${pr.dest}' — 'notion' 또는 'postgres' 만 받는다`);
    }
  }
  for (const sh of dump.shares ?? []) {
    if (!SHARE_KINDS.has(sh.kind)) {
      problems.push(`shares ref=${sh.ref}: kind '${sh.kind}' — 'note' 또는 'node' 만 받는다`);
    }
  }
  if (problems.length > 0) {
    const shown = problems.slice(0, ROW_PROBLEM_CAP);
    if (problems.length > shown.length) shown.push(`외 ${problems.length - shown.length}건 — 정본 행을 교정한 뒤 다시 시도한다`);
    throw new PgStoreError(422, ["정본 행이 깨져 있다 — 아래 행을 교정해야 한다", ...shown]);
  }
}

/** 덤프 → 작업본 — 기존 판정 엔진(applyPatch·projectionDataFor·…)이 그대로 도는 자리다. */
export async function restoreCanonical(
  io: FileIo,
  dump: CanonicalDump,
): Promise<{ store: GraphStore; registry: Registry }> {
  if (dump.schema !== CANONICAL_DUMP_SCHEMA) {
    throw new PgStoreError(422, [`덤프 스키마가 맞지 않는다 (기대 ${CANONICAL_DUMP_SCHEMA})`]);
  }
  assertCanonicalRows(dump); // 손편집 비정형 행 — 작업본 CHECK 의 맨 500 대신 행을 짚는 422 (ISSUE-569)
  const registry = parseRegistry(dump.registryYml);
  const store = await openWorkingStore(io);
  const db = store.db;
  db.exec("BEGIN");
  try {
    db.run("DELETE FROM meta"); // 빈 작업본의 씨앗 메타는 덤프가 대체한다
    for (const n of dump.nodes) {
      db.run("INSERT INTO nodes(id, name, kind, path, props) VALUES (?,?,?,?,?)", [
        n.id,
        n.name,
        n.kind,
        n.path,
        n.props,
      ]);
    }
    for (const a of dump.aliases) db.run("INSERT INTO aliases(node_id, alias) VALUES (?,?)", [a.node_id, a.alias]);
    for (const e of dump.edges) {
      db.run(
        "INSERT INTO edges(id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null],
      );
    }
    for (const d of dump.distinctions) db.run("INSERT INTO distinctions(a, b) VALUES (?,?)", [d.a, d.b]);
    for (const pr of dump.projections) {
      db.run("INSERT INTO projections(dest, local_id, remote_id, synced_at) VALUES (?,?,?,?)", [
        pr.dest,
        pr.local_id,
        pr.remote_id,
        pr.synced_at,
      ]);
    }
    for (const m of dump.meta) db.run("INSERT INTO meta(key, value) VALUES (?,?)", [m.key, m.value]);
    for (const sh of dump.shares ?? []) {
      db.run("INSERT INTO shares(kind, ref, shared_at) VALUES (?,?,?)", [sh.kind, sh.ref, sh.shared_at]);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    // 실패한 작업본도 닫는다 (ISSUE-882) — 호출자에게 돌아가지 않는 작업본은 닫을 사람이 없다.
    db.close();
    // 뒷문 (ISSUE-569) — enum 검사 밖의 제약 위반(이름 UNIQUE·논리 엣지 중복 등)도 사용자
    // 데이터의 꼴 문제다: 맨 500 대신 422 로 원문 메시지를 실어 교정 좌표를 준다.
    if (e instanceof PgStoreError) throw e;
    throw new PgStoreError(422, [
      "정본 복원이 실패했다 — 정본 행의 제약 위반이다 (행을 교정한 뒤 다시 시도한다)",
      String(e instanceof Error ? e.message : e),
    ]);
  }
  return { store, registry };
}

/**
 * 작업본을 세워 `fn` 에 빌려주고, 끝나면 **반드시 닫는다** (ISSUE-882).
 *
 * ⚠️ sql.js 는 wasm 힙이라 참조를 놓는 것만으로는 메모리가 돌아오지 않는다 — `db.close()` 가
 *    있어야 그 페이지가 다음 작업본에 재사용된다. 허브는 요청마다 작업본을 세우는데 15곳 중
 *    1곳만 닫아, 단일 1 GB 태스크의 메모리가 요청마다 계단처럼 쌓이고 배포 때만 내려왔다
 *    (실측: 노드 5천 그래프 호출당 +4.7 MB · 강제 GC 후에도 무변).
 * ⇒ 요청 수명의 작업본은 이 함수(또는 지연판 `lazyRestoredCanonical`)로만 연다. `fn` 밖으로
 *   작업본을 들고 나가지 않는다 — 닫힌 뒤의 사용은 sql.js 가 던진다.
 */
export async function withRestoredCanonical<T>(
  io: FileIo,
  dump: CanonicalDump,
  fn: (work: { store: GraphStore; registry: Registry }) => Promise<T> | T,
): Promise<T> {
  const work = await restoreCanonical(io, dump);
  try {
    return await fn(work);
  } finally {
    work.store.db.close();
  }
}

/**
 * 지연 작업본 — 처음 `get()` 할 때 세우고, `close()` 가 닫는다 (ISSUE-882).
 * 원격 MCP 처럼 한 요청 안에서 **쓸지 안 쓸지 모르는** 자리의 몫이다: initialize·tools/list
 * 는 적재 없이 서야 하고(금고 없이도 연결 확인이 된다), 도구 호출은 같은 작업본 하나를 본다.
 * `close()` 는 멱등이고, 아직 세우는 중이면 끝나길 기다려 닫는다 · 적재 실패는 삼킨다.
 */
export function lazyRestoredCanonical(
  io: FileIo,
  loadDump: () => Promise<CanonicalDump>,
): { get(): Promise<{ store: GraphStore; registry: Registry }>; close(): Promise<void> } {
  let pending: Promise<{ store: GraphStore; registry: Registry }> | null = null;
  let closed = false;
  return {
    get() {
      if (closed) return Promise.reject(new Error("작업본이 이미 닫혔다"));
      pending ??= loadDump().then((dump) => restoreCanonical(io, dump));
      return pending;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (pending === null) return;
      const work = await pending.catch(() => null);
      work?.store.db.close();
    },
  };
}

// ---- PG DDL — 정본 테이블은 canonical_* 로, 투영 테이블(ontoflow.nodes/edges)과 같은
// 스키마에 있어도 충돌하지 않는다 ----

const TABLES = ["nodes", "aliases", "edges", "distinctions", "projections", "meta", "shares"] as const;

function ddl(schema: string): PgStatement[] {
  const s = schema;
  return [
    { sql: `CREATE SCHEMA IF NOT EXISTS ${s}` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_nodes(
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, path TEXT, props TEXT NOT NULL DEFAULT '{}')`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_aliases(node_id TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY(node_id, alias))`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_edges(
        id TEXT PRIMARY KEY, s TEXT NOT NULL, v TEXT NOT NULL, o TEXT NOT NULL,
        confidence REAL NOT NULL, fallback INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL,
        src_note TEXT, src_lost INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL)`,
    },
    // 근거 발췌 (ISSUE-876) — 가산 칸. 옛 행은 NULL(발췌 없음)로 남고 재추출·재수집을 강제하지 않는다.
    { sql: `ALTER TABLE ${s}.canonical_edges ADD COLUMN IF NOT EXISTS excerpt TEXT` },
    // 부분 적재의 색인 (ISSUE-1082) — 원격 MCP 읽기가 「그 노드에 닿은 엣지」「그 노트에서 나온 엣지」
    // 「그 별칭 · 그 경로의 노드」를 표 전체 훑기 없이 집는다. 멱등이고, 이미 선 표에는 첫 적재가 한 번 세운다.
    { sql: `CREATE INDEX IF NOT EXISTS canonical_edges_s_idx ON ${s}.canonical_edges(s)` },
    { sql: `CREATE INDEX IF NOT EXISTS canonical_edges_o_idx ON ${s}.canonical_edges(o)` },
    { sql: `CREATE INDEX IF NOT EXISTS canonical_edges_src_note_idx ON ${s}.canonical_edges(src_note)` },
    { sql: `CREATE INDEX IF NOT EXISTS canonical_nodes_path_idx ON ${s}.canonical_nodes(path)` },
    { sql: `CREATE INDEX IF NOT EXISTS canonical_aliases_alias_idx ON ${s}.canonical_aliases(alias)` },
    { sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_distinctions(a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY(a, b))` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_projections(
        dest TEXT NOT NULL, local_id TEXT NOT NULL, remote_id TEXT NOT NULL, synced_at TEXT NOT NULL, PRIMARY KEY(dest, local_id))`,
    },
    { sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_shares(
        kind TEXT NOT NULL, ref TEXT NOT NULL, shared_at TEXT NOT NULL, PRIMARY KEY(kind, ref))`,
    },
    {
      // 수집함 (#81) — 원격 MCP 캡처의 보류함: 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 —
      // 반영이 메일함을 지우지 않는다). 비우는 쪽은 플러그인(드레인 → vault 수집함)이다.
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_inbox(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, md TEXT NOT NULL, captured_at TEXT NOT NULL)`,
    },
    {
      // 허브 구동 당김 장부 (ISSUE-494) — 플러그인의 sources.json 과 같은 몫(증분 커서 + 본문
      // 캐시)이 사용자 자리에 산다: 허브 보관 0 그대로, 소유·반출·소멸이 자리와 운명을 같이한다.
      // 덤프·flush 전량 교체의 밖이다 (TABLES 비포함) — 자리 이관에 안 실리면 다음 당김이 전량
      // 재대조로 자가 복구한다(같은 달 재추출은 무소비 장부가 막는다 — #193 유지권).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.hub_pull_state(
        id INTEGER PRIMARY KEY, doc TEXT NOT NULL, saved_at TEXT NOT NULL)`,
    },
    {
      // 정리 제안 보류함 (ISSUE-556) — 임계 미만 병합 후보(검토함 S2 의 분모 압축 착지).
      // 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 — 수집함과 같은 결: 반영이 보류함을 지우지
      // 않는다). 평결의 영속 자리는 이 표가 아니다 — 합치기 = 별칭(+병합 수술), 아니요 = 분리
      // 박제(canonical_distinctions): 정규화가 그 둘을 이미 다시 묻지 않으므로(별칭 히트·후보
      // 제외 AC5), 평결난 행은 지우기만 하면 재생성이 구조적으로 없다. 평결 밖에서 행이 지워지는
      // 길은 당김 끝 다듬기 하나다(ISSUE-1068 `pruneMergeProposalsPg` — 묻지 않을 꼴 · 대상 소멸).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_proposals(
        name TEXT NOT NULL, node TEXT NOT NULL, confidence REAL NOT NULL, at TEXT NOT NULL, PRIMARY KEY(name, node))`,
    },
    {
      // 표 칼럼의 엣지 후보 보류함 (#679 ②) — 「담당」 칼럼의 값들이 이미 노드라면 가리킴일
      // 수 있다. **자동 승격 0**(#540) 이라 수락 전까지 엣지는 서지 않고, 카드는 **칼럼 하나에
      // 한 장**이다(행 단위면 1,000장이 된다). 덤프·flush 전량 교체의 밖이다 (TABLES 비포함).
      // `declined` 는 기각의 기록이다 — 같은 표를 다시 들여도 그 칼럼은 다시 묻지 않는다
      // (검토 큐의 규율 「기각은 기록이다」 · review.ts AC6 와 같은 결). 기각하면 쌍 꾸러미는
      // 비운다: 묻지 않을 것의 본문을 들고 있을 이유가 없다.
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_table_edges(
        col TEXT PRIMARY KEY, pairs TEXT NOT NULL, rows INTEGER NOT NULL,
        at TEXT NOT NULL, declined INTEGER NOT NULL DEFAULT 0)`,
    },
    {
      // 타이핑 제안 보류함 ([#675](https://github.com/Moayo-app/OntoFlow/issues/675) ①) —
      // 「이 위키링크는 어떤 관계인가」. 플러그인은 vault 의 review-queue.json 에 이것을 쌓지만,
      // 옵시디언을 쓰지 않는 사용자에게는 쌓일 자리가 없어 허브 당김이 **세기만 하고 버렸다**.
      // 보류함이 사용자 자리에 서면 콘솔이 그 판정을 받을 수 있다. 덤프·flush 전량 교체의
      // 밖이다 (TABLES 비포함 — 병합 보류함과 같은 결).
      // `resolved` 는 **확정한 지식**의 꼴이다 — 수락이든 기각이든 다시 묻지 않는다(재추출로
      // 되살아나지 않는다 · review.ts AC6 와 같은 규율). `verb` 는 수락 때 사람이 고른 동사다
      // (기각이면 NULL): 무엇을 물었고 무엇으로 답했는지가 한 행에 남는다.
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_typing_proposals(
        s TEXT NOT NULL, o TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0, verb TEXT, excerpt TEXT, PRIMARY KEY(s, o, note))`,
    },
    {
      // 발췌 칸의 소급 (ISSUE-853) — 위 CREATE IF NOT EXISTS 는 이미 선 테이블에 칸을 더하지
      // 못한다. ADD COLUMN IF NOT EXISTS 라 멱등이고, 옛 행은 NULL(발췌 없음)로 남는다.
      sql: `ALTER TABLE ${s}.canonical_typing_proposals ADD COLUMN IF NOT EXISTS excerpt TEXT`,
    },
    {
      // 승격 후보 칸 (ISSUE-857) — 폴백 엣지에 기계가 댄 닫힌 동사(`suggested_verb`)와 그 근거인
      // 동사 원문(`verb_raw`). `verb`(사람이 고른 동사)와 다른 칸이다: 무엇을 권했고 무엇으로
      // 답했는지가 한 행에 갈라 남는다. 옛 행·위키링크 행은 NULL 이다. 발췌 칸과 같은 소급 꼴.
      sql: `ALTER TABLE ${s}.canonical_typing_proposals ADD COLUMN IF NOT EXISTS suggested_verb TEXT`,
    },
    {
      sql: `ALTER TABLE ${s}.canonical_typing_proposals ADD COLUMN IF NOT EXISTS verb_raw TEXT`,
    },
    {
      // 재부상 평결 박제 (#799) — 콘솔 모순 평결(한쪽 철회·둘 다 유지)의 지문이 남아 같은
      // 발견이 다시 서지 않는다(재노출 0 — review.ts 큐의 규율을 사용자 자리로 옮긴 꼴).
      // 철회는 정본 엣지를 걷지만, 재추출이 같은 엣지를 되살려도 이 지문이 화면 재노출을
      // 막는다. 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 — 보류함들과 같은 결).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_inference_verdicts(
        fingerprint TEXT PRIMARY KEY, verdict TEXT NOT NULL, at TEXT NOT NULL)`,
    },
    {
      // 동사 제안 보류함 (#675 ① — 같은 결) — 등록부 밖 관계 원문의 **관측**이 쌓이는 자리다.
      // 수명주기는 registry.ts 의 그것 그대로다: 같은 원문이 PROPOSAL_THRESHOLD 회 이상
      // 관측돼야 사람 앞에 선다(`seen`). 한 번 본 것으로 사람을 부르지 않는다.
      // `notes` 는 「어디서 봤나」 몇 개(JSON 배열 · 상한) — 카드가 근거를 보일 재료다.
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_verb_proposals(
        verb_raw TEXT PRIMARY KEY, superclass TEXT NOT NULL, notes TEXT NOT NULL,
        seen INTEGER NOT NULL, at TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0)`,
    },
    {
      // 동사 관측의 끝점 귀속 (ISSUE-856 — #853 이 미뤄 둔 허브 몫) — 원문이 선 폴백 엣지의
      // (노트, s, o). 확정 순간의 재적용 대상이다. 위 보류함의 `notes`(상한 JSON)와 달리 행이라
      // 당김을 건너 쌓여도 덮이지 않는다(ON CONFLICT DO NOTHING). 평결이 나면 그 원문 행을 걷는다.
      // 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 — 보류함들과 같은 결).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.canonical_verb_proposal_pairs(
        verb_raw TEXT NOT NULL, note TEXT NOT NULL, s TEXT NOT NULL, o TEXT NOT NULL,
        PRIMARY KEY(verb_raw, note, s, o))`,
    },
  ];
}

/**
 * 정본 표 · 색인 보증 — 멱등. 적재(`loadCanonicalFromPg`)와 부분 적재(이 파일 끝 · ISSUE-1082)가
 * 같은 DDL 을 지난다: 빈 DB 의 첫 읽기가 정본의 탄생이라는 계약이 어느 길로 와도 같다.
 */
export async function ensureCanonicalSchema(session: PgCanonicalSession, schema: string): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
}

/** 멤버 스키마 프로비저닝 (AC1) — ddl 이 멱등이라 재호출·선적재와 무해하게 겹친다. */
export async function provisionMemberSchema(
  session: PgCanonicalSession,
  accountId: string,
): Promise<{ schema: string }> {
  const schema = memberSchema(accountId);
  await session.transact(ddl(schema));
  return { schema };
}

// ---- 적재 (PG → 덤프) ----

export async function loadCanonicalFromPg(session: PgCanonicalSession, schema: string): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema)); // 빈 DB 의 첫 적재가 정본의 탄생이다 — 멱등
  const s = schema;
  const meta = (await session.query(`SELECT key, value FROM ${s}.canonical_meta ORDER BY key`)) as {
    key: string;
    value: string;
  }[];
  const metaMap = new Map(meta.map((m) => [m.key, m.value]));
  const rev = Number(metaMap.get("rev") ?? "0");
  if (!Number.isInteger(rev) || rev < 0) throw new PgStoreError(422, [`rev 가 수가 아니다: ${metaMap.get("rev")}`]);
  const registryYml = metaMap.get("registry_yml") ?? serializeRegistry(SEED_REGISTRY);
  return {
    schema: CANONICAL_DUMP_SCHEMA,
    rev,
    registryYml,
    nodes: (await session.query(
      `SELECT id, name, kind, path, props FROM ${s}.canonical_nodes ORDER BY id`,
    )) as CanonicalDump["nodes"],
    aliases: (await session.query(
      `SELECT node_id, alias FROM ${s}.canonical_aliases ORDER BY node_id, alias`,
    )) as CanonicalDump["aliases"],
    edges: (await session.query(
      `SELECT id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt FROM ${s}.canonical_edges ORDER BY id`,
    )) as CanonicalDump["edges"],
    distinctions: (await session.query(
      `SELECT a, b FROM ${s}.canonical_distinctions ORDER BY a, b`,
    )) as CanonicalDump["distinctions"],
    projections: (await session.query(
      `SELECT dest, local_id, remote_id, synced_at FROM ${s}.canonical_projections ORDER BY dest, local_id`,
    )) as CanonicalDump["projections"],
    meta: meta.filter((m) => m.key !== "rev" && m.key !== "registry_yml"),
    shares: (await session.query(
      `SELECT kind, ref, shared_at FROM ${s}.canonical_shares ORDER BY kind, ref`,
    )) as CanonicalDump["shares"],
  };
}

// ---- 반영 (덤프 → PG) — rev 가드 단일 트랜잭션: 전부 아니면 전무 (AC5) ----

/** 전량 치환문 — flush(rev+1·가드)와 이관 복원(rev 보존 — ISSUE-444)이 같은 몸을 쓴다. */
function canonicalReplaceStatements(schema: string, dump: CanonicalDump, revValue: number): PgStatement[] {
  const s = schema;
  const next = revValue;
  const statements: PgStatement[] = [
    // 칸 보증 (ISSUE-876) — 적재(DDL) 없이 flush 가 먼저 오는 자리(배포 직후 첫 쓰기)에서도 INSERT 가 선다.
    { sql: `ALTER TABLE ${s}.canonical_edges ADD COLUMN IF NOT EXISTS excerpt TEXT` },
    ...TABLES.map((t) => ({ sql: `DELETE FROM ${s}.canonical_${t}` })),
    ...dump.nodes.map((n) => ({
      sql: `INSERT INTO ${s}.canonical_nodes(id, name, kind, path, props) VALUES ($1,$2,$3,$4,$5)`,
      params: [n.id, n.name, n.kind, n.path, n.props],
    })),
    ...dump.aliases.map((a) => ({
      sql: `INSERT INTO ${s}.canonical_aliases(node_id, alias) VALUES ($1,$2)`,
      params: [a.node_id, a.alias],
    })),
    ...dump.edges.map((e) => ({
      sql: `INSERT INTO ${s}.canonical_edges(id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      params: [e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null],
    })),
    ...dump.distinctions.map((d) => ({
      sql: `INSERT INTO ${s}.canonical_distinctions(a, b) VALUES ($1,$2)`,
      params: [d.a, d.b],
    })),
    ...dump.projections.map((pr) => ({
      sql: `INSERT INTO ${s}.canonical_projections(dest, local_id, remote_id, synced_at) VALUES ($1,$2,$3,$4)`,
      params: [pr.dest, pr.local_id, pr.remote_id, pr.synced_at],
    })),
    ...dump.meta.map((m) => ({
      sql: `INSERT INTO ${s}.canonical_meta(key, value) VALUES ($1,$2)`,
      params: [m.key, m.value],
    })),
    ...(dump.shares ?? []).map((sh) => ({
      sql: `INSERT INTO ${s}.canonical_shares(kind, ref, shared_at) VALUES ($1,$2,$3)`,
      params: [sh.kind, sh.ref, sh.shared_at],
    })),
    { sql: `INSERT INTO ${s}.canonical_meta(key, value) VALUES ($1,$2)`, params: ["registry_yml", dump.registryYml] },
    { sql: `INSERT INTO ${s}.canonical_meta(key, value) VALUES ($1,$2)`, params: ["rev", String(next)] },
  ];
  return statements;
}

export async function flushCanonicalToPg(
  session: PgCanonicalSession,
  schema: string,
  dump: CanonicalDump,
): Promise<{ rev: number }> {
  assertCanonicalSchema(schema);
  if (dump.schema !== CANONICAL_DUMP_SCHEMA) {
    throw new PgStoreError(422, [`덤프 스키마가 맞지 않는다 (기대 ${CANONICAL_DUMP_SCHEMA})`]);
  }
  assertCanonicalRows(dump); // 받는 문에서 거절해야 읽기 화면 전부가 인질이 되지 않는다 (ISSUE-569)
  const s = schema;
  const next = dump.rev + 1;
  const statements = canonicalReplaceStatements(schema, await withKeptExcerpts(session, schema, dump), next);
  // 가드 — 첫 flush(rev 0·meta 비어 있음)는 부재 허용, 그 뒤는 rev 일치가 조건이다.
  const guard: PgStatement =
    dump.rev === 0
      ? {
          sql: `SELECT 1 AS ok WHERE NOT EXISTS (SELECT 1 FROM ${s}.canonical_meta WHERE key = 'rev' AND value <> '0')`,
        }
      : { sql: `SELECT 1 AS ok FROM ${s}.canonical_meta WHERE key = 'rev' AND value = $1`, params: [String(dump.rev)] };
  await session.transact(statements, guard);
  return { rev: next };
}

/**
 * 발췌 잇기 (ISSUE-876) — flush 는 전량 치환이라, 발췌 칸을 모르는 옛 클라이언트(1.1.x 플러그인)의
 * 덤프가 들어오면 허브가 써 둔 발췌가 통째로 지워진다. 덤프 엣지의 발췌가 비어 있으면 PG 의 같은
 * 논리 엣지(s·v·o·출처 노트) 값을 잇는다 — 발췌는 그 논리 엣지가 사는 동안 붙어 다닌다.
 * 읽기 한 번이 가드 밖이지만 무해하다: 그 사이 다른 flush 가 서면 rev 가드가 이 쓰기를 409 로 꺾는다.
 */
async function withKeptExcerpts(session: PgCanonicalSession, schema: string, dump: CanonicalDump): Promise<CanonicalDump> {
  if (dump.edges.every((e) => e.excerpt != null)) return dump;
  const key = (e: { s: string; v: string; o: string; src_note: string | null }) => `${e.s}\u0000${e.v}\u0000${e.o}\u0000${e.src_note ?? ""}`;
  let kept: Map<string, string>;
  try {
    const prior = (await session.query(
      `SELECT s, v, o, src_note, excerpt FROM ${schema}.canonical_edges WHERE excerpt IS NOT NULL`,
    )) as { s: string; v: string; o: string; src_note: string | null; excerpt: string }[];
    kept = new Map(prior.map((r) => [key(r), r.excerpt]));
  } catch {
    return dump; // 칸이 아직 없다 — 이을 값도 없다(칸은 아래 치환문 머리가 세운다)
  }
  if (kept.size === 0) return dump;
  return { ...dump, edges: dump.edges.map((e) => (e.excerpt != null ? e : { ...e, excerpt: kept.get(key(e)) ?? null })) };
}

/**
 * 이관 복원 (ISSUE-444) — flush 와 달리 rev 를 **그대로** 옮기고 가드가 없다: 사본이 원본과
 * 같은 얼굴이어야 재적재 대조 검증(덤프는 결정적 — 같은 상태는 같은 JSON)이 성립하고, 대상은
 * 막 태어난 자리거나 재시도의 덮어쓰기다. 일반 쓰기 경로가 아니다 — 새 호출처를 만들지 않는다.
 */
export async function restoreCanonicalToPg(
  session: PgCanonicalSession,
  schema: string,
  dump: CanonicalDump,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (dump.schema !== CANONICAL_DUMP_SCHEMA) {
    throw new PgStoreError(422, [`덤프 스키마가 맞지 않는다 (기대 ${CANONICAL_DUMP_SCHEMA})`]);
  }
  await session.transact([...ddl(schema), ...canonicalReplaceStatements(schema, dump, dump.rev)]);
}

// ---- 저장 용량 측정 (ISSUE-446) — **제공 자리 자격증명 경로에서만** 부른다: 자기 PG 는
// 이용자 인프라라 재지도 않고 상한도 없다. 읽기뿐 — 쓰기·복사 연산이 아니다. ----

const RELATION_SIZE_SQL = `SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::text AS bytes
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND `;

function bytesOf(rows: Record<string, unknown>[]): number {
  const n = Number(rows[0]?.bytes ?? 0); // bigint 은 드라이버가 문자열로 돌려준다 — 그래서 ::text
  if (!Number.isFinite(n) || n < 0) throw new PgStoreError(500, [`저장 용량 측정값이 수가 아니다: ${String(rows[0]?.bytes)}`]);
  return n;
}

/** 한 스키마의 저장 용량(인덱스·TOAST 포함) — 개인 제공 자리(공유 DB 안 계정 스키마)의 축. */
export async function schemaStorageBytes(session: PgCanonicalSession, schema: string): Promise<number> {
  assertCanonicalSchema(schema);
  return bytesOf(await session.query(`${RELATION_SIZE_SQL}n.nspname = $1`, [schema]));
}

/**
 * DB 안 ontoflow 스키마 전부의 저장 용량 — 워크스페이스 제공 DB(#444: 조직별 데이터베이스라
 * 그 안의 전부가 그 조직 몫 — 멤버 스키마 + `ontoflow_org`)의 축.
 */
export async function canonicalStorageBytes(session: PgCanonicalSession): Promise<number> {
  return bytesOf(await session.query(`${RELATION_SIZE_SQL}n.nspname LIKE 'ontoflow%'`));
}

// ---- 수집함 (#81) — 원격 캡처의 보류함. 사용자 PG 안이다: 허브 보관 0 그대로 ----

export interface InboxNote {
  title: string;
  md: string;
  capturedAt: string;
}

export async function pushInbox(
  session: PgCanonicalSession,
  schema: string,
  note: { title: string; md: string },
  now: string,
): Promise<{ id: string }> {
  assertCanonicalSchema(schema);
  const title = note.title.trim();
  if (title.length === 0 || note.md.trim().length === 0) {
    throw new PgStoreError(422, ["캡처의 제목·본문이 비어 있다"]);
  }
  // 본문 상한 (보안 리뷰 P6 ③) — 「캡처(수신함)는 행이 작아 [저장 용량] 문 밖이다」(server.ts
  // assertSeatStorageOpen 주석)가 전제하는 「행이 작다」를 **코드로** 만든다. 전에는 제목만
  // 200자로 잘리고 md 는 전송단 상한(32MB)까지 그대로 들어가, 제공 자리를 쓰는 계정의 에이전트가
  // 플랜 쿼터(1/10/30GB)와 무관하게 모아요 공유 Postgres 를 채울 수 있었다 — 그리고 노트에 심긴
  // 지시를 읽은 에이전트가 같은 호출을 반복하는 길이기도 하다.
  if (note.md.length > INBOX_MD_CHARS_CAP) {
    throw new PgStoreError(413, [
      `캡처 본문이 ${String(INBOX_MD_CHARS_CAP)}자를 넘는다 — 나눠서 보내라 (현재 ${String(note.md.length)}자)`,
    ]);
  }
  const id = crypto.randomUUID();
  await session.transact([
    ...ddl(schema), // 멱등 — 첫 캡처가 적재(탄생)보다 먼저 올 수 있다
    {
      sql: `INSERT INTO ${schema}.canonical_inbox(id, title, md, captured_at) VALUES ($1,$2,$3,$4)`,
      params: [id, title.slice(0, 200), note.md, now],
    },
  ]);
  return { id };
}

/** id 동반 수신함 노트 — 2단 드레인(#439 ③)에서 ack 가 짚는 손잡이다. */
export interface PeekedInboxNote extends InboxNote {
  id: string;
}

/**
 * 받기 (#439 ③ — 2단 드레인의 앞절반): 지우지 않고 돌려준다. 삭제는 호출자가 vault 파일로
 * 확정한 id 를 ackInbox 로 들고 와야 선다 — 응답 유실·파일 쓰기 실패 시 캡처가 서버에 남는
 * 것이 #81 「소실 0」 의 실물이다(재받기 중복은 허용 — at-least-once).
 */
export async function peekInbox(session: PgCanonicalSession, schema: string): Promise<PeekedInboxNote[]> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema)); // 멱등 — 빈 정본의 받기도 선다
  const rows = (await session.query(
    `SELECT id, title, md, captured_at FROM ${schema}.canonical_inbox ORDER BY captured_at, id`,
  )) as { id: string; title: string; md: string; captured_at: string }[];
  return rows.map((r) => ({ id: r.id, title: r.title, md: r.md, capturedAt: r.captured_at }));
}

/**
 * 수신함에 남은 것이 있는가 (ISSUE-938) — 당김 체인 분모의 존재 비트: 행 하나만 묻고 본문은
 * 읽지 않는다(peekInbox 는 md 전량을 싣는다 — 판정에 내용이 필요 없다).
 */
export async function hasInboxNotes(session: PgCanonicalSession, schema: string): Promise<boolean> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema)); // 멱등 — 캡처 0 인 자리의 판정도 선다
  return (await session.query(`SELECT 1 AS one FROM ${schema}.canonical_inbox LIMIT 1`)).length > 0;
}

/** 삭제 확인 (#439 ③ — 2단 드레인의 뒷절반): 확정된 id 만 지운다. 모르는 id 는 무해(멱등). */
export async function ackInbox(
  session: PgCanonicalSession,
  schema: string,
  ids: readonly string[],
): Promise<void> {
  assertCanonicalSchema(schema);
  if (ids.length === 0) return;
  await session.transact(
    ids.map((id) => ({ sql: `DELETE FROM ${schema}.canonical_inbox WHERE id = $1`, params: [id] })),
  );
}

/**
 * 이관 복원 짝 (ISSUE-444) — pushInbox 와 달리 id·captured_at 을 **보존**한다: 재시도가
 * 중복 행을 만들지 않고(id 충돌 무해), 드레인 순서(captured_at)가 이관을 건너 그대로 선다.
 */
export async function restoreInbox(
  session: PgCanonicalSession,
  schema: string,
  notes: readonly PeekedInboxNote[],
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    ...ddl(schema), // 멱등 — 캡처 0 인 멤버의 이관도 선다
    ...notes.map((n) => ({
      sql: `INSERT INTO ${schema}.canonical_inbox(id, title, md, captured_at) VALUES ($1,$2,$3,$4)
        ON CONFLICT(id) DO NOTHING`,
      params: [n.id, n.title, n.md, n.capturedAt] as unknown[],
    })),
  ]);
}

// ---- 허브 구동 당김 장부 (ISSUE-494) — 문서 하나(JSON 텍스트)의 적재·치환뿐이다. 꼴의
// 해석(sources.json 스키마)은 수집 쪽(core sources.ts)이 들고, 여기는 자리만 빌려준다 ----

export async function loadPullState(session: PgCanonicalSession, schema: string): Promise<string | null> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema)); // 멱등 — 첫 당김이 적재(탄생)보다 먼저 올 수 있다
  const rows = (await session.query(`SELECT doc FROM ${schema}.hub_pull_state WHERE id = 1`)) as {
    doc: string;
  }[];
  return rows[0]?.doc ?? null;
}

export async function savePullState(
  session: PgCanonicalSession,
  schema: string,
  doc: string,
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    ...ddl(schema),
    {
      sql: `INSERT INTO ${schema}.hub_pull_state(id, doc, saved_at) VALUES (1,$1,$2)
        ON CONFLICT(id) DO UPDATE SET doc = EXCLUDED.doc, saved_at = EXCLUDED.saved_at`,
      params: [doc, now],
    },
  ]);
}

/**
 * ⚠️ 한 판 드레인 — SELECT 직후 DELETE 라 응답 유실 시 캡처가 소실되는 창이 있다 (#439 ③).
 * 새 경로는 peekInbox→ackInbox 2단이고, 이 함수는 배포된 구버전 플러그인의 `/inbox/drain`
 * 호환으로만 남는다 — 새 호출처를 만들지 않는다.
 */
export async function drainInbox(session: PgCanonicalSession, schema: string): Promise<InboxNote[]> {
  const rows = await peekInbox(session, schema);
  if (rows.length === 0) return [];
  await ackInbox(
    session,
    schema,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({ title: r.title, md: r.md, capturedAt: r.capturedAt }));
}

// ---- 정리 제안 (ISSUE-556) — 임계 미만 병합 후보의 보류함과 평결 집행. 사용자 PG 안이다:
// 허브 보관 0 그대로, 소유·반출·소멸이 자리와 운명을 같이한다 ----

export interface MergeProposalRow {
  name: string;
  node: string;
  confidence: number;
  at: string;
  /** 영향도 — 두 끝 노드의 연결 차수 합: 조망을 가장 크게 바꾸는 병합이 카드 맨 앞에 선다. */
  weight: number;
  /** weight 의 두 항 (#1038) — 카드의 근거 줄: 합치면 남는 이름(node)과 붙는 이름(name)이 각각 얼마나 쓰이나. */
  nameDegree: number;
  nodeDegree: number;
}

/** 당김이 끝날 때마다 upsert — 같은 쌍은 최신 확신도·시각으로 덮는다 (행 증식 0). */
export async function saveMergeProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  proposals: readonly { name: string; node: string; confidence: number }[],
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (proposals.length === 0) return;
  await session.transact(
    proposals.map((p) => ({
      sql: `INSERT INTO ${schema}.canonical_proposals(name, node, confidence, at) VALUES ($1,$2,$3,$4)
        ON CONFLICT (name, node) DO UPDATE SET confidence = excluded.confidence, at = excluded.at`,
      params: [p.name, p.node, p.confidence, now],
    })),
  );
}

/**
 * 보류함 다듬기 (ISSUE-1068) — 당김 끝, 제안 저장 직후에 돈다. 보류함은 덮어쓰기만 하고 행이 지워지는
 * 길이 평결·병합 수술뿐이라, 이제는 묻지 않을 행이 재색인 뒤에도 남았다(실측 2026-12-04: 식별자 접두
 * 97 · 대상 소멸 33). 지우는 것은 둘이다:
 *   ① 식별자 접두 쌍(#1019 — 정규화가 더는 후보로 올리지 않는 꼴, 그 전에 쌓인 행)
 *   ② 대상 노드(`node`)가 정본에 없는 쌍(분해 진단 `merges.stale` 과 같은 판정)
 * ⛔ 분리 박제(distinctions)는 쓰지 않는다 — 기계는 묻지 않을 뿐 기록하지 않는다(#1016 ②). 지운 수만 돌려준다.
 */
export async function pruneMergeProposalsPg(session: PgCanonicalSession, schema: string): Promise<number> {
  assertCanonicalSchema(schema);
  const s = schema;
  const rows = (await session.query(
    `SELECT p.name, p.node, n.name AS present
     FROM ${s}.canonical_proposals p
     LEFT JOIN ${s}.canonical_nodes n ON n.name = p.node`,
    [],
  )) as { name: string; node: string; present: string | null }[];
  const doomed = new Map<string, { name: string; node: string }>();
  for (const r of rows) {
    if (r.present === null || r.present === undefined || isIdentifierPrefixVariant(r.name, r.node)) {
      doomed.set(`${r.name}\u0000${r.node}`, { name: r.name, node: r.node });
    }
  }
  if (doomed.size === 0) return 0;
  await session.transact(
    [...doomed.values()].map((d) => ({
      sql: `DELETE FROM ${s}.canonical_proposals WHERE name = $1 AND node = $2`,
      params: [d.name, d.node],
    })),
  );
  return doomed.size;
}

/** 영향도 상위 카드 재료 — 차수는 mapOf(#546)와 같은 한 패스 집계다. totals 는 「외 n건」 줄. */
/**
 * 개요 수치 (ISSUE-837) — SQL 직행 COUNT: 덤프 적재 0 이라 첫 화면이 열릴 때마다 불러도
 * 비용이 COUNT 다섯이다. 다듬기 대기의 분모는 검토함 네 창구(병합·표 칼럼·타이핑·동사)의
 * **그 WHERE 그대로**다 — 화면과 수가 갈리면 수치가 거짓말이 된다.
 */
export async function countCanonicalStatsPg(
  session: PgCanonicalSession,
  schema: string,
  verbThreshold: number,
): Promise<{ nodes: number; edges: number; pending: number }> {
  assertCanonicalSchema(schema);
  const s = schema;
  const one = async (sql: string, params: unknown[] = []): Promise<number> => {
    const rows = await session.query(sql, params);
    return Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
  };
  const nodes = await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_nodes`);
  const edges = await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_edges`);
  const pending =
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_proposals`)) +
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_table_edges WHERE declined = 0`)) +
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_typing_proposals WHERE resolved = 0`)) +
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_verb_proposals WHERE resolved = 0 AND seen >= $1`, [
      verbThreshold,
    ]));
  return { nodes, edges, pending };
}

/**
 * 바닥 id 뒤에 생긴 개념·관계 수 (ISSUE-944) — 주간 리포트 메일의 「지난 7일」과 내비 미열람 점의
 * 분모다. id 가 ulid 라 `id > floor` 가 곧 「그 시각 뒤」다(`weeklyDelta` 와 같은 경계 · SQL 직행
 * COUNT 둘이라 덤프를 적재하지 않는다). 수만 돌려준다 — 이름은 읽지도 않는다.
 */
export async function countGrowthSincePg(
  session: PgCanonicalSession,
  schema: string,
  floor: string,
): Promise<{ nodes: number; edges: number }> {
  assertCanonicalSchema(schema);
  const s = schema;
  const one = async (sql: string): Promise<number> => {
    const rows = await session.query(sql, [floor]);
    return Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
  };
  return {
    nodes: await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_nodes WHERE id > $1`),
    edges: await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_edges WHERE id > $1`),
  };
}

export async function listMergeProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  limit = 20,
): Promise<{ proposals: MergeProposalRow[]; total: number }> {
  assertCanonicalSchema(schema);
  const s = schema;
  const totalRows = await session.query(`SELECT COUNT(*) AS c FROM ${s}.canonical_proposals`, []);
  const total = Number((totalRows[0] as { c?: unknown } | undefined)?.c ?? 0);
  const rows = await session.query(
    `WITH deg AS (
       SELECT id, COUNT(*) AS c
       FROM (SELECT s AS id FROM ${s}.canonical_edges UNION ALL SELECT o AS id FROM ${s}.canonical_edges WHERE o <> s) AS de
       GROUP BY id)
     SELECT p.name, p.node, p.confidence, p.at, COALESCE(dn.c, 0) + COALESCE(dm.c, 0) AS weight,
            COALESCE(dm.c, 0) AS name_degree, COALESCE(dn.c, 0) AS node_degree
     FROM ${s}.canonical_proposals p
     LEFT JOIN ${s}.canonical_nodes n ON n.name = p.node
     LEFT JOIN deg dn ON dn.id = n.id
     LEFT JOIN ${s}.canonical_nodes m ON m.name = p.name
     LEFT JOIN deg dm ON dm.id = m.id
     ORDER BY weight DESC, p.confidence DESC, p.name
     LIMIT $1`,
    [limit],
  );
  return {
    total,
    proposals: rows.map((r) => {
      const row = r as {
        name: string;
        node: string;
        confidence: unknown;
        at: string;
        weight: unknown;
        name_degree: unknown;
        node_degree: unknown;
      };
      return {
        name: row.name,
        node: row.node,
        confidence: Number(row.confidence),
        at: row.at,
        weight: Number(row.weight),
        nameDegree: Number(row.name_degree),
        nodeDegree: Number(row.node_degree),
      };
    }),
  };
}

/** 아니요 — 분리 박제 (정규화 AC5 가 같은 쌍을 다시 묻지 않는다) + 보류 행 소멸. 사전순 쌍. */
export async function recordDistinctionPg(
  session: PgCanonicalSession,
  schema: string,
  aIn: string,
  bIn: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  const [a, b] = aIn < bIn ? [aIn, bIn] : [bIn, aIn];
  await session.transact([
    {
      sql: `INSERT INTO ${schema}.canonical_distinctions(a, b) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      params: [a, b],
    },
    {
      // 파라미터 재사용 금지 — 가짜 PG 의 위치 치환 (위 mergeNodesPg 와 같은 이유).
      sql: `DELETE FROM ${schema}.canonical_proposals WHERE (name = $1 AND node = $2) OR (name = $3 AND node = $4)`,
      params: [a, b, b, a],
    },
  ]);
}

/** 대기 중인 병합 제안의 쌍 전부 (#1038) — 일괄 「따로 두기」의 분모와 그 버튼의 수. 이름뿐이다. */
export async function listMergeProposalPairsPg(
  session: PgCanonicalSession,
  schema: string,
): Promise<{ name: string; node: string }[]> {
  assertCanonicalSchema(schema);
  const rows = await session.query(`SELECT name, node FROM ${schema}.canonical_proposals ORDER BY name, node`, []);
  return rows.map((r) => ({ name: (r as { name: string }).name, node: (r as { node: string }).node }));
}

/**
 * 여러 쌍의 분리 판정을 한 트랜잭션에 (#1038 — 사람이 누른 일괄 「따로 두기」). 한 쌍의
 * recordDistinctionPg 와 같은 두 문장을 쌍마다 싣는다: 분리 박제 + 보류 행 소거. 그래프(노드·엣지·별칭)는
 * 건드리지 않는다 — 기각은 그래프 무변이라 일괄이 안전하다(#801 과 같은 결).
 */
export async function recordDistinctionsPg(
  session: PgCanonicalSession,
  schema: string,
  pairs: readonly { name: string; node: string }[],
): Promise<void> {
  assertCanonicalSchema(schema);
  if (pairs.length === 0) return;
  await session.transact(
    pairs.flatMap(({ name, node }) => {
      const [a, b] = name < node ? [name, node] : [node, name];
      return [
        { sql: `INSERT INTO ${schema}.canonical_distinctions(a, b) VALUES ($1,$2) ON CONFLICT DO NOTHING`, params: [a, b] },
        {
          sql: `DELETE FROM ${schema}.canonical_proposals WHERE (name = $1 AND node = $2) OR (name = $3 AND node = $4)`,
          params: [a, b, b, a],
        },
      ];
    }),
  );
}

/**
 * 합치기 — source 노드를 target 으로 접는 병합 수술. 한 트랜잭션: 엣지 끝점 재지정 →
 * 자기 지시화된 엣지 소거(정보 0 — resolveDeixis 와 같은 결) → 별칭 이사 → source 이름을
 * target 의 별칭으로 박제(**판정의 영속** — 소스가 계속 옛 표기를 말해도 재수집이 별칭
 * 히트로 접는다) → source 노드 소거 → 그 이름이 낀 보류 행 전부 소거 → rev +1(진행 중이던
 * flush 는 rev 가드 409 로 물러나 재적재한다 — AC5 그대로).
 *
 * 낡은 제안(재색인·선행 병합으로 이름이 사라짐)은 수술 없이 행만 치운다 — 카드는 소멸하고
 * 그래프는 무변이다. ⚠️ 같은 별칭이 제3 노드에도 있는 모호 쌍은 그대로 둔다(두 노드 별칭
 * 공존 — 재색인이 정리한다): recordAliases 의 거부와 달리 수술을 세우지 않는 보수 선택.
 */
export async function mergeNodesPg(
  session: PgCanonicalSession,
  schema: string,
  source: string,
  target: string,
): Promise<{ merged: boolean }> {
  assertCanonicalSchema(schema);
  const s = schema;
  const rows = (await session.query(`SELECT id, name FROM ${s}.canonical_nodes WHERE name IN ($1, $2)`, [
    source,
    target,
  ])) as { id: string; name: string }[];
  const idOf = new Map(rows.map((r) => [r.name, r.id]));
  const sourceId = idOf.get(source);
  const targetId = idOf.get(target);
  if (sourceId === undefined || targetId === undefined || sourceId === targetId) {
    await session.transact([
      {
        sql: `DELETE FROM ${s}.canonical_proposals WHERE (name = $1 AND node = $2) OR (name = $3 AND node = $4)`,
        params: [source, target, target, source],
      },
    ]);
    return { merged: false };
  }
  await session.transact([
    { sql: `UPDATE ${s}.canonical_edges SET s = $1 WHERE s = $2`, params: [targetId, sourceId] },
    { sql: `UPDATE ${s}.canonical_edges SET o = $1 WHERE o = $2`, params: [targetId, sourceId] },
    // ⚠️ 파라미터 재사용($1 두 번) 금지 — 테스트의 가짜 PG 가 $n 을 위치 ? 로 치환한다.
    { sql: `DELETE FROM ${s}.canonical_edges WHERE s = $1 AND o = $2`, params: [targetId, targetId] },
    {
      sql: `INSERT INTO ${s}.canonical_aliases(node_id, alias) SELECT $1, alias FROM ${s}.canonical_aliases WHERE node_id = $2 ON CONFLICT DO NOTHING`,
      params: [targetId, sourceId],
    },
    { sql: `DELETE FROM ${s}.canonical_aliases WHERE node_id = $1`, params: [sourceId] },
    {
      sql: `INSERT INTO ${s}.canonical_aliases(node_id, alias) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      params: [targetId, source],
    },
    { sql: `DELETE FROM ${s}.canonical_nodes WHERE id = $1`, params: [sourceId] },
    { sql: `DELETE FROM ${s}.canonical_proposals WHERE name = $1 OR node = $1`, params: [source] },
    { sql: `UPDATE ${s}.canonical_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rev'`, params: [] },
  ]);
  return { merged: true };
}

// ---- 표 칼럼의 엣지 후보 보류함 (#679 ②) — 검토함의 둘째 꼴 ----
//
// 병합 제안(canonical_proposals)과 같은 규율이다: 보류함은 **묻기 위한 자리**이고, 평결의
// 영속은 다른 데 있다 — 수락은 엣지(정본), 기각은 이 표의 `declined` 비트다. 자동 승격 0 이라
// 수락 전에는 그래프가 한 줄도 달라지지 않는다 (#540 판정 그대로).

export interface TableEdgeProposalRow {
  col: string;
  pairs: { s: string; o: string }[];
  rows: number;
  at: string;
}

/**
 * 표를 들일 때마다 upsert — 같은 칼럼은 최신 쌍으로 덮는다(행 증식 0).
 * ⚠️ **기각한 칼럼은 다시 세우지 않는다** — `declined = 0` 인 행만 덮는 조건이 그 집행이다.
 */
export async function saveTableEdgeProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  candidates: readonly { column: string; pairs: readonly { s: string; o: string }[]; rows: number }[],
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (candidates.length === 0) return;
  await session.transact(
    candidates.map((c) => ({
      sql: `INSERT INTO ${schema}.canonical_table_edges(col, pairs, rows, at, declined) VALUES ($1,$2,$3,$4,0)
        ON CONFLICT (col) DO UPDATE SET pairs = excluded.pairs, rows = excluded.rows, at = excluded.at
        WHERE ${schema}.canonical_table_edges.declined = 0`,
      params: [c.column, JSON.stringify(c.pairs), c.rows, now],
    })),
  );
}

/** 대기 중인 칼럼 카드 — 가리킴이 많은 칼럼이 앞이다. 기각분은 서지 않는다. */
export async function listTableEdgeProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  limit = 20,
): Promise<TableEdgeProposalRow[]> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT col, pairs, rows, at FROM ${schema}.canonical_table_edges WHERE declined = 0 ORDER BY rows DESC, col LIMIT $1`,
    [limit],
  );
  return rows.map((r) => {
    const row = r as { col: string; pairs: string; rows: unknown; at: string };
    let pairs: { s: string; o: string }[] = [];
    try {
      const parsed: unknown = JSON.parse(row.pairs);
      if (Array.isArray(parsed)) pairs = parsed as { s: string; o: string }[];
    } catch {
      pairs = []; // 손편집으로 깨진 꾸러미 — 카드는 서되 수락이 0건으로 끝난다(열람은 막지 않는다)
    }
    return { col: row.col, pairs, rows: Number(row.rows), at: row.at };
  });
}

/** 한 칼럼의 후보 꾸러미 — 수락 집행 직전에 읽는다. 없거나 기각분이면 null. */
export async function getTableEdgeProposalPg(
  session: PgCanonicalSession,
  schema: string,
  col: string,
): Promise<TableEdgeProposalRow | null> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT col, pairs, rows, at FROM ${schema}.canonical_table_edges WHERE col = $1 AND declined = 0`,
    [col],
  );
  if (rows.length === 0) return null;
  const row = rows[0] as { col: string; pairs: string; rows: unknown; at: string };
  let pairs: { s: string; o: string }[] = [];
  try {
    const parsed: unknown = JSON.parse(row.pairs);
    if (Array.isArray(parsed)) pairs = parsed as { s: string; o: string }[];
  } catch {
    pairs = [];
  }
  return { col: row.col, pairs, rows: Number(row.rows), at: row.at };
}

/** 수락 뒤 — 행을 치운다(엣지가 정본에 섰으니 물을 것이 없다). */
export async function clearTableEdgeProposalPg(
  session: PgCanonicalSession,
  schema: string,
  col: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([{ sql: `DELETE FROM ${schema}.canonical_table_edges WHERE col = $1`, params: [col] }]);
}

/** 기각 — **기록**이다: 행은 남고 꾸러미만 비워, 같은 칼럼을 다시 묻지 않는다. */
export async function declineTableEdgeProposalPg(
  session: PgCanonicalSession,
  schema: string,
  col: string,
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    {
      sql: `INSERT INTO ${schema}.canonical_table_edges(col, pairs, rows, at, declined) VALUES ($1,'[]',0,$2,1)
        ON CONFLICT (col) DO UPDATE SET pairs = '[]', rows = 0, at = excluded.at, declined = 1`,
      params: [col, now],
    },
  ]);
}

// ---- 타이핑·동사 제안 보류함 ([#675](https://github.com/Moayo-app/OntoFlow/issues/675) ①) ----
//
// 코어 루프의 절반이 「판단까지 기록한다」인데, 옵시디언 없는 사용자에게는 그 절반이 닫혀
// 있었다 — 허브 당김이 낸 타이핑·동사 제안을 **세기만 하고 버렸기** 때문이다(콘솔 문자열이
// 「옵시디언 검토함 전용이라 접었습니다」라고 말하고 있었다). 플러그인이 vault 파일
// (`review-queue.json`)에 쌓는 것과 같은 것을 사용자 자리의 표에 쌓는다 — 같은 의미론,
// 다른 자리. 병합 보류함(canonical_proposals)·표 칼럼 보류함과 한 상자에 선다.
//
// ⭐ **확정한 지식** 규율 — 수락이든 기각이든 `resolved` 가 서고, 그 뒤로는 같은 것을 다시
//    묻지 않는다(재추출로 되살아나지 않는다). 기각이 기록인 것은 review.ts AC6 그대로다.

/** 동사 관측이 들고 다니는 출처 노트 수 상한 — 카드의 근거 줄이지 장부가 아니다. */
export const VERB_PROPOSAL_NOTES_CAP = 5;

export interface TypingProposalRow {
  s: string;
  o: string;
  note: string;
  at: string;
  /** 링크가 선 줄의 발췌 (ISSUE-853) — 옛 행은 null. */
  excerpt: string | null;
  /** 기계가 댄 닫힌 동사 후보 (ISSUE-857) — 위키링크·옛 행은 null. 확정은 사람이다. */
  suggestedVerb: string | null;
  /** 후보의 근거 — 동사 원문 (ISSUE-857). */
  verbRaw: string | null;
}

export interface VerbProposalRow {
  verbRaw: string;
  superclass: string;
  notes: string[];
  seen: number;
  at: string;
}

/**
 * 당김이 끝날 때마다 적재 — **이미 있는 행은 건드리지 않는다**(평결난 것을 되살리지 않고,
 * 대기 중인 것의 시각도 흔들지 않는다). 같은 위키링크를 다시 봐도 질문은 한 번이다.
 * 하나의 예외 (ISSUE-857) — 대기 중이고 후보가 빈 행에 승격 후보가 오면 후보·근거 칸만 채운다
 * (위키링크 카드와 승격 후보가 한 엣지에 겹친 자리 · review.ts enqueueTypings 와 같은 규율).
 */
export async function saveTypingProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  proposals: readonly { s: string; o: string; note: string; excerpt?: string; suggestedVerb?: string; verbRaw?: string }[],
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (proposals.length === 0) return;
  await session.transact(
    proposals.flatMap((p) => [
      {
        sql: `INSERT INTO ${schema}.canonical_typing_proposals(s, o, note, at, excerpt, suggested_verb, verb_raw)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (s, o, note) DO NOTHING`,
        params: [p.s, p.o, p.note, now, p.excerpt ?? null, p.suggestedVerb ?? null, p.verbRaw ?? null],
      },
      ...(p.suggestedVerb === undefined
        ? []
        : [
            {
              sql: `UPDATE ${schema}.canonical_typing_proposals SET suggested_verb = $1, verb_raw = $2
                WHERE s = $3 AND o = $4 AND note = $5 AND resolved = 0 AND suggested_verb IS NULL`,
              params: [p.suggestedVerb, p.verbRaw ?? null, p.s, p.o, p.note],
            },
          ]),
    ]),
  );
}

/** 대기 중인 타이핑 카드 — 오래 기다린 것이 앞이다. 평결난 행은 서지 않는다. */
export async function listTypingProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  limit = 20,
): Promise<{ typings: TypingProposalRow[]; total: number }> {
  assertCanonicalSchema(schema);
  const totalRows = await session.query(
    `SELECT COUNT(*) AS c FROM ${schema}.canonical_typing_proposals WHERE resolved = 0`,
    [],
  );
  const total = Number((totalRows[0] as { c?: unknown } | undefined)?.c ?? 0);
  // 노트 단위 묶음·영향도 정렬 (#801 — #797 판정) — 카드는 노트별로 붙어 서고, 조망을 가장
  // 크게 바꾸는 노트(두 끝 노드의 차수 합)가 앞이다(병합 카드 weight 와 같은 셈). 동률은
  // note·at·s·o 로 결정론이다.
  const rows = await session.query(
    `WITH deg AS (
       SELECT id, COUNT(*) AS c
       FROM (SELECT s AS id FROM ${schema}.canonical_edges UNION ALL SELECT o AS id FROM ${schema}.canonical_edges WHERE o <> s) AS de
       GROUP BY id),
     pending AS (
       SELECT s, o, note, at, excerpt, suggested_verb, verb_raw FROM ${schema}.canonical_typing_proposals WHERE resolved = 0),
     notew AS (
       SELECT p.note AS note, SUM(COALESCE(dn.c, 0) + COALESCE(dm.c, 0)) AS w
       FROM pending p
       LEFT JOIN ${schema}.canonical_nodes n ON n.name = p.s
       LEFT JOIN deg dn ON dn.id = n.id
       LEFT JOIN ${schema}.canonical_nodes m ON m.name = p.o
       LEFT JOIN deg dm ON dm.id = m.id
       GROUP BY p.note)
     SELECT p.s, p.o, p.note, p.at, p.excerpt, p.suggested_verb, p.verb_raw
     FROM pending p JOIN notew ON notew.note = p.note
     ORDER BY notew.w DESC, p.note, p.at, p.s, p.o LIMIT $1`,
    [limit],
  );
  return {
    total,
    typings: rows.map((r) => {
      const row = r as {
        s: string;
        o: string;
        note: string;
        at: string;
        excerpt: string | null;
        suggested_verb?: string | null;
        verb_raw?: string | null;
      };
      return {
        s: row.s,
        o: row.o,
        note: row.note,
        at: row.at,
        excerpt: row.excerpt ?? null,
        suggestedVerb: row.suggested_verb ?? null,
        verbRaw: row.verb_raw ?? null,
      };
    }),
  };
}

/**
 * 평결 — 수락이면 사람이 고른 동사가, 기각이면 NULL 이 남는다. 둘 다 `resolved` 다:
 * 무엇을 물었고 무엇으로 답했는지가 한 행에 남고, 다시 묻지 않는다.
 * 대기 중인 행이 없으면 false — 호출자가 「낡은 카드」로 치운다(그래프는 무변).
 */
export async function resolveTypingProposalPg(
  session: PgCanonicalSession,
  schema: string,
  key: { s: string; o: string; note: string },
  verb: string | null,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT s FROM ${schema}.canonical_typing_proposals WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 0`,
    [key.s, key.o, key.note],
  );
  if (rows.length === 0) return false;
  await session.transact([
    {
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = $1
        WHERE s = $2 AND o = $3 AND note = $4`,
      params: [verb, key.s, key.o, key.note],
    },
  ]);
  return true;
}

/**
 * 동사 **관측**을 쌓는다 — registry.observe 와 같은 규율: 한 번 본 것으로 사람을 부르지
 * 않고, 같은 원문이 쌓여야 제안이 된다. 평결난 원문(resolved)은 다시 쌓지 않는다.
 * 출처 노트는 상한까지만 들고, 상위분류 추천은 처음 본 것을 지킨다(흔들리지 않게).
 */

// ---- 타이핑 일괄 기각 (#801 — #797 판정) — 「이 노트는 모두 정하지 않기」. 기각은 그래프를
// 건드리지 않아 일괄이 안전하고, 영속은 1건 기각과 같은 행(resolved=1 · verb NULL)이라
// 재추출로 되살아나지 않는다. 일괄 수락은 없다 — #797 ⓓ-2 cut.

export async function declineTypingProposalsByNotePg(
  session: PgCanonicalSession,
  schema: string,
  note: string,
): Promise<number> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT s FROM ${schema}.canonical_typing_proposals WHERE note = $1 AND resolved = 0`,
    [note],
  );
  if (rows.length === 0) return 0;
  await session.transact([
    {
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = NULL WHERE note = $1 AND resolved = 0`,
      params: [note],
    },
  ]);
  return rows.length;
}

// ---- 재부상 평결 (#799) — 콘솔 모순 카드의 철회·유지가 남기는 지문. 평결은 번복하지
// 않는다(확정한 지식 — 타이핑 resolved 와 같은 규율): 이미 있는 지문이면 false 를 돌려
// 호출자가 「낡은 카드」로 치운다. 목록은 재부상 열람이 화면에서 거를 분모다.

export async function recordInferenceVerdictPg(
  session: PgCanonicalSession,
  schema: string,
  fingerprint: string,
  verdict: "retracted" | "kept",
  now: string,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT fingerprint FROM ${schema}.canonical_inference_verdicts WHERE fingerprint = $1`,
    [fingerprint],
  );
  if (rows.length > 0) return false;
  await session.transact([
    {
      sql: `INSERT INTO ${schema}.canonical_inference_verdicts(fingerprint, verdict, at) VALUES ($1,$2,$3)
        ON CONFLICT (fingerprint) DO NOTHING`,
      params: [fingerprint, verdict, now],
    },
  ]);
  return true;
}

/** 평결난 지문 전부 — 재부상 열람이 이 집합을 걸러 같은 발견을 다시 세우지 않는다. */
export async function listInferenceVerdictFingerprintsPg(
  session: PgCanonicalSession,
  schema: string,
): Promise<Set<string>> {
  assertCanonicalSchema(schema);
  const rows = await session.query(`SELECT fingerprint FROM ${schema}.canonical_inference_verdicts`, []);
  return new Set(rows.map((r) => (r as { fingerprint: string }).fingerprint));
}

/**
 * 분해 진단의 보류함 재료 (ISSUE-1017) — 네 보류함의 **미결 행** 전부와 평결 박제 지문. 이름이
 * 실리지만 호출자(허브 분해 라우트)의 처리 버퍼 안에서만 쓰이고, 밖으로 나가는 것은 수뿐이다
 * (insightBreakdown). WHERE 는 화면 창구와 같다 — 동사 임계만 여기서 걸지 않는다(임계 미만도
 * 따로 세려고 — 판정은 insightBreakdown 이 같은 임계로 한다).
 */
export async function loadInsightPendingPg(
  session: PgCanonicalSession,
  schema: string,
): Promise<{
  merges: { name: string; node: string; confidence: number }[];
  verbs: { verbRaw: string; seen: number }[];
  typings: { s: string; o: string; note: string; suggestedVerb: string | null; verbRaw: string | null }[];
  tableEdges: number;
  verdictKeys: Set<string>;
  /** 동사 원문 귀속 자리 (ISSUE-1045) — 원문 칸은 읽지 않는다: 진단은 자리만 센다. */
  evidencePairs: { note: string; s: string; o: string }[];
}> {
  assertCanonicalSchema(schema);
  const s = schema;
  const merges = (await session.query(`SELECT name, node, confidence FROM ${s}.canonical_proposals`, [])).map((r) => {
    const row = r as { name: string; node: string; confidence: unknown };
    return { name: row.name, node: row.node, confidence: Number(row.confidence) };
  });
  const verbs = (
    await session.query(`SELECT verb_raw, seen FROM ${s}.canonical_verb_proposals WHERE resolved = 0`, [])
  ).map((r) => {
    const row = r as { verb_raw: string; seen: unknown };
    return { verbRaw: row.verb_raw, seen: Number(row.seen) };
  });
  const typings = (
    await session.query(
      `SELECT s, o, note, suggested_verb, verb_raw FROM ${s}.canonical_typing_proposals WHERE resolved = 0`,
      [],
    )
  ).map((r) => {
    const row = r as { s: string; o: string; note: string; suggested_verb?: string | null; verb_raw?: string | null };
    return { s: row.s, o: row.o, note: row.note, suggestedVerb: row.suggested_verb ?? null, verbRaw: row.verb_raw ?? null };
  });
  const tableRows = await session.query(`SELECT COUNT(*) AS c FROM ${s}.canonical_table_edges WHERE declined = 0`, []);
  const tableEdges = Number((tableRows[0] as { c?: unknown } | undefined)?.c ?? 0);
  // 같은 자리에 원문이 여럿이어도 자리는 하나다 — DISTINCT 로 접는다.
  const evidencePairs = (
    await session.query(`SELECT DISTINCT note, s, o FROM ${s}.canonical_verb_proposal_pairs`, [])
  ).map((r) => {
    const row = r as { note: string; s: string; o: string };
    return { note: row.note, s: row.s, o: row.o };
  });
  const verdictKeys = await listInferenceVerdictFingerprintsPg(session, s);
  return { merges, verbs, typings, tableEdges, verdictKeys, evidencePairs };
}

export async function saveVerbObservationsPg(
  session: PgCanonicalSession,
  schema: string,
  observations: readonly {
    verbRaw: string;
    superclassHint?: string;
    note: string;
    /** 끝점 귀속 (ISSUE-856) — 있으면 재적용 대상 행으로 쌓인다. */
    pairs?: readonly { s: string; o: string }[];
  }[],
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (observations.length === 0) return;
  await saveVerbProposalPairsPg(session, schema, observations);
  // 한 당김 안의 같은 원문은 먼저 접는다 — 왕복도 행 갱신도 원문 수만큼이면 족하다.
  const folded = new Map<string, { superclass: string; notes: string[]; seen: number }>();
  for (const o of observations) {
    const raw = o.verbRaw.trim();
    if (raw === "") continue;
    const entry = folded.get(raw) ?? { superclass: o.superclassHint ?? "연관", notes: [], seen: 0 };
    entry.seen += 1;
    if (!entry.notes.includes(o.note) && entry.notes.length < VERB_PROPOSAL_NOTES_CAP) entry.notes.push(o.note);
    folded.set(raw, entry);
  }
  if (folded.size === 0) return;
  await session.transact(
    [...folded].map(([raw, e]) => ({
      sql: `INSERT INTO ${schema}.canonical_verb_proposals(verb_raw, superclass, notes, seen, at) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (verb_raw) DO UPDATE SET
          seen = ${schema}.canonical_verb_proposals.seen + excluded.seen,
          notes = excluded.notes, at = excluded.at
        WHERE ${schema}.canonical_verb_proposals.resolved = 0`,
      params: [raw, e.superclass, JSON.stringify(e.notes), e.seen, now],
    })),
  );
}

/** 임계를 넘겨 **사람 앞에 설 자격을 얻은** 동사 제안만. 많이 본 것이 앞이다. */
export async function listVerbProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  threshold: number,
  limit = 20,
): Promise<{ verbs: VerbProposalRow[]; total: number }> {
  assertCanonicalSchema(schema);
  const totalRows = await session.query(
    `SELECT COUNT(*) AS c FROM ${schema}.canonical_verb_proposals WHERE resolved = 0 AND seen >= $1`,
    [threshold],
  );
  const total = Number((totalRows[0] as { c?: unknown } | undefined)?.c ?? 0);
  const rows = await session.query(
    `SELECT verb_raw, superclass, notes, seen, at FROM ${schema}.canonical_verb_proposals
     WHERE resolved = 0 AND seen >= $1 ORDER BY seen DESC, verb_raw LIMIT $2`,
    [threshold, limit],
  );
  return {
    total,
    verbs: rows.map((r) => {
      const row = r as { verb_raw: string; superclass: string; notes: string; seen: unknown; at: string };
      let notes: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.notes);
        if (Array.isArray(parsed)) notes = parsed.filter((n): n is string => typeof n === "string");
      } catch {
        notes = []; // 손편집으로 깨진 꾸러미 — 카드는 서되 근거 줄만 빈다
      }
      return { verbRaw: row.verb_raw, superclass: row.superclass, notes, seen: Number(row.seen), at: row.at };
    }),
  };
}

// 끝점 귀속 적재 (ISSUE-856) — 평결난 원문은 쌓지 않는다(보류함의 `resolved = 0` 규율과 같다).
async function saveVerbProposalPairsPg(
  session: PgCanonicalSession,
  schema: string,
  observations: readonly { verbRaw: string; note: string; pairs?: readonly { s: string; o: string }[] }[],
): Promise<void> {
  const rows = observations.flatMap((ob) =>
    (ob.pairs ?? []).map((p) => ({ raw: ob.verbRaw.trim(), note: ob.note, s: p.s, o: p.o })),
  );
  const candidates = rows.filter((r) => r.raw !== "" && r.s !== "" && r.o !== "");
  if (candidates.length === 0) return;
  const resolved = new Set(
    ((await session.query(
      `SELECT verb_raw FROM ${schema}.canonical_verb_proposals WHERE resolved = 1`,
    )) as { verb_raw: string }[]).map((r) => r.verb_raw),
  );
  const live = candidates.filter((r) => !resolved.has(r.raw));
  if (live.length === 0) return;
  await session.transact(
    live.map((r) => ({
      sql: `INSERT INTO ${schema}.canonical_verb_proposal_pairs(verb_raw, note, s, o) VALUES ($1,$2,$3,$4)
        ON CONFLICT DO NOTHING`,
      params: [r.raw, r.note, r.s, r.o],
    })),
  );
}

/** 그 원문의 재적용 대상 (ISSUE-856) — 확정 순간에 한 번 읽는다. */
export async function listVerbProposalPairsPg(
  session: PgCanonicalSession,
  schema: string,
  verbRaw: string,
): Promise<{ s: string; o: string; note: string }[]> {
  assertCanonicalSchema(schema);
  const rows = (await session.query(
    `SELECT s, o, note FROM ${schema}.canonical_verb_proposal_pairs WHERE verb_raw = $1`,
    [verbRaw],
  )) as { s: string; o: string; note: string }[];
  return rows.map((r) => ({ s: r.s, o: r.o, note: r.note }));
}

/** 평결 뒤 귀속 행을 걷는다 (ISSUE-856) — 수락·기각 둘 다 다시 쓰일 일이 없다. */
export async function clearVerbProposalPairsPg(
  session: PgCanonicalSession,
  schema: string,
  verbRaw: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    { sql: `DELETE FROM ${schema}.canonical_verb_proposal_pairs WHERE verb_raw = $1`, params: [verbRaw] },
  ]);
}

/**
 * 재적용이 닿은 타이핑 제안의 평결 (ISSUE-856) — 그 링크는 이미 확정 동사로 섰다: 같은 질문을
 * 다시 세우지 않는다. 대기 행만 고친다(이미 평결난 행은 사람의 답이 이긴다). 고친 행 수를 돌려준다.
 */
/**
 * 동사별 기계 엣지 수 (#1044 — 영수증 「자동으로 정한 관계 N건」). `by = 'auto'` 만 센다 — 사람이 만진 엣지는
 * 기계가 정한 것이 아니다. 수만 돌려준다.
 */
export async function countAutoEdgesByVerbsPg(
  session: PgCanonicalSession,
  schema: string,
  verbs: readonly string[],
): Promise<number> {
  assertCanonicalSchema(schema);
  if (verbs.length === 0) return 0;
  const marks = verbs.map((_, i) => "$" + String(i + 1)).join(",");
  const rows = await session.query(
    `SELECT COUNT(*) AS c FROM ${schema}.canonical_edges WHERE by = 'auto' AND v IN (${marks})`,
    [...verbs],
  );
  return Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
}

/**
 * 타이핑 카드 다시 열기 (#1044 되돌리기) — system 동사로 닫혔거나 처음부터 직발행돼 카드가 없던 링크를 미결
 * 카드로 세운다. 사람이 고른 답(`verb` 가 system 동사가 아닌 행)은 건드리지 않는다.
 */
export async function reopenTypingProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  rows: readonly { s: string; o: string; note: string }[],
  systemVerbs: readonly string[],
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  if (rows.length === 0) return;
  const marks = systemVerbs.map((_, i) => "$" + String(i + 4)).join(",");
  await session.transact(
    rows.flatMap((r) => [
      {
        sql: `INSERT INTO ${schema}.canonical_typing_proposals(s, o, note, at) VALUES ($1,$2,$3,$4) ON CONFLICT (s, o, note) DO NOTHING`,
        params: [r.s, r.o, r.note, now],
      },
      {
        sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 0, verb = NULL
          WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 1 AND verb IN (${marks})`,
        params: [r.s, r.o, r.note, ...systemVerbs],
      },
    ]),
  );
}

/** 동사 제안 다시 열기 (#1044 되돌리기) — system 동사가 닫은 원문 카드를 미결로 돌린다. 행이 없으면 아무것도 안 한다. */
export async function reopenVerbProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  raws: readonly string[],
): Promise<void> {
  assertCanonicalSchema(schema);
  if (raws.length === 0) return;
  await session.transact(
    raws.map((raw) => ({
      sql: `UPDATE ${schema}.canonical_verb_proposals SET resolved = 0 WHERE verb_raw = $1`,
      params: [raw],
    })),
  );
}

export async function resolveTypingProposalsPg(
  session: PgCanonicalSession,
  schema: string,
  keys: readonly { s: string; o: string; note: string }[],
  verb: string,
): Promise<number> {
  assertCanonicalSchema(schema);
  if (keys.length === 0) return 0;
  const pending = (await session.query(
    `SELECT s, o, note FROM ${schema}.canonical_typing_proposals WHERE resolved = 0`,
  )) as { s: string; o: string; note: string }[];
  const wanted = new Set(keys.map((k) => `${k.s}\u0000${k.o}\u0000${k.note}`));
  const hits = pending.filter((p) => wanted.has(`${p.s}\u0000${p.o}\u0000${p.note}`));
  if (hits.length === 0) return 0;
  await session.transact(
    hits.map((h) => ({
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = $1
        WHERE s = $2 AND o = $3 AND note = $4 AND resolved = 0`,
      params: [verb, h.s, h.o, h.note],
    })),
  );
  return hits.length;
}

/** 평결 — 수락(등록부에 섰다)·기각 둘 다 `resolved` 다. 대기 행이 없으면 false. */
export async function resolveVerbProposalPg(
  session: PgCanonicalSession,
  schema: string,
  verbRaw: string,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `SELECT verb_raw FROM ${schema}.canonical_verb_proposals WHERE verb_raw = $1 AND resolved = 0`,
    [verbRaw],
  );
  if (rows.length === 0) return false;
  await session.transact([
    {
      sql: `UPDATE ${schema}.canonical_verb_proposals SET resolved = 1 WHERE verb_raw = $1`,
      params: [verbRaw],
    },
  ]);
  return true;
}

// ---- 부분 적재 (ISSUE-1082) — 원격 MCP 의 읽기 도구가 **그 질문이 닿는 부분만** PG 에서 읽는다.
//
// 그전 꼴: 도구 호출마다 `loadCanonicalFromPg` 가 일곱 표를 전량 읽고 `restoreCanonical` 이 행마다
// INSERT 해 작업본을 세웠다 — 응답은 노드 하나의 이웃 몇십 줄인데 건너오는 것은 그래프 전부였다
// (비용이 그래프 크기에 선형 · 요청 빈도 문 #353 의 근거가 그것이다).
//
// 이 절의 꼴: 「읽는 범위만 좁히고 판정은 한 벌」.
//   · 검색은 일치 · 차수 · 정렬 · 상한이 PG 한 질의다 — 건너오는 것은 히트와 그 별칭뿐이다.
//   · 이웃 · 노트 부분 그래프는 **부분 덤프**를 세워 기존 `restoreCanonical` 로 넘긴다. 그 작업본 위에서
//     `neighborsOf` · `noteSubgraphOf` · `contradictionMarks` 가 **한 줄도 바뀌지 않고** 돈다.
//
// ⭐ 부분 덤프가 전량 적재와 같은 답을 내는 까닭 — 응답이 기대는 엣지는 셋뿐이다:
//   ① 응답 엣지 자체(그 노드에 닿은 것 · 그 노트에서 나온 것).
//   ② 모순의 쌍 판정(역방향 · 상반 — resurface.ts ①②)은 **같은 두 노드 사이**의 엣지만 본다 ⇒ 응답
//      엣지의 양끝 쌍 사이에 선 엣지 전부(다른 노트에서 온 것 포함).
//   ③ 모순의 순환 판정(③)은 분류 · 구성 동사만 걷고 길이가 9 로 막혀 있다 ⇒ 응답 엣지를 지나는
//      순환의 노드는 씨앗(응답 엣지의 끝점)에서 앞으로 9홉 · 뒤로 9홉 안에 **둘 다** 든다. 그 노드들
//      사이의 분류 · 구성 엣지 전부(유도 부분 그래프)를 데려온다.
//   지문은 노드 이름 집합으로 서고(순서 무관) 같은 지문은 첫 발견이 이기는데, 그 「첫」은 그 노드
//   집합 안의 엣지 순서로만 정해진다 ⇒ 유도 부분 그래프가 다 있으면 전량과 같은 발견이 선다.
//
// ⚠️ SQL 은 PG 와 SQLite 가 함께 읽는 꼴로만 쓴다 — 시험의 가짜 PG 가 sql.js 다(자리표 `$n` 은 한 번씩만:
//    가짜는 `?` 로 바꿔 순서대로 묶는다). 방언이 갈리는 곳은 하나, 바이트 순 대조 `COLLATE "C"` 다
//    (가짜가 `COLLATE BINARY` 로 옮긴다): 작업본(SQLite)은 이름을 바이트로 정렬하고 `LIKE` 가 ASCII 만
//    접는다 — PG 기본 대조는 둘 다 다르다. "C" 대조의 `lower()` 는 ASCII 만 접어 그 의미를 그대로 지킨다.
// ⛔ 읽기 전용 — 이 절이 내보내는 문장에 INSERT · UPDATE · DELETE 가 없다.
// 자리는 pg-store.ts 다 — 정본 테이블 SQL 은 이 파일 밖에서 금지다(org-boundary 가드 · #191 ⑤).

/** 순환 판정의 걸음 상한 — resurface.ts 의 `path.length >= 8` + 닫는 엣지 하나 = 9. */
const CYCLE_HOPS = 9;

const escapeLike = (q: string): string => q.replace(/[\\%_]/g, (c) => `\\${c}`);

type Row = Record<string, unknown>;

const NODE_COLS = "id, name, kind, path, props";
const EDGE_COLS = "e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt";

/** 자리표 발급기 — `$n` 을 한 번씩만 쓴다(가짜 PG 는 순서대로 묶는다). */
function binder(): { p(value: unknown): string; params: unknown[] } {
  const params: unknown[] = [];
  return {
    params,
    p(value) {
      params.push(value);
      return `$${String(params.length)}`;
    },
  };
}

interface Head {
  rev: number;
  registryYml: string;
  meta: CanonicalDump["meta"];
  /** 분류 · 구성 동사 — 순환 판정이 걷는 동사 집합(resurface.ts ③ 과 같은 식). */
  hierVerbs: string[];
}

async function head(session: PgCanonicalSession, schema: string): Promise<Head> {
  const meta = (await session.query(`SELECT key, value FROM ${schema}.canonical_meta ORDER BY key`)) as {
    key: string;
    value: string;
  }[];
  const map = new Map(meta.map((m) => [m.key, m.value]));
  const rev = Number(map.get("rev") ?? "0");
  if (!Number.isInteger(rev) || rev < 0) throw new PgStoreError(422, [`rev 가 수가 아니다: ${map.get("rev")}`]);
  const registryYml = map.get("registry_yml") ?? serializeRegistry(SEED_REGISTRY);
  const hierVerbs = parseRegistry(registryYml)
    .verbs.filter((v) => v.superclass === "분류" || v.superclass === "구성")
    .map((v) => v.id);
  return { rev, registryYml, meta: meta.filter((m) => m.key !== "rev" && m.key !== "registry_yml"), hierVerbs };
}

/** 동사 등록부만 — `verb_registry` 도구와 모순 판정의 재료. 그래프 표는 읽지 않는다. */
export async function loadRegistryYmlFromPg(session: PgCanonicalSession, schema: string): Promise<string> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  return (await head(session, schema)).registryYml;
}

/**
 * 검색 — `searchNodes`(graph-query.ts)와 같은 판정을 PG 에서 낸다: 이름 · 별칭 부분 일치(ASCII 만 접는다),
 * 정확 일치 > 차수 > 이름(바이트 순), 상한 1~100. 빈 질의는 빈 결과다.
 */
export async function searchNodesPg(
  session: PgCanonicalSession,
  schema: string,
  query: string,
  limit = 20,
): Promise<NodeHit[]> {
  assertCanonicalSchema(schema);
  const q = query.trim();
  if (q.length === 0) return [];
  await ensureCanonicalSchema(session, schema);
  const s = schema;
  const like = `%${escapeLike(q)}%`;
  const b = binder();
  const rows = await session.query(
    `SELECT n.id, n.name, n.kind, n.props,
            CAST((SELECT COUNT(*) FROM ${s}.canonical_edges e WHERE e.s = n.id OR e.o = n.id) AS INTEGER) AS degree
     FROM ${s}.canonical_nodes n
     WHERE lower(n.name COLLATE "C") LIKE lower(${b.p(like)} COLLATE "C") ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM ${s}.canonical_aliases a
                   WHERE a.node_id = n.id AND lower(a.alias COLLATE "C") LIKE lower(${b.p(like)} COLLATE "C") ESCAPE '\\')
     ORDER BY (n.name = ${b.p(q)}) DESC, degree DESC, n.name COLLATE "C"
     LIMIT ${b.p(Math.max(1, Math.min(limit, 100)))}`,
    b.params,
  );
  const hits: NodeHit[] = [];
  for (const r of rows) {
    const aliases = await session.query(
      `SELECT alias FROM ${s}.canonical_aliases WHERE node_id = $1 ORDER BY alias COLLATE "C"`,
      [r.id],
    );
    hits.push({
      name: r.name as string,
      kind: r.kind as string,
      degree: Number(r.degree),
      props: parseNodeProps(r.props as string | null),
      aliases: aliases.map((a) => a.alias as string),
    });
  }
  return hits;
}

/**
 * 부분 덤프를 조립한다 — `own` 은 응답 엣지를 고르는 조건(별칭 `e`), `pair` 는 그 양끝 쌍 사이의
 * 엣지를 더 데려오는 조건(없으면 null — 이웃은 응답 엣지가 이미 그 쌍 전부다), `seed` 는 순환 닫힘의
 * 씨앗 노드 id 를 내는 부질의다. 조건들은 자리표를 스스로 발급한다(부를 때마다 새 `$n`).
 */
async function partialDump(
  session: PgCanonicalSession,
  schema: string,
  h: Head,
  focusId: string | null,
  parts: {
    own: (b: ReturnType<typeof binder>) => string;
    pair: ((b: ReturnType<typeof binder>) => string) | null;
    seed: (b: ReturnType<typeof binder>) => string;
  } | null,
): Promise<CanonicalDump> {
  const s = schema;
  const E = `${s}.canonical_edges`;
  let edges: CanonicalDump["edges"] = [];
  if (parts !== null) {
    const b = binder();
    const verbs = (): string => h.hierVerbs.map((v) => b.p(v)).join(", ");
    // 순환 닫힘 — 씨앗에서 분류 · 구성 동사로 앞 · 뒤 9홉 안에 둘 다 드는 노드들의 유도 부분 그래프.
    const ring =
      h.hierVerbs.length === 0
        ? null
        : `WITH RECURSIVE
             seed(id) AS (${parts.seed(b)}),
             fwd(id, d) AS (
               SELECT id, 0 FROM seed
               UNION
               SELECT x.o, f.d + 1 FROM fwd f JOIN ${E} x ON x.s = f.id
               WHERE f.d < ${String(CYCLE_HOPS)} AND x.v IN (${verbs()})),
             bwd(id, d) AS (
               SELECT id, 0 FROM seed
               UNION
               SELECT x.s, w.d + 1 FROM bwd w JOIN ${E} x ON x.o = w.id
               WHERE w.d < ${String(CYCLE_HOPS)} AND x.v IN (${verbs()})),
             ring(id) AS (SELECT id FROM fwd INTERSECT SELECT id FROM bwd)`;
    const where = [
      `(${parts.own(b)})`,
      ...(parts.pair === null ? [] : [`(${parts.pair(b)})`]),
      ...(ring === null
        ? []
        : [`(e.v IN (${verbs()}) AND e.s IN (SELECT id FROM ring) AND e.o IN (SELECT id FROM ring))`]),
    ];
    // ⚠️ 정렬은 전량 적재와 같은 `ORDER BY id`(같은 대조) — 작업본의 행 순서가 같아야 같은 키의 「마지막 행」이 같다.
    edges = (await session.query(
      `${ring ?? ""} SELECT ${EDGE_COLS} FROM ${E} e WHERE ${where.join(" OR ")} ORDER BY e.id`,
      b.params,
    )) as CanonicalDump["edges"];
  }
  // 노드 — 응답 엣지 · 닫힘 엣지의 양끝과 조회 노드. 엣지 수가 닫힘 크기라 id 목록도 그만큼이다.
  const ids = [...new Set([...(focusId === null ? [] : [focusId]), ...edges.flatMap((e) => [e.s, e.o])])];
  const nodes: CanonicalDump["nodes"] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const b = binder();
    const list = ids.slice(i, i + ID_CHUNK).map((id) => b.p(id)).join(", ");
    nodes.push(
      ...((await session.query(
        `SELECT ${NODE_COLS} FROM ${s}.canonical_nodes WHERE id IN (${list})`,
        b.params,
      )) as CanonicalDump["nodes"]),
    );
  }
  // 전량 적재의 `ORDER BY id` 는 PG 대조를 따른다 — 조각들을 그 순서로 합칠 수 없어 여기서는 엣지가 준
  // 등장 순서를 따르지 않고 id 로 고정한다. 노드 표의 행 순서에 기대는 판정은 읽기 도구에 없다.
  nodes.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const aliases =
    focusId === null
      ? []
      : ((await session.query(
          `SELECT node_id, alias FROM ${s}.canonical_aliases WHERE node_id = $1 ORDER BY node_id, alias`,
          [focusId],
        )) as CanonicalDump["aliases"]);
  return {
    schema: CANONICAL_DUMP_SCHEMA,
    rev: h.rev,
    registryYml: h.registryYml,
    nodes,
    aliases,
    edges,
    distinctions: [],
    projections: [],
    meta: h.meta,
    shares: [],
  };
}

/** 한 질의의 `IN (…)` 목록 크기 — SQLite 자리표 상한(32,766) · PG(65,535) 아래. */
const ID_CHUNK = 5000;

/**
 * `neighbors` 의 부분 덤프 — 그 노드(이름, 없으면 별칭) · 닿은 엣지 · 양끝 노드 · 그 노드의 별칭 + 순환 닫힘.
 * 그런 노드가 없으면 그래프 행이 빈 덤프다(`neighborsOf` 가 「없다」로 답한다).
 */
export async function loadNeighborhoodDump(
  session: PgCanonicalSession,
  schema: string,
  name: string,
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const s = schema;
  const h = await head(session, schema);
  const q = name.trim();
  const byName = (await session.query(`SELECT id FROM ${s}.canonical_nodes WHERE name = $1`, [q]))[0] as Row | undefined;
  // 같은 별칭이 두 노드에 서 있으면 작업본은 별칭 표의 기본 키 순(node_id)으로 첫 행을 집는다.
  const byAlias =
    byName ??
    ((
      await session.query(
        `SELECT a.node_id AS id FROM ${s}.canonical_aliases a JOIN ${s}.canonical_nodes n ON n.id = a.node_id
         WHERE a.alias = $1 ORDER BY a.node_id COLLATE "C" LIMIT 1`,
        [q],
      )
    )[0] as Row | undefined);
  if (byAlias === undefined) return partialDump(session, schema, h, null, null);
  const id = byAlias.id as string;
  return partialDump(session, schema, h, id, {
    own: (b) => `e.s = ${b.p(id)} OR e.o = ${b.p(id)}`,
    pair: null,
    seed: (b) => `SELECT ${b.p(id)}`,
  });
}

/**
 * `note_subgraph` 의 부분 덤프 — 그 노트의 노드(경로, 없으면 이름) · 그 노트 출처의 엣지 · 양끝 노드 ·
 * 그 노드의 별칭 + 같은 쌍의 다른 노트 엣지(역방향 · 상반 판정) + 순환 닫힘.
 */
export async function loadNoteSubgraphDump(
  session: PgCanonicalSession,
  schema: string,
  notePath: string,
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const s = schema;
  const E = `${s}.canonical_edges`;
  const h = await head(session, schema);
  const node =
    ((await session.query(`SELECT id FROM ${s}.canonical_nodes WHERE path = $1`, [notePath]))[0] as Row | undefined) ??
    ((await session.query(`SELECT id FROM ${s}.canonical_nodes WHERE name = $1`, [noteName(notePath)]))[0] as
      | Row
      | undefined);
  return partialDump(session, schema, h, node === undefined ? null : (node.id as string), {
    own: (b) => `e.src_note = ${b.p(notePath)}`,
    pair: (b) =>
      `EXISTS (SELECT 1 FROM ${E} n WHERE n.src_note = ${b.p(notePath)}
               AND ((e.s = n.s AND e.o = n.o) OR (e.s = n.o AND e.o = n.s)))`,
    seed: (b) =>
      `SELECT n.s FROM ${E} n WHERE n.src_note = ${b.p(notePath)}
       UNION SELECT n.o FROM ${E} n WHERE n.src_note = ${b.p(notePath)}`,
  });
}
