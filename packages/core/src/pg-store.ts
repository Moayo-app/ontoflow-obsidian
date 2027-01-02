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
// ⭕ 쓰기의 둘째 길 (ISSUE-1510): `flushCanonicalDeltaToPg` 는 읽어 온 덤프와 지금 덤프를 대조해 **바뀐 행만** 쓴다.
// 가드 · 단일 트랜잭션 · 걷어 둔 관계 · 발췌 잇기는 전량 치환과 같고, 결과가 행 단위로 같아야 한다(무작위 대조 시험).
// 허브 가져오기의 저장이 이 길이다. 전량 치환은 빈 정본의 첫 저장 · 플러그인 정본 반영 · 이관에 남는다.
//
// 반쪽 커밋 0 (AC5): flush 는 rev 낙관적 잠금 가드를 단 단일 트랜잭션 — 가드 불일치·전송
// 실패는 전량 롤백 + 명시 오류다. 모아요 보관 0 (AC3): 적재·반영 전부 사용자 PG 와 허브
// 처리 버퍼 사이만 오간다 — 허브에 앉는 영속 상태가 없다.
// noteName — 투영(project.ts)의 「경로 → 노트 이름」과 같은 식이다. 정본 경계는 투영 모듈을 모르므로 수집 쪽 것을 쓴다
// (두 식이 갈리면 부분 적재 등가 시험이 선다 — 이름으로 찾는 노트).
import type { SqlValue } from "sql.js";
import type { PeerIssueRow, SharedRows } from "./shared-rows.js";
import type { ProblemKey } from "./problem-code.js";
import { sameDecision, shownDecisions, whyOnlyPrint, withoutGoneMails, withoutPurged, withoutWhy, type NoteDecision, type NoteDecisionRow } from "./note-decisions.js";
import { CLEARED_STAT, noteName } from "./collect.js";
import { isContactShaped } from "./hub.js";
import { eraseUniqueIds, hasUniqueId } from "./unique-ids.js";
import type { NodeHit } from "./node-props.js";
import {
  clampHops,
  linkHubsAmong,
  pathDag,
  pathFamilyOf,
  pathIndex,
  pickPaths,
  shapePaths,
  type PathLightEdge,
  type PathOptions,
  type PathReason,
  type PathsBetween,
} from "./graph-path.js";
import { SHARE_MARK_PREFIX, shareMarksOf, shareTitlesOf, type ShareMark } from "./share-marks.js";
import { parseNodeProps } from "./node-props.js";
import { movedPath, type NoteMove } from "./note-moves.js";
import { CONTRACT_RULES, contractVerdict } from "./contract-verdict.js";
import { pathEvidenceSql } from "./path-name.js";
import { isIdentifierPrefixVariant, isRootVariant, isSpellingVariant, spellingKeyOf, titleStrippedOf } from "./normalize.js";
import { FALLBACK_VERB_ID, FALLBACK_VERB_RAWS, parseRegistry, serializeRegistry, SEED_REGISTRY, SYSTEM_META_VERBS, systemVerbForRaw, verbForRaw, verbLemma, type Registry } from "./registry.js";
import { findContradictions, OPPOSING_VERBS } from "./resurface.js";
import { idFloorAt, ulid, openWorkingStore, type FileIo, type GraphStore } from "./store.js";

export class PgStoreError extends Error {
  constructor(
    readonly status: number,
    readonly problems: string[],
    /** 안정 키 (ISSUE-1797) — `problems` 와 같은 길이. */
    readonly codes?: readonly ProblemKey[],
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
      `데이터베이스 스키마는 ontoflow 또는 ontoflow_<멤버> 형식이어야 합니다: ${JSON.stringify(schema)}`,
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
    throw new PgStoreError(422, [`예약된 스키마입니다 — ${ORG_SCHEMA} 는 워크스페이스 공용 스키마라 멤버가 쓸 수 없습니다`]);
  }
  if (schema === BUSINESS_GRAPH_SCHEMA) {
    throw new PgStoreError(422, [`예약된 스키마입니다 — ${BUSINESS_GRAPH_SCHEMA} 는 업무 레코드 그래프라 멤버가 쓸 수 없습니다`]);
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
export const INBOX_MD_CHARS_CAP = 1_000_000;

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
    // 할 일은 한 번 말하고 어느 행의 어느 칸인지는 줄마다 짚는다 (ISSUE-1797) — 「 — 」 앞이 그 자리다.
    const rows = problems.slice(0, ROW_PROBLEM_CAP).map((line) => ({ code: "db-row", values: { row: line.split(" — ")[0] ?? line } }));
    const more = problems.length > rows.length ? [{ code: "db-rows-more", values: { n: String(problems.length - rows.length) } }] : [];
    const lines = ["데이터베이스의 행이 깨져 있습니다 — 아래 행을 고쳐 주세요", ...shown];
    throw new PgStoreError(422, lines, ["db-rows-broken", ...rows, ...more]);
  }
}

/**
 * 문장 하나를 준비해 행마다 다시 쓴다 (ISSUE-1850). `db.run` 은 부를 때마다 문장을 새로 준비해서, 지도를 열 때마다
 * 도는 복원이 행 수만큼 그 값을 냈다(개념 2.6만 · 관계 2.3만의 합성 그래프에서 복원 시간의 절반 남짓).
 */
function insertRows<T>(db: GraphStore["db"], sql: string, rows: readonly T[], params: (row: T) => SqlValue[]): void {
  const stmt = db.prepare(sql);
  try {
    for (const row of rows) stmt.run(params(row));
  } finally {
    stmt.free();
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
    insertRows(db, "INSERT INTO nodes(id, name, kind, path, props) VALUES (?,?,?,?,?)", dump.nodes, (n) => [n.id, n.name, n.kind, n.path, n.props]);
    insertRows(db, "INSERT INTO aliases(node_id, alias) VALUES (?,?)", dump.aliases, (a) => [a.node_id, a.alias]);
    insertRows(
      db,
      "INSERT INTO edges(id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      dump.edges,
      (e) => [e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null],
    );
    insertRows(db, "INSERT INTO distinctions(a, b) VALUES (?,?)", dump.distinctions, (d) => [d.a, d.b]);
    insertRows(db, "INSERT INTO projections(dest, local_id, remote_id, synced_at) VALUES (?,?,?,?)", dump.projections, (pr) => [
      pr.dest,
      pr.local_id,
      pr.remote_id,
      pr.synced_at,
    ]);
    insertRows(db, "INSERT INTO meta(key, value) VALUES (?,?)", dump.meta, (m) => [m.key, m.value]);
    insertRows(db, "INSERT INTO shares(kind, ref, shared_at) VALUES (?,?,?)", dump.shares ?? [], (sh) => [sh.kind, sh.ref, sh.shared_at]);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    // 실패한 작업본도 닫는다 (ISSUE-882) — 호출자에게 돌아가지 않는 작업본은 닫을 사람이 없다.
    db.close();
    // 뒷문 (ISSUE-569) — enum 검사 밖의 제약 위반(이름 UNIQUE·논리 엣지 중복 등)도 사용자
    // 데이터의 꼴 문제다: 맨 500 대신 422 로 원문 메시지를 실어 교정 좌표를 준다.
    if (e instanceof PgStoreError) throw e;
    const cause = String(e instanceof Error ? e.message : e);
    throw new PgStoreError(422, [
      "데이터베이스 복원에 실패했습니다 — 행이 제약 조건에 맞지 않습니다 (행을 고친 뒤 다시 시도해 주세요)",
      cause,
    ], ["db-restore-failed", { code: "db-row", values: { row: cause } }]);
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
    // 메모로 남길 것인가 (ISSUE-1369) — `InboxMemo` JSON. NULL 이면 남기지 않는다(콘솔 올리기 · 옛 행 · 스위치 꺼짐).
    { sql: `ALTER TABLE ${s}.canonical_inbox ADD COLUMN IF NOT EXISTS memo TEXT` },
    memoTable(s),
    {
      // 연결한 계정에서 확인한 회원 본인의 이름 (ISSUE-2080) — 외부 AI 읽기가 다른 사람의 이름을 가릴 때 본인만 남긴다.
      // 여기 없으면 가린다. 덤프 밖이다 (TABLES 비포함 — 다음 가져오기가 다시 적는다).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.hub_viewer_names(name TEXT PRIMARY KEY)`,
    },
    {
      // 계약 문서 판정 (ISSUE-2086) — 외부 AI 읽기가 가릴 노트다. `rules` 가 옛 판이거나 행이 없으면 외부 AI 에 답하기 전에 다시 판정한다.
      // `place` 는 관리자가 정한 자리(JSON 배열), 모르면 NULL. note 가 빈 행은 「가져온 글의 사본을 다 보았다」는 표다.
      // `hit` 이 합친 판정이다. `said` 는 모델의 답(1 · 0), `seen` 은 그때 읽은 글의 지문 — 읽지 않았으면 둘 다 NULL 이다.
      sql: `CREATE TABLE IF NOT EXISTS ${s}.hub_contract_notes(
        note TEXT PRIMARY KEY, hit INTEGER NOT NULL, rules TEXT NOT NULL, place TEXT, seen TEXT, said INTEGER)`,
    },
    ...noteDecisionTables(s),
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
      // 소스 가져오기의 표 (ISSUE-1272 AC3) — 파일 하나에 한 행. 칸이 둘로 갈린다: `choices` 는 **사람이** 쓰고(콘솔 저장 문),
      // `sheets` · `created` 는 **가져오기가** 쓴다 — 가져오기 도중 사람이 고른 것을 가져오기 끝의 기록이 덮지 않는다.
      // `sheets` 는 미리보기 재료(읽는 덩이의 앞 줄)와 마지막으로 읽은 선택 · 수다. `created` 는 이 파일이 **새로 세운**
      // 노드 이름이다(「내가 만든 것만 걷기」의 재료). 다시 읽을 표 = `chosen_at` 이 `landed_from` 과 다른 행.
      // 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 — 당김 장부와 같은 결: 자리 이관에 안 실리면 선택만 기본값으로 돈다).
      sql: `CREATE TABLE IF NOT EXISTS ${s}.hub_table_choices(
        source TEXT NOT NULL, file_id TEXT NOT NULL, title TEXT NOT NULL, sheets TEXT NOT NULL,
        created TEXT NOT NULL, choices TEXT NOT NULL DEFAULT '{}', chosen_at TEXT, landed_from TEXT,
        at TEXT NOT NULL, PRIMARY KEY(source, file_id))`,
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
      // 걷은 엣지가 다시 서지 않는 것은 판단 기록이 지킨다(`withoutRetracted` — ISSUE-1305).
      // 덤프·flush 전량 교체의 밖이다 (TABLES 비포함 — 보류함들과 같은 결).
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
    // 판단 기록 (ISSUE-1315) — 원래 관계의 사본과 되돌리기. TABLES 비포함: 반영이 지우지 않는다.
    decisionTable(s),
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

/**
 * 덤프(`TABLES`) 밖의 표 — 제공 데이터베이스를 해제할 때 파일에 함께 싣는다 (ISSUE-1468). 새 표는 여기에 넣거나
 * `SEAT_EXPORT_ELSEWHERE` 에 이유를 적는다: 둘 다 없으면 `seat-export.test.ts` 가 실패한다.
 */
export const SEAT_EXPORT_TABLES = [
  "canonical_inbox",
  "hub_pull_state",
  "hub_table_choices",
  "hub_viewer_names",
  "hub_contract_notes",
  "canonical_decisions",
  "canonical_note_decisions",
  "canonical_note_decision_removals",
  "canonical_note_decision_purges",
  "canonical_inference_verdicts",
  "canonical_proposals",
  "canonical_table_edges",
  "canonical_typing_proposals",
  "canonical_verb_proposals",
  "canonical_verb_proposal_pairs",
] as const;

/** 표 이름 → 이 목록에 없는 이유. */
export const SEAT_EXPORT_ELSEWHERE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(TABLES.map((t) => [`canonical_${t}`, "덤프가 싣는다"])),
  canonical_memos: "파일의 memos 칸이 싣는다",
};

/** 덤프 밖 표의 행 전부. 빈 표는 싣지 않는다. 적재(`loadCanonicalFromPg`) 뒤에 부른다 — 표는 이미 서 있다. */
export async function loadSeatExportTables(
  session: PgCanonicalSession,
  schema: string,
): Promise<Record<string, Record<string, unknown>[]>> {
  assertCanonicalSchema(schema);
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const table of SEAT_EXPORT_TABLES) {
    const rows = await session.query(`SELECT * FROM ${schema}.${table}`);
    if (rows.length > 0) out[table] = rows;
  }
  return out;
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
  /** 같은 트랜잭션에 실을 문장 — 평결과 그 기록이 그래프와 함께 서거나 함께 물러난다 (ISSUE-1315). */
  extra: readonly PgStatement[] = [],
  /** 지난 저장 뒤 이름이 바뀐 노트 (ISSUE-1683) — 걷은 관계의 기록이 새 이름을 따라간다. */
  moved: readonly NoteMove[] = [],
): Promise<{ rev: number; blocked: number }> {
  assertCanonicalSchema(schema);
  if (dump.schema !== CANONICAL_DUMP_SCHEMA) {
    throw new PgStoreError(422, [`덤프 스키마가 맞지 않는다 (기대 ${CANONICAL_DUMP_SCHEMA})`]);
  }
  assertCanonicalRows(dump); // 받는 문에서 거절해야 읽기 화면 전부가 인질이 되지 않는다 (ISSUE-569)
  const s = schema;
  const next = dump.rev + 1;
  const retracted = await liveRetractions(session, schema, dump, moved);
  const kept = await withoutRetracted(session, schema, dump, retracted.docs, moved);
  const statements = canonicalReplaceStatements(schema, await withKeptExcerpts(session, schema, kept), next);
  // 가드 — 첫 flush(rev 0·meta 비어 있음)는 부재 허용, 그 뒤는 rev 일치가 조건이다.
  const guard: PgStatement =
    dump.rev === 0
      ? {
          sql: `SELECT 1 AS ok WHERE NOT EXISTS (SELECT 1 FROM ${s}.canonical_meta WHERE key = 'rev' AND value <> '0')`,
        }
      : { sql: `SELECT 1 AS ok FROM ${s}.canonical_meta WHERE key = 'rev' AND value = $1`, params: [String(dump.rev)] };
  await session.transact([...statements, ...retracted.statements, ...extra], guard);
  return { rev: next, blocked: dump.edges.length - kept.edges.length };
}

// ---- 바뀐 행만 저장 (ISSUE-1510) — 전량 치환의 둘째 길 ----
//
// 전량 치환은 그래프 크기에 비례한다(관계 10만 = 문장 15만 · `deploy/flush-cost.md`). 묶음마다 저장하려면 묶음이
// 바꾼 만큼만 써야 한다. 이 길은 **읽어 온 덤프(base)와 지금 덤프를 대조**해 다른 행만 쓴다 — 변경 장부를 따로
// 두지 않으므로 작업본을 만지는 모든 연산(더하기 · 걷기 · 별칭 · 합치기 · 투영 갱신)이 새 규칙 없이 실린다.
// ⛔ 결과는 전량 치환과 **행 단위로 같아야 한다.** rev 가드가 「PG = base」를 보증하므로(다르면 409), 전량 치환이
//    PG 에서 읽던 것(발췌 잇기)은 base 에서 읽는다. 걷어 둔 관계만 PG 에 묻는다 — 판단 기록은 덤프 밖이다.
// 전량 치환이 남는 자리: 빈 데이터베이스의 첫 저장 · 재색인의 첫 묶음 · 플러그인 정본 반영 · 이관. 호출자가 고른다.

/** 한 문장에 싣는 행 수 — 관계 11칸 × 400 = 4,400 매개변수(PostgreSQL 상한 65,535). */
const DELTA_ROWS = 400;

interface DeltaTable<R> {
  table: string;
  columns: readonly string[];
  /** 기본 키 칸 — `columns` 의 앞머리다. */
  keys: number;
  values(row: R): unknown[];
}

const DELTA_NODES: DeltaTable<CanonicalDump["nodes"][number]> = {
  table: "nodes",
  columns: ["id", "name", "kind", "path", "props"],
  keys: 1,
  values: (n) => [n.id, n.name, n.kind, n.path, n.props],
};
const DELTA_ALIASES: DeltaTable<CanonicalDump["aliases"][number]> = {
  table: "aliases",
  columns: ["node_id", "alias"],
  keys: 2,
  values: (a) => [a.node_id, a.alias],
};
const DELTA_EDGES: DeltaTable<CanonicalDump["edges"][number]> = {
  table: "edges",
  columns: ["id", "s", "v", "o", "confidence", "fallback", "by", "src_note", "src_lost", "origin", "excerpt"],
  keys: 1,
  values: (e) => [e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null],
};
const DELTA_DISTINCTIONS: DeltaTable<CanonicalDump["distinctions"][number]> = {
  table: "distinctions",
  columns: ["a", "b"],
  keys: 2,
  values: (d) => [d.a, d.b],
};
const DELTA_PROJECTIONS: DeltaTable<CanonicalDump["projections"][number]> = {
  table: "projections",
  columns: ["dest", "local_id", "remote_id", "synced_at"],
  keys: 2,
  values: (pr) => [pr.dest, pr.local_id, pr.remote_id, pr.synced_at],
};
const DELTA_META: DeltaTable<CanonicalDump["meta"][number]> = {
  table: "meta",
  columns: ["key", "value"],
  keys: 1,
  values: (m) => [m.key, m.value],
};
const DELTA_SHARES: DeltaTable<NonNullable<CanonicalDump["shares"]>[number]> = {
  table: "shares",
  columns: ["kind", "ref", "shared_at"],
  keys: 2,
  values: (sh) => [sh.kind, sh.ref, sh.shared_at],
};

interface TableDelta {
  /** 새 행과 값이 달라진 행 — 넣거나 덮는다. */
  upserts: unknown[][];
  /** 사라진 행의 기본 키. */
  deletes: unknown[][];
}

function tableDelta<R>(shape: DeltaTable<R>, before: readonly R[], after: readonly R[]): TableDelta {
  const keyOf = (values: unknown[]): string => JSON.stringify(values.slice(0, shape.keys));
  const was = new Map(
    before.map((row) => {
      const values = shape.values(row);
      return [keyOf(values), JSON.stringify(values)] as const;
    }),
  );
  const upserts: unknown[][] = [];
  const kept = new Set<string>();
  for (const row of after) {
    const values = shape.values(row);
    const key = keyOf(values);
    kept.add(key);
    if (was.get(key) !== JSON.stringify(values)) upserts.push(values);
  }
  const deletes = [...was.keys()].filter((key) => !kept.has(key)).map((key) => JSON.parse(key) as unknown[]);
  return { upserts, deletes };
}

/** 지우기 문장 — 기본 키 묶음으로. 칸이 여럿이면 행 값 비교다(PostgreSQL · SQLite 둘 다 받는 꼴). */
function deltaDeletes<R>(schema: string, shape: DeltaTable<R>, keys: readonly unknown[][]): PgStatement[] {
  const cols = shape.columns.slice(0, shape.keys);
  const out: PgStatement[] = [];
  for (let i = 0; i < keys.length; i += DELTA_ROWS) {
    const batch = keys.slice(i, i + DELTA_ROWS);
    let n = 0;
    const mark = (): string => `$${String((n += 1))}`;
    const where =
      shape.keys === 1
        ? `${cols[0] as string} IN (${batch.map(mark).join(",")})`
        : `(${cols.join(", ")}) IN (VALUES ${batch.map((key) => `(${key.map(mark).join(",")})`).join(",")})`;
    out.push({ sql: `DELETE FROM ${schema}.canonical_${shape.table} WHERE ${where}`, params: batch.flat() });
  }
  return out;
}

/** 넣거나 덮는 문장 — 여러 행을 한 문장에 싣는다(행마다 왕복하지 않는다). */
function deltaUpserts<R>(schema: string, shape: DeltaTable<R>, rows: readonly unknown[][]): PgStatement[] {
  const keys = shape.columns.slice(0, shape.keys);
  const rest = shape.columns.slice(shape.keys);
  const onConflict = rest.length === 0 ? "DO NOTHING" : `DO UPDATE SET ${rest.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`;
  const out: PgStatement[] = [];
  for (let i = 0; i < rows.length; i += DELTA_ROWS) {
    const batch = rows.slice(i, i + DELTA_ROWS);
    let n = 0;
    const tuples = batch.map((row) => `(${row.map(() => `$${String((n += 1))}`).join(",")})`).join(",");
    out.push({
      sql: `INSERT INTO ${schema}.canonical_${shape.table}(${shape.columns.join(", ")}) VALUES ${tuples} ON CONFLICT (${keys.join(", ")}) ${onConflict}`,
      params: batch.flat(),
    });
  }
  return out;
}

/**
 * 노드 이름은 유일하다(UNIQUE). 살아남는 노드의 옛 이름을 다른 노드가 새로 쓰면(이름 맞바꾸기) 여러 행 문장이
 * 순서에 따라 유일성에 걸린다 — 그런 변경은 전량 치환으로 보낸다(지우고 넣으므로 순서가 없다).
 */
function renamesCollide(before: CanonicalDump["nodes"], after: CanonicalDump["nodes"]): boolean {
  const next = new Map(after.map((n) => [n.id, n.name]));
  const freed = new Set(before.filter((n) => next.has(n.id) && next.get(n.id) !== n.name).map((n) => n.name));
  if (freed.size === 0) return false;
  const was = new Map(before.map((n) => [n.id, n.name]));
  return after.some((n) => was.get(n.id) !== n.name && freed.has(n.name));
}

export interface DeltaFlushResult {
  rev: number;
  /** 사용자가 걷어 둬서 넣지 않은 관계의 수 (ISSUE-1305) — 전량 치환과 같은 뜻이다. */
  blocked: number;
  /** 정본 표에 넣거나 덮은 행 · 지운 행. 변경이 없으면 둘 다 0 이고 rev 도 그대로다. */
  written: { upserts: number; deletes: number };
  /** 이름 맞바꾸기라 전량 치환으로 보냈는가. */
  full: boolean;
}

/**
 * 바뀐 행만 저장한다 (ISSUE-1510). `base` 는 작업본을 세운 덤프(`loadCanonicalFromPg` 가 돌려준 것)이고 `dump` 는
 * 지금의 작업본이다. rev 가드 · 단일 트랜잭션 · 걷어 둔 관계 · 발췌 잇기는 전량 치환과 같다.
 * 변경이 없으면 쓰지 않는다 — rev 가 그대로다. 저장 용량 문(507)은 전량 치환과 같이 호출자가 앞에 세운다.
 */
export async function flushCanonicalDeltaToPg(
  session: PgCanonicalSession,
  schema: string,
  base: CanonicalDump,
  dump: CanonicalDump,
  extra: readonly PgStatement[] = [],
): Promise<DeltaFlushResult> {
  assertCanonicalSchema(schema);
  if (dump.schema !== CANONICAL_DUMP_SCHEMA || base.schema !== CANONICAL_DUMP_SCHEMA) {
    throw new PgStoreError(422, [`덤프 스키마가 맞지 않는다 (기대 ${CANONICAL_DUMP_SCHEMA})`]);
  }
  if (base.rev !== dump.rev) throw new PgStoreError(422, ["기준 덤프와 지금 덤프의 rev 가 다릅니다 — 같은 읽기에서 나온 쌍이어야 합니다"]);
  if (dump.rev === 0) throw new PgStoreError(422, ["빈 데이터베이스의 첫 저장은 모두 새로 써야 합니다"]);
  assertCanonicalRows(dump);
  if (renamesCollide(base.nodes, dump.nodes)) {
    const full = await flushCanonicalToPg(session, schema, dump, extra);
    return { ...full, written: { upserts: 0, deletes: 0 }, full: true };
  }
  const s = schema;
  // 걷어 둔 관계 — 새 관계와 끝점 · 동사 · 출처가 달라진 관계만 묻는다. 그대로인 관계는 이미 서 있는 행이라 막히지 않는다.
  const wasEdge = new Map(base.edges.map((e) => [e.id, logicalKey(e)]));
  const fresh = dump.edges.filter((e) => wasEdge.get(e.id) !== logicalKey(e));
  const allowed = new Set(
    fresh.length === 0 ? fresh : (await withoutRetracted(session, schema, { ...dump, edges: fresh }, (await liveRetractions(session, schema, dump)).docs)).edges,
  );
  const blockedIds = new Set(fresh.filter((e) => !allowed.has(e)).map((e) => e.id));
  // 발췌 잇기 — 전량 치환이 PG 에서 읽던 「같은 논리 관계의 발췌」를 base 에서 읽는다(가드가 둘이 같음을 보증한다).
  const excerptKey = (e: { s: string; v: string; o: string; src_note: string | null }): string => `${e.s}\u0000${e.v}\u0000${e.o}\u0000${e.src_note ?? ""}`;
  const excerptOf = new Map(base.edges.filter((e) => e.excerpt != null).map((e) => [excerptKey(e), e.excerpt as string]));
  const edges = dump.edges
    .filter((e) => !blockedIds.has(e.id))
    .map((e) => (e.excerpt != null ? e : { ...e, excerpt: excerptOf.get(excerptKey(e)) ?? null }));

  const deltas = [
    [DELTA_NODES, tableDelta(DELTA_NODES, base.nodes, dump.nodes)],
    [DELTA_ALIASES, tableDelta(DELTA_ALIASES, base.aliases, dump.aliases)],
    [DELTA_EDGES, tableDelta(DELTA_EDGES, base.edges, edges)],
    [DELTA_DISTINCTIONS, tableDelta(DELTA_DISTINCTIONS, base.distinctions, dump.distinctions)],
    [DELTA_PROJECTIONS, tableDelta(DELTA_PROJECTIONS, base.projections, dump.projections)],
    [DELTA_META, tableDelta(DELTA_META, base.meta, dump.meta)],
    [DELTA_SHARES, tableDelta(DELTA_SHARES, base.shares ?? [], dump.shares ?? [])],
  ] as [DeltaTable<never>, TableDelta][];
  const written = {
    upserts: deltas.reduce((sum, [, d]) => sum + d.upserts.length, 0),
    deletes: deltas.reduce((sum, [, d]) => sum + d.deletes.length, 0),
  };
  const registryChanged = base.registryYml !== dump.registryYml;
  const guard: PgStatement = { sql: `SELECT 1 AS ok FROM ${s}.canonical_meta WHERE key = 'rev' AND value = $1`, params: [String(dump.rev)] };
  if (written.upserts === 0 && written.deletes === 0 && !registryChanged && extra.length === 0) {
    // 바뀐 것이 없다 — 쓰지 않는다 (AC6). 가드는 그래도 본다: 「바뀐 것이 없다」는 base 에 대한 말이라, 그 사이 다른 쓰기가
    // 있었으면(409) 호출자가 최신 정본 위에 다시 얹어야 한다 — 거기서는 같은 변경이 바뀐 행이 될 수 있다.
    await session.transact([], guard);
    return { rev: dump.rev, blocked: blockedIds.size, written, full: false };
  }
  const next = dump.rev + 1;
  const upsertMeta = (key: string, value: string): PgStatement => ({
    sql: `INSERT INTO ${s}.canonical_meta(key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    params: [key, value],
  });
  const statements: PgStatement[] = [
    // 지우기가 먼저다 — 지워진 노드의 이름을 새 노드가 쓸 수 있다(UNIQUE).
    ...deltas.flatMap(([shape, d]) => deltaDeletes(s, shape, d.deletes)),
    ...deltas.flatMap(([shape, d]) => deltaUpserts(s, shape, d.upserts)),
    ...(registryChanged ? [upsertMeta("registry_yml", dump.registryYml)] : []),
    upsertMeta("rev", String(next)),
  ];
  await session.transact([...statements, ...extra], guard);
  return { rev: next, blocked: blockedIds.size, written, full: false };
}

/**
 * 살아 있는 철회를 읽고, 이름이 바뀐 노트의 것은 새 이름으로 옮긴다 (ISSUE-1683). 옮긴 기록은 그래프와 한 트랜잭션에 선다.
 * 같은 묶음이 다시 오면, 비운 이름을 다른 노트가 쓴 경우 엉뚱한 노트로 옮겨 간다 — 지금 선 이름에서 떠나는 이름 변경의 id 를
 * 기록에 남겨 건너뛴다(그 이름에 오기 전의 일이다). 위키링크 관계의 주어는 노트 이름이라 함께 바꾼다(`departNotes` 와 같은 규칙).
 */
async function liveRetractions(
  session: PgCanonicalSession,
  schema: string,
  dump: CanonicalDump,
  moved: readonly NoteMove[] = [],
): Promise<{ docs: VerdictDoc[]; statements: PgStatement[] }> {
  if (dump.rev === 0) return { docs: [], statements: [] }; // 첫 flush — 스키마도 판단도 아직 없다
  await session.transact([decisionTable(schema)]);
  const rows = (await session.query(
    `SELECT id, head, doc FROM ${schema}.canonical_decisions WHERE kind = 'retract' AND undone_at IS NULL`,
  )) as { id: string; head: string; doc: string }[];
  const statements: PgStatement[] = [];
  const docs = rows.map((row) => {
    let doc = JSON.parse(row.doc) as VerdictDoc;
    let head = JSON.parse(row.head) as DecisionHead;
    const seen = new Set(doc.moves);
    let changed = false;
    for (const m of moved) {
      if (seen.has(m.id) || !doc.removed.some((e) => e.src_note === m.from)) continue;
      changed = true;
      const was = noteName(m.from);
      const now = noteName(m.to);
      const linked = doc.removed.some((e) => e.src_note === m.from && e.origin === "wikilink" && e.sn === was);
      if (head.note === m.from) head = { ...head, note: m.to, ...(linked && head.s === was ? { s: now } : {}) };
      doc = {
        ...doc,
        removed: doc.removed.map((e) =>
          e.src_note !== m.from
            ? e
            : { ...e, src_note: m.to, ...(e.origin === "wikilink" && e.sn === was && was !== now ? { s: "", sn: now } : {}) }, // 새 이름의 노드는 이름으로 찾는다
        ),
      };
    }
    if (!changed) return doc;
    const { removed } = doc;
    doc = { ...doc, moves: moved.filter((m) => removed.some((e) => e.src_note === m.from)).map((m) => m.id) };
    statements.push({
      sql: `UPDATE ${schema}.canonical_decisions SET head = $1, doc = $2 WHERE id = $3`,
      params: [JSON.stringify(head), JSON.stringify(doc), row.id],
    });
    return doc;
  });
  return { docs, statements };
}

/**
 * 걷은 관계는 다시 서지 않는다 (ISSUE-1305) — 판단 기록의 살아 있는 철회(콘솔 · 대화)와 같은 주장의 자동 관계가 **새로**
 * 들어오면 뺀다. 되돌리면 그 행이 닫혀 막는 것도 풀린다. 사람이 정한 관계와 다른 노트의 같은 주장은 지나가고, 이미 서
 * 있는 행은 지우지 않는다(합치기가 옮겨 온 관계를 지우면 합치기 되돌리기가 그것을 잃는다).
 *
 * 「같은 주장」의 열쇠 (ISSUE-1662 · Henry 2026-12-15 「추천대로 막기」) — 같은 출처 노트 · 같은 두 끝점이면:
 *   · 같은 동사 · 같은 방향 (#1305 그대로).
 *   · 폴백(`related-to`) · 뒤집힌 방향 · 같은 상위분류의 다른 동사 — 엔진 · 지시문이 바뀌면 같은 주장이 이 꼴로 바꿔 말해져
 *     다시 섰다(#1657 실측: 엔진 교체 때 11.4%).
 *   끝점은 노드가 같거나, 이름의 `titleStrippedOf`(소문자 · 공백 · 바깥 겹낫표)가 같으면 같다. 포함 관계 이름은 다른 끝점이다.
 *   넓히지 않는 자리: 상반 쌍(`supports` ↔ `refutes` — 반대 주장) · 걷은 것이 폴백(같은 동사만) · system 동사와 기본 등록부
 *   밖 동사(사용자가 확정한 커스텀 동사 · #856 승격분 — 같은 열쇠만) · 다른 상위분류의 동사(다른 주장) · 모순 평결로 걷은 관계의 뒤집힌 방향(그것은 평결이
 *   남긴 쪽이다 — 평결 기록은 걷은 쪽만 싣는다).
 * 읽기가 가드 밖인 것은 `withKeptExcerpts` 와 같다 — 그 사이 선 판단은 rev 를 올려 이 쓰기를 409 로 꺾는다.
 */
async function withoutRetracted(
  session: PgCanonicalSession,
  schema: string,
  dump: CanonicalDump,
  docs: readonly VerdictDoc[],
  moved: readonly NoteMove[] = [],
): Promise<CanonicalDump> {
  if (docs.length === 0) return dump;
  const ids = new Set(dump.nodes.map((n) => n.id));
  const nameOf = new Map(dump.nodes.map((n) => [n.id, n.name]));
  const byName = new Map([...dump.aliases.map((a) => [a.alias, a.node_id] as const), ...dump.nodes.map((n) => [n.name, n.id] as const)]);
  const end = (id: string, name: string): string => (ids.has(id) ? id : (byName.get(name) ?? id));
  // 끝점의 얼굴 — 풀린 노드의 이름(없으면 기록의 이름)을 벗긴 꼴. 같은 노드는 늘 같은 얼굴이다. 대소문자만 다른 두 이름 ·
  // 사용자가 분리 판정한 쌍(distinctions)도 얼굴이 같으면 같은 끝점으로 친다 — 막는 쪽으로만 넓어지고(덜 서는 것) 되돌리면 풀린다.
  const face = (id: string, fallbackName: string): string => titleStrippedOf(nameOf.get(id) ?? fallbackName);
  const familyOf = SEED_FAMILIES;
  const opposing = new Set(OPPOSING_VERBS.flatMap(([a, b]) => [`${a}\u0000${b}`, `${b}\u0000${a}`]));
  const system = new Set(SYSTEM_META_VERBS.map((v) => v.id));
  type Claim = { s: string; o: string; v: string; note: string | null; verdict: boolean };
  const byNote = new Map<string | null, Claim[]>();
  const all: Claim[] = docs.flatMap((doc) => {
    return doc.removed.map((e) => {
      const s = end(e.s, e.sn);
      const o = end(e.o, e.on);
      return { s: face(s, e.sn), o: face(o, e.on), v: e.v, note: e.src_note, verdict: doc.findingKey !== undefined };
    });
  });
  for (const c of all) {
    const list = byNote.get(c.note);
    if (list === undefined) byNote.set(c.note, [c]);
    else list.push(c);
  }
  const blocks = (e: CanonicalEdge): boolean => {
    const claims = byNote.get(e.src_note);
    if (claims === undefined) return false;
    const s = face(e.s, e.s);
    const o = face(e.o, e.o);
    return claims.some((c) => {
      const same = c.s === s && c.o === o;
      const flipped = c.s === o && c.o === s;
      if (!same && !flipped) return false;
      if (same && c.v === e.v) return true; // #1305 — 같은 열쇠
      // 걷은 것이 폴백이면 같은 동사만 — 연관은 방향이 없으니 뒤집힌 방향도 같은 주장이다(평결이 남긴 쪽은 빼고).
      if (c.v === FALLBACK_VERB_ID) return flipped && e.v === c.v && !c.verdict;
      // 넓힌 열쇠 — 걷은 동사 · 새 동사가 둘 다 등록부의 닫힌 동사일 때만, 걷은 것이 폴백이 아닐 때만.
      const was = familyOf.get(c.v);
      const now = familyOf.get(e.v);
      if (was === undefined || now === undefined || system.has(c.v) || system.has(e.v)) return false;
      if (flipped && c.verdict) return false; // 평결이 남긴 쪽
      if (opposing.has(`${c.v}\u0000${e.v}`)) return false; // 반대 주장
      return e.v === FALLBACK_VERB_ID || e.v === c.v || now === was;
    });
  };
  const back = dump.edges.filter((e) => e.by === "auto" && blocks(e));
  if (back.length === 0) return dump;
  // 이름만 바뀐 노트의 관계는 이미 서 있던 행이다 — 옛 이름으로 선 것도 새 이름으로 견준다 (ISSUE-1683).
  const standing = new Set(
    (await edgesTouching(session, schema, [...new Set(back.map((e) => e.s))])).flatMap((e) => [
      logicalKey(e),
      logicalKey({ ...e, src_note: movedPath(e.src_note, moved) }),
    ]),
  );
  const blocked = new Set(back.filter((e) => !standing.has(logicalKey(e))));
  return { ...dump, edges: dump.edges.filter((e) => !blocked.has(e)) };
}

/**
 * 넓힌 열쇠가 읽는 상위분류 — 기본 등록부의 닫힌 동사뿐이다. 사용자가 확정한 커스텀 동사(#856 승격분이 이것을 쓴다)와
 * system 동사는 여기 없어 같은 열쇠만 막는다.
 */
const SEED_FAMILIES: ReadonlyMap<string, string> = new Map(SEED_REGISTRY.verbs.map((v) => [v.id, v.superclass]));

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

/** 수신함 행이 드는 메모 표식 (ISSUE-1369). `via` 는 AI 연결 키에 사용자가 붙인 이름 — 모르면 null 이고 추정하지 않는다. */
export type InboxMemo = { kind: "chat"; via: string | null } | { kind: "clip"; url: string };

export async function pushInbox(
  session: PgCanonicalSession,
  schema: string,
  note: { title: string; md: string; memo?: InboxMemo | undefined },
  now: string,
): Promise<{ id: string }> {
  assertCanonicalSchema(schema);
  const md = eraseUniqueIds(note.md);
  if (note.title.trim().length === 0 || md.trim().length === 0) {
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
  const title = eraseUniqueIds(note.title).trim() || "무제"; // 제목이 번호뿐이었으면 남는 글이 없다 (ISSUE-2080)
  const id = crypto.randomUUID();
  await session.transact([
    ...ddl(schema), // 멱등 — 첫 캡처가 적재(탄생)보다 먼저 올 수 있다
    {
      sql: `INSERT INTO ${schema}.canonical_inbox(id, title, md, captured_at, memo) VALUES ($1,$2,$3,$4,$5)`,
      params: [id, title.slice(0, 200), md, now, note.memo === undefined ? null : JSON.stringify(note.memo)],
    },
  ]);
  return { id };
}

/** id 동반 수신함 노트 — 2단 드레인(#439 ③)에서 ack 가 짚는 손잡이다. */
export interface PeekedInboxNote extends InboxNote {
  id: string;
  memo?: InboxMemo;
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
    `SELECT id, title, md, captured_at, memo FROM ${schema}.canonical_inbox ORDER BY captured_at, id`,
  )) as { id: string; title: string; md: string; captured_at: string; memo: string | null }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    md: r.md,
    capturedAt: r.captured_at,
    ...(r.memo === null ? {} : { memo: JSON.parse(r.memo) as InboxMemo }),
  }));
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

/**
 * 삭제 확인 (#439 ③ — 2단 드레인의 뒷절반): 확정된 id 만 지운다. 모르는 id 는 무해(멱등).
 * 남길 메모는 같은 트랜잭션에 선다 (ISSUE-1369) — 수신함에서 지워졌는데 메모가 없는 순간이 없다.
 */
export async function ackInbox(
  session: PgCanonicalSession,
  schema: string,
  ids: readonly string[],
  memos: readonly MemoRow[] = [],
): Promise<void> {
  assertCanonicalSchema(schema);
  if (ids.length === 0) return;
  await session.transact([
    ...memos.map((m) => insertMemo(schema, m)),
    ...ids.map((id) => ({ sql: `DELETE FROM ${schema}.canonical_inbox WHERE id = $1`, params: [id] })),
  ]);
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
      sql: `INSERT INTO ${schema}.canonical_inbox(id, title, md, captured_at, memo) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT(id) DO NOTHING`,
      params: [n.id, n.title, n.md, n.capturedAt, n.memo === undefined ? null : JSON.stringify(n.memo)] as unknown[],
    })),
  ]);
}

// ---- 남긴 메모 (ISSUE-1369) — 처리한 캡처가 남는 자리. 대화 캡처는 확정한 문장 그대로, 웹 클립은 제목과 주소뿐이다.
// 덤프 · flush 전량 교체의 밖이라(TABLES 비포함) 이관(org-seat.ts)과 제공 자리 반출이 따로 나른다.

export interface MemoRow {
  /** 노트 키 `capture:/…` (#1306) — 그래프의 `src_note` 와 같은 값이다. */
  note: string;
  kind: "chat" | "clip";
  title: string;
  /** 웹 클립은 늘 빈 문자열이다 — 남의 글 본문은 남기지 않는다. */
  md: string;
  url: string | null;
  via: string | null;
  at: string;
}

function memoTable(schema: string): PgStatement {
  return {
    sql: `CREATE TABLE IF NOT EXISTS ${schema}.canonical_memos(
      note TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, md TEXT NOT NULL, url TEXT, via TEXT, at TEXT NOT NULL)`,
  };
}

/** 수신함 행 → 메모. 표식이 없는 행(콘솔 올리기)은 null 이다. */
export function memoOf(note: string, row: PeekedInboxNote): MemoRow | null {
  const { memo, title, capturedAt: at } = row;
  if (memo === undefined) return null;
  return memo.kind === "chat"
    ? { note, kind: "chat", title, md: row.md, url: null, via: memo.via, at }
    : { note, kind: "clip", title, md: "", url: memo.url, via: null, at };
}

// 같은 본문을 다시 캡처해도 처음 것이 남는다.
function insertMemo(schema: string, m: MemoRow): PgStatement {
  return {
    sql: `INSERT INTO ${schema}.canonical_memos(note, kind, title, md, url, via, at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(note) DO NOTHING`,
    params: [m.note, m.kind, m.title, m.md, m.url, m.via, m.at],
  };
}

export async function restoreMemos(session: PgCanonicalSession, schema: string, memos: readonly MemoRow[]): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([...ddl(schema), ...memos.map((m) => insertMemo(schema, m))]);
}

/** 전부 — 이관 · 반출 · 재색인의 재료. */
export async function loadMemosPg(session: PgCanonicalSession, schema: string): Promise<MemoRow[]> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  return (await session.query(
    `SELECT note, kind, title, md, url, via, at FROM ${schema}.canonical_memos ORDER BY at, note`,
  )) as unknown as MemoRow[];
}

/** 메모의 노트 키와 제목만 — 공유할 노트를 고르는 목록이 쓴다 (ISSUE-1769). */
export async function memoTitlesPg(session: PgCanonicalSession, schema: string): Promise<Map<string, string>> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  const rows = await session.query(`SELECT note, title FROM ${schema}.canonical_memos`);
  return new Map(rows.map((r) => [String(r.note), String(r.title)]));
}

export async function hasChatMemos(session: PgCanonicalSession, schema: string): Promise<boolean> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  return (await session.query(`SELECT 1 AS one FROM ${schema}.canonical_memos WHERE kind = 'chat' LIMIT 1`)).length > 0;
}

/** 화면 목록 — 최근 것부터, 거기서 나온 관계 수와 함께. */
export async function listMemosPg(
  session: PgCanonicalSession,
  schema: string,
  limit: number,
): Promise<{ memos: (MemoRow & { edges: number })[]; total: number }> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  const count = await session.query(`SELECT COUNT(*) AS c FROM ${schema}.canonical_memos`);
  const rows = (await session.query(
    `SELECT m.note, m.kind, m.title, m.md, m.url, m.via, m.at,
        (SELECT COUNT(*) FROM ${schema}.canonical_edges e WHERE e.src_note = m.note) AS edges
      FROM ${schema}.canonical_memos m ORDER BY m.at DESC, m.note LIMIT $1`,
    [limit],
  )) as unknown as (MemoRow & { edges: unknown })[];
  return {
    total: Number((count[0] as { c?: unknown } | undefined)?.c ?? 0),
    memos: rows.map((r) => ({ ...r, edges: Number(r.edges) })),
  };
}

/** 그 노트들의 메모 — 관계의 출처에서 메모를 열 때 쓴다. */
export async function memosByNotePg(
  session: PgCanonicalSession,
  schema: string,
  notes: readonly string[],
): Promise<Map<string, MemoRow>> {
  assertCanonicalSchema(schema);
  const keys = [...new Set(notes)].filter((n) => n.startsWith("capture:/") || n.startsWith("slack:/"));
  if (keys.length === 0) return new Map();
  await session.transact(ddl(schema));
  const rows = (await session.query(
    `SELECT note, kind, title, md, url, via, at FROM ${schema}.canonical_memos
      WHERE note IN (${keys.map((_, i) => `$${String(i + 1)}`).join(",")})`,
    keys,
  )) as unknown as MemoRow[];
  return new Map(rows.map((r) => [r.note, r]));
}

/** 이 노트들에서 따온 근거 문장을 지운다 (ISSUE-2006 — 연결을 해제한 소스). 관계는 남고, 사람이 정한 관계에서도 문장은 빠진다. */
export async function clearExcerptsPg(session: PgCanonicalSession, schema: string, notes: readonly string[]): Promise<void> {
  assertCanonicalSchema(schema);
  for (let i = 0; i < notes.length; i += 1000) {
    const params = notes.slice(i, i + 1000);
    const marks = params.map((_, n) => `$${String(n + 1)}`).join(", ");
    await session.transact([
      ...ddl(schema),
      { sql: `UPDATE ${schema}.canonical_edges SET excerpt = NULL WHERE excerpt IS NOT NULL AND src_note IN (${marks})`, params },
      { sql: `UPDATE ${schema}.canonical_typing_proposals SET excerpt = NULL WHERE excerpt IS NOT NULL AND note IN (${marks})`, params },
    ]);
  }
}

/**
 * 메모 지우기 — 그 노트에서 자동으로 나온 관계와 아직 답하지 않은 질문을 함께 걷는다(`retractNote` 와 같은 규율).
 * 사람이 정한 관계는 출처를 잃은 채 남고, 메모에서 따온 발췌는 지운다.
 */
export async function deleteMemoPg(session: PgCanonicalSession, schema: string, note: string): Promise<boolean> {
  if ((await memosByNotePg(session, schema, [note])).size === 0) return false;
  const params = [note];
  await session.transact([
    ...ddl(schema),
    { sql: `DELETE FROM ${schema}.canonical_edges WHERE src_note = $1 AND by = 'auto'`, params },
    { sql: `UPDATE ${schema}.canonical_edges SET src_lost = 1, excerpt = NULL WHERE src_note = $1`, params },
    { sql: `DELETE FROM ${schema}.canonical_typing_proposals WHERE note = $1 AND resolved = 0`, params },
    { sql: `DELETE FROM ${schema}.canonical_verb_proposal_pairs WHERE note = $1`, params },
    { sql: `DELETE FROM ${schema}.canonical_shares WHERE kind = 'note' AND ref = $1`, params },
    ...deleteNoteDecisionRows(schema, note),
    { sql: `DELETE FROM ${schema}.canonical_memos WHERE note = $1`, params },
    { sql: `DELETE FROM ${schema}.canonical_meta WHERE key = $1`, params: [SHARE_MARK_PREFIX + note] },
    bumpRev(schema),
  ]);
  return true;
}

/**
 * 회사 메일에서 한 사람 지우기 (ISSUE-2091) — 그 이름이 든 메일 노트를 통째로 걷고, 이어진 데 없이 남은 그 이름의 노드를 지운다.
 * 걷은 메일은 다음 가져오기가 이름을 뺀 글로 다시 읽는다. 다른 소스의 노트에서 나온 관계는 건드리지 않는다.
 */
export async function eraseMailPersonPg(session: PgCanonicalSession, schema: string, found: readonly string[], name: string): Promise<string[]> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  const like = `%${escapeLike(name)}%`;
  // 본문 사본을 이미 비운 메일은 남은 관계의 이름과 근거 문장으로 찾는다.
  const left = await session.query(
    `SELECT DISTINCT e.src_note AS note FROM ${schema}.canonical_edges e
     JOIN ${schema}.canonical_nodes a ON a.id = e.s JOIN ${schema}.canonical_nodes b ON b.id = e.o
     WHERE e.src_note LIKE 'msmail:/%' AND (a.name LIKE $1 ESCAPE '\\' OR b.name LIKE $1 ESCAPE '\\' OR e.excerpt LIKE $1 ESCAPE '\\')`,
    [like],
  );
  const notes = [...new Set([...found, ...left.map((r) => String(r.note))])];
  const orphan = `SELECT id FROM ${schema}.canonical_nodes n WHERE n.name LIKE $1 ESCAPE '\\'
    AND NOT EXISTS (SELECT 1 FROM ${schema}.canonical_edges e WHERE e.s = n.id OR e.o = n.id)`;
  const statements: PgStatement[] = [];
  for (let i = 0; i < notes.length; i += 1000) {
    const params = notes.slice(i, i + 1000);
    const marks = params.map((_, n) => `$${String(n + 1)}`).join(", ");
    statements.push(
      { sql: `DELETE FROM ${schema}.canonical_edges WHERE src_note IN (${marks})`, params },
      { sql: `DELETE FROM ${schema}.canonical_typing_proposals WHERE note IN (${marks})`, params },
      { sql: `DELETE FROM ${schema}.canonical_verb_proposal_pairs WHERE note IN (${marks})`, params },
      { sql: `DELETE FROM ${schema}.hub_contract_notes WHERE note IN (${marks})`, params },
    );
  }
  await session.transact([
    ...statements,
    { sql: `DELETE FROM ${schema}.canonical_decisions WHERE doc LIKE $1 ESCAPE '\\' AND doc LIKE '%msmail:/%'`, params: [like] },
    // 정한 것의 근거 문장 — 비워 두면 다음 가져오기가 이름을 뺀 글로 다시 읽는다. 답장의 기록에는 앞선 메일의 문장도 들어 있다 (ISSUE-2097).
    { sql: `UPDATE ${schema}.canonical_note_decisions SET items = '[]', hash = '' WHERE note LIKE 'msmail:/%' AND items LIKE $1 ESCAPE '\\'`, params: [like] },
    {
      sql: `DELETE FROM ${schema}.canonical_note_decision_removals
        WHERE note LIKE 'msmail:/%' AND (topic LIKE $1 ESCAPE '\\' OR value LIKE $1 ESCAPE '\\' OR quote LIKE $1 ESCAPE '\\')`,
      params: [like],
    },
    { sql: `DELETE FROM ${schema}.canonical_aliases WHERE node_id IN (${orphan})`, params: [like] },
    { sql: `DELETE FROM ${schema}.canonical_nodes WHERE id IN (${orphan})`, params: [like] },
    bumpRev(schema),
  ]);
  return notes;
}

// ---- 노트에서 정한 것 (ISSUE-1443) — 노트 한 장이 한 행이다. 남긴 메모처럼 덤프 밖이라 이관과 반출이 따로 나른다.
// 판단 기록(`canonical_decisions`)은 사람이 그래프에 내린 판단이고 이것과 다른 표다.

// 지움 표시는 표가 따로다 — 가져오기가 노트의 행을 다시 쓰는 사이에 지워도 잃지 않는다.

const NOTE_DECISION_TABLES = ["canonical_note_decisions", "canonical_note_decision_removals", "canonical_note_decision_purges"] as const;

const deleteNoteDecisionRows = (schema: string, note: string): PgStatement[] =>
  NOTE_DECISION_TABLES.map((table) => ({ sql: `DELETE FROM ${schema}.${table} WHERE note = $1`, params: [note] }));

function noteDecisionTables(schema: string): PgStatement[] {
  return [
    { sql: `CREATE TABLE IF NOT EXISTS ${schema}.canonical_note_decisions(note TEXT PRIMARY KEY, hash TEXT NOT NULL, items TEXT NOT NULL)` },
    {
      sql: `CREATE TABLE IF NOT EXISTS ${schema}.canonical_note_decision_removals(
        note TEXT NOT NULL, topic TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, decided_on TEXT, print TEXT, PRIMARY KEY(note, topic, value))`,
    },
    { sql: `CREATE TABLE IF NOT EXISTS ${schema}.canonical_note_decision_purges(note TEXT NOT NULL, print TEXT NOT NULL, PRIMARY KEY(note, print))` },
  ];
}

function upsertNoteDecisions(schema: string, r: NoteDecisionRow): PgStatement {
  return {
    sql: `INSERT INTO ${schema}.canonical_note_decisions(note, hash, items) VALUES ($1,$2,$3)
      ON CONFLICT(note) DO UPDATE SET hash = excluded.hash, items = excluded.items`,
    params: [r.note, r.hash, JSON.stringify(r.items)],
  };
}

const insertRemoval = (schema: string, note: string, d: NoteDecision): PgStatement => ({
  sql: `INSERT INTO ${schema}.canonical_note_decision_removals(note, topic, value, quote, decided_on, print) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
  params: [note, d.topic, d.value, d.quote, d.on, d.print ?? null],
});

const deleteRemoval = (schema: string, note: string, d: Pick<NoteDecision, "topic" | "value">): PgStatement => ({
  sql: `DELETE FROM ${schema}.canonical_note_decision_removals WHERE note = $1 AND topic = $2 AND value = $3`,
  params: [note, d.topic, d.value],
});

const insertPurge = (schema: string, note: string, print: string): PgStatement => ({
  sql: `INSERT INTO ${schema}.canonical_note_decision_purges(note, print) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
  params: [note, print],
});

/** 노트의 행을 쓴다. `removed` 가 있으면 지움 표시도 나른다(이관). `spent` 는 걷을 지움 표시다. */
export async function saveNoteDecisions(
  session: PgCanonicalSession,
  schema: string,
  rows: readonly NoteDecisionRow[],
  spent: readonly NoteDecision[] = [],
): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    ...noteDecisionTables(schema),
    ...rows.flatMap((r) => [
      upsertNoteDecisions(schema, r),
      ...(r.removed ?? []).map((d) => insertRemoval(schema, r.note, d)),
      ...(r.purged ?? []).map((print) => insertPurge(schema, r.note, print)),
      ...spent.map((d) => deleteRemoval(schema, r.note, d)),
    ]),
  ]);
}

/** 읽을 곳을 건 키는 출처 노트가 그 안인 행만 본다 (ISSUE-1311 과 같은 판정). */
export async function loadNoteDecisionsPg(
  session: PgCanonicalSession,
  schema: string,
  scope: ReadScope | null = null,
  closed: ClosedNotes | null = null,
): Promise<NoteDecisionRow[]> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema));
  const only = [...(scope === null ? [] : [noteInScope(scope, "note")]), ...(closed === null ? [] : [`note NOT IN (${closedNotesSql(schema, closed)})`])];
  const where = only.length === 0 ? "" : ` WHERE ${only.join(" AND ")}`;
  const rows = await session.query(`SELECT note, hash, items FROM ${schema}.canonical_note_decisions${where} ORDER BY note`);
  const removed = new Map<string, NoteDecision[]>();
  for (const r of await session.query(
    `SELECT note, topic, value, quote, decided_on, print FROM ${schema}.canonical_note_decision_removals${where} ORDER BY note, topic, value`,
  )) {
    const d = { topic: String(r.topic), value: String(r.value), quote: String(r.quote), on: r.decided_on === null ? null : String(r.decided_on), ...(r.print === null ? {} : { print: String(r.print) }) };
    removed.set(String(r.note), [...(removed.get(String(r.note)) ?? []), d]);
  }
  const purged = new Map<string, string[]>();
  for (const r of await session.query(`SELECT note, print FROM ${schema}.canonical_note_decision_purges${where} ORDER BY note, print`)) {
    purged.set(String(r.note), [...(purged.get(String(r.note)) ?? []), String(r.print)]);
  }
  // 앞선 메일의 문장이 든 기록은 그 메일이 가려져 있으면 함께 가린다 (ISSUE-2097).
  const shut = closed === null ? null : new Set((await session.query(closedNotesSql(schema, closed))).map((r) => String(r.note)));
  return rows.map((r) => {
    const note = String(r.note);
    const gone = removed.get(note);
    const prints = purged.get(note);
    return {
      note,
      hash: String(r.hash),
      items: (JSON.parse(String(r.items)) as NoteDecision[]).filter((d) => shut === null || !(d.from ?? []).some((n) => shut.has(n))),
      ...(gone === undefined ? {} : { removed: gone }),
      ...(prints === undefined ? {} : { purged: prints }),
    };
  });
}

/** 다시 읽은 결과에서 완전히 지운 문장을 뺀다 — 읽는 사이에 지운 것도 걸리게 저장 직전에 본다. `blocked` 는 관리자가 지운 것이다. */
export async function withoutPurgedPg(session: PgCanonicalSession, schema: string, row: NoteDecisionRow, blocked: ReadonlySet<string>): Promise<NoteDecisionRow> {
  assertCanonicalSchema(schema);
  if (row.items.length === 0) return row;
  const rows = await session.query(`SELECT print FROM ${schema}.canonical_note_decision_purges WHERE note = $1`, [row.note]);
  const prints = new Set([...blocked, ...rows.map((r) => String(r.print))]);
  return { ...row, items: withoutPurged(row.items, prints) };
}

/**
 * 맞는 기록을 되돌릴 사본 없이 지운다 — 이미 지워 둔 것까지. 남는 것은 문장의 지문뿐이다.
 * 찾은 말이 이유에만 있으면 이유만 지우고 정한 것은 남긴다(ISSUE-2077).
 */
export async function purgeNoteDecisionsPg(
  session: PgCanonicalSession,
  schema: string,
  match: (d: NoteDecision, note: string) => boolean,
): Promise<number> {
  let count = 0;
  for (const row of await loadNoteDecisionsPg(session, schema)) {
    const removed = row.removed ?? [];
    const gone = [...shownDecisions(row), ...removed].filter((d) => match(withoutWhy(d), row.note));
    // 지움 표시와 짝인 원래 기록도 함께 간다 — 남으면 표시가 사라진 순간 다시 보인다.
    const kept = row.items.filter((d) => !gone.some((g) => sameDecision(g, d)));
    // 지운 표시가 붙은 기록의 이유까지 본다 — 표시를 되돌리면 다시 보인다.
    const reasons = kept.filter((d) => d.why !== undefined && match(d, row.note));
    if (gone.length + reasons.length === 0) continue;
    const items = kept.map((d) => (reasons.includes(d) ? withoutWhy(d) : d));
    const copies = removed.filter((r) => gone.some((g) => sameDecision(g, r)));
    const dropped = [...row.items.filter((d) => !kept.includes(d)), ...copies];
    // 함께 지운 기록의 이유에도 찾은 말이 있으면 그 문장도 막는다 — 다른 기록의 이유로 돌아오지 않는다.
    const named = dropped.filter((d) => d.why !== undefined && match({ topic: "", value: "", quote: d.why, on: null }, ""));
    const prints = new Set([...dropped.flatMap((d) => [d.print, d.offerPrint]), ...[...reasons, ...named].map((d) => d.whyPrint)].filter((p) => p !== undefined));
    await session.transact([
      upsertNoteDecisions(schema, { ...row, items }),
      ...copies.map((d) => deleteRemoval(schema, row.note, d)),
      ...[...prints].map((print) => insertPurge(schema, row.note, print)),
    ]);
    count += gone.length + reasons.length;
  }
  return count;
}

/** 이유만 지운다 (ISSUE-2077) — 정한 것은 남고, 노트를 다시 읽어도 그 문장은 이유로 돌아오지 않는다. 보이는 기록에 이유가 없으면 false 다. */
export async function dropDecisionWhyPg(
  session: PgCanonicalSession,
  schema: string,
  target: { note: string; topic: string; value: string },
): Promise<boolean> {
  const row = (await loadNoteDecisionsPg(session, schema)).find((r) => r.note === target.note);
  const d = row === undefined ? undefined : shownDecisions(row).find((x) => x.topic === target.topic && x.value === target.value);
  if (row === undefined || d?.why === undefined || d.whyPrint === undefined) return false;
  const print = whyOnlyPrint(d.whyPrint);
  await session.transact([upsertNoteDecisions(schema, { ...row, items: withoutPurged(row.items, new Set([print])) }), insertPurge(schema, row.note, print)]);
  return true;
}

/**
 * 앞선 메일이 없어진 기록을 지운다 (ISSUE-2097) — 사용자가 지워 둔 표시도 그 문장을 쥐고 있으면 함께다. 답장은 다음에 다시 읽힌다.
 */
export async function dropGoneMailDecisionsPg(session: PgCanonicalSession, schema: string, live: ReadonlySet<string>): Promise<void> {
  for (const row of await loadNoteDecisionsPg(session, schema)) {
    const next = withoutGoneMails(row, live);
    if (next === null) continue;
    const gone = row.items.filter((d) => !next.items.includes(d));
    await session.transact([
      upsertNoteDecisions(schema, next),
      ...(row.removed ?? []).filter((r) => gone.some((g) => sameDecision(g, r))).map((d) => deleteRemoval(schema, row.note, d)),
    ]);
  }
}

/** 외부 AI 에 보내지 않는 글로 판정된 노트 전부 — 관리자가 연 자리의 것까지. */
export async function contractHitsPg(session: PgCanonicalSession, schema: string): Promise<ReadonlySet<string>> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  return new Set([...(await contractRows(session, schema))].filter(([, r]) => r.hit === 1).map(([note]) => note));
}

/** 기록이 있는 노트 — 쓴 적 없는 데이터베이스에 표를 세우지 않는다. */
export async function noteDecisionNotesPg(session: PgCanonicalSession, schema: string): Promise<string[]> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "canonical_note_decisions"))) return [];
  return (await session.query(`SELECT note FROM ${schema}.canonical_note_decisions`)).map((r) => String(r.note));
}

/**
 * 콘솔에서 기록 하나를 지우거나 되돌린다. 보이는 것만 지우고 지운 것만 되돌린다 — 아니면 아무것도 하지 않고 false 다.
 * 지운 사이 노트를 다시 읽어 그 기록이 목록에서 빠졌으면, 되돌릴 때 지우기 전 모습으로 다시 넣는다.
 */
export async function setNoteDecisionRemovedPg(
  session: PgCanonicalSession,
  schema: string,
  target: { note: string; topic: string; value: string },
  removed: boolean,
): Promise<boolean> {
  const row = (await loadNoteDecisionsPg(session, schema)).find((r) => r.note === target.note);
  if (row === undefined) return false;
  const same = (d: NoteDecision): boolean => d.topic === target.topic && d.value === target.value;
  if (removed) {
    const d = shownDecisions(row).find(same);
    if (d === undefined) return false;
    await session.transact([insertRemoval(schema, row.note, d)]);
    return true;
  }
  const d = row.removed?.find(same);
  if (d === undefined) return false;
  const there = row.items.some((x) => sameDecision(x, d));
  await session.transact([deleteRemoval(schema, row.note, d), ...(there ? [] : [upsertNoteDecisions(schema, { ...row, items: [...row.items, d] })])]);
  return true;
}

export async function deleteNoteDecisions(session: PgCanonicalSession, schema: string, notes: readonly string[]): Promise<void> {
  assertCanonicalSchema(schema);
  await session.transact([
    ...noteDecisionTables(schema),
    ...notes.flatMap((note) => deleteNoteDecisionRows(schema, note)),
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

async function tableExists(session: PgCanonicalSession, schema: string, table: string): Promise<boolean> {
  const found = (await session.query("SELECT to_regclass($1)::text AS t", [`${schema}.${table}`])) as { t: string | null }[];
  return (found[0]?.t ?? null) !== null;
}

/**
 * 이미 있는 수집 상태만 읽는다 (ISSUE-1370) — 표가 없으면 null. `loadPullState` 와 달리 스키마를 만들지 않는다:
 * 연결 해제의 뒷정리가 쓴 적 없는 데이터베이스에 표를 세우지 않게.
 */
export async function peekPullState(session: PgCanonicalSession, schema: string): Promise<string | null> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "hub_pull_state"))) return null;
  const rows = (await session.query(`SELECT doc FROM ${schema}.hub_pull_state WHERE id = 1`)) as { doc: string }[];
  return rows[0]?.doc ?? null;
}

/** 읽은 뒤 그대로일 때만 바꾼다 (ISSUE-1370) — 도는 가져오기가 방금 저장한 상태를 옛것으로 덮지 않는다. */
export async function swapPullState(session: PgCanonicalSession, schema: string, before: string, doc: string, now: string): Promise<boolean> {
  assertCanonicalSchema(schema);
  const rows = await session.query(
    `UPDATE ${schema}.hub_pull_state SET doc = $1, saved_at = $2 WHERE id = 1 AND doc = $3 RETURNING id`,
    [doc, now, before],
  );
  return rows.length > 0;
}

/** 표 미리보기의 앞 줄을 비운다 (ISSUE-1370) — 사람이 고른 선택과 만든 노드 목록은 남는다. */
export async function clearTableSamplesPg(session: PgCanonicalSession, schema: string, source: string): Promise<void> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "hub_table_choices"))) return;
  const statements = (await listTableSourcesPg(session, schema, source))
    .filter((r) => r.sheets.some((sheet) => sheet.sample.length > 0))
    .map((r) => ({
      sql: `UPDATE ${schema}.hub_table_choices SET sheets = $1 WHERE source = $2 AND file_id = $3`,
      params: [JSON.stringify(r.sheets.map((sheet) => ({ ...sheet, sample: [] }))), source, r.fileId],
    }));
  if (statements.length > 0) await session.transact(statements);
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
 * 보류함 다듬기 (ISSUE-1068) — 당김 끝에 돈다. **병합 제안 행을 전부 지운다** (ISSUE-1863): 정규화가 더는 병합
 * 제안을 세우지 않아 남은 행은 모두 그 전에 쌓인 것이다(Henry 계정 1,957 · 2026-12-20). 그 전에는 묻지 않을 꼴
 * 셋(식별자 접두 #1019 · 대상 소멸 · 포함 변형 #1313)만 골라 지웠다.
 * ⛔ 분리 박제(distinctions)는 쓰지 않는다 — 기계는 묻지 않을 뿐 기록하지 않는다(#1016 ②). 지운 수만 돌려준다.
 */
export async function pruneMergeProposalsPg(session: PgCanonicalSession, schema: string): Promise<number> {
  assertCanonicalSchema(schema);
  const rows = await session.query(`SELECT COUNT(*) AS c FROM ${schema}.canonical_proposals`, []);
  const count = Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
  if (count === 0) return 0;
  await session.transact([{ sql: `DELETE FROM ${schema}.canonical_proposals`, params: [] }]);
  return count;
}

/**
 * 타이핑 보류함 다듬기 (ISSUE-1130) — 묻는 대상이 사라진 대기 카드를 지운다. 카드는 「이 폴백 엣지는 어떤
 * 관계인가」라서, 그 (s, 폴백, o, 출처 노트) 엣지가 정본에 없으면 물을 것이 없다: 링크가 걷혔거나, system
 * 동사 재적용(#1044)·승격이 다른 동사로 바꿨거나, 노트가 사라졌다. 이름과 별칭으로 노드를 찾는다 — 합치기로
 * 이름이 별칭이 된 카드는 산다. ⛔ `resolved` 로 적지 않고 지운다 — 기계는 묻지 않을 뿐 판단을 기록하지
 * 않는다(#1016 ② · `pruneMergeProposalsPg` 와 같은 결). 지운 수만 돌려준다.
 */
export async function pruneTypingProposalsPg(session: PgCanonicalSession, schema: string): Promise<number> {
  assertCanonicalSchema(schema);
  const s = schema;
  const pending = (await session.query(
    `SELECT s, o, note FROM ${s}.canonical_typing_proposals WHERE resolved = 0`,
    [],
  )) as { s: string; o: string; note: string }[];
  if (pending.length === 0) return 0;
  const ids = new Map<string, string>();
  for (const r of (await session.query(`SELECT node_id, alias FROM ${s}.canonical_aliases`, [])) as {
    node_id: string;
    alias: string;
  }[]) {
    ids.set(r.alias, r.node_id);
  }
  // 이름이 별칭보다 이긴다 — 정본 store 의 resolveNodeId 와 같은 순서.
  for (const r of (await session.query(`SELECT id, name FROM ${s}.canonical_nodes`, [])) as { id: string; name: string }[]) {
    ids.set(r.name, r.id);
  }
  const live = new Set(
    (
      (await session.query(
        `SELECT s, o, src_note FROM ${s}.canonical_edges WHERE fallback = 1 AND v = $1 AND src_note IS NOT NULL`,
        [FALLBACK_VERB_ID],
      )) as { s: string; o: string; src_note: string }[]
    ).map((e) => `${e.s}\u0000${e.o}\u0000${e.src_note}`),
  );
  const doomed = pending.filter((p) => {
    const sid = ids.get(p.s.trim());
    const oid = ids.get(p.o.trim());
    return sid === undefined || oid === undefined || !live.has(`${sid}\u0000${oid}\u0000${p.note}`);
  });
  if (doomed.length === 0) return 0;
  await session.transact(
    doomed.map((d) => ({
      sql: `DELETE FROM ${s}.canonical_typing_proposals WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 0`,
      params: [d.s, d.o, d.note],
    })),
  );
  return doomed.length;
}

/** 영향도 상위 카드 재료 — 차수는 mapOf(#546)와 같은 한 패스 집계다. totals 는 「외 n건」 줄. */
/**
 * 개요 수치 (ISSUE-837) — SQL 직행 COUNT: 덤프 적재 0 이라 첫 화면이 열릴 때마다 불러도
 * 비용이 COUNT 다섯이다. 다듬기 대기의 분모는 검토함 네 창구(병합·표 칼럼·타이핑·동사)의
 * **그 WHERE 그대로**다 — 화면과 수가 갈리면 수치가 거짓말이 된다.
 * 첫 가져오기 전의 자리에는 표가 없다 — 0 으로 답한다. 보기가 표를 만들지 않는다 (ISSUE-1753).
 */
export async function countCanonicalStatsPg(
  session: PgCanonicalSession,
  schema: string,
  verbThreshold: number,
): Promise<{ nodes: number; edges: number; pending: number }> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "canonical_nodes"))) return { nodes: 0, edges: 0, pending: 0 };
  const s = schema;
  const one = async (sql: string, params: unknown[] = []): Promise<number> => {
    const rows = await session.query(sql, params);
    return Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
  };
  const nodes = await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_nodes`);
  const edges = await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_edges`);
  const pending =
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_table_edges WHERE declined = 0`)) +
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_typing_proposals WHERE resolved = 0`)) +
    (await one(`SELECT COUNT(*) AS c FROM ${s}.canonical_verb_proposals WHERE resolved = 0 AND seen >= $1 AND ${NOT_FALLBACK_VERB}`, [
      verbThreshold,
    ]));
  return { nodes, edges, pending };
}

/**
 * 바닥 id 뒤에 생긴 개념·관계 수 (ISSUE-944) — 주간 리포트 메일의 「지난 7일」과 내비 미열람 점의
 * 분모다. id 가 ulid 라 `id > floor` 가 곧 「그 시각 뒤」다(`weeklyDelta` 와 같은 경계 · SQL 직행
 * COUNT 둘이라 덤프를 적재하지 않는다). 수만 돌려준다 — 이름은 읽지도 않는다. 표가 없으면 0 이다(위와 같다).
 */
export async function countGrowthSincePg(
  session: PgCanonicalSession,
  schema: string,
  floor: string,
): Promise<{ nodes: number; edges: number }> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "canonical_nodes"))) return { nodes: 0, edges: 0 };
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

/**
 * 합치기 — source 노드를 target 으로 접는 병합 수술. 한 트랜잭션: 엣지 끝점 재지정 →
 * 자기 지시화된 엣지 소거(정보 0 — resolveDeixis 와 같은 결) → 별칭 이사 → source 이름을
 * target 의 별칭으로 박제(**판정의 영속** — 소스가 계속 옛 표기를 말해도 재수집이 별칭
 * 히트로 접는다) → source 노드 소거 → 그 이름이 낀 보류 행 전부 소거 → 판단 기록 한 행
 * (되돌리기의 재료 — ISSUE-1315) → rev +1(진행 중이던 flush 는 rev 가드 409 로 물러난다 — AC5).
 *
 * ⚠️ 두 이름이 같은 노트에서 같은 관계를 가졌으면 접는 순간 논리 키(s·v·o·출처)가 겹친다. 정본 PG 엔
 *    유일 제약이 없어 그대로 서고, 다음 적재가 작업본의 유일 인덱스에서 422 로 죽어 **모든 읽기가 막힌다**.
 *    그래서 겹친 줄은 하나만 남긴다 — 사람이 정한 것이 먼저, 그다음 남는 쪽의 것.
 *
 * 낡은 제안(재색인·선행 병합으로 이름이 사라짐)은 수술 없이 행만 치운다 — 카드는 소멸하고
 * 그래프는 무변이다. ⚠️ 같은 별칭이 제3 노드에도 있는 모호 쌍은 그대로 둔다(두 노드 별칭
 * 공존 — 재색인이 정리한다): recordAliases 의 거부와 달리 수술을 세우지 않는 보수 선택.
 *
 * 로컬(SQLite) 정본에는 이 수술이 없다 — `recordAliases` 는 이미 선 노드의 이름을 거절하므로 옮길 관계도 없다.
 */
export async function mergeNodesPg(
  session: PgCanonicalSession,
  schema: string,
  source: string,
  target: string,
  now: string,
  /** 대화 병합(ISSUE-1316)만 넘긴다 — 거부 판정이 본 rev 위에서만 쓴다. */
  chat?: { decisionId: string; rev: string; reason?: string },
): Promise<{ merged: boolean }> {
  assertCanonicalSchema(schema);
  const s = schema;
  const rev = chat?.rev ?? (await currentRev(session, schema));
  const rows = (await session.query(`SELECT id, name, kind, path, props FROM ${s}.canonical_nodes WHERE name IN ($1, $2)`, [
    source,
    target,
  ])) as unknown as CanonicalDump["nodes"];
  const from = rows.find((r) => r.name === source);
  const into = rows.find((r) => r.name === target);
  if (from === undefined || into === undefined || from.id === into.id) {
    await session.transact([
      {
        sql: `DELETE FROM ${s}.canonical_proposals WHERE (name = $1 AND node = $2) OR (name = $3 AND node = $4)`,
        params: [source, target, target, source],
      },
    ]);
    return { merged: false };
  }
  const aliasRows = (await session.query(`SELECT node_id, alias FROM ${s}.canonical_aliases WHERE node_id IN ($1, $2)`, [
    from.id,
    into.id,
  ])) as { node_id: string; alias: string }[];
  const sourceAliases = aliasRows.filter((a) => a.node_id === from.id).map((a) => a.alias);
  const targetAliases = new Set(aliasRows.filter((a) => a.node_id === into.id).map((a) => a.alias));
  const addedAliases = [...new Set([...sourceAliases, source])].filter((a) => !targetAliases.has(a));

  const edges = await edgesTouching(session, schema, [from.id, into.id]);
  const fold = (id: string): string => (id === from.id ? into.id : id);
  const rank = (e: CanonicalEdge): number => (e.by === "auto" ? 2 : 0) + (e.s === from.id || e.o === from.id ? 1 : 0);
  const winners = new Map<string, CanonicalEdge>();
  const dropped: CanonicalEdge[] = [];
  for (const e of [...edges].sort((a, b) => rank(a) - rank(b))) {
    const folded = { ...e, s: fold(e.s), o: fold(e.o) };
    // 출처 노트가 없는 줄은 유일 인덱스에 걸리지 않는다(NULL 은 서로 다르다) — 그대로 둔다.
    if (folded.s === folded.o || (e.src_note !== null && winners.has(logicalKey(folded)))) dropped.push(e);
    else winners.set(e.src_note === null ? e.id : logicalKey(folded), e);
  }
  const moved = [...winners.values()].filter((e) => e.s === from.id || e.o === from.id);
  const resolveName = await nodeNames(session, schema, dropped.flatMap((e) => [e.s, e.o]));
  const doc: MergeDoc = {
    source: from,
    sourceAliases,
    target: { id: into.id, name: into.name },
    addedAliases,
    moved: moved.map((e) => ({ id: e.id, s: e.s, v: e.v, o: e.o, src_note: e.src_note })),
    removed: dropped.map((e) => ({ ...e, sn: resolveName(e.s), on: resolveName(e.o) })),
  };
  await session.transact(
    [
      ...edgeIdStatements(
        dropped.map((e) => e.id),
        (marks) => `DELETE FROM ${s}.canonical_edges WHERE id IN (${marks})`,
      ),
      { sql: `UPDATE ${s}.canonical_edges SET s = $1 WHERE s = $2`, params: [into.id, from.id] },
      { sql: `UPDATE ${s}.canonical_edges SET o = $1 WHERE o = $2`, params: [into.id, from.id] },
      { sql: `DELETE FROM ${s}.canonical_aliases WHERE node_id = $1`, params: [from.id] },
      ...addedAliases.map((alias) => ({
        sql: `INSERT INTO ${s}.canonical_aliases(node_id, alias) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        params: [into.id, alias],
      })),
      { sql: `DELETE FROM ${s}.canonical_nodes WHERE id = $1`, params: [from.id] },
      // ⚠️ 파라미터 재사용($1 두 번) 금지 — 테스트의 가짜 PG 가 $n 을 위치 ? 로 치환한다.
      { sql: `DELETE FROM ${s}.canonical_proposals WHERE name = $1 OR node = $2`, params: [source, source] },
      ...decisionStatements(
        schema,
        "merge",
        { source, target, ...(chat?.reason === undefined ? {} : { reason: chat.reason }) },
        doc,
        now,
        chat === undefined ? "user" : "chat",
        chat?.decisionId,
      ),
      bumpRev(schema),
    ],
    // 읽고 쓰는 사이에 그래프가 바뀌었으면 사본이 거짓이 된다 — 물러나고 다시 누르게 한다.
    rev === null ? undefined : { sql: `SELECT 1 AS ok FROM ${s}.canonical_meta WHERE key = 'rev' AND value = $1`, params: [rev] },
  );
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
 * 기각 — 폴백(연관)이 그대로 서고 다시 묻지 않는다. 수락은 그래프와 한 트랜잭션이라 `acceptTypingPg` 다.
 * 대기 중인 행이 없으면 false — 호출자가 「낡은 카드」로 치운다(그래프는 무변).
 */
export async function declineTypingProposalPg(
  session: PgCanonicalSession,
  schema: string,
  key: { s: string; o: string; note: string },
  now: string,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const { s, o, note } = key;
  const rows = await session.query(
    `SELECT s FROM ${schema}.canonical_typing_proposals WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 0`,
    [s, o, note],
  );
  if (rows.length === 0) return false;
  await session.transact([
    {
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = NULL
        WHERE s = $1 AND o = $2 AND note = $3`,
      params: [s, o, note],
    },
    ...decisionStatements(schema, "typing-decline", { s, o, note, count: 1 }, { removed: [], added: [], typings: [{ s, o, note }] }, now),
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
  now: string,
): Promise<number> {
  assertCanonicalSchema(schema);
  const rows = (await session.query(
    `SELECT s, o FROM ${schema}.canonical_typing_proposals WHERE note = $1 AND resolved = 0`,
    [note],
  )) as { s: string; o: string }[];
  if (rows.length === 0) return 0;
  await session.transact([
    {
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = NULL WHERE note = $1 AND resolved = 0`,
      params: [note],
    },
    ...decisionStatements(
      schema,
      "typing-decline",
      { note, count: rows.length },
      { removed: [], added: [], typings: rows.map((r) => ({ s: r.s, o: r.o, note })) },
      now,
    ),
  ]);
  return rows.length;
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
    await session.query(`SELECT verb_raw, seen FROM ${s}.canonical_verb_proposals WHERE resolved = 0 AND ${NOT_FALLBACK_VERB}`, [])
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
  // 활용형은 한 행에 쌓인다 (ISSUE-1146) — 같은 원형의 행이 이미 있으면 그 원문이 키다(평결난 행이면
  // 아래 upsert·귀속이 둘 다 비켜 가 재노출 0 이 그대로 선다). 없으면 이번에 처음 본 꼴이 키다.
  // ⚠️ 옛 활용형 행 합치기는 관측이 0 인 당김에서도 돈다 — 조기 반환 뒤에 두면 동사 관측이 없는
  // 동기화(변경 노트가 적을 때 흔하다)에서 합치기가 영영 미뤄진다(ISSUE-1152 — #1146 배포 뒤 코드 재독에서 발견).
  const { keyOf, notesOf } = await mergeVerbProposalVariantsPg(session, schema);
  if (observations.length === 0) return;
  const mapped = observations.map((o) => {
    const raw = o.verbRaw.trim();
    const lemma = verbLemma(raw);
    const key = keyOf.get(lemma) ?? raw;
    if (raw !== "") keyOf.set(lemma, key);
    return { ...o, verbRaw: key };
  });
  await saveVerbProposalPairsPg(session, schema, mapped);
  // 한 당김 안의 같은 원문은 먼저 접는다 — 왕복도 행 갱신도 원문 수만큼이면 족하다.
  const folded = new Map<string, { superclass: string; notes: string[]; seen: number }>();
  for (const o of mapped) {
    const raw = o.verbRaw.trim();
    if (raw === "") continue;
    const entry = folded.get(raw) ?? { superclass: o.superclassHint ?? "연관", notes: [], seen: 0 };
    entry.seen += 1;
    if (!entry.notes.includes(o.note) && entry.notes.length < VERB_PROPOSAL_NOTES_CAP) entry.notes.push(o.note);
    folded.set(raw, entry);
  }
  if (folded.size === 0) return;
  // 근거 노트는 쌓는다 (ISSUE-1162) — 이번 회차 노트가 앞, 남는 자리는 기존 노트. 덮어쓰면 93번 본 동사의
  // 근거가 마지막 동기화에 걸린 노트 하나로 좁아진다.
  await session.transact(
    [...folded].map(([raw, e]) => ({
      sql: `INSERT INTO ${schema}.canonical_verb_proposals(verb_raw, superclass, notes, seen, at) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (verb_raw) DO UPDATE SET
          seen = ${schema}.canonical_verb_proposals.seen + excluded.seen,
          notes = excluded.notes, at = excluded.at
        WHERE ${schema}.canonical_verb_proposals.resolved = 0`,
      params: [raw, e.superclass, JSON.stringify(capNotes([...e.notes, ...(notesOf.get(raw) ?? [])])), e.seen, now],
    })),
  );
}

/**
 * 활용형 행 합치기 (ISSUE-1146) — 원형 키가 생기기 전에 따로 선 **미결** 행(가리킨다 · 가리키다)을 가장 많이
 * 본 행 하나로 접는다: seen 합 · 근거 노트 합(상한 그대로) · 귀속 쌍 이관. 평결난 행은 건드리지 않는다 —
 * 사람의 답은 그 행의 것이다. 돌려주는 것은 원형 → 키 원문(평결난 행이 우선 — 새 활용형이 그 답을 따른다).
 */
async function mergeVerbProposalVariantsPg(
  session: PgCanonicalSession,
  schema: string,
): Promise<{ keyOf: Map<string, string>; notesOf: Map<string, string[]> }> {
  const rows = ((await session.query(
    `SELECT verb_raw, resolved, seen, notes FROM ${schema}.canonical_verb_proposals`,
    [],
  )) as { verb_raw: string; resolved: unknown; seen: unknown; notes: string }[]).map((r) => ({
    raw: r.verb_raw,
    resolved: Number(r.resolved) === 1,
    seen: Number(r.seen),
    notes: r.notes,
  }));
  const keyOf = new Map<string, string>();
  const notesOf = new Map<string, string[]>();
  const open = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.resolved) notesOf.set(r.raw, parseNotes(r.notes));
    const lemma = verbLemma(r.raw);
    if (r.resolved) {
      if (!keyOf.has(lemma)) keyOf.set(lemma, r.raw);
      continue;
    }
    open.set(lemma, [...(open.get(lemma) ?? []), r]);
  }
  const stmts: { sql: string; params: unknown[] }[] = [];
  for (const [lemma, group] of open) {
    const sorted = [...group].sort((a, b) => b.seen - a.seen || (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0));
    const keep = sorted[0];
    if (keep === undefined) continue;
    if (!keyOf.has(lemma)) keyOf.set(lemma, keep.raw);
    if (sorted.length === 1) continue;
    const notes = capNotes(sorted.flatMap((r) => parseNotes(r.notes)));
    notesOf.set(keep.raw, notes);
    for (const r of sorted.slice(1)) notesOf.delete(r.raw);
    const seen = sorted.reduce((sum, r) => sum + r.seen, 0);
    stmts.push({
      sql: `UPDATE ${schema}.canonical_verb_proposals SET seen = $1, notes = $2 WHERE verb_raw = $3`,
      params: [seen, JSON.stringify(notes), keep.raw],
    });
    for (const r of sorted.slice(1)) {
      stmts.push(
        {
          sql: `INSERT INTO ${schema}.canonical_verb_proposal_pairs(verb_raw, note, s, o)
            SELECT $1, note, s, o FROM ${schema}.canonical_verb_proposal_pairs WHERE verb_raw = $2
            ON CONFLICT DO NOTHING`,
          params: [keep.raw, r.raw],
        },
        { sql: `DELETE FROM ${schema}.canonical_verb_proposal_pairs WHERE verb_raw = $1`, params: [r.raw] },
        { sql: `DELETE FROM ${schema}.canonical_verb_proposals WHERE verb_raw = $1`, params: [r.raw] },
      );
    }
  }
  if (stmts.length > 0) await session.transact(stmts);
  return { keyOf, notesOf };
}

/** 근거 노트 꾸러미 — 손편집으로 깨진 것은 빈 것으로 읽힐 뿐 저장을 막지 않는다. */
function parseNotes(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/** 앞에서부터 중복 없이 상한까지. */
function capNotes(notes: string[]): string[] {
  return [...new Set(notes)].slice(0, VERB_PROPOSAL_NOTES_CAP);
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
    `SELECT COUNT(*) AS c FROM ${schema}.canonical_verb_proposals WHERE resolved = 0 AND seen >= $1 AND ${NOT_FALLBACK_VERB}`,
    [threshold],
  );
  const total = Number((totalRows[0] as { c?: unknown } | undefined)?.c ?? 0);
  const rows = await session.query(
    `SELECT verb_raw, superclass, notes, seen, at FROM ${schema}.canonical_verb_proposals
     WHERE resolved = 0 AND seen >= $1 AND ${NOT_FALLBACK_VERB} ORDER BY seen DESC, verb_raw LIMIT $2`,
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
 * 동사별 기계 엣지 수 (#1044 — 「자동으로 정한 관계 N건」). `by = 'auto'` 만 센다 — 사람이 만진 엣지는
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

// ---- 판단 기록 (ISSUE-1315 · #1021 S2) — 대화·콘솔·합치기가 한 표를 쓴다 ----
//
// 그래프를 바꾸거나 질문을 닫은 **사람의 판단**마다 원래 모습의 사본을 한 행 남기고, 그 행으로 되돌린다
// (#1016 원칙 ③). #799 「평결은 번복하지 않는다」는 이 경로에 한해 개정됐다 — 다시 묻지 않는 것은 그대로다.
// 큐가 아니다: 확인할 것이 없고, 인사이트 머리 수·미열람 점에 들지 않는다(S4).
//
// 되돌리기의 규율 셋
//   ① 멱등 — 이미 되돌린 행은 아무것도 하지 않는다. rev 와 행 상태를 한 가드로 걸어 겹친 클릭도 하나만 선다.
//   ② 나중 판단이 이긴다 — 그 판단이 세운 관계가 이미 다른 판단으로 바뀌었으면 그래프를 건드리지 않는다(stale).
//   ③ 노트가 거둔 관계를 되살리지 않는다 — 합치기 뒤 재추출로 사라진 관계는 사라진 채로 둔다.

export type DecisionKind = "merge" | "retract" | "keep" | "typing" | "typing-decline";

type CanonicalEdge = CanonicalDump["edges"][number];
/** 관계 한 줄의 원래 모습. 끝점 이름을 함께 든다 — 그 사이 합쳐진 노드를 이름·별칭으로 다시 찾는다. */
type EdgeSnapshot = CanonicalEdge & { sn: string; on: string };
interface EdgeChange {
  removed: EdgeSnapshot[];
  added: EdgeSnapshot[];
}
interface VerdictDoc extends EdgeChange {
  /** 모순 평결의 열쇠(canonical_inference_verdicts.fingerprint). */
  findingKey?: string;
  typings?: { s: string; o: string; note: string }[];
  verb?: string | null;
  /** 이미 지난 노트 이름 변경의 id (ISSUE-1683) — 같은 묶음이 다시 와도 적용하지 않는다. */
  moves?: string[];
}
interface MergeDoc {
  source: CanonicalDump["nodes"][number];
  sourceAliases: string[];
  target: { id: string; name: string };
  /** 합치기가 남는 쪽에 새로 붙인 별칭 — 되돌릴 때 이것만 뗀다. */
  addedAliases: string[];
  /** 끝점을 바꾼 관계의 원래 논리 키. */
  moved: { id: string; s: string; v: string; o: string; src_note: string | null }[];
  /** 지운 관계(자기 지시 · 겹침) 전체. */
  removed: EdgeSnapshot[];
}

/** 화면 한 줄의 재료 — 사본 본문(doc)을 열지 않고 목록을 그린다. */
export interface DecisionHead {
  source?: string;
  target?: string;
  s?: string;
  v?: string;
  o?: string;
  note?: string | null;
  count?: number;
  /** 대화 판단에 사용자가 적은 이유 한 줄. */
  reason?: string;
}

/**
 * 판단이 온 길. 대화에서 정한 관계도 정본에는 `by: "user"` 로 서고(사용자가 확정한 것이다 — 재추출이 못 덮는다),
 * 대화에서 왔다는 사실은 이 칸만 안다(#1021 · Henry 2026-12-07 — 설치된 플러그인이 모르는 `by` 값을 덤프에 싣지 않는다).
 */
export type DecisionBy = "user" | "chat";

export interface DecisionRow {
  id: string;
  at: string;
  kind: DecisionKind;
  by: DecisionBy;
  head: DecisionHead;
}

export interface DecisionUndoResult {
  /** 이번 호출이 되돌렸나. 이미 되돌렸거나 없는 행이면 false. */
  undone: boolean;
  /** 그 뒤 그래프가 달라져 되돌릴 관계가 없었다. */
  stale: boolean;
  /** 합친 뒤 남는 쪽에 새로 붙은 관계 수 — 그대로 둔다. */
  kept: number;
  kind: DecisionKind | null;
  head: DecisionHead | null;
}

/**
 * 관계 이름 후보에서 빼는 서술어 (ISSUE-1864) — 「연관된다」류. 닫힌 목록의 상수라 문장에 바로 싣는다(따옴표 없는 낱말뿐).
 * 후보를 세는 세 자리(개요 수치 · 후보 목록 · 분해 진단)가 같은 조건을 쓴다.
 */
const NOT_FALLBACK_VERB = `verb_raw NOT IN (${FALLBACK_VERB_RAWS.map((r) => `'${r}'`).join(",")})`;

/** 한 문장에 싣는 id 수 — 어댑터가 문장마다 왕복한다(pruneMergeProposalsPg 와 같은 까닭). */
const EDGE_BATCH = 200;

function decisionTable(schema: string): PgStatement {
  return {
    sql: `CREATE TABLE IF NOT EXISTS ${schema}.canonical_decisions(
      id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, by TEXT NOT NULL,
      head TEXT NOT NULL, doc TEXT NOT NULL, undone_at TEXT, undone_by TEXT)`,
  };
}

// 표 보증이 앞에 선다 — 배포 직후의 첫 평결은 적재(DDL) 없이 온다.
function decisionStatements(
  schema: string,
  kind: DecisionKind,
  head: DecisionHead,
  doc: VerdictDoc | MergeDoc,
  now: string,
  by: DecisionBy = "user",
  id: string = crypto.randomUUID(),
): PgStatement[] {
  return [
    decisionTable(schema),
    {
      sql: `INSERT INTO ${schema}.canonical_decisions(id, at, kind, by, head, doc) VALUES ($1,$2,$3,$4,$5,$6)`,
      params: [id, now, kind, by, JSON.stringify(head), JSON.stringify(doc)],
    },
  ];
}

function bumpRev(schema: string): PgStatement {
  return { sql: `UPDATE ${schema}.canonical_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rev'` };
}

/** 콘솔에서 정한 공유의 기록 (ISSUE-1769) — 플러그인의 저장을 받기 직전에 읽는다. 그 사이의 쓰기는 rev 가드가 409 로 꺾는다. */
export async function loadShareMarksPg(session: PgCanonicalSession, schema: string): Promise<Map<string, ShareMark>> {
  assertCanonicalSchema(schema);
  return shareMarksOf(
    (await session.query(`SELECT key, value FROM ${schema}.canonical_meta WHERE key LIKE 'share:%'`)) as unknown as { key: string; value: string }[],
  );
}

async function currentRev(session: PgCanonicalSession, schema: string): Promise<string | null> {
  const rows = await session.query(`SELECT value FROM ${schema}.canonical_meta WHERE key = 'rev'`);
  return rows.length === 0 ? null : String((rows[0] as { value: unknown }).value);
}

const logicalKey = (e: { s: string; v: string; o: string; src_note: string | null }): string =>
  JSON.stringify([e.s, e.v, e.o, e.src_note]);

function edgeIdStatements(ids: readonly string[], sql: (marks: string) => string, head: readonly unknown[] = []): PgStatement[] {
  const out: PgStatement[] = [];
  for (let i = 0; i < ids.length; i += EDGE_BATCH) {
    const batch = ids.slice(i, i + EDGE_BATCH);
    const marks = batch.map((_, k) => `$${String(head.length + k + 1)}`).join(",");
    out.push({ sql: sql(marks), params: [...head, ...batch] });
  }
  return out;
}

function insertEdge(schema: string, e: CanonicalEdge): PgStatement {
  return {
    sql: `INSERT INTO ${schema}.canonical_edges(id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
    params: [e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null],
  };
}

async function edgesTouching(session: PgCanonicalSession, schema: string, ids: readonly string[]): Promise<CanonicalEdge[]> {
  const found = new Map<string, CanonicalEdge>();
  for (let i = 0; i < ids.length; i += EDGE_BATCH) {
    const batch = ids.slice(i, i + EDGE_BATCH);
    const a = batch.map((_, k) => `$${String(k + 1)}`).join(",");
    const b = batch.map((_, k) => `$${String(batch.length + k + 1)}`).join(",");
    const rows = (await session.query(
      `SELECT id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt
       FROM ${schema}.canonical_edges WHERE s IN (${a}) OR o IN (${b}) ORDER BY id`,
      [...batch, ...batch],
    )) as unknown as CanonicalEdge[];
    for (const r of rows) found.set(r.id, r);
  }
  return [...found.values()];
}

/** 끝점을 지금의 노드로 다시 찾는다 — id → 이름 → 별칭. 어디에도 없으면 null(그 관계는 세우지 않는다). */
async function endpointResolver(
  session: PgCanonicalSession,
  schema: string,
  edges: readonly EdgeSnapshot[],
): Promise<(id: string, name: string) => string | null> {
  const ids = new Set<string>();
  const byName = new Map<string, string>();
  const byAlias = new Map<string, string>();
  const wanted = [...new Map(edges.flatMap((e) => [[e.s, e.sn], [e.o, e.on]] as [string, string][]))];
  for (let i = 0; i < wanted.length; i += EDGE_BATCH) {
    const batch = wanted.slice(i, i + EDGE_BATCH);
    const a = batch.map((_, k) => `$${String(k + 1)}`).join(",");
    const b = batch.map((_, k) => `$${String(batch.length + k + 1)}`).join(",");
    const names = batch.map(([, name]) => name);
    const nodes = (await session.query(`SELECT id, name FROM ${schema}.canonical_nodes WHERE id IN (${a}) OR name IN (${b})`, [
      ...batch.map(([id]) => id),
      ...names,
    ])) as { id: string; name: string }[];
    for (const n of nodes) {
      ids.add(n.id);
      byName.set(n.name, n.id);
    }
    const aliases = (await session.query(`SELECT node_id, alias FROM ${schema}.canonical_aliases WHERE alias IN (${a})`, names)) as {
      node_id: string;
      alias: string;
    }[];
    for (const al of aliases) byAlias.set(al.alias, al.node_id);
  }
  return (id, name) => (ids.has(id) ? id : (byName.get(name) ?? byAlias.get(name) ?? null));
}

/** 두 덤프의 관계 차이 — 평결이 바꾼 줄의 앞모습(removed)과 뒷모습(added). 제자리에서 바뀐 줄은 양쪽에 든다. */
function edgeChange(before: CanonicalDump, after: CanonicalDump): EdgeChange {
  const face = (e: CanonicalEdge) =>
    JSON.stringify([e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin, e.excerpt ?? null]);
  const only = (from: CanonicalDump, other: CanonicalDump): EdgeSnapshot[] => {
    const faces = new Map(other.edges.map((e) => [e.id, face(e)]));
    const changed = from.edges.filter((e) => faces.get(e.id) !== face(e));
    if (changed.length === 0) return [];
    const names = new Map(from.nodes.map((n) => [n.id, n.name]));
    return changed.map((e) => ({ ...e, sn: names.get(e.s) ?? "", on: names.get(e.o) ?? "" }));
  };
  return { removed: only(before, after), added: only(after, before) };
}

/**
 * 모순 평결(#799)을 기록과 함께 한 트랜잭션으로 세운다. `after` 는 철회를 반영한 덤프이고, 유지면 null 이다
 * (그래프 무변). 이미 평결난 지문이면 false — 호출자가 「낡은 카드」로 치운다.
 */
export async function recordInferenceVerdictPg(
  session: PgCanonicalSession,
  schema: string,
  verdict: { fingerprint: string; head: DecisionHead; before: CanonicalDump; after: CanonicalDump | null },
  now: string,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const { fingerprint, head, before, after } = verdict;
  const prior = await session.query(
    `SELECT fingerprint FROM ${schema}.canonical_inference_verdicts WHERE fingerprint = $1`,
    [fingerprint],
  );
  if (prior.length > 0) return false;
  const change: EdgeChange = after === null ? { removed: [], added: [] } : edgeChange(before, after);
  const statements: PgStatement[] = [
    {
      sql: `INSERT INTO ${schema}.canonical_inference_verdicts(fingerprint, verdict, at) VALUES ($1,$2,$3)
        ON CONFLICT (fingerprint) DO NOTHING`,
      params: [fingerprint, after === null ? "kept" : "retracted", now],
    },
    ...decisionStatements(schema, after === null ? "keep" : "retract", head, { ...change, findingKey: fingerprint }, now),
  ];
  if (after === null) await session.transact(statements);
  else await flushCanonicalToPg(session, schema, after, statements);
  return true;
}

/** 다듬기 수락(#675 ①)을 기록과 함께 한 트랜잭션으로 반영한다. 대기 행이 없으면 false — 그래프 무변. */
export async function acceptTypingPg(
  session: PgCanonicalSession,
  schema: string,
  typing: { s: string; o: string; note: string; verb: string; before: CanonicalDump; after: CanonicalDump },
  now: string,
): Promise<boolean> {
  assertCanonicalSchema(schema);
  const { s, o, note, verb, before, after } = typing;
  const pending = await session.query(
    `SELECT s FROM ${schema}.canonical_typing_proposals WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 0`,
    [s, o, note],
  );
  if (pending.length === 0) return false;
  await flushCanonicalToPg(session, schema, after, [
    {
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = $1 WHERE s = $2 AND o = $3 AND note = $4`,
      params: [verb, s, o, note],
    },
    ...decisionStatements(schema, "typing", { s, v: verb, o, note }, { ...edgeChange(before, after), typings: [{ s, o, note }], verb }, now),
  ]);
  return true;
}

/** 되돌릴 수 있는 판단 — 최근 것부터. 되돌린 행은 서지 않는다. */
export async function listDecisionsPg(
  session: PgCanonicalSession,
  schema: string,
  limit = 20,
): Promise<{ decisions: DecisionRow[]; total: number }> {
  assertCanonicalSchema(schema);
  await session.transact([decisionTable(schema)]);
  const count = await session.query(`SELECT COUNT(*) AS c FROM ${schema}.canonical_decisions WHERE undone_at IS NULL`);
  const rows = (await session.query(
    `SELECT id, at, kind, by, head FROM ${schema}.canonical_decisions WHERE undone_at IS NULL ORDER BY at DESC, id LIMIT $1`,
    [limit],
  )) as { id: string; at: string; kind: DecisionKind; by: DecisionBy; head: string }[];
  return {
    total: Number((count[0] as { c?: unknown } | undefined)?.c ?? 0),
    decisions: rows.map((r) => ({ ...r, head: JSON.parse(r.head) as DecisionHead })),
  };
}

/** 판단 하나를 되돌린다. 다른 스키마의 id 는 이 스키마에 없는 행이라 아무것도 하지 않는다. */
export async function undoDecisionPg(
  session: PgCanonicalSession,
  schema: string,
  id: string,
  now: string,
  by: DecisionBy = "user",
): Promise<DecisionUndoResult> {
  assertCanonicalSchema(schema);
  await session.transact([decisionTable(schema)]);
  const rev = await currentRev(session, schema);
  const rows = (await session.query(
    `SELECT at, kind, head, doc FROM ${schema}.canonical_decisions WHERE id = $1 AND undone_at IS NULL`,
    [id],
  )) as { at: string; kind: DecisionKind; head: string; doc: string }[];
  const row = rows[0];
  if (row === undefined) return { undone: false, stale: false, kept: 0, kind: null, head: null };
  const plan =
    row.kind === "merge"
      ? await planMergeUndo(session, schema, JSON.parse(row.doc) as MergeDoc, row.at)
      : await planVerdictUndo(session, schema, JSON.parse(row.doc) as VerdictDoc);
  // 사본은 쓰임을 다했다 — 되돌린 행에는 있었다는 사실만 남긴다.
  const done: PgStatement = {
    sql: `UPDATE ${schema}.canonical_decisions SET undone_at = $1, undone_by = $2, doc = '{}' WHERE id = $3`,
    params: [now, by, id],
  };
  const open = `SELECT 1 AS ok FROM ${schema}.canonical_decisions WHERE id = $1 AND undone_at IS NULL`;
  await session.transact(
    [...plan.statements, done, bumpRev(schema)],
    rev === null
      ? { sql: open, params: [id] }
      : { sql: `${open} AND EXISTS (SELECT 1 FROM ${schema}.canonical_meta WHERE key = 'rev' AND value = $2)`, params: [id, rev] },
  );
  return { undone: true, stale: plan.stale, kept: plan.kept, kind: row.kind, head: JSON.parse(row.head) as DecisionHead };
}

interface UndoPlan {
  statements: PgStatement[];
  stale: boolean;
  kept: number;
}

async function planVerdictUndo(session: PgCanonicalSession, schema: string, doc: VerdictDoc): Promise<UndoPlan> {
  const statements: PgStatement[] = [];
  const resolve = await endpointResolver(session, schema, [...doc.removed, ...doc.added]);
  const place = (e: EdgeSnapshot): CanonicalEdge | null => {
    const s = resolve(e.s, e.sn);
    const o = resolve(e.o, e.on);
    return s === null || o === null || (s === o && e.s !== e.o) ? null : { ...e, s, o };
  };
  const added = doc.added.map(place).filter((e) => e !== null);
  const removed = doc.removed.map(place).filter((e) => e !== null);
  const live = new Map(
    (await edgesTouching(session, schema, [...new Set([...added, ...removed].map((e) => e.s))])).map((e) => [logicalKey(e), e]),
  );
  // 그 판단이 세운 관계가 지금도 그 판단의 것인가 — 아니면 나중 판단이 이긴다.
  const ours = added.flatMap((e) => {
    const now = live.get(logicalKey(e));
    return now !== undefined && now.by === e.by ? [now] : [];
  });
  if (doc.added.length > 0 && ours.length === 0) return { statements, stale: true, kept: 0 };
  statements.push(
    ...edgeIdStatements(
      ours.map((e) => e.id),
      (marks) => `DELETE FROM ${schema}.canonical_edges WHERE id IN (${marks})`,
    ),
  );
  for (const e of ours) live.delete(logicalKey(e));
  for (const e of removed) {
    if (live.has(logicalKey(e))) continue; // 재추출이 이미 되살렸다
    statements.push(insertEdge(schema, e));
    live.set(logicalKey(e), e);
  }
  if (doc.findingKey !== undefined) {
    statements.push({ sql: `DELETE FROM ${schema}.canonical_inference_verdicts WHERE fingerprint = $1`, params: [doc.findingKey] });
  }
  for (const t of doc.typings ?? []) {
    // 그 답으로 닫힌 카드만 다시 연다.
    const answered = doc.verb == null ? "verb IS NULL" : "verb = $4";
    statements.push({
      sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 0, verb = NULL
        WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 1 AND ${answered}`,
      params: [t.s, t.o, t.note, ...(doc.verb == null ? [] : [doc.verb])],
    });
  }
  return { statements, stale: false, kept: 0 };
}

async function planMergeUndo(session: PgCanonicalSession, schema: string, doc: MergeDoc, mergedAt: string): Promise<UndoPlan> {
  const nodes = (await session.query(`SELECT id, name FROM ${schema}.canonical_nodes WHERE id IN ($1,$2) OR name IN ($3,$4)`, [
    doc.target.id,
    doc.source.id,
    doc.target.name,
    doc.source.name,
  ])) as { id: string; name: string }[];
  const target = (nodes.find((n) => n.id === doc.target.id) ?? nodes.find((n) => n.name === doc.target.name))?.id;
  if (target === undefined) {
    throw new PgStoreError(409, [`그 뒤에 「${doc.target.name}」 이름도 다른 이름과 합쳤습니다. 나중에 합친 것부터 되돌려 주세요.`], [{ code: "merge-undo-order", values: { name: doc.target.name } }]);
  }
  // 그 이름의 노드가 이미 다시 서 있으면 그 노드로 돌려준다.
  const standing = nodes.find((n) => n.id !== target && (n.name === doc.source.name || n.id === doc.source.id));
  const source = standing?.id ?? doc.source.id;
  const statements: PgStatement[] = [];
  if (standing === undefined) {
    statements.push({
      sql: `INSERT INTO ${schema}.canonical_nodes(id, name, kind, path, props) VALUES ($1,$2,$3,$4,$5)`,
      params: [source, doc.source.name, doc.source.kind, doc.source.path, doc.source.props],
    });
  }
  const live = await edgesTouching(session, schema, [target, source]);
  const taken = new Set(live.map(logicalKey));
  const byId = new Map(live.map((e) => [e.id, e]));
  const byKey = new Map(live.map((e) => [logicalKey(e), e]));
  const remap = (id: string): string => (id === doc.source.id || id === doc.target.id ? target : id);
  const back = (now: string, was: string): string => (now === target && was === doc.source.id ? source : now);
  const movedIds = new Set<string>();
  const toS: string[] = [];
  const toO: string[] = [];
  for (const m of doc.moved) {
    const now = byId.get(m.id) ?? byKey.get(logicalKey({ ...m, s: remap(m.s), o: remap(m.o) }));
    if (now === undefined || movedIds.has(now.id)) continue; // 노트가 거둔 관계는 되살리지 않는다
    const next = { ...now, s: back(now.s, m.s), o: back(now.o, m.o) };
    if (taken.has(logicalKey(next))) continue;
    taken.delete(logicalKey(now));
    taken.add(logicalKey(next));
    movedIds.add(now.id);
    if (next.s !== now.s) toS.push(now.id);
    if (next.o !== now.o) toO.push(now.id);
  }
  statements.push(
    ...edgeIdStatements(toS, (marks) => `UPDATE ${schema}.canonical_edges SET s = $1 WHERE id IN (${marks})`, [source]),
    ...edgeIdStatements(toO, (marks) => `UPDATE ${schema}.canonical_edges SET o = $1 WHERE id IN (${marks})`, [source]),
  );
  const resolve = await endpointResolver(session, schema, doc.removed);
  const endpoint = (id: string, name: string): string | null =>
    id === doc.source.id ? source : id === doc.target.id ? target : resolve(id, name);
  for (const e of doc.removed) {
    const s = endpoint(e.s, e.sn);
    const o = endpoint(e.o, e.on);
    if (s === null || o === null) continue;
    const row = { ...e, s, o };
    if (taken.has(logicalKey(row))) continue;
    taken.add(logicalKey(row));
    statements.push(insertEdge(schema, row));
  }
  statements.push(
    ...edgeIdStatements(
      doc.addedAliases,
      (marks) => `DELETE FROM ${schema}.canonical_aliases WHERE node_id = $1 AND alias IN (${marks})`,
      [target],
    ),
    ...doc.sourceAliases.map((alias) => ({
      sql: `INSERT INTO ${schema}.canonical_aliases(node_id, alias) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      params: [source, alias],
    })),
    // 사람이 되돌렸으니 「다른 것」도 사람의 판단이다 — 같은 쌍을 다시 묻지 않는다.
    {
      sql: `INSERT INTO ${schema}.canonical_distinctions(a, b) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      params: [doc.source.name, doc.target.name].sort((a, b) => (a < b ? -1 : 1)),
    },
  );
  const floor = idFloorAt(Date.parse(mergedAt));
  const kept = live.filter((e) => e.id >= floor && !movedIds.has(e.id) && (e.s === target || e.o === target)).length;
  return { statements, stale: false, kept };
}

// ---- 대화 판단 (ISSUE-1021 · #1303 판정) — 원격 MCP 대화에서 사용자가 확정한 판단이 그래프에 바로 선다 ----
//
// 꼴은 셋(관계 철회 · 폴백 관계의 종류 지정 · 포함 변형 이름 둘의 병합)과 그 되돌리기뿐이다. 모순 「둘 다 유지」는 여기 없다.
// ⚠️ 대화의 동의는 가드가 아니다 — 지키는 것은 아래의 거부 규칙 · 하루 상한 · 판단 기록이다.
// 대화가 덮는 것은 기계 관계(`by: "auto"`)뿐이다. 대화가 정한 관계를 바꾸려면 먼저 되돌린다.

/** 24시간 동안 대화가 쓸 수 있는 판단 수 — 되돌리기도 한 칸이다. 초기값은 추측이다(실측 뒤 고정). */
export const CHAT_DECISION_DAILY_MAX = 5;
/** 같은 관계를 24시간 안에 이만큼 되돌렸으면 대화로 다시 정하지 않는다. */
export const CHAT_DECISION_FLIP_MAX = 2;


export type ChatVerdict =
  | { action: "retract"; s: string; v: string; o: string; note: string | null; reason?: string }
  | { action: "typing"; s: string; v: string; o: string; note: string | null; verb: string; reason?: string }
  /** 이름 둘을 하나로 (ISSUE-1316) — `keep` 이 없으면 연결이 많은 쪽이 남는다. */
  | { action: "merge"; names: readonly [string, string]; keep?: string; reason?: string }
  | { action: "undo"; decisionId: string };

export type ChatRefusal =
  | "daily-limit"
  | "flip-limit"
  | "not-found"
  | "user-set"
  | "chat-set"
  | "shared"
  | "kept"
  | "unknown-verb"
  | "not-fallback"
  | "not-variant"
  | "distinct"
  | "merged-since";

export type ChatVerdictResult =
  | { ok: true; decisionId: string; kind: DecisionKind; head: DecisionHead; undone: boolean; stale: boolean }
  /** `decisionId` 는 `chat-set` 에만 있다 — 먼저 되돌릴 판단이다. */
  | { ok: false; refusal: ChatRefusal; decisionId?: string };

/** 그 관계를 지금 모습으로 세운 판단이 대화였으면 그 기록의 id. 콘솔이 나중에 다시 정했으면 null 이다. */
async function chatDecisionOfEdge(session: PgCanonicalSession, schema: string, edgeId: string): Promise<string | null> {
  const rows = (await session.query(
    `SELECT id, by, doc FROM ${schema}.canonical_decisions
     WHERE undone_at IS NULL AND kind = 'typing' AND doc LIKE $1 ESCAPE '\\' ORDER BY at DESC, id`,
    [`%${escapeLike(edgeId)}%`],
  )) as { id: string; by: DecisionBy; doc: string }[];
  const setter = rows.find((r) => (JSON.parse(r.doc) as VerdictDoc).added.some((e) => e.id === edgeId));
  return setter?.by === "chat" ? setter.id : null;
}

/**
 * 콘솔의 철회가 대화에서 정한 관계를 덮게 한다 — 철회는 `by: "user"` 를 지나가므로(사용자 편집 항상 승), 그 관계가
 * 대화의 것일 때만 작업본에서 한 줄을 풀어 준다. 콘솔 · 노트에서 정한 관계는 그대로다.
 */
export async function releaseChatEdge(
  session: PgCanonicalSession,
  schema: string,
  dump: CanonicalDump,
  edge: { s: string; v: string; o: string; note: string | null },
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  const ids = new Map(dump.nodes.map((n) => [n.name, n.id]));
  const key = logicalKey({ s: ids.get(edge.s) ?? "", v: edge.v, o: ids.get(edge.o) ?? "", src_note: edge.note });
  const target = dump.edges.find((e) => e.by === "user" && logicalKey(e) === key);
  if (target === undefined) return dump;
  await session.transact([decisionTable(schema)]);
  if ((await chatDecisionOfEdge(session, schema, target.id)) === null) return dump;
  return { ...dump, edges: dump.edges.map((e) => (e === target ? { ...e, by: "auto" } : e)) };
}

/** 지난 시각 뒤에 대화로 내린 판단 수 — 주간 리포트의 고지 줄. 되돌린 것도 센다(있었던 일이다). */
export async function countChatDecisionsSincePg(session: PgCanonicalSession, schema: string, since: string): Promise<number> {
  assertCanonicalSchema(schema);
  if (!(await tableExists(session, schema, "canonical_decisions"))) return 0; // 첫 가져오기 전 — 세기가 표를 만들지 않는다
  const rows = await session.query(`SELECT COUNT(*) AS c FROM ${schema}.canonical_decisions WHERE by = 'chat' AND at >= $1`, [since]);
  return Number((rows[0] as { c?: unknown } | undefined)?.c ?? 0);
}

async function nodeByNameOrAlias(session: PgCanonicalSession, schema: string, name: string): Promise<{ id: string; name: string } | null> {
  const byName = await session.query(`SELECT id, name FROM ${schema}.canonical_nodes WHERE name = $1`, [name]);
  const rows =
    byName.length > 0
      ? byName
      : await session.query(
          `SELECT n.id, n.name FROM ${schema}.canonical_aliases a JOIN ${schema}.canonical_nodes n ON n.id = a.node_id
           WHERE a.alias = $1 ORDER BY a.node_id COLLATE "C" LIMIT 1`,
          [name],
        );
  return (rows[0] as { id: string; name: string } | undefined) ?? null;
}

type SharedCheckNode = { id: string; name: string; path: string | null };

async function noteShared(session: PgCanonicalSession, schema: string, note: string): Promise<boolean> {
  const rows = await session.query(`SELECT ref FROM ${schema}.canonical_shares WHERE kind = 'note' AND ref = $1`, [note]);
  return rows.length > 0;
}

/** 이 노드가 공유분에 보이나 — 노드 · 그 파일 노트 · 닿은 관계의 출처 노트 가운데 하나라도 공유 표시됐다. */
async function nodesShared(session: PgCanonicalSession, schema: string, nodes: readonly SharedCheckNode[]): Promise<boolean> {
  for (const n of nodes) {
    const rows = await session.query(
      `SELECT x.ref FROM ${schema}.canonical_shares x
       WHERE (x.kind = 'node' AND x.ref = $1)
          OR (x.kind = 'note' AND (x.ref = $2 OR EXISTS (
               SELECT 1 FROM ${schema}.canonical_edges e WHERE e.src_note = x.ref AND (e.s = $3 OR e.o = $4))))
       LIMIT 1`,
      [n.id, n.path ?? "", n.id, n.id],
    );
    if (rows.length > 0) return true;
  }
  return false;
}

// 사람에게 「같은 것일 수 있다」고 보여 주는 쌍 — 포함 변형(식별자 접두는 뺀다) 또는 표기만 다른 쌍 (ISSUE-1863).
const isMergeableVariant = (a: string, b: string): boolean =>
  (isRootVariant(a, b) && !isIdentifierPrefixVariant(a, b)) || isSpellingVariant(a, b);

/** 대화 병합 (ISSUE-1316) — 포함 변형이거나 표기만 다른(ISSUE-1863) 이름 둘만. 수술과 기록은 콘솔 「합치기」와 같은 `mergeNodesPg` 다. */
async function chatMerge(
  session: PgCanonicalSession,
  schema: string,
  verdict: Extract<ChatVerdict, { action: "merge" }>,
  now: string,
  rev: string,
  undone: readonly { head: string }[],
  refuse: (refusal: ChatRefusal) => ChatVerdictResult,
): Promise<ChatVerdictResult> {
  const names = verdict.names.map((n) => n.trim());
  // 별칭으로 찾지 않는다 — 별칭은 이미 합쳐진 이름이다.
  const found = (await session.query(
    `SELECT n.id, n.name, n.path, CAST((SELECT COUNT(*) FROM ${schema}.canonical_edges e WHERE e.s = n.id OR e.o = n.id) AS INTEGER) AS degree
     FROM ${schema}.canonical_nodes n WHERE n.name IN ($1,$2) ORDER BY degree DESC, n.name COLLATE "C"`,
    names,
  )) as unknown as (SharedCheckNode & { degree: number })[];
  const [first, second] = found;
  if (first === undefined || second === undefined) return refuse("not-found");
  if (!isMergeableVariant(first.name, second.name)) return refuse("not-variant");
  const target = verdict.keep === undefined ? first : found.find((n) => n.name === verdict.keep?.trim());
  if (target === undefined) return refuse("not-found");
  const source = target === first ? second : first;
  const pair = [first.name, second.name].sort((a, b) => (a < b ? -1 : 1));
  const distinct = await session.query(`SELECT a FROM ${schema}.canonical_distinctions WHERE a = $1 AND b = $2`, pair);
  if (distinct.length > 0) return refuse("distinct");
  // 둘 사이의 관계는 합치면 사라진다 — 사용자가 정한 것이면 대화로 지우지 않는다.
  const between = await session.query(
    `SELECT id FROM ${schema}.canonical_edges WHERE by = 'user' AND ((s = $1 AND o = $2) OR (s = $3 AND o = $4)) LIMIT 1`,
    [source.id, target.id, target.id, source.id],
  );
  if (between.length > 0) return refuse("user-set");
  if (await nodesShared(session, schema, found)) return refuse("shared");
  const flips = undone.filter((r) => {
    const h = JSON.parse(r.head) as DecisionHead;
    return h.source !== undefined && pair.includes(h.source) && pair.includes(h.target ?? "");
  });
  if (flips.length >= CHAT_DECISION_FLIP_MAX) return refuse("flip-limit");
  const decisionId = crypto.randomUUID();
  const { reason } = verdict;
  const chat = { decisionId, rev, ...(reason === undefined ? {} : { reason }) };
  if (!(await mergeNodesPg(session, schema, source.name, target.name, now, chat)).merged) return refuse("not-found");
  const head: DecisionHead = { source: source.name, target: target.name, ...(reason === undefined ? {} : { reason }) };
  return { ok: true, decisionId, kind: "merge", head, undone: false, stale: false };
}

export interface RootVariantName {
  name: string;
  degree: number;
}

/** 한 번에 변형을 찾아 주는 이름 수 — 이름마다 노드 표를 한 번 훑는다. */
const ROOT_VARIANT_NAMES_MAX = 20;
const ROOT_VARIANTS_SHOWN = 3;

/**
 * 읽은 노드의 포함 변형 · 표기만 다른(ISSUE-1863) 이름 (ISSUE-1316) — 연결 많은 순 셋. 읽을 때 계산하고 아무것도 적지 않는다. 사용자가 「다른 것」으로
 * 정한 쌍과 식별자 꼴은 뺀다. 두 글자 미만 이름은 거의 모든 이름에 들어 있어 뺀다.
 */
export async function rootVariantsPg(
  session: PgCanonicalSession,
  schema: string,
  namesIn: readonly string[],
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<Map<string, RootVariantName[]>> {
  assertCanonicalSchema(schema);
  const names = [...new Set(namesIn)].filter((n) => titleStrippedOf(n).length >= 2).slice(0, ROOT_VARIANT_NAMES_MAX);
  const out = new Map<string, RootVariantName[]>();
  if (names.length === 0) return out;
  const s = schema;
  const shown = readTables(s, null, people, closed); // 관계 수도 보이는 것만 센다
  const b = binder();
  // `titleStrippedOf` 의 SQL 짝 — 느슨한 거름이고 판정은 아래 isMergeableVariant 다.
  const bare = [..." 『』「」《》〈〉"].reduce((sql, ch) => `replace(${sql}, '${ch}', '')`, "lower(n.name)");
  // 표기만 다른 쌍의 열쇠 (ISSUE-1863) — `spellingKeyOf` 의 SQL 짝. 하이픈 · 밑줄까지 걷은 꼴이 같으면 든다.
  const keyed = (sql: string): string => `replace(replace(${sql}, '-', ''), '_', '')`;
  const asked = names
    .map((n) => `SELECT CAST(${b.p(n)} AS TEXT) AS name, CAST(${b.p(titleStrippedOf(n))} AS TEXT) AS bare, CAST(${b.p(spellingKeyOf(n))} AS TEXT) AS skey`)
    .join(" UNION ALL ");
  const rows = (await session.query(
    `WITH asked AS (${asked}),
       bared AS MATERIALIZED (SELECT n.id, n.name, ${bare} AS bare FROM ${shown.nodes} n),
       hit AS (
         SELECT q.name AS asked, n.id, n.name FROM asked q JOIN bared n
           ON n.name <> q.name AND length(n.bare) >= 2
          AND (replace(n.bare, q.bare, '') <> n.bare OR replace(q.bare, n.bare, '') <> q.bare OR ${keyed("n.bare")} = q.skey)
         WHERE NOT EXISTS (SELECT 1 FROM ${s}.canonical_distinctions d
           WHERE (d.a = q.name AND d.b = n.name) OR (d.a = n.name AND d.b = q.name))),
       ends AS (SELECT se.s AS id FROM ${shown.edges} se UNION ALL SELECT oe.o FROM ${shown.edges} oe WHERE oe.o <> oe.s),
       deg AS (SELECT id, COUNT(*) AS c FROM ends WHERE id IN (SELECT id FROM hit) GROUP BY id),
       ranked AS (
         SELECT h.asked, h.name, CAST(COALESCE(g.c, 0) AS INTEGER) AS degree,
                ROW_NUMBER() OVER (PARTITION BY h.asked ORDER BY COALESCE(g.c, 0) DESC, h.name COLLATE "C") AS rk
         FROM hit h LEFT JOIN deg g ON g.id = h.id)
     SELECT asked, name, degree FROM ranked WHERE rk <= 20 ORDER BY asked, rk`,
    b.params,
  )) as { asked: string; name: string; degree: unknown }[];
  for (const r of rows) {
    const list = out.get(r.asked) ?? [];
    if (list.length >= ROOT_VARIANTS_SHOWN || !isMergeableVariant(r.asked, r.name)) continue;
    out.set(r.asked, [...list, { name: r.name, degree: Number(r.degree) }]);
  }
  return out;
}

/** 대화 판단 하나 — 거부면 쓰기 0. 상한 · 거부 판정과 쓰기 사이에 그래프가 바뀌면 rev 가드가 409 로 꺾는다. */
export async function applyChatVerdictPg(
  session: PgCanonicalSession,
  schema: string,
  io: FileIo,
  verdict: ChatVerdict,
  now: string,
  scope: ReadScope | null = null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<ChatVerdictResult> {
  assertCanonicalSchema(schema);
  const refuse = (refusal: ChatRefusal, decisionId?: string): ChatVerdictResult => ({
    ok: false,
    refusal,
    ...(decisionId === undefined ? {} : { decisionId }),
  });
  await ensureCanonicalSchema(session, schema);
  await session.transact([decisionTable(schema)]);
  const rev = await currentRev(session, schema);
  if (rev === null) return refuse("not-found");

  const since = new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString();
  const recent = (await session.query(
    `SELECT at, head, undone_at, undone_by FROM ${schema}.canonical_decisions
     WHERE by = 'chat' AND (at > $1 OR undone_at > $2)`,
    [since, since],
  )) as { at: string; head: string; undone_at: string | null; undone_by: string | null }[];
  const undone = recent.filter((r) => r.undone_at !== null && r.undone_at > since);
  const used = recent.filter((r) => r.at > since).length + undone.filter((r) => r.undone_by === "chat").length;
  if (used >= CHAT_DECISION_DAILY_MAX) return refuse("daily-limit");

  // 범위를 건 키 (ISSUE-1311) — 범위 밖은 「없다」와 같은 답이다. 이름 합치기는 범위 밖 관계까지 옮겨서 받지 않는다.
  const outside = async (note: string | null | undefined): Promise<boolean> =>
    (scope !== null && !noteVisible(scope, note ?? null)) || (await noteClosed(session, schema, closed, note));
  const hidden = async (names: readonly string[]): Promise<boolean> =>
    (people !== null && (await namesHiddenPerson(session, schema, people, names))) || (await namesOnlyClosed(session, schema, closed, names));
  if (verdict.action === "undo") {
    const own = (
      await session.query(
        `SELECT kind, head, doc FROM ${schema}.canonical_decisions WHERE id = $1 AND by = 'chat' AND undone_at IS NULL`,
        [verdict.decisionId],
      )
    )[0] as { kind: DecisionKind; head: string; doc: string } | undefined;
    if (own === undefined || (await outside((JSON.parse(own.head) as DecisionHead).note))) return refuse("not-found");
    if (await hidden(Object.values(JSON.parse(own.head) as Record<string, unknown>).filter((v) => typeof v === "string"))) return refuse("not-found");
    // 정한 뒤에 공유했으면 되돌리기도 다른 멤버가 보는 것을 바꾼다.
    if (own.kind === "merge") {
      const { target } = JSON.parse(own.doc) as MergeDoc;
      const standing = await session.query(`SELECT id, name, path FROM ${schema}.canonical_nodes WHERE id = $1 OR name = $2`, [
        target.id,
        target.name,
      ]);
      if (standing.length === 0) return refuse("merged-since");
      if (await nodesShared(session, schema, standing as unknown as SharedCheckNode[])) return refuse("shared");
    } else {
      const { note } = JSON.parse(own.head) as DecisionHead;
      if (note != null && (await noteShared(session, schema, note))) return refuse("shared");
    }
    const result = await undoDecisionPg(session, schema, verdict.decisionId, now, "chat");
    if (!result.undone || result.kind === null || result.head === null) return refuse("not-found");
    return { ok: true, decisionId: verdict.decisionId, kind: result.kind, head: result.head, undone: true, stale: result.stale };
  }

  if (verdict.action === "merge" ? scope !== null : await outside(verdict.note)) return refuse("not-found");
  if (await hidden(verdict.action === "merge" ? verdict.names : [verdict.s, verdict.o])) return refuse("not-found");
  if (verdict.action === "merge") return chatMerge(session, schema, verdict, now, rev, undone, refuse);

  const { note } = verdict;
  const s = await nodeByNameOrAlias(session, schema, verdict.s.trim());
  const o = await nodeByNameOrAlias(session, schema, verdict.o.trim());
  if (s === null || o === null) return refuse("not-found");
  const between = (await session.query(
    `SELECT id, s, v, o, confidence, fallback, by, src_note, src_lost, origin, excerpt
     FROM ${schema}.canonical_edges WHERE s = $1 AND o = $2 ORDER BY id`,
    [s.id, o.id],
  )) as unknown as CanonicalEdge[];
  const at = (v: string): CanonicalEdge | undefined => between.find((e) => e.v === v && e.src_note === note);
  const target = at(verdict.v);
  if (target === undefined) return refuse("not-found");
  const standing = verdict.action === "typing" ? at(verdict.verb) : undefined;
  for (const e of [target, standing]) {
    if (e === undefined || e.by === "auto") continue;
    const decisionId = await chatDecisionOfEdge(session, schema, e.id);
    return decisionId === null ? refuse("user-set") : refuse("chat-set", decisionId);
  }

  // 공유 표시된 관계는 다른 멤버에게도 보인다 — 판정은 sharedProjection 과 같은 식이다(노트, 없으면 양끝 노드).
  const shares = (await session.query(
    `SELECT kind, ref FROM ${schema}.canonical_shares WHERE ref IN ($1,$2,$3)`,
    [note ?? "", s.id, o.id],
  )) as { kind: string; ref: string }[];
  const shared = (kind: string, ref: string): boolean => shares.some((x) => x.kind === kind && x.ref === ref);
  if (note !== null ? shared("note", note) : shared("node", s.id) && shared("node", o.id)) return refuse("shared");

  const samePlace = undone.filter((r) => {
    const h = JSON.parse(r.head) as DecisionHead;
    return h.s === s.name && h.o === o.name && (h.note ?? null) === note;
  });
  if (samePlace.length >= CHAT_DECISION_FLIP_MAX) return refuse("flip-limit");

  // 콘솔에서 「둘 다 유지」로 정한 모순의 한쪽을 대화로 걷어 그 판단을 우회하지 않는다.
  const kept = new Set(
    (await session.query(`SELECT fingerprint FROM ${schema}.canonical_inference_verdicts WHERE verdict = 'kept'`)).map((r) =>
      String((r as { fingerprint: unknown }).fingerprint),
    ),
  );
  if (kept.size > 0) {
    const inKept = await withRestoredCanonical(io, await loadNeighborhoodDump(session, schema, s.name), ({ store, registry }) =>
      findContradictions(store, registry).some(
        (f) => kept.has(f.fingerprint) && f.edges.some((e) => e.s === s.name && e.v === target.v && e.o === o.name),
      ),
    );
    if (inKept) return refuse("kept");
  }

  const snap = (e: CanonicalEdge): EdgeSnapshot => ({ ...e, sn: s.name, on: o.name });
  const doc: VerdictDoc = { removed: [snap(target)], added: [] };
  const statements: PgStatement[] = [];
  if (verdict.action === "typing") {
    const { verb } = verdict;
    if (target.v !== FALLBACK_VERB_ID) return refuse("not-fallback");
    const registry = parseRegistry(await loadRegistryYmlFromPg(session, schema));
    if (verb === FALLBACK_VERB_ID || !registry.verbs.some((v) => v.id === verb)) return refuse("unknown-verb");
    if (standing !== undefined) doc.removed.push(snap(standing));
    const typed: CanonicalEdge = { ...target, id: ulid(), v: verb, confidence: 1, fallback: 0, by: "user" };
    doc.added.push(snap(typed));
    statements.push(insertEdge(schema, typed));
    if (note !== null) {
      const card = [s.name, o.name, note];
      const waiting = await session.query(
        `SELECT s FROM ${schema}.canonical_typing_proposals WHERE s = $1 AND o = $2 AND note = $3 AND resolved = 0`,
        card,
      );
      if (waiting.length > 0) {
        doc.typings = [{ s: s.name, o: o.name, note }];
        doc.verb = verb;
        statements.push({
          sql: `UPDATE ${schema}.canonical_typing_proposals SET resolved = 1, verb = $1 WHERE s = $2 AND o = $3 AND note = $4`,
          params: [verb, ...card],
        });
      } else {
        // 카드가 없던 관계다 — 이미 정했으니 나중에 묻지 않게 닫힌 행을 둔다.
        statements.push({
          sql: `INSERT INTO ${schema}.canonical_typing_proposals(s, o, note, at, resolved) VALUES ($1,$2,$3,$4,1)
            ON CONFLICT (s, o, note) DO NOTHING`,
          params: [...card, now],
        });
      }
    }
  }
  const head: DecisionHead = {
    s: s.name,
    v: verdict.action === "typing" ? verdict.verb : target.v,
    o: o.name,
    note,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
  };
  const kind: DecisionKind = verdict.action;
  const decisionId = crypto.randomUUID();
  await session.transact(
    [
      ...edgeIdStatements(
        doc.removed.map((e) => e.id),
        (marks) => `DELETE FROM ${schema}.canonical_edges WHERE id IN (${marks})`,
      ),
      ...statements,
      ...decisionStatements(schema, kind, head, doc, now, "chat", decisionId),
      bumpRev(schema),
    ],
    { sql: `SELECT 1 AS ok FROM ${schema}.canonical_meta WHERE key = 'rev' AND value = $1`, params: [rev] },
  );
  return { ok: true, decisionId, kind, head, undone: false, stale: false };
}

/** 노드 id → 이름. 없는 id 는 빈 이름이다. */
async function nodeNames(session: PgCanonicalSession, schema: string, ids: readonly string[]): Promise<(id: string) => string> {
  const names = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += EDGE_BATCH) {
    const batch = unique.slice(i, i + EDGE_BATCH);
    const marks = batch.map((_, k) => `$${String(k + 1)}`).join(",");
    const rows = (await session.query(`SELECT id, name FROM ${schema}.canonical_nodes WHERE id IN (${marks})`, batch)) as {
      id: string;
      name: string;
    }[];
    for (const r of rows) names.set(r.id, r.name);
  }
  return (id) => names.get(id) ?? "";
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

/** 읽을 수 있는 자리 (ISSUE-1311) — 범위를 건 AI 연결 키의 것. 소스 id 와 노트 폴더(빈 폴더 = 노트 전체)의 허용 목록이다. */
export interface ReadScope {
  sources: readonly string[];
  folders: readonly string[];
}

/** 이 노트가 범위 안인가. 출처가 없으면 밖이다. SQL 쪽 짝은 `noteInScope` 다. */
export function noteVisible(scope: ReadScope, note: string | null): boolean {
  if (note === null || note === "") return false;
  const sep = note.indexOf(":/");
  if (sep >= 0) return scope.sources.includes(note.slice(0, sep));
  return scope.folders.some((f) => f === "" || note.startsWith(`${f}/`));
}

/** SQL 글자값 — 한 질의에 표가 여러 번 나와 자리표로 싣지 못한다. 역슬래시 · 제어 문자는 서버 설정에 따라 뜻이 달라 거부한다. */
function quoted(text: string): string {
  if (/[^ -~\u0080-\uffff]|\\/.test(text)) throw new PgStoreError(422, ["읽을 곳 목록에 쓸 수 없는 글자가 있습니다"]);
  return `'${text.replaceAll("'", "''")}'`;
}

function noteInScope(scope: ReadScope, col: string): string {
  const starts = (prefix: string): string => `substr(${col}, 1, ${String([...prefix].length)}) = ${quoted(prefix)}`;
  const inNotes = scope.folders.map((f) => (f === "" ? `${col} <> ''` : starts(`${f}/`)));
  const any = [
    ...scope.sources.map((id) => starts(`${id}:/`)),
    ...(inNotes.length === 0 ? [] : [`(replace(${col}, ':/', '') = ${col} AND (${inNotes.join(" OR ")}))`]),
  ];
  return any.length === 0 ? "1 = 0" : `(${any.join(" OR ")})`;
}

/** 가릴 계약 문서 (ISSUE-2086) — 표시된 노트에서 관리자가 연 자리의 것을 뺀 나머지다. `open` 은 표의 `place` 값 그대로다. */
export interface ClosedNotes {
  open: readonly string[];
}

function closedNotesSql(schema: string, closed: ClosedNotes): string {
  const open = closed.open.length === 0 ? "" : ` AND (cm.place IS NULL OR cm.place NOT IN (${closed.open.map(quoted).join(", ")}))`;
  return `SELECT cm.note FROM ${schema}.hub_contract_notes cm WHERE cm.hit = 1${open}`;
}

/** 이 노트가 가려졌는가. */
async function noteClosed(session: PgCanonicalSession, schema: string, closed: ClosedNotes | null, note: string | null | undefined): Promise<boolean> {
  if (closed === null || note === null || note === undefined) return false;
  return (await session.query(`SELECT 1 AS hit WHERE $1 IN (${closedNotesSql(schema, closed)})`, [note])).length > 0;
}

/** 이 이름들 가운데 가린 노트에서만 나온 것이 있는가 — 대화로 관계를 고치는 길이 읽기와 같은 답을 한다. */
async function namesOnlyClosed(session: PgCanonicalSession, schema: string, closed: ClosedNotes | null, names: readonly string[]): Promise<boolean> {
  if (closed === null || names.length === 0) return false;
  const b = binder();
  const list = (): string => names.map((n) => b.p(n.trim())).join(", ");
  const found = `SELECT n.id FROM ${schema}.canonical_nodes n
     WHERE n.name IN (${list()}) OR n.id IN (SELECT a.node_id FROM ${schema}.canonical_aliases a WHERE a.alias IN (${list()}))`;
  const seen = readTables(schema, null, null, closed).nodes;
  return (await session.query(`SELECT f.id FROM (${found}) f WHERE f.id NOT IN (SELECT v.id FROM ${seen} v) LIMIT 1`, b.params)).length > 0;
}

/** 가릴 사람을 찾는 열쇠 (ISSUE-2080) — 작성 · 담당 · 코멘트 줄이 관계로 설 때 쓰인 동사들이다. */
export type HiddenPeople = readonly string[];

/**
 * 개인 노트를 외부 AI 에 읽힐 때 가릴 사람을 정한다 (ISSUE-2080). 사용자가 그 줄을 다른 동사로 정했으면 그 동사,
 * 자동 관계를 껐으면 미분류 연관으로 서 있다.
 */
export async function hiddenPeoplePg(session: PgCanonicalSession, schema: string): Promise<HiddenPeople> {
  const registry = parseRegistry(await loadRegistryYmlFromPg(session, schema));
  return [
    ...new Set([
      ...SYSTEM_META_VERBS.map((v) => v.id),
      ...SYSTEM_META_VERBS.flatMap((v) => v.raws ?? []).map((raw) => (verbForRaw(registry, raw) ?? systemVerbForRaw(registry, raw))?.id ?? FALLBACK_VERB_ID),
    ]),
  ];
}

/** 가릴 사람의 노드 id — 가져온 글의 작성 · 담당 · 코멘트 줄에서 온 사람 가운데 본인이 아닌 사람. 본문에서 뽑은 지은이는 들지 않는다. */
function hiddenPeopleSql(schema: string, verbs: HiddenPeople): string {
  return `SELECT pe.o FROM ${schema}.canonical_edges pe
    WHERE pe.origin = 'wikilink' AND replace(pe.src_note, ':/', '') <> pe.src_note AND pe.v IN (${verbs.map(quoted).join(", ")})
      AND pe.o NOT IN (SELECT me.id FROM ${schema}.canonical_nodes me WHERE me.name IN (SELECT name FROM ${schema}.hub_viewer_names)
        UNION SELECT ma.node_id FROM ${schema}.canonical_aliases ma WHERE ma.alias IN (SELECT name FROM ${schema}.hub_viewer_names))`;
}

/** 이 이름들 가운데 가린 사람이 있는가 — 대화로 관계를 고치는 길이 읽기와 같은 답을 한다. */
async function namesHiddenPerson(session: PgCanonicalSession, schema: string, people: HiddenPeople, names: readonly string[]): Promise<boolean> {
  if (names.length === 0) return false;
  const b = binder();
  const list = (): string => names.map((n) => b.p(n.trim())).join(", ");
  const rows = await session.query(
    `SELECT n.id FROM ${schema}.canonical_nodes n
     WHERE (n.name IN (${list()}) OR n.id IN (SELECT a.node_id FROM ${schema}.canonical_aliases a WHERE a.alias IN (${list()})))
       AND n.id IN (${hiddenPeopleSql(schema, people)}) LIMIT 1`,
    b.params,
  );
  return rows.length > 0;
}

/** 확인한 본인 이름을 더한다 — 지우지 않는다(연결마다 이름이 다를 수 있다). */
export async function addViewerNamesPg(session: PgCanonicalSession, schema: string, names: readonly string[]): Promise<void> {
  assertCanonicalSchema(schema);
  if (names.length === 0) return;
  await session.transact([
    ...ddl(schema),
    ...names.map((name) => ({ sql: `INSERT INTO ${schema}.hub_viewer_names(name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, params: [name] })),
  ]);
}

/** 외부 AI 에 보내도 되는 근거 줄인가 (ISSUE-2080) — 연락처 · 고유식별정보가 든 줄은 어느 층이든, 가져온 글의 줄은 개인 층에서 빠진다. */
export function excerptForExternalAi(excerpt: string | null, note: string | null, personal: boolean): string | null {
  if (excerpt === null || isContactShaped(excerpt) || hasUniqueId(excerpt)) return null;
  return personal && note !== null && note.includes(":/") && !note.startsWith("capture:/") ? null : excerpt;
}

type ReadTables = { edges: string; nodes: string; aliases: string };

/** 가린 노트의 관계와, 그 노트에서만 나온 이름을 뺀다. 보이는 관계에도 선 이름은 남고 노트의 경로만 빠진다. */
function withoutClosed(all: ReadTables, from: ReadTables, shut: string): ReadTables {
  const edges = `(SELECT * FROM ${from.edges} ce WHERE ce.src_note IS NULL OR ce.src_note NOT IN (${shut}))`;
  const touched = `SELECT tn.id FROM ${all.nodes} tn WHERE tn.path IN (${shut})
      UNION SELECT te.s FROM ${all.edges} te WHERE te.src_note IN (${shut}) UNION SELECT te.o FROM ${all.edges} te WHERE te.src_note IN (${shut})`;
  const shown = (id: string): string => `(${id} NOT IN (${touched}) OR EXISTS (SELECT 1 FROM ${edges} ke WHERE ke.s = ${id} OR ke.o = ${id}))`;
  return {
    edges,
    nodes: `(SELECT cn.id, cn.name, cn.kind, CASE WHEN cn.path IN (${shut}) THEN NULL ELSE cn.path END AS path, cn.props
      FROM ${from.nodes} cn WHERE ${shown("cn.id")})`,
    aliases: `(SELECT * FROM ${from.aliases} ca WHERE ${shown("ca.node_id")})`,
  };
}

/**
 * 읽기가 보는 표 셋 — 범위가 없으면 정본 표 그대로, 있으면 걸러진 표다. 읽기 질의는 표 이름을 여기서만 받는다.
 * 노드는 보이는 관계가 있을 때만 선다. 별칭 · 속성은 어느 노트에서 왔는지 기록이 없어 범위 안에서는 싣지 않는다.
 */
function readTables(
  schema: string,
  scope: ReadScope | null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): { edges: string; nodes: string; aliases: string } {
  const all = { edges: `${schema}.canonical_edges`, nodes: `${schema}.canonical_nodes`, aliases: `${schema}.canonical_aliases` };
  const hidden = people === null ? "" : hiddenPeopleSql(schema, people);
  const named =
    people === null
      ? all
      : {
          edges: `(SELECT * FROM ${all.edges} WHERE s NOT IN (${hidden}) AND o NOT IN (${hidden}))`,
          nodes: `(SELECT * FROM ${all.nodes} WHERE id NOT IN (${hidden}))`,
          aliases: `(SELECT * FROM ${all.aliases} WHERE node_id NOT IN (${hidden}))`,
        };
  const { edges, nodes, aliases } = closed === null ? named : withoutClosed(all, named, closedNotesSql(schema, closed));
  if (scope === null) return { edges, nodes, aliases };
  return {
    edges: `(SELECT * FROM ${edges} se WHERE ${noteInScope(scope, "src_note")})`,
    nodes: `(SELECT vn.id, vn.name, vn.kind, CASE WHEN ${noteInScope(scope, "vn.path")} THEN vn.path ELSE NULL END AS path, CAST('{}' AS TEXT) AS props
      FROM ${nodes} vn WHERE EXISTS (SELECT 1 FROM ${edges} ve WHERE (ve.s = vn.id OR ve.o = vn.id) AND ${noteInScope(scope, "ve.src_note")}))`,
    aliases: `(SELECT node_id, alias FROM ${aliases} sa WHERE 1 = 0)`,
  };
}

/** 보이는 관계에 쓰인 동사 — 사용자가 더한 동사 이름은 노트에서 온 말이라 범위 안의 것만 내보낸다. */
export async function listVisibleVerbsPg(session: PgCanonicalSession, schema: string, scope: ReadScope | null, closed: ClosedNotes | null = null): Promise<ReadonlySet<string>> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const rows = await session.query(`SELECT DISTINCT e.v FROM ${readTables(schema, scope, null, closed).edges} e`);
  return new Set(rows.map((r) => String(r.v)));
}

/** 관계가 나온 노트의 경로 — 콘솔이 범위로 고를 자리를 센다. */
export async function listEdgeNotesPg(session: PgCanonicalSession, schema: string): Promise<string[]> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const rows = await session.query(`SELECT DISTINCT src_note FROM ${schema}.canonical_edges WHERE src_note IS NOT NULL`);
  return rows.map((r) => String(r.src_note));
}

// ---- 계약 문서 판정의 자리 (ISSUE-2086) — 무엇이 계약 문서인지는 contract-notes.ts, 언제 판정하는지는 허브가 정한다 ----

export interface ContractMark {
  note: string;
  /** 규칙의 판정. */
  hit: boolean;
  /** 지금 글의 지문(`contractTextMark`) — 글을 모르면 없다. */
  mark?: string;
  /** 관리자가 정한 자리 — 원자 목록의 JSON. 모르면 null 이고, 그 노트는 어느 자리를 열어도 가려진다. */
  place: string | null;
}

/** 아직 남아 있는 노트 — 관계나 경로, 메모로 서 있다. */
const standingNotesSql = (schema: string): string =>
  `SELECT src_note AS note FROM ${schema}.canonical_edges WHERE src_note <> ''
   UNION SELECT path FROM ${schema}.canonical_nodes WHERE path <> ''
   UNION SELECT note FROM ${schema}.canonical_memos`;

/** 다 보았다는 표 — `ContractMark` 의 note 가 될 수 없는 빈 이름이다. */
const CONTRACT_SWEPT = "";

interface ContractRow {
  hit: number;
  rules: string;
  place: string | null;
  seen: string | null;
  said: number | null;
}

async function contractRows(session: PgCanonicalSession, schema: string): Promise<Map<string, ContractRow>> {
  const rows = await session.query(`SELECT note, hit, rules, place, seen, said FROM ${schema}.hub_contract_notes`);
  return new Map(
    rows.map((r) => [
      String(r.note),
      { hit: Number(r.hit), rules: String(r.rules), place: (r.place ?? null) as string | null, seen: (r.seen ?? null) as string | null, said: r.said === null ? null : Number(r.said) },
    ]),
  );
}

/** 달라진 행만 쓰는 문장. */
function contractWrites(schema: string, had: ReadonlyMap<string, ContractRow>, wanted: ReadonlyMap<string, ContractRow>): PgStatement[] {
  const cells = (r: ContractRow): unknown[] => [r.hit, r.rules, r.place, r.seen, r.said];
  const changed = [...wanted].filter(([note, r]) => !had.has(note) || JSON.stringify(cells(had.get(note)!)) !== JSON.stringify(cells(r)));
  const statements: PgStatement[] = [];
  for (let i = 0; i < changed.length; i += 200) {
    const b = binder();
    const rows = changed
      .slice(i, i + 200)
      .map(([note, r]) => `(${b.p(note)}, ${String(r.hit)}, ${b.p(r.rules)}, ${b.p(r.place)}, ${b.p(r.seen)}, ${r.said === null ? "CAST(NULL AS INTEGER)" : String(r.said)})`);
    statements.push({
      sql: `INSERT INTO ${schema}.hub_contract_notes(note, hit, rules, place, seen, said) VALUES ${rows.join(", ")}
        ON CONFLICT (note) DO UPDATE SET hit = EXCLUDED.hit, rules = EXCLUDED.rules, place = EXCLUDED.place, seen = EXCLUDED.seen, said = EXCLUDED.said`,
      params: b.params,
    });
  }
  return statements;
}

/**
 * 규칙의 판정을 적는다. 모델이 읽은 답은 글이 그대로일 때만 함께 쓴다 — 글이 바뀌었으면, 맞다던 것은 다시 읽을 때까지 두고 아니라던 것은 버린다.
 * `swept` 는 `marks` 가 가져온 글의 사본 전부라는 뜻이다: 그렇게 적고, 사라진 노트의 판정을 지운다.
 */
export async function saveContractMarksPg(session: PgCanonicalSession, schema: string, marks: readonly ContractMark[], swept: boolean): Promise<void> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const had = await contractRows(session, schema);
  const wanted = new Map<string, ContractRow>();
  for (const m of marks) {
    const old = had.get(m.note);
    const keep = old !== undefined && old.said !== null && (m.mark === undefined || m.mark === old.seen || old.said === 1);
    const said = keep ? old.said : null;
    wanted.set(m.note, {
      hit: contractVerdict(m.hit, said === null ? null : said === 1) ? 1 : 0,
      rules: CONTRACT_RULES,
      place: m.place,
      seen: keep ? old.seen : null,
      said,
    });
  }
  if (swept) wanted.set(CONTRACT_SWEPT, { hit: 0, rules: CONTRACT_RULES, place: null, seen: null, said: null });
  const statements = contractWrites(schema, had, wanted);
  if (swept && [...had.keys()].some((note) => !wanted.has(note))) {
    const b = binder();
    const kept = [...wanted.keys()].map((n) => b.p(n));
    // 이번에 본 것이 자리표 상한을 넘으면 다음에 지운다.
    if (kept.length < 30_000) {
      statements.push({ sql: `DELETE FROM ${schema}.hub_contract_notes WHERE note NOT IN (${kept.join(", ")}) AND note NOT IN (${standingNotesSql(schema)})`, params: b.params });
    }
  }
  if (statements.length > 0) await session.transact(statements);
}

/** 모델이 이미 읽은 글의 지문. */
export async function contractSeenPg(session: PgCanonicalSession, schema: string): Promise<ReadonlyMap<string, string>> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  return new Map([...(await contractRows(session, schema))].flatMap(([note, r]) => (r.seen === null ? [] : [[note, r.seen] as const])));
}

/** 모델이 읽은 답을 적는다. `rule` 은 같은 글을 규칙으로 본 것이다. */
export async function saveContractReadsPg(session: PgCanonicalSession, schema: string, reads: readonly { note: string; mark: string; said: boolean; rule: boolean }[]): Promise<void> {
  if (reads.length === 0) return;
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const had = await contractRows(session, schema);
  const wanted = new Map<string, ContractRow>();
  for (const r of reads) {
    wanted.set(r.note, {
      hit: contractVerdict(r.rule, r.said) ? 1 : 0,
      rules: CONTRACT_RULES,
      place: had.get(r.note)?.place ?? null,
      seen: r.mark,
      said: r.said ? 1 : 0,
    });
  }
  const statements = contractWrites(schema, had, wanted);
  if (statements.length > 0) await session.transact(statements);
}

export interface UnjudgedNote {
  note: string;
  excerpts: string;
  /** 옛 판이 맞다고 보았는가, 그때의 자리. */
  wasHit: boolean;
  place: string | null;
}

/** 아직 판정하지 않은 노트와 그 근거 줄. `swept` 가 거짓이면 가져온 글의 사본도 아직 다 보지 않았다. */
export async function unjudgedNotesPg(session: PgCanonicalSession, schema: string): Promise<{ swept: boolean; notes: UnjudgedNote[] }> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const judged = `SELECT cm.note FROM ${schema}.hub_contract_notes cm WHERE cm.rules = $1`;
  const [rows, lines, sweep] = await Promise.all([
    session.query(
      `SELECT x.note, old.hit AS old_hit, old.place AS old_place
       FROM (${standingNotesSql(schema)}) x LEFT JOIN ${schema}.hub_contract_notes old ON old.note = x.note
       WHERE x.note NOT IN (${judged})`,
      [CONTRACT_RULES],
    ),
    session.query(`SELECT DISTINCT e.src_note, e.excerpt FROM ${schema}.canonical_edges e WHERE e.excerpt <> '' AND e.src_note NOT IN (${judged})`, [CONTRACT_RULES]),
    session.query(`${judged} AND cm.note = $2`, [CONTRACT_RULES, CONTRACT_SWEPT]),
  ]);
  const excerpts = new Map<string, string[]>();
  for (const l of lines) excerpts.set(String(l.src_note), [...(excerpts.get(String(l.src_note)) ?? []), String(l.excerpt)]);
  return {
    swept: sweep.length > 0,
    notes: rows.map((r) => ({
      note: String(r.note),
      excerpts: (excerpts.get(String(r.note)) ?? []).join("\n"),
      wasHit: Number(r.old_hit ?? 0) === 1,
      place: (r.old_place ?? null) as string | null,
    })),
  };
}

/** 표시된 노트들이 온 자리 — 없으면 가릴 것이 없다. */
export async function contractPlacesPg(session: PgCanonicalSession, schema: string): Promise<(string | null)[]> {
  assertCanonicalSchema(schema);
  const rows = await session.query(`SELECT DISTINCT place FROM ${schema}.hub_contract_notes WHERE hit = 1`);
  return rows.map((r) => (r.place === null ? null : String(r.place)));
}

/** 표시된 vault 노트에서 나온 관계의 id — 플러그인이 노트 이름을 바꿔 올리면 새 경로에도 표시를 잇는다. */
export async function contractEdgesPg(session: PgCanonicalSession, schema: string): Promise<Map<string, string>> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const rows = await session.query(
    `SELECT e.id, e.src_note FROM ${schema}.canonical_edges e JOIN ${schema}.hub_contract_notes cm ON cm.note = e.src_note WHERE cm.hit = 1`,
  );
  return new Map(rows.map((r) => [String(r.id), String(r.src_note)]));
}

/** 표시된 노트와 그 자리 — 그래프나 메모에 아직 있는 것만이다. */
export async function contractNotesPg(session: PgCanonicalSession, schema: string): Promise<{ note: string; place: string | null }[]> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const rows = await session.query(`SELECT note, place FROM ${schema}.hub_contract_notes WHERE hit = 1 AND note IN (${standingNotesSql(schema)}) ORDER BY note`);
  return rows.map((r) => ({ note: String(r.note), place: r.place === null ? null : String(r.place) }));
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
  scope: ReadScope | null = null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<NodeHit[]> {
  assertCanonicalSchema(schema);
  const q = query.trim();
  // NUL 은 PostgreSQL 의 글자가 아니다 — 그런 이름은 있을 수 없으므로 묻지 않고 빈 결과다 (ISSUE-1871).
  if (q.length === 0 || q.includes("\0")) return [];
  await ensureCanonicalSchema(session, schema);
  const t = readTables(schema, scope, people, closed);
  const like = `%${escapeLike(q)}%`;
  const b = binder();
  const rows = await session.query(
    `SELECT n.id, n.name, n.kind, n.props,
            CAST((SELECT COUNT(*) FROM ${t.edges} e WHERE e.s = n.id OR e.o = n.id) AS INTEGER) AS degree
     FROM ${t.nodes} n
     WHERE lower(n.name COLLATE "C") LIKE lower(${b.p(like)} COLLATE "C") ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM ${t.aliases} a
                   WHERE a.node_id = n.id AND lower(a.alias COLLATE "C") LIKE lower(${b.p(like)} COLLATE "C") ESCAPE '\\')
     ORDER BY (n.name = ${b.p(q)}) DESC, degree DESC, n.name COLLATE "C"
     LIMIT ${b.p(Math.max(1, Math.min(limit, 100)))}`,
    b.params,
  );
  if (rows.length === 0) return [];
  // 별칭은 한 번에 묻는다 — 질의마다 연결을 새로 여는 자리가 있어 개념마다 물으면 왕복이 쌓인다 (ISSUE-1871).
  const ab = binder();
  const aliasesOf = new Map<string, string[]>();
  for (const a of await session.query(
    `SELECT a.node_id, a.alias FROM ${t.aliases} a WHERE a.node_id IN (${rows.map((r) => ab.p(r.id)).join(", ")})
     ORDER BY a.node_id, a.alias COLLATE "C"`,
    ab.params,
  ))
    aliasesOf.set(a.node_id as string, [...(aliasesOf.get(a.node_id as string) ?? []), a.alias as string]);
  return rows.map((r) => ({
    name: r.name as string,
    kind: r.kind as string,
    degree: Number(r.degree),
    props: parseNodeProps(r.props as string | null),
    aliases: aliasesOf.get(r.id as string) ?? [],
  }));
}

/**
 * 이름마다의 출처 노트 — `sourceNotesOf`(graph-query.ts)와 같은 판정을 이름 여럿에 한 번에 낸다 (ISSUE-1871):
 * 이름 또는 별칭이 같은 노드에 닿은 관계의 출처를 바이트 순으로 앞의 몇 개. 출처가 없는 이름은 실리지 않는다.
 * 표를 세우지 않는다 — `searchNodesPg` 가 같은 요청에서 먼저 세운 뒤에 부른다.
 */
export async function sourceNotesPg(session: PgCanonicalSession, schema: string, names: readonly string[], limit = 3): Promise<Map<string, string[]>> {
  assertCanonicalSchema(schema);
  const out = new Map<string, string[]>();
  const uniq = [...new Set(names)];
  if (uniq.length === 0) return out;
  const t = readTables(schema, null);
  const b = binder();
  const asked = uniq.map((n) => `SELECT CAST(${b.p(n)} AS TEXT) AS name`).join(" UNION ALL ");
  const rows = await session.query(
    `WITH asked AS (${asked}),
       ids AS (
         SELECT q.name, n.id FROM asked q JOIN ${t.nodes} n ON n.name = q.name
         UNION SELECT q.name, a.node_id FROM asked q JOIN ${t.aliases} a ON a.alias = q.name),
       notes AS (
         SELECT i.name, e.src_note AS note FROM ids i JOIN ${t.edges} e ON e.s = i.id WHERE e.src_note IS NOT NULL
         UNION SELECT i.name, e.src_note FROM ids i JOIN ${t.edges} e ON e.o = i.id WHERE e.src_note IS NOT NULL),
       ranked AS (SELECT name, note, ROW_NUMBER() OVER (PARTITION BY name ORDER BY note COLLATE "C") AS rk FROM notes)
     SELECT name, note FROM ranked WHERE rk <= ${b.p(Math.max(1, Math.min(limit, 10)))} ORDER BY name, rk`,
    b.params,
  );
  for (const r of rows) out.set(r.name as string, [...(out.get(r.name as string) ?? []), r.note as string]);
  return out;
}

/**
 * 부분 덤프를 조립한다 — `own` 은 응답 엣지를 고르는 조건(별칭 `e`), `pair` 는 그 양끝 쌍 사이의
 * 엣지를 더 데려오는 조건(없으면 null — 이웃은 응답 엣지가 이미 그 쌍 전부다), `seed` 는 순환 닫힘의
 * 씨앗 노드 id 를 내는 부질의다. 조건들은 자리표를 스스로 발급한다(부를 때마다 새 `$n`).
 */
async function partialDump(
  session: PgCanonicalSession,
  h: Head,
  t: ReturnType<typeof readTables>,
  focusId: string | null,
  parts: {
    own: (b: ReturnType<typeof binder>) => string;
    pair: ((b: ReturnType<typeof binder>) => string) | null;
    seed: (b: ReturnType<typeof binder>) => string;
  } | null,
): Promise<CanonicalDump> {
  const E = t.edges;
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
        `SELECT ${NODE_COLS} FROM ${t.nodes} n WHERE id IN (${list})`,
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
          `SELECT node_id, alias FROM ${t.aliases} a WHERE node_id = $1 ORDER BY node_id, alias`,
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

/** 이름, 없으면 별칭으로 찾은 노드의 id. */
async function nodeIdOf(session: PgCanonicalSession, t: ReturnType<typeof readTables>, q: string): Promise<string | null> {
  const row =
    ((await session.query(`SELECT id FROM ${t.nodes} n WHERE name = $1`, [q]))[0]) ??
    // 같은 별칭이 두 노드에 서 있으면 작업본은 별칭 표의 기본 키 순(node_id)으로 첫 행을 집는다.
    ((
      await session.query(
        `SELECT a.node_id AS id FROM ${t.aliases} a JOIN ${t.nodes} n ON n.id = a.node_id
         WHERE a.alias = $1 ORDER BY a.node_id COLLATE "C" LIMIT 1`,
        [q],
      )
    )[0]);
  return row === undefined ? null : (row.id as string);
}

/**
 * `neighbors` 의 부분 덤프 — 그 노드(이름, 없으면 별칭) · 닿은 엣지 · 양끝 노드 · 그 노드의 별칭 + 순환 닫힘.
 * 그런 노드가 없으면 그래프 행이 빈 덤프다(`neighborsOf` 가 「없다」로 답한다).
 */
export async function loadNeighborhoodDump(
  session: PgCanonicalSession,
  schema: string,
  name: string,
  scope: ReadScope | null = null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const t = readTables(schema, scope, people, closed);
  const h = await head(session, schema);
  const id = await nodeIdOf(session, t, name.trim());
  if (id === null) return partialDump(session, h, t, null, null);
  return partialDump(session, h, t, id, {
    own: (b) => `e.s = ${b.p(id)} OR e.o = ${b.p(id)}`,
    pair: null,
    seed: (b) => `SELECT ${b.p(id)}`,
  });
}

/** 개념의 이름과 별칭만 — 동료가 공유한 이름을 내 것과 맞춰 보는 재료다 (ISSUE-1868). 순서는 작업본의 바이트 순이다. */
export interface CanonicalNames {
  nodes: { id: string; name: string; kind: string }[];
  aliases: CanonicalDump["aliases"];
}

export async function loadNamesPg(session: PgCanonicalSession, schema: string): Promise<CanonicalNames> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const [nodes, aliases] = await Promise.all([
    session.query(`SELECT id, name, kind FROM ${schema}.canonical_nodes ORDER BY name COLLATE "C"`),
    session.query(`SELECT node_id, alias FROM ${schema}.canonical_aliases ORDER BY alias COLLATE "C", node_id COLLATE "C"`),
  ]);
  return { nodes: nodes as CanonicalNames["nodes"], aliases: aliases as CanonicalDump["aliases"] };
}

/**
 * 지도에서 누른 개념의 부분 덤프 (ISSUE-1868) — 그 개념의 이웃 목록(`neighborsOf`)과 펼치기(`expansionOf`)가 전량
 * 적재와 같은 답을 내는 만큼만 읽는다: 그 개념 · 이웃 · 그들에 닿은 관계 전부(이웃의 연결 수와 소스의 재료) · 공유 표시.
 * 이웃 너머의 관계에는 발췌를 싣지 않는다. `peers` 가 없으면 이웃 너머의 노드도 싣지 않는다 — 두 함수가 읽지 않는 자리다.
 *
 * `peers` 는 동료의 것을 얹을 때만 준다: 이름 전부(얹기가 이름으로 맞춘다)와, 동료의 관계로 이어진 내 개념의 id.
 */
export async function loadFocusDump(
  session: PgCanonicalSession,
  schema: string,
  name: string,
  peers: { names: CanonicalNames; around: readonly string[] } | null = null,
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const t = readTables(schema, null);
  const h = await head(session, schema);
  const focus = await nodeIdOf(session, t, name.trim());
  const own = focus === null ? [] : await session.query(`SELECT e.s, e.o FROM ${t.edges} e WHERE e.s = $1 OR e.o = $2`, [focus, focus]);
  const near = new Set([...(focus === null ? [] : [focus]), ...(peers?.around ?? [])]);
  for (const e of own) near.add(e.s as string).add(e.o as string);
  const ids = [...near];
  const read: CanonicalDump["edges"] = [];
  const nodes: CanonicalDump["nodes"] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    const b = binder();
    const list = (): string => chunk.map((id) => b.p(id)).join(", ");
    const rows = (await session.query(
      `SELECT e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost, e.origin,
              CASE WHEN e.s = ${b.p(focus)} OR e.o = ${b.p(focus)} THEN e.excerpt END AS excerpt
       FROM ${t.edges} e WHERE e.s IN (${list()}) OR e.o IN (${list()})`,
      b.params,
    )) as CanonicalDump["edges"];
    for (const e of rows) read.push(e);
    if (peers === null) {
      const n = binder();
      nodes.push(
        ...((await session.query(
          `SELECT ${NODE_COLS} FROM ${t.nodes} n WHERE id IN (${chunk.map((id) => n.p(id)).join(", ")})`,
          n.params,
        )) as CanonicalDump["nodes"]),
      );
    }
  }
  if (peers !== null) {
    const full = focus === null ? [] : ((await session.query(`SELECT ${NODE_COLS} FROM ${t.nodes} n WHERE id = $1`, [focus])) as CanonicalDump["nodes"]);
    nodes.push(...full, ...peers.names.nodes.filter((n) => n.id !== focus).map((n) => ({ ...n, path: null, props: "{}" })));
  }
  // 묶음 사이에 동기화가 끼면 같은 관계가 새 id 로 다시 설 수 있다 — 한 작업본에 둘 다 설 수 없으므로 나중에 읽은 것을 쓴다.
  const edges = new Map(
    [...new Map(read.map((e) => [e.id, e])).values()].map((e) => [e.src_note === null ? e.id : JSON.stringify([e.s, e.v, e.o, e.src_note]), e]),
  );
  const byId = (x: { id: string }, y: { id: string }): number => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  const aliases =
    peers !== null
      ? peers.names.aliases
      : focus === null
        ? []
        : ((await session.query(`SELECT node_id, alias FROM ${t.aliases} a WHERE node_id = $1 ORDER BY node_id, alias`, [focus])) as CanonicalDump["aliases"]);
  return {
    schema: CANONICAL_DUMP_SCHEMA,
    rev: h.rev,
    registryYml: h.registryYml,
    nodes: nodes.sort(byId),
    aliases,
    edges: [...edges.values()].sort(byId),
    distinctions: [],
    projections: [],
    meta: h.meta,
    shares: (await session.query(`SELECT kind, ref, shared_at FROM ${schema}.canonical_shares ORDER BY kind, ref`)) as CanonicalDump["shares"],
  };
}

/**
 * `note_subgraph` 의 부분 덤프 — 그 노트의 노드(경로, 없으면 이름) · 그 노트 출처의 엣지 · 양끝 노드 ·
 * 그 노드의 별칭 + 같은 쌍의 다른 노트 엣지(역방향 · 상반 판정) + 순환 닫힘.
 */
export async function loadNoteSubgraphDump(
  session: PgCanonicalSession,
  schema: string,
  notePath: string,
  scope: ReadScope | null = null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<CanonicalDump> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const t = readTables(schema, scope, people, closed);
  const E = t.edges;
  const h = await head(session, schema);
  if ((scope !== null && !noteVisible(scope, notePath)) || (await noteClosed(session, schema, closed, notePath))) return partialDump(session, h, t, null, null);
  const node =
    ((await session.query(`SELECT id FROM ${t.nodes} n WHERE path = $1`, [notePath]))[0]) ??
    ((await session.query(`SELECT id FROM ${t.nodes} n WHERE name = $1`, [noteName(notePath)]))[0]);
  return partialDump(session, h, t, node === undefined ? null : (node.id as string), {
    own: (b) => `e.src_note = ${b.p(notePath)}`,
    pair: (b) =>
      `EXISTS (SELECT 1 FROM ${E} n WHERE n.src_note = ${b.p(notePath)}
               AND ((e.s = n.s AND e.o = n.o) OR (e.s = n.o AND e.o = n.s)))`,
    seed: (b) =>
      `SELECT n.s FROM ${E} n WHERE n.src_note = ${b.p(notePath)}
       UNION SELECT n.o FROM ${E} n WHERE n.src_note = ${b.p(notePath)}`,
  });
}

// ---- 이어지는 길 (ISSUE-1504) — 걷는 데 쓰는 칸만 읽고, 뽑힌 경로의 관계만 발췌까지 다시 읽는다 ----

/**
 * 두 이름 사이의 경로 — 판정은 graph-path.ts 한 벌이고 여기는 읽기만 한다. 건너오는 것: 관계마다 가벼운 칸 일곱,
 * 링크 허브 후보의 종류, 최단 경로 위 노드의 이름, 뽑힌 관계의 발췌. 범위(`scope`)가 있으면 보이는 표만 걷는다 —
 * 범위 밖 관계는 없는 것이라 경로가 그것으로만 이어지면 「이어지지 않는다」가 답이다.
 */
export async function pathsBetweenPg(
  session: PgCanonicalSession,
  schema: string,
  a: string,
  b: string,
  opts: PathOptions = {},
  scope: ReadScope | null = null,
  people: HiddenPeople | null = null,
  closed: ClosedNotes | null = null,
): Promise<PathsBetween> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const t = readTables(schema, scope, people, closed);
  const maxHops = clampHops(opts.maxHops);
  const find = async (name: string): Promise<{ id: string; name: string } | null> => {
    const q = name.trim();
    const row =
      ((await session.query(`SELECT id, name FROM ${t.nodes} n WHERE name = $1`, [q]))[0]) ??
      ((
        await session.query(
          `SELECT n.id, n.name FROM ${t.aliases} a JOIN ${t.nodes} n ON n.id = a.node_id
           WHERE a.alias = $1 ORDER BY a.node_id COLLATE "C" LIMIT 1`,
          [q],
        )
      )[0]);
    return row === undefined ? null : { id: row.id as string, name: row.name as string };
  };
  const from = await find(a);
  const to = await find(b);
  const none = (reason: PathReason): PathsBetween => ({ from: from?.name ?? null, to: to?.name ?? null, maxHops, paths: [], reason });
  if (from === null) return none("from_not_found");
  if (to === null) return none("to_not_found");
  if (from.id === to.id) return none("same_node");
  const familyOf = pathFamilyOf(parseRegistry((await head(session, schema)).registryYml));
  const light = (await session.query(`SELECT e.id, e.s, e.o, e.v, e.by, e.fallback, e.src_note FROM ${t.edges} e`)).map(
    (r): PathLightEdge => ({
      id: r.id as string,
      s: r.s as string,
      o: r.o as string,
      v: r.v as string,
      by: r.by as "auto" | "user",
      fallback: Number(r.fallback) === 1,
      srcNote: (r.src_note as string | null) ?? null,
    }),
  );
  const index = pathIndex(light, familyOf, opts);
  const byId = async (cols: string, table: string, ids: readonly string[]): Promise<Row[]> => {
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const bind = binder();
      const list = ids.slice(i, i + ID_CHUNK).map((id) => bind.p(id)).join(", ");
      rows.push(...((await session.query(`SELECT ${cols} FROM ${table} x WHERE x.id IN (${list})`, bind.params)) as Row[]));
    }
    return rows;
  };
  const kinds = new Map((await byId("x.id, x.kind", t.nodes, index.hubCandidates)).map((r) => [r.id as string, r.kind as string]));
  const dag = pathDag(index, linkHubsAmong(index.hubCandidates, (id) => kinds.get(id)), from.id, to.id, maxHops);
  if (dag === null) return none("not_connected");
  const names = new Map((await byId("x.id, x.name", t.nodes, [...dag.left.keys()])).map((r) => [r.id as string, r.name as string]));
  const nameOf = (id: string): string => names.get(id) ?? id;
  const picked = pickPaths(index, dag, from.id, to.id, nameOf);
  const full = new Map(
    (await byId("x.id, x.confidence, x.excerpt, x.src_lost", t.edges, [...new Set(picked.flatMap((p) => p.edges.map((e) => e.id)))])).map((r) => [
      r.id as string,
      { confidence: Number(r.confidence), excerpt: (r.excerpt as string | null) ?? null, srcLost: Number(r.src_lost) === 1 },
    ]),
  );
  return { from: from.name, to: to.name, maxHops, paths: shapePaths(index, picked, nameOf, (id) => full.get(id), familyOf), reason: null };
}

// ---- 소스 가져오기의 표 (ISSUE-1272 AC3) — 선택 · 미리보기 재료 · 만든 노드 ----

/** 한 시트의 마지막 읽기 — 가져오기가 쓴다. */
export interface TableSourceSheetRow {
  name: string;
  /** 읽는 덩이의 앞 줄 — 콘솔 미리보기의 재료다. */
  sample: string[][];
  /** 마지막으로 읽은 선택 · 그것이 사람이 고른 것이었는가. */
  choice: { orientation: "rows" | "columns" | "matrix"; header: boolean; entityColumn: number };
  chosen: boolean;
  /** 데이터 행 수 · 세운 노드 수(마지막 읽기). */
  rowsTotal: number;
  nodes: number;
}

export interface TableSourceRow {
  source: string;
  fileId: string;
  title: string;
  sheets: TableSourceSheetRow[];
  /** 이 파일이 새로 세운 노드 이름. */
  created: string[];
  /** 사람이 고른 선택 — 시트 이름 → 선택. 꼴 검사는 읽는 쪽(`parseTableChoice`)이 한다. */
  choices: Record<string, unknown>;
  chosenAt: string | null;
  landedFrom: string | null;
  at: string;
}

/** 표 한 파일의 가져오기 기록 — `landedFrom` 은 그 읽기가 본 `chosen_at`(다시 읽을 표 판정을 닫는다). */
export interface TableSourceLanding {
  fileId: string;
  title: string;
  sheets: TableSourceSheetRow[];
  created: string[];
}

const jsonOr = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string") return fallback;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed === null || typeof parsed !== "object" ? fallback : (parsed as T);
  } catch {
    return fallback; // 손편집으로 깨진 칸 — 행은 서되 그 칸은 비어 보인다
  }
};

export async function listTableSourcesPg(
  session: PgCanonicalSession,
  schema: string,
  source: string,
): Promise<TableSourceRow[]> {
  assertCanonicalSchema(schema);
  await session.transact(ddl(schema)); // 멱등 — 첫 가져오기보다 콘솔 열람이 먼저 올 수 있다
  const rows = await session.query(
    `SELECT file_id, title, sheets, created, choices, chosen_at, landed_from, at FROM ${schema}.hub_table_choices
      WHERE source = $1 ORDER BY title, file_id`,
    [source],
  );
  return rows.map((row) => {
    const sheets = jsonOr<TableSourceSheetRow[]>(row.sheets, []);
    const created = jsonOr<string[]>(row.created, []);
    return {
      source,
      fileId: String(row.file_id),
      title: String(row.title),
      sheets: Array.isArray(sheets) ? sheets : [],
      created: Array.isArray(created) ? created.filter((n) => typeof n === "string") : [],
      choices: jsonOr<Record<string, unknown>>(row.choices, {}),
      chosenAt: typeof row.chosen_at === "string" ? row.chosen_at : null,
      landedFrom: typeof row.landed_from === "string" ? row.landed_from : null,
      at: String(row.at),
    };
  });
}

/**
 * 가져오기 끝의 기록 — 읽은 표마다 upsert(`choices` · `chosen_at` 은 건드리지 않는다).
 *   - `seen` — 이번 읽기가 본 `chosen_at`(파일 id → 값). 그 값이 아직 그대로인 행만 다시 읽을 표에서 내린다: 가져오기
 *     도중 사람이 또 고르면 다음 가져오기가 다시 읽는다.
 *   - `present` — 이번 목록에 있는 표 전부. 있으면 목록에서 사라진 파일의 행을 지운다(없으면 — 커서 지름길 — 그대로).
 */
export async function recordTableLandingsPg(
  session: PgCanonicalSession,
  schema: string,
  source: string,
  landings: readonly TableSourceLanding[],
  seen: Readonly<Record<string, string>>,
  present: readonly string[] | null,
  now: string,
): Promise<void> {
  assertCanonicalSchema(schema);
  const statements: PgStatement[] = [...ddl(schema)];
  for (const l of landings) {
    statements.push({
      sql: `INSERT INTO ${schema}.hub_table_choices(source, file_id, title, sheets, created, at) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (source, file_id) DO UPDATE SET title = excluded.title, sheets = excluded.sheets,
          created = excluded.created, at = excluded.at`,
      params: [source, l.fileId, l.title, JSON.stringify(l.sheets), JSON.stringify(l.created), now],
    });
  }
  for (const [fileId, chosenAt] of Object.entries(seen)) {
    statements.push({
      sql: `UPDATE ${schema}.hub_table_choices SET landed_from = $1 WHERE source = $2 AND file_id = $3 AND chosen_at = $4`,
      params: [chosenAt, source, fileId, chosenAt],
    });
  }
  if (present !== null) {
    // 배열 매개변수 없이 — 다른 문들과 같은 꼴(행마다 한 문)이다. 표 파일 수는 폴더 하나의 표 수라 작다.
    const keep = new Set(present);
    for (const r of await listTableSourcesPg(session, schema, source)) {
      if (keep.has(r.fileId) || landings.some((l) => l.fileId === r.fileId)) continue;
      statements.push({ sql: `DELETE FROM ${schema}.hub_table_choices WHERE source = $1 AND file_id = $2`, params: [source, r.fileId] });
    }
  }
  await session.transact(statements);
}

/**
 * 사람의 선택 — 한 시트의 선택을 적거나(`choice`) 기본값으로 되돌린다(`null`). 다음 가져오기가 그 파일을 다시 읽는다.
 * 가져온 적 없는 파일 · 마지막 읽기에 없던 시트는 false(콘솔은 목록에 있는 것만 고친다).
 */
export async function saveTableChoicePg(
  session: PgCanonicalSession,
  schema: string,
  source: string,
  fileId: string,
  sheet: string,
  choice: { orientation: "rows" | "columns" | "matrix"; header: boolean; entityColumn: number } | null,
  now: string,
): Promise<boolean> {
  const row = (await listTableSourcesPg(session, schema, source)).find((r) => r.fileId === fileId);
  if (row === undefined || !row.sheets.some((s) => s.name === sheet)) return false;
  const choices = { ...row.choices };
  if (choice === null) delete choices[sheet];
  else choices[sheet] = choice;
  await session.transact([
    {
      sql: `UPDATE ${schema}.hub_table_choices SET choices = $1, chosen_at = $2 WHERE source = $3 AND file_id = $4`,
      params: [JSON.stringify(choices), now, source, fileId],
    },
  ]);
  return true;
}

// ---- 공유분만 읽기 (ISSUE-1840) — 여러 멤버 스키마의 공유된 줄을 한 질의로 ----

/** 한 질의에 묶는 스키마 수. */
const SHARED_SCHEMA_CHUNK = 50;

/**
 * 스키마마다 공유 표시와 그것이 닿는 줄만 읽는다 — 순서는 `schemas` 그대로다. 질의 수는 스키마 수와 무관하다(묶음마다
 * 여섯 이하). 읽기뿐이다: DDL 도 쓰기도 없고, 아직 스키마가 없는 멤버는 빈 줄이다. 공유 판정은 `projectShared` 가 한다.
 */
export async function loadSharedRowsPg(session: PgCanonicalSession, schemas: readonly string[]): Promise<SharedRows[]> {
  const bad = schemas.find((s) => !CANONICAL_SCHEMA_SHAPE.test(s)); // 이름이 SQL 에 그대로 든다
  if (bad !== undefined) throw new PgStoreError(422, [`스키마 이름의 꼴이 아니다: ${JSON.stringify(bad)}`]);
  const out: SharedRows[] = [];
  for (let at = 0; at < schemas.length; at += SHARED_SCHEMA_CHUNK) {
    out.push(...(await sharedRowsChunk(session, schemas.slice(at, at + SHARED_SCHEMA_CHUNK))));
  }
  return out;
}

async function sharedRowsChunk(session: PgCanonicalSession, schemas: readonly string[]): Promise<SharedRows[]> {
  const found = new Set(
    (
      await session.query(
        `SELECT table_schema AS sch FROM information_schema.tables
         WHERE table_name = 'canonical_shares' AND table_schema IN (${schemas.map((_, i) => `$${String(i + 1)}`).join(", ")})`,
        [...schemas],
      )
    ).map((r) => String(r.sch)),
  );
  type Listed = Omit<SharedRows, "pathNames" | "titles">;
  type Filling = { -readonly [K in keyof Listed]: Listed[K][number][] } & {
    pathNames: { folders: string[]; linked: string[] };
    titles?: ReadonlyMap<string, string>;
  };
  const rows = schemas.map((): Filling => ({ shares: [], edges: [], nodes: [], aliases: [], pathNames: { folders: [], linked: [] } }));
  // 아직 아무것도 들이지 않은 멤버는 스키마가 없다 — 읽기가 남의 스키마를 세우지 않는다.
  const live = schemas.flatMap((schema, i) => (found.has(schema) ? [{ i, s: schema }] : []));
  const each = (sql: (s: string) => string): string =>
    live.map(({ i, s }) => `SELECT ${String(i)} AS m, x.* FROM (${sql(s)}) x`).join(" UNION ALL ");
  const sharedEdges = (s: string): string => `
    (e.src_note IS NOT NULL AND e.src_lost = 0 AND e.src_note IN (SELECT ref FROM ${s}.canonical_shares WHERE kind = 'note'))
    OR (e.src_note IS NULL AND e.s IN (SELECT ref FROM ${s}.canonical_shares WHERE kind = 'node')
        AND e.o IN (SELECT ref FROM ${s}.canonical_shares WHERE kind = 'node'))`;
  const sharedNodes = (s: string): string => `
    n.id IN (SELECT ref FROM ${s}.canonical_shares WHERE kind = 'node')
    OR n.path IN (SELECT ref FROM ${s}.canonical_shares WHERE kind = 'note')
    OR n.id IN (SELECT e.s FROM ${s}.canonical_edges e WHERE ${sharedEdges(s)}
                UNION SELECT e.o FROM ${s}.canonical_edges e WHERE ${sharedEdges(s)})`;
  if (live.length > 0) {
    for (const r of await session.query(each((s) => `SELECT kind, ref FROM ${s}.canonical_shares`))) {
      rows[Number(r.m)]?.shares.push({ kind: String(r.kind), ref: String(r.ref) });
    }
  }
  if (rows.some((r) => r.shares.length > 0)) {
    const evidence = (kind: "folders" | "linked"): string =>
      each((s) => pathEvidenceSql(`${s}.canonical_nodes`, `${s}.canonical_edges`)[kind]);
    const [edges, nodes, aliases, folders, linked, marks] = await Promise.all([
      session.query(
        each(
          (s) =>
            `SELECT e.id, e.s, e.v, e.o, e.confidence, e.fallback, e.by, e.src_note, e.src_lost FROM ${s}.canonical_edges e WHERE ${sharedEdges(s)}`,
        ),
      ),
      session.query(each((s) => `SELECT n.id, n.name, n.kind, n.path, n.props FROM ${s}.canonical_nodes n WHERE ${sharedNodes(s)}`)),
      session.query(
        each(
          (s) =>
            `SELECT a.node_id, a.alias FROM ${s}.canonical_aliases a WHERE a.node_id IN (SELECT n.id FROM ${s}.canonical_nodes n WHERE ${sharedNodes(s)})`,
        ),
      ),
      session.query(evidence("folders")),
      session.query(evidence("linked")),
      session.query(each((s) => `SELECT key, value FROM ${s}.canonical_meta WHERE key LIKE 'share:%'`)),
    ]);
    rows.forEach((row, i) => {
      row.titles = shareTitlesOf(marks.filter((r) => Number(r.m) === i).map((r) => ({ key: String(r.key), value: String(r.value) })));
    });
    for (const r of folders) rows[Number(r.m)]?.pathNames.folders.push(String(r.folder));
    for (const r of linked) rows[Number(r.m)]?.pathNames.linked.push(String(r.id));
    for (const r of edges) {
      rows[Number(r.m)]?.edges.push({
        id: String(r.id),
        s: String(r.s),
        v: String(r.v),
        o: String(r.o),
        confidence: Number(r.confidence),
        fallback: Number(r.fallback),
        by: String(r.by),
        src_note: (r.src_note as string | null) ?? null,
        src_lost: Number(r.src_lost),
      });
    }
    for (const r of nodes) {
      rows[Number(r.m)]?.nodes.push({
        id: String(r.id),
        name: String(r.name),
        kind: String(r.kind),
        path: (r.path as string | null) ?? null,
        props: String(r.props),
      });
    }
    for (const r of aliases) rows[Number(r.m)]?.aliases.push({ node_id: String(r.node_id), alias: String(r.alias) });
  }
  // 전량 적재와 같은 순서 — 투영의 순서가 읽은 길에 따라 갈리지 않는다.
  const by = <T>(key: (x: T) => string) => (a: T, b: T): number => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  for (const r of rows) {
    r.edges.sort(by((e) => e.id));
    r.nodes.sort(by((n) => n.id));
    r.aliases.sort(by((a) => `${a.node_id}\u0000${a.alias}`));
  }
  return rows;
}

// ---- 같은 이슈로 이어진 지식 (ISSUE-2090) — 동료의 스키마 여럿을 읽는다. 거르는 것은 issue-links.ts 다 ----

const NOTES_PER_QUERY = 500;
/** 한 질의에 건너오는 줄의 합 — 동료 수로 나눈다. 넘으면 사용자가 확정한 관계가 먼저 온다. */
const ISSUE_ROWS_PER_QUERY = 10_000;

/**
 * 동료의 스키마마다 이 노트들에서 나온 관계를 읽는다. 이름과 근거 문장은 판정의 재료이고 `projectIssueLinks` 를 지난 것만 나간다.
 * DDL 도 쓰기도 없다. 아직 스키마가 없는 동료는 건너뛴다.
 */
export async function loadPeerIssueRowsPg(session: PgCanonicalSession, schemas: readonly string[], notes: readonly string[]): Promise<PeerIssueRow[]> {
  for (const s of schemas) assertCanonicalSchema(s);
  if (schemas.length === 0 || notes.length === 0) return [];
  const found = new Set(
    (
      await session.query(
        `SELECT table_schema AS sch FROM information_schema.tables
         WHERE table_name = 'canonical_edges' AND table_schema IN (${schemas.map((_, i) => `$${String(i + 1)}`).join(", ")})`,
        [...schemas],
      )
    ).map((r) => String(r.sch)),
  );
  const live = schemas.flatMap((s, m) => (found.has(s) ? [{ s, m }] : []));
  if (live.length === 0) return [];
  const most = Math.max(100, Math.floor(ISSUE_ROWS_PER_QUERY / live.length));
  const out: PeerIssueRow[] = [];
  for (let at = 0; at < notes.length; at += NOTES_PER_QUERY) {
    const part = notes.slice(at, at + NOTES_PER_QUERY);
    const marks = part.map((_, i) => `$${String(i + 1)}`).join(", ");
    const rows = await session.query(
      live
        .map(
          ({ s, m }) => `SELECT ${String(m)} AS m, x.* FROM (
            SELECT e.id, e.s, sn.name AS s_name, e.v, e.o, n2.name AS o_name, e.confidence, e.fallback, e.by, e.src_note AS note, e.excerpt
            FROM ${s}.canonical_edges e JOIN ${s}.canonical_nodes sn ON sn.id = e.s JOIN ${s}.canonical_nodes n2 ON n2.id = e.o
            WHERE e.src_lost = 0 AND e.excerpt IS NOT NULL AND e.src_note IN (${marks})
            ORDER BY CASE WHEN e.by = 'user' THEN 0 ELSE 1 END, e.id LIMIT ${String(most)}) x`,
        )
        .join(" UNION ALL "),
      [...part],
    );
    for (const r of rows) {
      out.push({
        m: Number(r.m), id: String(r.id), s: String(r.s), sName: String(r.s_name), v: String(r.v), o: String(r.o), oName: String(r.o_name),
        confidence: Number(r.confidence), fallback: Number(r.fallback), by: String(r.by), note: String(r.note), excerpt: String(r.excerpt),
      });
    }
  }
  return out;
}

// ---- 가져온 글의 원문 (ISSUE-2006) — 수집 상태에 든 본문과 대화 메모를 그 자리에서 찾는다. 새로 저장하는 것은 없다.
// 무엇을 읽어도 되는지는 부르는 쪽(note-texts.ts · 허브)이 정하고, 여기는 한 스키마의 읽기뿐이다.

export interface NoteTextAccess {
  /** 읽어도 되는 수집 상태 id (`notion` · `gitlab` · `github--…`)와 지금 연결의 표지 — 사본의 표지(`copiesOf`)와 같아야 읽는다. */
  sources: readonly { id: string; copiesOf: string }[];
  /** 범위를 건 AI 연결 키의 허용 목록. null 이면 제한이 없다. */
  scope: ReadScope | null;
  /** 가릴 계약 문서 (ISSUE-2086). */
  closed?: ClosedNotes | null;
}

const COMMENTS_FROM = "\n## 코멘트\n";
/** 대화 메모의 자리 — Slack 에서 남긴 스레드(`slack:/`)는 읽지 않는다. */
const CHAT_MEMOS = "kind = 'chat' AND note LIKE 'capture:/%'";
/** 하위 질의를 한 번만 펴게 하는 울타리 — 없으면 낱말마다 JSON 을 다시 푼다. 값은 닿지 않는 상한이다. */
const FENCE = "LIMIT 1000000000 OFFSET 0";

type Binder = ReturnType<typeof binder>;
export type NoteTextRow = { note: string; at: unknown; body: string | null; exact?: number; total?: number };

const textLimits = (schema: string, access: NoteTextAccess, col: string): string =>
  (access.scope === null ? "" : `AND ${noteInScope(access.scope, col)} `) +
  (access.closed === undefined || access.closed === null ? "" : `AND ${col} NOT IN (${closedNotesSql(schema, access.closed)})`);

/** 읽어도 되는 가져온 글 — note · at(원본 수정 시각 ms) · body. `doc` 은 수집 상태 문서의 SQL 이다. */
function noteCopies(schema: string, access: NoteTextAccess, b: Binder, doc: string): string {
  // 마지막 가져오기 뒤에 새로 받은 원문(`fresh` — ISSUE-2008)이 있으면 그것이 이긴다. 노트 경로는 소스 id 로 시작해 소스끼리 겹치지 않는다.
  const open = access.sources.map((s) => `(s.key = ${b.p(s.id)} AND s.value ->> 'copiesOf' = ${b.p(s.copiesOf)})`).join(" OR ");
  const nl = b.p("\n");
  const mark = b.p(COMMENTS_FROM);
  const raw = "(f.value ->> 'body')";
  const scoped = textLimits(schema, access, "f.key");
  const within = (files: string): string =>
    `FROM ${schema}.hub_pull_state p, json_each(CAST(${doc} AS json) -> 'sources') s, json_each(${files}) f WHERE p.id = 1 AND (${open})`;
  const text = `SELECT f.key AS note, CAST(f.value ->> 'mtime' AS DOUBLE PRECISION) AS at,
      CASE WHEN strpos(${nl} || ${raw} || ${nl}, ${mark}) = 0 THEN ${raw}
        ELSE substr(${raw}, 1, greatest(strpos(${nl} || ${raw} || ${nl}, ${mark}) - 2, 0)) END AS body`;
  const fresh = within("s.value -> 'fresh' -> 'files'");
  return `${text} ${within("s.value -> 'files'")}
      AND CAST(f.value ->> 'mtime' AS DOUBLE PRECISION) <> ${String(CLEARED_STAT)} ${scoped}
      AND f.key NOT IN (SELECT f.key ${fresh} AND (f.value -> 'body' IS NOT NULL OR f.value -> 'gone' IS NOT NULL))
    UNION ALL ${text} ${fresh} AND f.value -> 'body' IS NOT NULL ${scoped}`;
}

const chatMemos = (schema: string, access: NoteTextAccess, b: Binder): string =>
  `SELECT note, at, '# ' || title || ${b.p("\n\n")} || md AS body FROM ${schema}.canonical_memos
    WHERE ${CHAT_MEMOS} ${textLimits(schema, access, "note")}`;

/**
 * JSON 글자값에는 PostgreSQL 의 글이 될 수 없는 것(NUL · 짝 없는 서로게이트)이 들 수 있고, 그런 글 하나가 검색 전체를 멈춘다. 그때만
 * 그 글자를 `?` 로 바꿔 다시 묻는다. 문서는 `JSON.stringify` 가 쓴 것이라 짝이 맞는 서로게이트는 이스케이프로 나오지 않는다.
 */
// 앞 글자까지 함께 잡으므로 잇닿은 둘째는 첫 번에 남는다 — 그래서 두 번 돈다. 뒤돌아보기 꼴로 쓰면 플러그인 심사가 글자만 보고 막는다.
const cleanOnce = (doc: string): string =>
  String.raw`regexp_replace(${doc}, '(^|[^\\])((\\\\)*)\\u(0000|d[89a-f][0-9a-f]{2})', '\1\2?', 'g')`;
const CLEAN_DOC = cleanOnce(cleanOnce("p.doc"));
const BAD_TEXT = new Set(["22P02", "22P05"]);

async function askCopies(session: PgCanonicalSession, ask: (doc: string) => { sql: string; params: unknown[] }): Promise<Record<string, unknown>[]> {
  const run = (doc: string): Promise<Record<string, unknown>[]> => {
    const { sql, params } = ask(doc);
    return session.query(sql, params);
  };
  try {
    return await run("p.doc");
  } catch (e) {
    if (!BAD_TEXT.has(String((e as { code?: unknown }).code))) throw e;
    return run(CLEAN_DOC);
  }
}

/** 한 번에 건너오는 본문의 합 — 넘으면 그 뒤의 글은 본문이 null 이다(첫 글은 늘 온다). 큰 파일 여럿이 허브의 메모리를 채우지 않게. */
export const NOTE_TEXT_BODY_CHARS = 4_000_000;

/**
 * 찾을 꼴들. PostgreSQL 의 대소문자 접기는 데이터베이스 로케일을 타서 `COLLATE "C"`(영문만)로 고정하고, 영문 밖의 글자(É · Ü)는 대문자 꼴을
 * 함께 찾는다. 맥에서 온 파일 이름은 풀어 쓴 한글(NFD)일 수 있어 두 꼴을 다 본다.
 */
function wordForms(word: string): string[] {
  const forms = [word, word.toUpperCase(), word.replace(/(^|\s)(\S)/gu, (_, gap: string, c: string) => gap + c.toUpperCase())].filter((f) => f.toLowerCase() === word);
  const ascii = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return [...new Set((forms.length === 0 ? [word] : forms).flatMap((f) => [ascii(f), ascii(f.normalize("NFD"))]))];
}

/** 낱말이 모두 든 글 — 물은 말이 붙어 나오는 글 먼저, 그다음 최근에 고친 순. 두 자리(가져온 글 · 메모)에서 각각 `max` 장까지 준다. */
export async function searchNoteTextRowsPg(
  session: PgCanonicalSession,
  schema: string,
  access: NoteTextAccess,
  words: { phrase: string; terms: readonly string[] },
  max: number,
): Promise<{ rows: NoteTextRow[]; total: number }> {
  assertCanonicalSchema(schema);
  await ensureCanonicalSchema(session, schema);
  const search = (from: string, b: Binder): string => {
    const has = (word: string): string => `(${wordForms(word).map((w) => `t.hay LIKE ${b.p(`%${escapeLike(w)}%`)} ESCAPE '\\'`).join(" OR ")})`;
    const order = `r.exact DESC, r.at DESC, r.note COLLATE "C"`;
    return `SELECT r.note, r.at, r.exact, r.total,
        CASE WHEN SUM(length(r.body)) OVER w <= ${String(NOTE_TEXT_BODY_CHARS)} OR ROW_NUMBER() OVER w = 1 THEN r.body END AS body
      FROM (SELECT t.note, t.at, t.body, CASE WHEN ${has(words.phrase)} THEN 1 ELSE 0 END AS exact, CAST(COUNT(*) OVER () AS INTEGER) AS total
      FROM (SELECT x.note, x.at, x.body, lower((x.note || ${b.p("\n")} || x.body) COLLATE "C") AS hay FROM (${from} ${FENCE}) x ${FENCE}) t
      WHERE t.body <> '' AND ${words.terms.map(has).join(" AND ")}
      ) r WINDOW w AS (ORDER BY ${order} ROWS UNBOUNDED PRECEDING) ORDER BY ${order} LIMIT ${b.p(max)}`;
  };
  const copied =
    access.sources.length === 0
      ? []
      : await askCopies(session, (doc) => {
          const b = binder();
          return { sql: search(noteCopies(schema, access, b, doc), b), params: b.params };
        });
  const m = binder();
  const kept = await session.query(search(chatMemos(schema, access, m), m), m.params);
  return { rows: [...copied, ...kept] as unknown as NoteTextRow[], total: Number(copied[0]?.total ?? 0) + Number(kept[0]?.total ?? 0) };
}

/** 글 하나 — 없는 글과 읽을 수 없는 글은 똑같이 null 이다. */
export async function readNoteTextRowPg(
  session: PgCanonicalSession,
  schema: string,
  access: NoteTextAccess,
  note: string,
): Promise<NoteTextRow | null> {
  assertCanonicalSchema(schema);
  const source = note.split(":/")[0] as string;
  const sources = access.sources.filter((s) => s.id === source);
  if (source !== "capture" && sources.length === 0) return null;
  await ensureCanonicalSchema(session, schema);
  const pick = (from: string, b: Binder): string => `SELECT t.note, t.at, t.body FROM (${from} ${FENCE}) t WHERE t.note = ${b.p(note)} AND t.body <> ''`;
  const ask = (from: (b: Binder) => string): { sql: string; params: unknown[] } => {
    const b = binder();
    return { sql: pick(from(b), b), params: b.params };
  };
  const memo = ask((b) => chatMemos(schema, access, b));
  const rows =
    source === "capture"
      ? await session.query(memo.sql, memo.params)
      : await askCopies(session, (doc) => ask((b) => noteCopies(schema, { ...access, sources }, b, doc)));
  return (rows[0] as unknown as NoteTextRow | undefined) ?? null;
}
