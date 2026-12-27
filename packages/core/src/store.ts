// 정본 SQLite (F4) — 사용자 자리의 그래프 DB. DDL 의 정본은 스펙(#1 「데이터 계약 — SQLite 정본」).
// 자리는 그래프 홈 — 기본값은 vault 안 `.ontoflow/` (설계 결정 ⓐ: vault 복사 = 그래프·어휘·투영
// 상태 통째 이동), 사용자가 다른 자리를 지정할 수 있다 (이슈 #31 — resolveHome·home.ts).
// sql.js(WASM) 를 쓴다: 옵시디언 플러그인은 네이티브 모듈을 못 싣고, 산출 파일은 표준 SQLite
// 포맷이라 BYOAI 정본 직결(어느 도구로든 직접 연다)이 그대로 성립한다. 디스크 원자성은
// 임시 파일 + rename 으로 진다.
import type { ProblemCode } from "./problem-code.js";
import initSqlJs, { type Database, type SqlJsStatic } from "sql.js";
import { isDocumentNotePath, isTrackerNotePath, isUnshareableNotePath } from "./tracker-paths.js";
import { FALLBACK_VERB_ID, SEED_REGISTRY, serializeRegistry, storableVerbs, verbEnum, type Registry } from "./registry.js";

export const ONTOFLOW_DIR = ".ontoflow";
export const DB_FILE = "graph.sqlite";
export const REGISTRY_FILE = "registry.yml";
export const SCHEMA_VERSION = 1;

// 파일 접근의 최소 표면 — 플러그인은 옵시디언 DataAdapter 로, 테스트·CLI 는 node:fs 로 구현한다.
export interface FileIo {
  readBinary(path: string): Promise<Uint8Array | null>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  readText(path: string): Promise<string | null>;
  writeText(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** 없는 경로의 제거는 무해한 무연산이어야 한다 — 홈 이동(#31)의 원위치·정리가 기댄다. */
  remove(path: string): Promise<void>;
  /** vault 밖 경로에 닿는 구현인가. 옵시디언 DataAdapter 는 vault 한정 — 기본값 false (이슈 #31 AC6). */
  reachesOutsideVault?: boolean;
}

export class StoreError extends Error {
  constructor(
    readonly problems: string[],
    /** 화면이 제 언어로 말할 재료 (ISSUE-1793) — 사용자가 고칠 수 있는 오류에만 있다. */
    readonly codes: readonly ProblemCode[] = [],
  ) {
    super(`정본 적용 실패:\n- ${problems.join("\n- ")}`);
    this.name = "StoreError";
  }
}

// ---- 그래프 홈 해석 (이슈 #31) — 정본·등록부·상태 파일이 앉는 디렉터리 ----
// 기본값은 vault 안 `.ontoflow/` (설계 결정 ⓐ). 포인터(`.ontoflow/home.json`)가 있으면
// 사용자 지정 자리다. 지정 홈은 designateHome(home.ts — 이동)으로만 생기므로 등록부가
// 그 자리의 생존 표지다: 등록부 없는 지정 홈 = 소실, 명시 오류 (임의 보정 0 — AC4).
// 모든 상태 모듈(store·collect·review·onboarding)은 경로를 직접 조립하지 않고 이 해석을 쓴다.

export const HOME_POINTER_FILE = "home.json";

export interface GraphHome {
  dir: string;
  designated: boolean;
  /** 홈이 vault 안이면 vault 상대 경로(수집 제외의 근거 — AC5), 밖이면 null. */
  rel: string | null;
}

// vault 상대 경로 — `..` 세그먼트는 보수적으로 밖으로 친다. vault 루트 자신은 "" 다.
export function vaultRelative(vaultDir: string, dir: string): string | null {
  if (dir.split("/").includes("..")) return null;
  const v = vaultDir.replace(/\/+$/, "");
  if (v === "" || v === ".") return dir.startsWith("/") ? null : dir;
  if (dir === v) return "";
  return dir.startsWith(`${v}/`) ? dir.slice(v.length + 1) : null;
}

export async function resolveHome(io: FileIo, vaultDir: string): Promise<GraphHome> {
  const defaultDir = `${vaultDir}/${ONTOFLOW_DIR}`;
  const text = await io.readText(`${defaultDir}/${HOME_POINTER_FILE}`);
  if (text === null) return { dir: defaultDir, designated: false, rel: ONTOFLOW_DIR };
  let home: unknown;
  try {
    home = (JSON.parse(text) as { home?: unknown }).home;
  } catch {
    throw new StoreError([`홈 포인터가 JSON 이 아니다 (${ONTOFLOW_DIR}/${HOME_POINTER_FILE}) — 임의 보정 0`], [{ code: "stateFileBroken", values: { file: `${ONTOFLOW_DIR}/${HOME_POINTER_FILE}` } }]);
  }
  if (typeof home !== "string" || home.trim() === "") {
    throw new StoreError([`홈 포인터의 home 이 경로가 아니다 (${ONTOFLOW_DIR}/${HOME_POINTER_FILE}) — 임의 보정 0`], [{ code: "stateFileBroken", values: { file: `${ONTOFLOW_DIR}/${HOME_POINTER_FILE}` } }]);
  }
  const dir = home.replace(/\/+$/, "");
  // AC4 — 지정 홈이 사라졌으면(이동·삭제, 또는 vault 밖을 못 가는 FileIo) 조용히 새 정본을
  // 만들지 않는다. 되돌리거나 다시 지정하는 건 사용자 몫이다.
  if ((await io.readText(`${dir}/${REGISTRY_FILE}`)) === null) {
    throw new StoreError([
      `지정 홈이 사라졌다: ${dir} — 새 정본을 임의로 만들지 않는다. 홈을 되돌리거나 다시 지정하라`,
    ], [{ code: "homeLost", values: { path: dir } }]);
  }
  return { dir, designated: true, rel: vaultRelative(vaultDir, dir) };
}

// 엣지 계약 (스펙 「데이터 계약 — 엣지」). s·o 는 이름으로 들어와 노드 id 로 해석된다.
export interface EdgeWrite {
  s: string;
  v: string;
  o: string;
  confidence: number;
  fallback: boolean;
  by: "auto" | "user";
  src: { note: string | null; origin: "extract" | "wikilink" | "manual" };
  /**
   * 근거 발췌 (ISSUE-876) — 그 관계가 적힌 원문 줄. 위키링크 엣지만 싣는다(링크가 선 줄 ·
   * #853 이 수집 때 계산한 값 그대로). 추출 엣지엔 없다 — 근거를 지어 싣지 않는다.
   * 없으면 같은 노트·같은 s·o 의 위키링크 엣지가 가진 발췌를 잇는다(타이핑 확정이 폴백을 바꿀 때).
   */
  excerpt?: string;
}

/** 엣지 발췌 상한 (ISSUE-876) — 노트 전문이 엣지로 새지 않게. 넘으면 자르고 「…」. */
export const EDGE_EXCERPT_CAP = 300;

export interface EdgeRetract {
  s: string;
  v: string;
  o: string;
  note: string | null;
}

export interface Patch {
  add: EdgeWrite[];
  retract: EdgeRetract[];
}

export interface GraphStore {
  db: Database;
  io: FileIo;
  /** graph.sqlite 경로. null 이면 아직 디스크에 매이지 않은 재색인 작업본이다. */
  path: string | null;
}

const DDL = `
CREATE TABLE nodes(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('file','concept')),
  path TEXT,
  props TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE aliases(node_id TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY(node_id, alias));
CREATE TABLE edges(
  id TEXT PRIMARY KEY,
  s TEXT NOT NULL, v TEXT NOT NULL, o TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
  fallback INTEGER NOT NULL DEFAULT 0,
  by TEXT NOT NULL CHECK(by IN ('auto','user')),
  src_note TEXT,
  src_lost INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL CHECK(origin IN ('extract','wikilink','manual')),
  excerpt TEXT
);
CREATE UNIQUE INDEX ux_edges_logical ON edges(s, v, o, src_note);
CREATE INDEX ix_edges_o ON edges(o);
CREATE TABLE projections(
  dest TEXT NOT NULL CHECK(dest IN ('notion','postgres')),
  local_id TEXT NOT NULL, remote_id TEXT NOT NULL, synced_at TEXT NOT NULL,
  PRIMARY KEY(dest, local_id)
);
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS distinctions(a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY(a, b));
CREATE TABLE IF NOT EXISTS shares(
  kind TEXT NOT NULL CHECK(kind IN ('note','node')),
  ref TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY(kind, ref)
);
`;
// ix_edges_o (ISSUE-883) — 「이 노드에 닿은 엣지」는 거의 늘 `e.s = ? OR e.o = ?` 꼴인데, s 는
// ux_edges_logical 의 머리가 받지만 o 를 받을 인덱스가 없어 OR 전체가 풀 스캔이 됐다. 검색의
// 차수 계산은 그것을 **걸린 노드마다** 되풀이해 노드 2만·걸린 노드 1만에서 26초였다(인덱스 10 ms).
// 스펙 발췌 밖 추가 넷, 전부 가산적이다: edges.src_lost 는 출처 소실 표시(이슈 AC3 —
// by:user 보존의 표시 자리), ux_edges_logical 은 같은 노트의 같은 트리플 중복 방지,
// distinctions 는 정규화(#9)의 사용자 분리 판정 박제 — 같은 쌍 재병합 제안 0 의 근거다.
// 쌍은 사전순 (a < b) 으로 저장된다. shares 는 공유 1비트(ISSUE-234 · 질의 모델 #191 ⑦) —
// 멤버의 명시 행위만 선다(기본 비공유). 판단 레이어라 재추출로 되살아나지 않는다.

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function ulidTime(now: number): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time;
}

export function ulid(now = Date.now()): string {
  const rand = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (let i = 0; i < 16; i++) out += CROCKFORD[(rand[i] as number) % 32];
  return ulidTime(now) + out;
}

/**
 * 어느 시각의 **바닥 id** (#675 ③) — 그 시각 이후에 생긴 행을 `id > floor` 로 가르는 경계다.
 * ulid 의 앞 10글자가 밀리초를 Crockford 로 적은 것이라, 뒤 16글자를 가장 작은 글자로 채우면
 * 그 시각의 어떤 실제 id 보다도 작거나 같다. ⭐ 이것이 「지난 7일」을 **상태 없이** 셀 수 있게
 * 한다 — 마지막으로 본 id 를 어딘가에 적어 두지 않아도 기간을 말할 수 있다.
 */
export function idFloorAt(ms: number): string {
  return ulidTime(ms) + CROCKFORD[0]!.repeat(16);
}

let sqlJs: Promise<SqlJsStatic> | null = null;

// ---- wasm 위치 주입 자리 (이슈 #49, 가산) — Node 는 sql.js 가 wasm 을 스스로 찾지만,
// 번들된 플러그인 런타임은 못 찾는다: 플러그인이 자기 디렉터리의 wasm 을 일러 준다.
// 미주입 기본은 현행 동작 그대로다 (AC2) ----

export interface SqlJsConfig {
  /** wasm 바이너리 직접 주입 — 경로 해석(fetch) 자체를 건너뛴다: 번들 런타임의 정석. */
  wasmBinary?: ArrayBuffer;
  /** 또는 위치 함수 — sql.js 가 이 경로를 불러온다. */
  locateFile?: (file: string) => string;
}

let sqlJsConfig: SqlJsConfig = {};

export function configureSqlJs(config: SqlJsConfig): void {
  if (sqlJs !== null) {
    throw new StoreError(["sql.js 가 이미 초기화됐다 — wasm 주입은 첫 openVault 전이어야 한다"]);
  }
  sqlJsConfig = config;
}

function loadSqlJs(): Promise<SqlJsStatic> {
  sqlJs ??= initSqlJs(sqlJsConfig);
  return sqlJs;
}

/** 빈 작업본을 연다 (#63 PG 정본의 메모리 작업본 자리) — path null: persist 는 무연산이다. */
/**
 * 파일이 없는 자리의 FileIo — 작업본(path null · persist 무연산) 전용. 읽기는 전부 「없음」,
 * 쓰기는 명시 오류다: 작업본이 디스크에 닿으려 하면 설계 위반이라 바로 선다 (#81 허브 MCP).
 */
export const nullFileIo: FileIo = {
  readBinary: async () => null,
  readText: async () => null,
  async writeBinary() {
    throw new StoreError(["작업본 전용 io 다 — 디스크 쓰기는 설계 위반이다"]);
  },
  async writeText() {
    throw new StoreError(["작업본 전용 io 다 — 디스크 쓰기는 설계 위반이다"]);
  },
  async rename() {
    throw new StoreError(["작업본 전용 io 다 — 디스크 쓰기는 설계 위반이다"]);
  },
  async mkdir() {
    /* 무해 — 디렉터리 개념이 없다 */
  },
  async remove() {
    /* 무해한 무연산 */
  },
};

export async function openWorkingStore(io: FileIo): Promise<GraphStore> {
  const SQL = await loadSqlJs();
  return { db: newDb(SQL), io, path: null };
}

/**
 * 바이트에서 SQLite 를 연다 (#58 Bear 등 외부 로컬 DB 의 읽기 자리) — sql.js 는 메모리
 * 사본을 열므로 원본 파일에 쓰는 길이 구조적으로 없다: 읽기 전용의 실물이다.
 */
export async function openSqlDatabase(bytes: Uint8Array): Promise<Database> {
  const SQL = await loadSqlJs();
  return new SQL.Database(bytes);
}

function newDb(SQL: SqlJsStatic): Database {
  const db = new SQL.Database();
  db.exec(DDL);
  db.run("INSERT INTO meta(key, value) VALUES ('schema_version', ?)", [String(SCHEMA_VERSION)]);
  return db;
}

/**
 * 디스크에서 연 정본의 가산 마이그레이션 — 옛 정본도 그대로 연다 (스키마 버전 1 유지).
 * distinctions·shares 테이블, ix_edges_o 인덱스(ISSUE-883 — 행 무변, 디스크엔 다음 persist 때
 * 실린다). 디스크에서 다시 여는 자리(persist 의 되돌림 포함)는 전부 이것을 지난다.
 */
function addAdditive(db: Database): Database {
  db.exec("CREATE TABLE IF NOT EXISTS distinctions(a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY(a, b))");
  db.exec(
    "CREATE TABLE IF NOT EXISTS shares(kind TEXT NOT NULL CHECK(kind IN ('note','node')), ref TEXT NOT NULL, shared_at TEXT NOT NULL, PRIMARY KEY(kind, ref))",
  );
  db.exec("CREATE INDEX IF NOT EXISTS ix_edges_o ON edges(o)");
  // edges.excerpt (ISSUE-876) — sqlite 엔 ADD COLUMN IF NOT EXISTS 가 없어 칸 목록을 보고 더한다.
  const cols = db.exec("PRAGMA table_info(edges)")[0]?.values.map((r) => r[1]) ?? [];
  if (!cols.includes("excerpt")) db.exec("ALTER TABLE edges ADD COLUMN excerpt TEXT");
  return db;
}

// vault 를 연다 — 그래프 홈(기본 `.ontoflow/`)과 정본·씨앗 등록부가 없으면 만든다 (설계 결정 ⓐ).
export async function openVault(io: FileIo, vaultDir: string): Promise<GraphStore> {
  const SQL = await loadSqlJs();
  const home = await resolveHome(io, vaultDir);
  const dir = home.dir;
  await io.mkdir(dir);
  const registryPath = `${dir}/${REGISTRY_FILE}`;
  if ((await io.readText(registryPath)) === null) {
    // 지정 홈의 등록부 부재는 resolveHome 이 이미 막았다 — 여기는 기본 홈의 첫 실행뿐이다.
    await io.writeText(registryPath, serializeRegistry(SEED_REGISTRY));
  }
  const dbPath = `${dir}/${DB_FILE}`;
  const bytes = await io.readBinary(dbPath);
  if (home.designated && bytes === null) {
    // AC4 의 반쪽 소실 — 지정 홈은 이동으로만 생기므로 정본 없는 지정 홈도 소실이다.
    throw new StoreError([
      `지정 홈에 정본(${DB_FILE})이 없다: ${dir} — 새 정본을 임의로 만들지 않는다`,
    ], [{ code: "homeLost", values: { path: dir } }]);
  }
  const store: GraphStore = {
    db: bytes ? new SQL.Database(bytes) : newDb(SQL),
    io,
    path: dbPath,
  };
  if (bytes) {
    addAdditive(store.db);
  } else {
    await persist(store);
  }
  return store;
}

// 디스크 반영 — 임시 파일 + rename. 실패하면 메모리를 디스크 상태로 되돌리고 던진다:
// 정본과 메모리가 갈라진 채 다음 패치를 받으면 안 된다 (이슈 AC2).
async function persist(store: GraphStore): Promise<void> {
  if (store.path === null) return;
  const tmp = `${store.path}.tmp`;
  try {
    await store.io.writeBinary(tmp, store.db.export());
    await store.io.rename(tmp, store.path);
  } catch (e) {
    const SQL = await loadSqlJs();
    const disk = await store.io.readBinary(store.path);
    store.db.close();
    store.db = disk ? addAdditive(new SQL.Database(disk)) : newDb(SQL);
    throw e;
  }
}

function one(db: Database, sql: string, params: unknown[]): Record<string, unknown> | null {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params as never);
    return stmt.step() ? stmt.getAsObject() : null;
  } finally {
    stmt.free();
  }
}

// 이름 → 노드 id. 정규명 우선, 별칭 폴백 (#9 정규화가 별칭을 쌓는다).
function resolveNodeId(db: Database, name: string): string | null {
  const byName = one(db, "SELECT id FROM nodes WHERE name = ?", [name]);
  if (byName) return byName.id as string;
  const byAlias = one(db, "SELECT node_id FROM aliases WHERE alias = ?", [name]);
  return byAlias ? (byAlias.node_id as string) : null;
}

function ensureNodeId(db: Database, name: string): string {
  const found = resolveNodeId(db, name);
  if (found) return found;
  const id = ulid();
  // 미지의 이름은 개념 노드다 — 파일 실체화는 하지 않는다 (설계 결정 ⓑ).
  db.run("INSERT INTO nodes(id, name, kind) VALUES (?, ?, 'concept')", [id, name]);
  return id;
}

function validateEdge(verbs: Set<string>, e: EdgeWrite, i: number): string[] {
  const problems: string[] = [];
  if (!e.s?.trim() || !e.o?.trim()) problems.push(`add[${i}] 의 s·o 는 비어 있을 수 없다`);
  if (!verbs.has(e.v)) problems.push(`add[${i}] 의 동사가 등록부 밖이다: ${JSON.stringify(e.v)}`);
  if (typeof e.confidence !== "number" || e.confidence < 0 || e.confidence > 1) {
    problems.push(`add[${i}] 의 confidence 가 [0,1] 밖이다: ${JSON.stringify(e.confidence)}`);
  }
  if (e.by !== "auto" && e.by !== "user") problems.push(`add[${i}] 의 by 가 미지다`);
  if (!["extract", "wikilink", "manual"].includes(e.src?.origin)) {
    problems.push(`add[${i}] 의 origin 이 미지다`);
  }
  return problems;
}

export interface PatchResult {
  added: number;
  updated: number;
  skipped: number; // by:user 가 이겨서 건너뛴 add (충돌은 사용자 편집 항상 승 — moayo-hq#271 결의 10)
  retracted: number;
}

// add/retract 패치를 전검증 → 한 트랜잭션으로 적용 → 디스크 원자 반영한다 (이슈 AC1·AC2·AC6).
export async function applyPatch(
  store: GraphStore,
  registry: Registry,
  patch: Patch,
): Promise<PatchResult> {
  // 저장 검증은 등록부 + system 동사(#1044)다 — 추출 json_schema(verbEnum)와 다른 집합이다.
  const verbs = new Set(storableVerbs(registry));
  const problems = patch.add.flatMap((e, i) => validateEdge(verbs, e, i));
  if (problems.length > 0) throw new StoreError(problems);

  const result: PatchResult = { added: 0, updated: 0, skipped: 0, retracted: 0 };
  const db = store.db;
  db.exec("BEGIN");
  try {
    for (const e of patch.add) {
      const s = ensureNodeId(db, e.s.trim());
      const o = ensureNodeId(db, e.o.trim());
      const existing = one(
        db,
        "SELECT id, by FROM edges WHERE s = ? AND v = ? AND o = ? AND src_note IS ?",
        [s, e.v, o, e.src.note],
      );
      const excerpt = edgeExcerpt(db, e, s, o);
      if (existing) {
        if (existing.by === "user" && e.by === "auto") {
          // 사람이 정한 값은 그대로 두되, 노트가 이 관계를 다시 말하니 출처는 돌아왔다 (ISSUE-1409).
          db.run("UPDATE edges SET src_lost = 0 WHERE id = ?", [existing.id as string]);
          result.skipped++;
          continue;
        }
        // 발췌는 덮지 않고 잇는다 — 새 값이 없으면 있던 값이 남는다.
        db.run(
          "UPDATE edges SET confidence = ?, fallback = ?, by = ?, origin = ?, src_lost = 0, excerpt = COALESCE(?, excerpt) WHERE id = ?",
          [e.confidence, e.fallback ? 1 : 0, e.by, e.src.origin, excerpt, existing.id as string],
        );
        result.updated++;
      } else {
        db.run(
          "INSERT INTO edges(id, s, v, o, confidence, fallback, by, src_note, origin, excerpt) VALUES (?,?,?,?,?,?,?,?,?,?)",
          [ulid(), s, e.v, o, e.confidence, e.fallback ? 1 : 0, e.by, e.src.note, e.src.origin, excerpt],
        );
        result.added++;
      }
    }
    for (const r of patch.retract) {
      const s = resolveNodeId(db, r.s.trim());
      const o = resolveNodeId(db, r.o.trim());
      if (s === null || o === null) continue; // 없는 엣지의 철회는 무해한 무연산이다
      // by:user 는 철회 대상이 아니다 — 사용자 편집 항상 승.
      db.run("DELETE FROM edges WHERE s = ? AND v = ? AND o = ? AND src_note IS ? AND by = 'auto'", [
        s,
        r.v,
        o,
        r.note,
      ]);
      result.retracted += db.getRowsModified();
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
  return result;
}

/**
 * 쓸 발췌 (ISSUE-876) — 위키링크 엣지만. 실린 값이 있으면 상한으로 자르고, 없으면 같은 노트의
 * 같은 s·o 위키링크 엣지(대개 지금 교체되는 폴백 — 패치는 추가를 철회보다 먼저 돈다)에서 잇는다.
 * 추출·수동 엣지는 늘 null 이다: 같은 줄이라도 그 동사의 근거라는 보장이 없다.
 */
function edgeExcerpt(db: Database, e: EdgeWrite, s: string, o: string): string | null {
  if (e.src.origin !== "wikilink") return null;
  const raw = e.excerpt?.trim();
  if (raw !== undefined && raw !== "") {
    return raw.length > EDGE_EXCERPT_CAP ? `${raw.slice(0, EDGE_EXCERPT_CAP)}…` : raw;
  }
  const inherited = one(
    db,
    "SELECT excerpt FROM edges WHERE s = ? AND o = ? AND src_note IS ? AND origin = 'wikilink' AND excerpt IS NOT NULL LIMIT 1",
    [s, o, e.src.note],
  );
  return (inherited?.excerpt as string | undefined) ?? null;
}

/**
 * 기계 폴백 엣지 하나 읽기 (ISSUE-856 재적용) — (s, 폴백, o, 출처 노트) 의 `by:auto` 엣지가
 * 있으면 그 신뢰도·출처 꼴을 돌려준다. 사람이 만진 엣지(`by:user`)는 재적용 대상이 아니라
 * null 이다 — 사용자 편집 항상 승(moayo-hq#271 결의 10). 읽기뿐이다.
 */
export function autoFallbackEdge(
  store: GraphStore,
  s: string,
  o: string,
  note: string | null,
): { confidence: number; origin: EdgeWrite["src"]["origin"] } | null {
  const sid = resolveNodeId(store.db, s.trim());
  const oid = resolveNodeId(store.db, o.trim());
  if (sid === null || oid === null) return null;
  const row = one(
    store.db,
    "SELECT confidence, origin FROM edges WHERE s = ? AND v = ? AND o = ? AND src_note IS ? AND by = 'auto'",
    [sid, FALLBACK_VERB_ID, oid, note],
  );
  return row ? { confidence: Number(row.confidence), origin: row.origin as EdgeWrite["src"]["origin"] } : null;
}

/** 노트가 경로를 떠났다 — `to` 는 이름을 바꿔 간 새 경로, null 은 삭제다. */
export interface NoteDeparture {
  from: string;
  to: string | null;
}

/**
 * 노트가 떠난 경로를 순서대로 비운다 (ISSUE-1409) — 관계와 공유 표시가 경로에 붙어 있어, 남으면 그 경로의
 * 새 노트가 옛 노트의 것을 물려받는다.
 * 삭제: by:auto 는 철회, by:user 는 출처 소실 표시로 보존한다 (이슈 AC3). 공유 표시는 지운다.
 * 이름 변경: 관계는 새 경로로 옮긴다. 위키링크의 자동 관계는 주어가 노트 이름이라 걷고, 수집이 새 이름으로
 * 다시 올린다. 이미 출처를 잃은 관계는 떠난 노트의 것이 아니라 그대로 둔다.
 */
export async function departNotes(store: GraphStore, departures: readonly NoteDeparture[]): Promise<void> {
  if (departures.length === 0) return;
  const db = store.db;
  db.exec("BEGIN");
  try {
    for (const { from, to } of departures) {
      db.run("DELETE FROM shares WHERE kind = 'note' AND ref = ?", [from]);
      if (to === null) {
        db.run("DELETE FROM edges WHERE src_note = ? AND by = 'auto'", [from]);
        db.run("UPDATE edges SET src_lost = 1 WHERE src_note = ? AND by = 'user'", [from]);
        continue;
      }
      db.run("DELETE FROM edges WHERE src_note = ? AND by = 'auto' AND origin = 'wikilink'", [from]);
      // 새 경로에 같은 관계가 이미 있으면 사람이 정한 쪽이 남는다.
      db.run(
        `DELETE FROM edges WHERE src_note = ? AND by = 'auto' AND EXISTS (
           SELECT 1 FROM edges m WHERE m.src_note = ? AND m.by = 'user' AND m.src_lost = 0
             AND m.s = edges.s AND m.v = edges.v AND m.o = edges.o)`,
        [to, from],
      );
      db.run("UPDATE OR IGNORE edges SET src_note = ? WHERE src_note = ? AND src_lost = 0", [to, from]);
      db.run("DELETE FROM edges WHERE src_note = ? AND src_lost = 0", [from]);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
}

/** 노트 삭제 하나. */
export const retractNote = (store: GraphStore, notePath: string): Promise<void> =>
  departNotes(store, [{ from: notePath, to: null }]);

/** `gone` 이 참인 출처 노트의 관계에 출처 소실을 표시한다 — 지우지 않고 공유에서만 뺀다. 새로 표시한 수를 돌려준다. */
export async function markSourceLost(store: GraphStore, gone: (note: string) => boolean): Promise<number> {
  const rows = store.db.exec("SELECT DISTINCT src_note FROM edges WHERE src_note IS NOT NULL AND src_lost = 0");
  const notes = (rows[0]?.values ?? []).map((r) => String(r[0])).filter(gone);
  let marked = 0;
  for (const note of notes) {
    store.db.run("UPDATE edges SET src_lost = 1 WHERE src_note = ? AND src_lost = 0", [note]);
    marked += store.db.getRowsModified();
  }
  if (marked > 0) await persist(store);
  return marked;
}

/**
 * 전체 재색인의 앞절반 (ISSUE-670) — **추출이 낳은 자동 엣지만** 걷는다.
 *
 * ⭐ 이 함수가 있어야 재색인이 「빈 정본에서만」을 벗어난다. 옛 재색인 길은 `rebuild`(빈
 *    작업본)뿐이라 기존 그래프에 돌리면 **사용자의 판단이 함께 사라졌다** — 별칭 병합 확정,
 *    분리 박제, 공유 비트, 투영 상태, 손으로 고친 엣지가 전부 추출 산출과 한 덩이였기 때문이다.
 *    여기서는 그 셋을 가른다: 지우는 것은 `origin='extract' AND by='auto'` 뿐이고,
 *    **사용자 확정(by='user')·위키링크·수동 엣지는 남는다**(`retractNote` 와 같은 규율).
 *    노드·별칭·분리·공유·투영 테이블은 **손대지 않는다** — 재추출이 같은 노드를 다시 가리키고,
 *    가리켜지지 않게 된 노드는 고아로 남을 뿐 판단을 지우지 않는다.
 *
 * `replaced` 가 참인 출처 노트의 것만 걷는다 (ISSUE-1333) — 새 추출이 대신하지 않는 노트(처리된 수신함 캡처 ·
 * 플러그인의 vault 노트 · 보류)까지 걷으면 다시 세울 본문이 없어 영영 사라진다.
 *
 * 돌려주는 수는 걷은 엣지 수다(호출자의 보고용).
 *
 * ⚠️ 걷고 다시 넣으면 같은 관계도 새 id 를 받는다 — 재색인 호출자는 걷기 전에 `extractedEdgeIds` 로 잡고
 *    다시 넣은 뒤 `restoreEdgeIds` 로 신원을 되돌린다 (ISSUE-1071).
 */
export async function retractExtracted(store: GraphStore, replaced: (note: string) => boolean): Promise<number> {
  const db = store.db;
  const notes: string[] = [];
  const stmt = db.prepare("SELECT DISTINCT src_note FROM edges WHERE origin = 'extract' AND by = 'auto' AND src_note IS NOT NULL");
  try {
    while (stmt.step()) notes.push((stmt.getAsObject() as { src_note: string }).src_note);
  } finally {
    stmt.free();
  }
  let retracted = 0;
  db.exec("BEGIN");
  try {
    for (const note of notes.filter(replaced)) {
      db.run("DELETE FROM edges WHERE src_note = ? AND origin = 'extract' AND by = 'auto'", [note]);
      retracted += db.getRowsModified();
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
  return retracted;
}

/**
 * 재색인의 신원 보존 (ISSUE-1071) — 걷기 **전에** 추출 자동 엣지의 논리 키(`s, v, o, src_note` —
 * `ux_edges_logical` 유일 인덱스) → id 를 잡아 둔다. 다시 넣은 뒤 `restoreEdgeIds` 가 같은 키의 새 행에
 * 옛 id 를 되돌린다. 없으면 재색인 한 번에 다시 나온 같은 관계까지 전부 새 ulid 를 받아, id 시각으로
 * 「지난 7일」을 세는 주간 리포트·미열람 점이 그래프 전체를 새로 늘어난 것으로 셌다(실측 2026-12-04:
 * 관계 11,578 「늘었다」 — 대부분 재색인이 다시 넣은 같은 관계).
 */
export function extractedEdgeIds(store: GraphStore): Map<string, string> {
  const ids = new Map<string, string>();
  const stmt = store.db.prepare("SELECT id, s, v, o, src_note FROM edges WHERE origin = 'extract' AND by = 'auto'");
  try {
    while (stmt.step()) {
      const r = stmt.getAsObject() as { id: string; s: string; v: string; o: string; src_note: string | null };
      ids.set(edgeLogicalKey(r), r.id);
    }
  } finally {
    stmt.free();
  }
  return ids;
}

const edgeLogicalKey = (r: { s: string; v: string; o: string; src_note: string | null }): string =>
  [r.s, r.v, r.o, r.src_note ?? ""].join("\u0000");

/**
 * 다시 넣은 추출 자동 엣지 가운데 옛 논리 키와 같은 행의 id 를 옛 id 로 되돌린다. 값(확신도·발췌·폴백)은 새
 * 추출의 것 그대로 — 신원만 옛것이다. 옛 행은 `retractExtracted` 가 이미 지웠으므로 PK 충돌이 없다.
 * 되살린 수를 돌려준다(호출자가 「추가 · 철회」를 실제 차이로 고쳐 센다).
 */
export async function restoreEdgeIds(store: GraphStore, before: ReadonlyMap<string, string>): Promise<number> {
  if (before.size === 0) return 0;
  const moves: [string, string][] = [];
  const stmt = store.db.prepare("SELECT id, s, v, o, src_note FROM edges WHERE origin = 'extract' AND by = 'auto'");
  try {
    while (stmt.step()) {
      const r = stmt.getAsObject() as { id: string; s: string; v: string; o: string; src_note: string | null };
      const old = before.get(edgeLogicalKey(r));
      if (old !== undefined && old !== r.id) moves.push([old, r.id]);
    }
  } finally {
    stmt.free();
  }
  if (moves.length > 0) {
    store.db.exec("BEGIN");
    try {
      for (const [old, fresh] of moves) store.db.run("UPDATE edges SET id = ? WHERE id = ?", [old, fresh]);
      store.db.exec("COMMIT");
    } catch (e) {
      store.db.exec("ROLLBACK");
      throw e;
    }
    await persist(store);
  }
  return moves.length;
}

// 파일 노드 — vault 파일 1:1 (설계 결정 ⓑ). 같은 이름의 개념 노드는 파일 노드로 승격된다.
export async function upsertFileNode(store: GraphStore, path: string, name: string): Promise<void> {
  store.db.run(
    "INSERT INTO nodes(id, name, kind, path) VALUES (?, ?, 'file', ?) ON CONFLICT(name) DO UPDATE SET kind = 'file', path = excluded.path",
    [ulid(), name, path],
  );
  await persist(store);
}

/**
 * 아직 없는 관계만 — 같은 논리 키의 엣지가 이미 있거나, 사람이 그 쌍의 관계를 정해 둔(`by:user`) 것은 뺀다.
 * 위키링크를 전문에서 다시 세울 때 사람이 고른 동사 옆에 「연관」이 되살아나지 않게 한다. 읽기뿐이다.
 */
export function missingEdges(store: GraphStore, edges: readonly EdgeWrite[]): EdgeWrite[] {
  return edges.filter((e) => {
    const s = resolveNodeId(store.db, e.s.trim());
    const o = resolveNodeId(store.db, e.o.trim());
    if (s === null || o === null) return true;
    return (
      one(store.db, "SELECT id FROM edges WHERE s = ? AND o = ? AND (by = 'user' OR (v = ? AND src_note IS ?)) LIMIT 1", [
        s,
        o,
        e.v,
        e.src.note,
      ]) === null
    );
  });
}

/** 추출이나 사람이 세운 관계가 하나라도 있는 출처 노트 — 위키링크만 있는 노트는 들지 않는다. */
export function notesWithRelations(store: GraphStore): Set<string> {
  const rows = store.db.exec(
    "SELECT DISTINCT src_note FROM edges WHERE src_note IS NOT NULL AND (origin <> 'wikilink' OR by = 'user')",
  );
  return new Set((rows[0]?.values ?? []).map((r) => String(r[0])));
}

/**
 * 메모리 사본 (ISSUE-1514) — 저장 자리가 없는 작업본. 묶음으로 나눈 색인이 다음 묶음의 별칭 사전을 여기서 읽는다:
 * 열린 정본은 주행이 끝날 때까지 그대로다. `from` 이 없으면 빈 것이다.
 */
export async function scratchStore(io: FileIo, from: GraphStore | null): Promise<GraphStore> {
  const SQL = await loadSqlJs();
  return { db: from === null ? newDb(SQL) : addAdditive(new SQL.Database(from.db.export())), io, path: null };
}

// 재색인 — 작업본을 채운 뒤 정본을 원자 교체하고 버전을 meta 에 박는다 (이슈 AC7). 작업본은 빈
// 것이 기본이고, `from` 을 주면 그 정본의 사본이다 — 사람의 판단을 지고 가는 재색인이 쓴다.
export async function rebuild(
  io: FileIo,
  vaultDir: string,
  versions: { registry: number; prompt: string },
  fill: (work: GraphStore) => Promise<void> | void,
  from: GraphStore | null = null,
): Promise<GraphStore> {
  const SQL = await loadSqlJs();
  const home = await resolveHome(io, vaultDir); // 지정 홈 소실이면 여기서 선다 — 재색인도 홈을 되살리지 않는다
  const db = from === null ? newDb(SQL) : addAdditive(new SQL.Database(from.db.export()));
  const work: GraphStore = { db, io, path: null };
  await fill(work);
  work.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('registry_version', ?)", [
    String(versions.registry),
  ]);
  work.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('prompt_version', ?)", [
    versions.prompt,
  ]);
  work.path = `${home.dir}/${DB_FILE}`;
  await persist(work);
  return work;
}

// ---- 정규화(F3)의 정본 면 — 별칭 축적·분리 박제·사전 적재 (#9) ----
// 판정 로직은 normalize.ts(허브 면, 무상태) 에 있고, 여기는 그 입출력이 앉는 자리다.

export interface DictionaryNode {
  name: string;
  aliases: string[];
  /**
   * 연결 차수 (ISSUE-554) — 판정 후보 동률의 보조 축: 같은 어휘 유사라면 허브(고차수) 쪽이
   * 후보에 남아야 조망을 가장 크게 바꾸는 병합이 상한에 밀리지 않는다. 선택 칸 — 문맥 보강
   * 노드·구 사전에는 없고, 그때는 0 으로 읽는다.
   */
  degree?: number;
}

// 허브는 무상태라 사전이 요청에 실려 간다 — 출처는 언제나 정본이다 (설계 결정 ⓐ).
export interface NormalizationDictionary {
  nodes: DictionaryNode[];
  distinctions: [string, string][]; // 사용자 분리 판정 — 사전순 쌍
}

const orderPair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

export function loadDictionary(store: GraphStore): NormalizationDictionary {
  const byId = new Map<string, DictionaryNode>();
  const nodes: DictionaryNode[] = [];
  const nodeStmt = store.db.prepare("SELECT id, name FROM nodes ORDER BY name");
  while (nodeStmt.step()) {
    const row = nodeStmt.getAsObject();
    const node: DictionaryNode = { name: row.name as string, aliases: [] };
    byId.set(row.id as string, node);
    nodes.push(node);
  }
  nodeStmt.free();
  // 차수 (ISSUE-554) — mapOf(#546)와 같은 한 패스 집계: 상관 서브쿼리는 O(노드×엣지)다.
  const degStmt = store.db.prepare(
    "SELECT id, COUNT(*) AS c FROM (SELECT s AS id FROM edges UNION ALL SELECT o AS id FROM edges WHERE o <> s) GROUP BY id",
  );
  while (degStmt.step()) {
    const row = degStmt.getAsObject();
    const node = byId.get(row.id as string);
    if (node !== undefined) node.degree = row.c as number;
  }
  degStmt.free();
  const aliasStmt = store.db.prepare("SELECT node_id, alias FROM aliases ORDER BY alias");
  while (aliasStmt.step()) {
    const row = aliasStmt.getAsObject();
    byId.get(row.node_id as string)?.aliases.push(row.alias as string);
  }
  aliasStmt.free();
  const distinctions: [string, string][] = [];
  const dStmt = store.db.prepare("SELECT a, b FROM distinctions ORDER BY a, b");
  while (dStmt.step()) {
    const row = dStmt.getAsObject();
    distinctions.push([row.a as string, row.b as string]);
  }
  dStmt.free();
  return { nodes, distinctions };
}

// 병합이 보존하는 표기들 — 별칭이 다른 노드에 이미 매였으면 거부한다 (해석 모호 금지).
export async function recordAliases(
  store: GraphStore,
  pairs: readonly { node: string; alias: string }[],
): Promise<void> {
  const problems: string[] = [];
  const codes: ProblemCode[] = [];
  for (const [i, p] of pairs.entries()) {
    const alias = p.alias.trim();
    const node = p.node.trim();
    if (alias.length === 0 || node.length === 0) {
      problems.push(`aliases[${i}] 의 node·alias 는 비어 있을 수 없다`);
      continue;
    }
    if (alias === node) continue; // 자기 표기는 별칭이 아니다
    const nodeId = resolveNodeId(store.db, node);
    const aliasOwner = resolveNodeId(store.db, alias);
    if (aliasOwner !== null && aliasOwner !== (nodeId ?? "")) {
      problems.push(`aliases[${i}] 의 표기 「${alias}」 는 이미 다른 노드에 매여 있다`);
      codes.push({ code: "aliasTaken", values: { alias } });
    }
  }
  if (problems.length > 0) throw new StoreError(problems, codes);

  const db = store.db;
  db.exec("BEGIN");
  try {
    for (const p of pairs) {
      const alias = p.alias.trim();
      const node = p.node.trim();
      if (alias === node) continue;
      const nodeId = ensureNodeId(db, node);
      db.run("INSERT OR IGNORE INTO aliases(node_id, alias) VALUES (?, ?)", [nodeId, alias]);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
}

// 사용자 분리 판정의 박제 — 이 쌍은 다시 병합 제안되지 않는다 (이슈 #9 AC5).
export async function recordDistinction(store: GraphStore, a: string, b: string): Promise<void> {
  const [x, y] = orderPair(a.trim(), b.trim());
  if (x.length === 0 || y.length === 0 || x === y) {
    throw new StoreError(["분리 판정은 서로 다른 두 표기여야 한다"]);
  }
  store.db.run("INSERT OR IGNORE INTO distinctions(a, b) VALUES (?, ?)", [x, y]);
  await persist(store);
}

// ---- 투영 상태의 정본 면 (F9·F10) — 설계 결정 ⓒ: 투영 상태는 사용자 자리다 (#14) ----
// 원격 id 매핑과 실패 기록이 앉는 자리. 출고 판정 로직은 notion.ts(허브 면, 무상태)에 있다.

export type ProjectionDest = "notion" | "postgres";

// 투영 로컬 id 어휘 — 목적지 공통: projections.local_id 한 네임스페이스에 노드·엣지가 같이
// 서므로 접두사로 가른다. 제거 때 어느 쪽 원격 객체인지도 이 접두사가 말한다.
// ---- 공유 1비트 (ISSUE-234 · 질의 모델 #191 ⑦) — 판단 레이어: 재추출로 되살아나지 않는
// 명시 행위라 정본 테이블에 산다. 기본 비공유 — 비트가 없으면 조직 합집합(org-graph.ts)에
// 어떤 행도 실리지 않는다. 철회의 실체는 삭제 하나다: 합집합이 질의 시마다 재검사하므로
// (#191 ①·④ 「질의는 항상 현재 비트를 본다」) 별도 전파·sweep 창이 없다 ----

export type ShareKind = "note" | "node";

export interface ShareRecord {
  kind: ShareKind;
  ref: string;
  sharedAt: string;
}

export async function markShared(store: GraphStore, kind: ShareKind, ref: string, now: string): Promise<void> {
  const r = ref.trim();
  if (r.length === 0) throw new StoreError(["공유 대상이 비어 있다"]);
  if (kind === "node") {
    if (!one(store.db, "SELECT 1 AS ok FROM nodes WHERE id = ?", [r])) {
      throw new StoreError([`공유할 노드가 없다: ${r}`]);
    }
  } else if (isTrackerNotePath(r)) {
    // ⛔ 트래커 유래 노트는 공유로 나가지 않는다 (ISSUE-1176 — #1167). 원본이 그 사람에게만 보여 준
    //    것이고, 공유는 원본 권한 밖의 멤버에게 닿는 유일한 경로다. 옛 행은 sharedProjection 이 거른다.
    throw new StoreError([`이슈 트래커에서 가져온 노트는 공유할 수 없다: ${r}`], [{ code: "shareTracker" }]);
  } else if (isDocumentNotePath(r)) {
    // ⛔ 문서류 유래 노트도 같다 (ISSUE-1188 — #1182 「셋 다 같게」). 본인 연결로 좁힌 범위가 공유 한 번에 풀린다.
    throw new StoreError([`연결한 문서 소스에서 가져온 노트는 공유할 수 없다: ${r}`], [{ code: "shareDocument" }]);
  } else if (isUnshareableNotePath(r)) {
    // ⛔ Slack 에서 남긴 스레드도 같다 (ISSUE-1764 — #1414): 그 채널을 볼 수 없는 멤버에게 닿는다. 전에는
    //    투영만 걸렀고 표시는 섰다. 트래커 · 문서류는 위에서 걸렸으니 여기 닿는 것은 Slack 하나다.
    throw new StoreError([`Slack 에서 남긴 스레드는 공유할 수 없다: ${r}`], [{ code: "shareSlack" }]);
  } else if (
    !one(store.db, "SELECT 1 AS ok FROM edges WHERE src_note = ?", [r]) &&
    !one(store.db, "SELECT 1 AS ok FROM nodes WHERE path = ?", [r])
  ) {
    throw new StoreError([`공유할 노트가 그래프에 없다: ${r}`], [{ code: "shareNotInGraph", values: { path: r } }]);
  }
  store.db.run("INSERT INTO shares(kind, ref, shared_at) VALUES (?,?,?) ON CONFLICT(kind, ref) DO UPDATE SET shared_at = excluded.shared_at", [
    kind,
    r,
    now,
  ]);
  await persist(store);
}

export async function retractShare(store: GraphStore, kind: ShareKind, ref: string): Promise<void> {
  if (!one(store.db, "SELECT 1 AS ok FROM shares WHERE kind = ? AND ref = ?", [kind, ref])) {
    throw new StoreError([`철회할 공유가 없다: ${kind} ${ref}`], [{ code: "shareNotMarked", values: { path: ref } }]);
  }
  store.db.run("DELETE FROM shares WHERE kind = ? AND ref = ?", [kind, ref]);
  await persist(store);
}

/**
 * 노트가 떠난 경로의 공유 표시를 지운다 — 표시가 없는 경로는 무연산이고, 실제로 지운 경로를 돌려준다.
 * 사용자의 철회(`retractShare`)와 달리 수집이 부르는 정리라 부재가 오류가 아니다.
 */
export async function dropNoteShares(store: GraphStore, paths: Iterable<string>): Promise<string[]> {
  const gone = new Set(paths);
  const dropped = listShares(store).flatMap((s) => (s.kind === "note" && gone.has(s.ref) ? [s.ref] : []));
  if (dropped.length === 0) return [];
  for (const ref of dropped) store.db.run("DELETE FROM shares WHERE kind = 'note' AND ref = ?", [ref]);
  await persist(store);
  return dropped;
}

export function listShares(store: GraphStore): ShareRecord[] {
  const stmt = store.db.prepare("SELECT kind, ref, shared_at FROM shares ORDER BY kind, ref");
  try {
    const out: ShareRecord[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as { kind: ShareKind; ref: string; shared_at: string };
      out.push({ kind: row.kind, ref: row.ref, sharedAt: row.shared_at });
    }
    return out;
  } finally {
    stmt.free();
  }
}

export const nodeLocalId = (id: string): string => `node:${id}`;
export const edgeLocalId = (id: string): string => `edge:${id}`;

export interface ProjectionFailure {
  at: string; // 기록 시각 (ISO)
  localId: string; // 멈춘 항목
  status: number;
  retryAfterMs?: number;
}

export interface ProjectionState {
  mapping: Record<string, string>; // local_id → 원격 id
  failure: ProjectionFailure | null;
}

const failureKey = (dest: ProjectionDest): string => `projection:${dest}:failure`;

export function loadProjection(store: GraphStore, dest: ProjectionDest): ProjectionState {
  const mapping: Record<string, string> = {};
  const stmt = store.db.prepare("SELECT local_id, remote_id FROM projections WHERE dest = ?");
  try {
    stmt.bind([dest]);
    while (stmt.step()) {
      const row = stmt.getAsObject();
      mapping[row.local_id as string] = row.remote_id as string;
    }
  } finally {
    stmt.free();
  }
  const row = one(store.db, "SELECT value FROM meta WHERE key = ?", [failureKey(dest)]);
  if (row === null) return { mapping, failure: null };
  try {
    return { mapping, failure: JSON.parse(row.value as string) as ProjectionFailure };
  } catch {
    throw new StoreError([`투영 실패 기록이 손상됐다 (${failureKey(dest)}) — 임의 보정 0`]);
  }
}

// 출고 결과의 반영 — 새 매핑·동기 시각·제거·실패 기록을 한 트랜잭션으로 박는다 (이슈 #14 AC1).
// 성공 반영은 실패 기록을 지운다: 남은 실패 기록 = 재개할 일이 있다는 뜻 (AC3).
export interface ProjectionOutcome {
  newMappings: { localId: string; remoteId: string }[];
  syncedLocalIds: string[];
  removedLocalIds: string[];
  failure: ProjectionFailure | null;
}

export async function recordProjectionResult(
  store: GraphStore,
  dest: ProjectionDest,
  outcome: ProjectionOutcome,
  now: string,
): Promise<void> {
  const db = store.db;
  db.exec("BEGIN");
  try {
    for (const m of outcome.newMappings) {
      db.run(
        "INSERT OR REPLACE INTO projections(dest, local_id, remote_id, synced_at) VALUES (?, ?, ?, ?)",
        [dest, m.localId, m.remoteId, now],
      );
    }
    for (const localId of outcome.syncedLocalIds) {
      db.run("UPDATE projections SET synced_at = ? WHERE dest = ? AND local_id = ?", [
        now,
        dest,
        localId,
      ]);
    }
    for (const localId of outcome.removedLocalIds) {
      db.run("DELETE FROM projections WHERE dest = ? AND local_id = ?", [dest, localId]);
    }
    if (outcome.failure) {
      db.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", [
        failureKey(dest),
        JSON.stringify(outcome.failure),
      ]);
    } else {
      db.run("DELETE FROM meta WHERE key = ?", [failureKey(dest)]);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
}

// 자동 병합의 분리 — 별칭을 떼고 판정을 박제한다. 분리 확정 UI 와 엣지 재귀속은 검토 큐(S2) 몫.
export async function splitAlias(store: GraphStore, node: string, alias: string): Promise<void> {
  const nodeId = resolveNodeId(store.db, node.trim());
  if (nodeId === null) throw new StoreError([`분리할 노드가 없다: ${node}`]);
  const db = store.db;
  db.exec("BEGIN");
  try {
    db.run("DELETE FROM aliases WHERE node_id = ? AND alias = ?", [nodeId, alias.trim()]);
    if (db.getRowsModified() === 0) {
      throw new StoreError([`노드 「${node}」 에 별칭 「${alias}」 가 없다 — 분리할 병합이 없다`]);
    }
    const [x, y] = orderPair(node.trim(), alias.trim());
    db.run("INSERT OR IGNORE INTO distinctions(a, b) VALUES (?, ?)", [x, y]);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  await persist(store);
}
