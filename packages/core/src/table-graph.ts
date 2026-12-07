// 표 → 그래프 적용 — [ISSUE-679](https://github.com/Moayo-app/OntoFlow/issues/679) ② 의 서버 면.
//
// 브라우저가 표를 읽어(`table-source.ts`) **노드 이름과 키-값만** 올리고, 이 모듈이 그것을
// 정본에 앉힌다. 둘을 가른 이유는 #672 의 규율 그대로다 — 허브는 바이너리를 받지 않는다.
//
// ⭐ 관계 승격의 판정이 **여기** 있는 이유: 「다른 엔터티를 가리키는 듯한 칼럼」은 그래프를
//    봐야 안다. 브라우저는 표 한 장만 보지만 서버는 정본 전체를 본다 — 「담당」 칼럼의 값이
//    이미 노드로 선 이름들이면 그게 가리킴의 실측이고, 표 안의 다른 행을 가리키는 「상위」
//    칼럼도 같은 셈에 잡힌다(행들이 먼저 노드로 섰으므로).
// ⛔ **자동 승격 0** (#540 판정 그대로) — 이 모듈은 엣지를 **세우지 않는다**. 후보를 검토함에
//    올릴 뿐이고, 엣지는 사람이 수락할 때 비로소 선다(`acceptTableEdges`).
import { mergeNodeProps, parseNodeProps, propsWriteProblems, serializeNodeProps, type PropValue } from "./node-props.js";
import { FALLBACK_VERB_ID } from "./registry.js";
import { StoreError, type GraphStore } from "./store.js";

/** 한 번에 들일 수 있는 행(= 노드) 수 — 대량 생성 가드의 정본. 화면·서버가 같은 수를 쓴다. */
export const TABLE_MAX_ROWS = 1000;

/** 올라오는 꼴 — 이름과 키-값뿐이다(파일도 바이너리도 오지 않는다). */
export interface TableNodeInput {
  name: string;
  props: Record<string, PropValue>;
}

export interface TableApplyResult {
  /** 새로 선 노드 수 · 이미 있어 속성만 더해진 노드 수. */
  created: number;
  updated: number;
  /** 세운 속성 키 전부(정렬) — 「속성 M종」의 사후 실측. */
  propKeys: string[];
  /**
   * 이번에 **새로 선** 노드 이름 (ISSUE-1272) — 소스 가져오기의 표가 「그 파일이 만든 노드」를 기억하는 재료다.
   * 이미 있어 속성만 더해진 노드는 들지 않는다(그 노드는 그 파일의 것이 아니다).
   */
  createdNames: string[];
}

function one(store: GraphStore, sql: string, params: unknown[]): Record<string, unknown> | null {
  const stmt = store.db.prepare(sql);
  try {
    stmt.bind(params as never);
    return stmt.step() ? stmt.getAsObject() : null;
  } finally {
    stmt.free();
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 노드 id — store.ts 의 ulid 와 같은 꼴(그 함수는 모듈 바깥으로 나오지 않는다). */
function tableUlid(now = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (let i = 0; i < 16; i++) out += CROCKFORD[(rand[i] as number) % 32];
  return time + out;
}

/**
 * 표의 행들을 노드 + 속성으로 앉힌다. 같은 이름이 이미 있으면 **노드를 만들지 않고 속성만
 * 병합**한다(표가 기존 그래프를 쪼개지 않는다 — 이름이 곧 동일성이라는 정본의 규칙 그대로).
 *
 * ⚠️ 종류는 `concept` 다 — 파일 노드는 vault 파일 1:1 의 자리라(설계 결정 ⓑ) 표의 행이
 *    가져갈 꼴이 아니다. 기존 파일 노드와 이름이 같으면 그 노드에 속성만 더한다(승격·강등 0).
 * ⚠️ 디스크 반영(`persist`)은 호출부 몫이다 — 1,000행이 파일을 1,000번 쓰지 않게.
 */
export function applyTableNodes(store: GraphStore, nodes: readonly TableNodeInput[]): TableApplyResult {
  if (nodes.length > TABLE_MAX_ROWS) {
    throw new StoreError([`한 번에 들일 수 있는 행은 ${String(TABLE_MAX_ROWS)}개까지다 (받은 행 ${String(nodes.length)}개)`]);
  }
  const keys = new Set<string>();
  const createdNames: string[] = [];
  let created = 0;
  let updated = 0;
  store.db.exec("BEGIN");
  try {
    for (const input of nodes) {
      const name = input.name.trim();
      if (name === "") throw new StoreError(["노드 이름이 비어 있는 행이 있다"]);
      const merged = mergeNodeProps({}, input.props);
      const problems = propsWriteProblems(merged);
      if (problems.length > 0) throw new StoreError([`「${name}」 의 속성이 꼴을 어겼다`, ...problems]);
      for (const key of Object.keys(merged)) keys.add(key);

      const row = one(store, "SELECT id, props FROM nodes WHERE name = ?", [name]);
      if (row === null) {
        store.db.run("INSERT INTO nodes(id, name, kind, props) VALUES (?,?,'concept',?)", [
          tableUlid(),
          name,
          serializeNodeProps(merged),
        ]);
        created++;
        createdNames.push(name);
        continue;
      }
      const next = mergeNodeProps(parseNodeProps(row.props as string), merged);
      const after = propsWriteProblems(next);
      if (after.length > 0) throw new StoreError([`「${name}」 의 속성이 상한을 넘는다`, ...after]);
      store.db.run("UPDATE nodes SET props = ? WHERE id = ?", [serializeNodeProps(next), row.id as string]);
      updated++;
    }
    store.db.exec("COMMIT");
  } catch (e) {
    store.db.exec("ROLLBACK"); // 한 행이 틀리면 표 전체가 서지 않는다 — 반쯤 들어온 표가 제일 나쁘다
    throw e;
  }
  return { created, updated, propKeys: [...keys].sort(), createdNames };
}

/**
 * 표가 만든 노드 걷기 (ISSUE-1272 — Henry 판정 2026-12-06 「내가 만든 것만 걷기」). 소스 가져오기의 표를 다른 선택
 * (방향 · 이름 열)으로 다시 읽으면, 앞선 읽기가 **새로 세웠고** 새 읽기에는 없는 노드를 지운다 — 잘못 읽어 선
 * 「이름」「소속」 같은 노드가 그래프에 남지 않게.
 * ⚠️ 손이 닿은 노드는 남긴다 — 관계가 하나라도 있거나(사람이 수락한 것 · 추출이 건 것) 별칭 · 공유 표시 · 분리 판정이 있으면
 *    지우지 않는다. 파일 노드도 아니다(개념 노드만). 이미 있던 노드에 더해진 속성은 건드리지 않는다.
 * ⚠️ 디스크 반영(`persist`)은 호출부 몫이다. 돌려주는 것은 실제로 지운 이름이다.
 */
export function retractTableNodes(store: GraphStore, names: readonly string[]): string[] {
  const removed: string[] = [];
  store.db.exec("BEGIN");
  try {
    for (const name of names) {
      const row = one(store, "SELECT id FROM nodes WHERE name = ? AND kind = 'concept'", [name]);
      if (row === null) continue;
      const id = row.id as string;
      if (one(store, "SELECT 1 AS hit FROM edges WHERE s = ? OR o = ? LIMIT 1", [id, id]) !== null) continue;
      if (one(store, "SELECT 1 AS hit FROM aliases WHERE node_id = ? LIMIT 1", [id]) !== null) continue;
      if (one(store, "SELECT 1 AS hit FROM shares WHERE kind = 'node' AND ref = ? LIMIT 1", [id]) !== null) continue;
      if (one(store, "SELECT 1 AS hit FROM distinctions WHERE a = ? OR b = ? LIMIT 1", [name, name]) !== null) continue;
      store.db.run("DELETE FROM nodes WHERE id = ?", [id]);
      removed.push(name);
    }
    store.db.exec("COMMIT");
  } catch (e) {
    store.db.exec("ROLLBACK");
    throw e;
  }
  return removed;
}

/** 검토함에 오르는 **칼럼 단위** 후보 — 행 단위면 1,000장의 카드가 된다. */
export interface TableEdgeCandidate {
  /** 칼럼 이름 = 관계의 동사 원문(moayo-hq#271 「동사 원문 보존」). */
  column: string;
  /** 값이 노드로 실재하는 (주어, 목적어) 쌍 — 수락하면 이 쌍들이 엣지가 된다. */
  pairs: { s: string; o: string }[];
  /** 그 칼럼의 값이 있는 행 수 — `pairs.length / rows` 가 가리킴의 농도다. */
  rows: number;
}

/**
 * 엣지 후보 — 「이 칼럼의 값이 **이미 노드인가**」의 셈뿐이다. 추측이 없다: 이름이 그래프에
 * 있으면 가리킴이고, 없으면 그냥 값이다(그 값도 속성으로 이미 남아 있으므로 잃는 것은 없다).
 *
 * 문턱 둘 — 농도 `ratio` 이상이고 쌍이 둘 이상. 하나뿐인 우연의 일치로 카드를 만들지 않는다.
 * ⚠️ 자기 자신을 가리키는 쌍(s === o)은 뺀다 — 정보 0 이고 지도에서 자기 고리로만 보인다.
 */
export function tableEdgeCandidates(
  store: GraphStore,
  nodes: readonly TableNodeInput[],
  ratio = 0.5,
): TableEdgeCandidate[] {
  const known = new Set<string>();
  const stmt = store.db.prepare("SELECT name FROM nodes");
  try {
    while (stmt.step()) known.add(stmt.getAsObject().name as string);
  } finally {
    stmt.free();
  }

  const byColumn = new Map<string, { pairs: { s: string; o: string }[]; rows: number }>();
  for (const node of nodes) {
    for (const key of Object.keys(node.props)) {
      const bucket = byColumn.get(key) ?? { pairs: [], rows: 0 };
      bucket.rows++;
      const value = node.props[key];
      const target = typeof value === "string" ? value.trim() : "";
      if (target !== "" && target !== node.name && known.has(target)) bucket.pairs.push({ s: node.name, o: target });
      byColumn.set(key, bucket);
    }
  }

  const out: TableEdgeCandidate[] = [];
  for (const [column, bucket] of byColumn) {
    if (bucket.pairs.length >= 2 && bucket.pairs.length >= bucket.rows * ratio) {
      out.push({ column, pairs: bucket.pairs, rows: bucket.rows });
    }
  }
  // 결정적 순서 — 가리킴이 많은 칼럼이 카드 앞에 선다(사람이 먼저 보는 것이 큰 것이게).
  out.sort((a, b) => b.pairs.length - a.pairs.length || a.column.localeCompare(b.column));
  return out;
}

/**
 * 후보 수락 — 비로소 엣지가 선다. 동사는 **폴백(연관)** 이고 `fallback` 비트가 켜진다:
 * 칼럼 이름(「담당」·「소속」)은 등록부 밖 말이라 닫힌 동사로 바로 앉힐 수 없고, 등록부에
 * 올리는 길은 동사 제안의 수명주기(registry.ts)가 따로 진다 — 여기서 새 동사를 만들지 않는
 * 것이 「닫힌 동사의 그래프」를 지키는 자리다.
 *
 * `by: "user"` — 사람이 수락한 관계다(충돌에서 자동에 지지 않는다 · #271 결의 10).
 * 같은 논리 엣지가 이미 있으면 건너뛴다(유일 색인이 무는 자리를 미리 비껴간다).
 */
export function acceptTableEdges(
  store: GraphStore,
  pairs: readonly { s: string; o: string }[],
): { added: number; skipped: number } {
  const idOf = (name: string): string | null => {
    const row = one(store, "SELECT id FROM nodes WHERE name = ?", [name]);
    return row === null ? null : (row.id as string);
  };
  let added = 0;
  let skipped = 0;
  store.db.exec("BEGIN");
  try {
    for (const pair of pairs) {
      const s = idOf(pair.s);
      const o = idOf(pair.o);
      if (s === null || o === null || s === o) {
        skipped++; // 수락 전에 이름이 사라졌거나(병합·재색인) 자기 지시다
        continue;
      }
      const seen = one(store, "SELECT id FROM edges WHERE s = ? AND v = ? AND o = ? AND src_note IS NULL", [
        s,
        FALLBACK_VERB_ID,
        o,
      ]);
      if (seen !== null) {
        skipped++;
        continue;
      }
      store.db.run(
        "INSERT INTO edges(id, s, v, o, confidence, fallback, by, src_note, src_lost, origin) VALUES (?,?,?,?,1,1,'user',NULL,0,'manual')",
        [tableUlid(), s, FALLBACK_VERB_ID, o],
      );
      added++;
    }
    store.db.exec("COMMIT");
  } catch (e) {
    store.db.exec("ROLLBACK");
    throw e;
  }
  return { added, skipped };
}
