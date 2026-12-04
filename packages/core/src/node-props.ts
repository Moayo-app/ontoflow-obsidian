// 노드 속성 — [ISSUE-679](https://github.com/Moayo-app/OntoFlow/issues/679) ① 「속성 축 깨우기」.
//
// 관계 모델 결의([moayo-hq#271](https://github.com/Moayo-app/moayo-hq/issues/271))의 「**속성은
// 노드 키-값**」이 앉는 자리다. 상위분류 다섯(분류 is-a · 구성 part-of · 인과 · 순차 · 연관)은
// 노드 **사이**의 사실이고, 그 다섯으로 말할 수 없는 「그 노드 자체의 값」(상태·분류·날짜·수량)이
// 여기 선다. 스키마(`store.ts` 의 `nodes.props TEXT NOT NULL DEFAULT '{}'`)는 처음부터 있었고
// **채우는 쪽도 읽는 쪽도 0** 이었다 — 이 모듈이 그 두 길이다.
//
// ⭐ **속성은 엣지가 아니다.** 지도(`mapOf`)의 차수 셈·힘 배치·동사 라벨 경쟁(#649)에 속성이
// 끼는 줄이 한 줄도 없다 — 늘어나는 것은 노드 상세의 줄 수뿐이다. 그래서 표 소스(#679 ②)가
// 1,000행 × 20칼럼을 들여도 지도의 가독은 그대로다: **이 분리가 표를 들이는 안전장치**다.
// (가독 오염의 계보는 #519·#649 — 거기서 다룬 것은 전부 엣지와 그 라벨이다.)
//
// ⚠️ **읽기는 관용, 쓰기는 엄격** (설계 결정). 정본은 사용자 소유이고 손편집이 항상 이긴다
// (#271 결의 10) — 손으로 적힌 `props` 가 꼴을 어겼다고 그래프 **전체** 열람이 422 로 막히면
// 그건 수리가 아니라 벽돌이다. 그래서 정본 행 검증(`assertCanonicalRows`)에 속성 항을 **넣지
// 않는다**: 깨진 값은 `parseNodeProps` 가 조용히 떨어뜨리고 나머지 키는 그대로 보인다. 반대로
// 우리 코드가 **쓰는** 자리는 상한까지 전부 미리 검사한다(`propsWriteProblems`) — 들어온 뒤
// 못 고치는 오염을 들어오기 전에 세운다.
import type { GraphStore } from "./store.js";
import { StoreError } from "./store.js";

/** 속성 값 — 스칼라뿐이다. 중첩은 「키-값」이 아니라 또 하나의 그래프라서 받지 않는다. */
export type PropValue = string | number | boolean;

/** 한 노드의 속성 — 키 → 스칼라. 빈 객체가 「속성 없음」의 꼴이다. */
export type NodeProps = Record<string, PropValue>;

/** 쓰기 상한 — 한 노드의 키 수. 표 한 장의 칼럼 수 상한이기도 하다 (#679 ② 미리보기의 분모). */
export const PROP_KEYS_CAP = 64;
/** 쓰기 상한 — 키 글자 수. 화면 한 줄의 좌변이 끝없이 길어지지 않게. */
export const PROP_KEY_CHARS_CAP = 80;
/** 쓰기 상한 — 값 글자 수. 셀에 문단이 들어 있으면 그건 속성이 아니라 노트다. */
export const PROP_VALUE_CHARS_CAP = 400;

const isScalar = (v: unknown): v is PropValue =>
  typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

/**
 * 관용 읽기 — 어떤 쓰레기가 들어와도 던지지 않는다. 비객체·깨진 JSON 은 `{}`, 스칼라가
 * 아닌 값(중첩·배열·null·NaN)은 그 키만 떨어뜨린다. 키는 사전순으로 돌아온다(결정적 표시).
 */
export function parseNodeProps(text: string | null | undefined): NodeProps {
  if (text === null || text === undefined || text === "") return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: NodeProps = {};
  for (const key of Object.keys(raw as Record<string, unknown>).sort()) {
    if (key === "") continue;
    const value = (raw as Record<string, unknown>)[key];
    if (isScalar(value)) out[key] = value;
  }
  return out;
}

/** 쓰기 직렬화 — 키 정렬이라 같은 속성은 같은 바이트다(덤프 결정성 · 디프 노이즈 0). */
export function serializeNodeProps(props: NodeProps): string {
  const sorted: NodeProps = {};
  for (const key of Object.keys(props).sort()) sorted[key] = props[key] as PropValue;
  return JSON.stringify(sorted);
}

/** 쓰기 검증 — 꼴과 상한을 전부 짚는다. 빈 배열이면 쓸 수 있다. */
export function propsWriteProblems(props: NodeProps): string[] {
  const problems: string[] = [];
  const keys = Object.keys(props);
  if (keys.length > PROP_KEYS_CAP) {
    problems.push(`속성 키가 ${String(keys.length)}개다 — 한 노드의 상한은 ${String(PROP_KEYS_CAP)}개다`);
  }
  for (const key of keys) {
    if (key.trim() === "") problems.push("속성 키가 비어 있다");
    else if (key.length > PROP_KEY_CHARS_CAP) {
      problems.push(`속성 키가 ${String(PROP_KEY_CHARS_CAP)}자를 넘는다: ${key.slice(0, 20)}…`);
    }
    const value = props[key];
    if (!isScalar(value)) {
      problems.push(`속성 「${key}」 의 값이 스칼라가 아니다 — 문자열·수·참거짓만 받는다`);
    } else if (typeof value === "string" && value.length > PROP_VALUE_CHARS_CAP) {
      problems.push(`속성 「${key}」 의 값이 ${String(PROP_VALUE_CHARS_CAP)}자를 넘는다`);
    }
  }
  return problems;
}

/**
 * 병합 — 패치가 이긴다. `null` 은 **그 키의 삭제**다(값으로서의 null 은 받지 않으므로 뜻이
 * 겹치지 않는다). 전체 교체가 아니라 병합인 것이 기본인 이유: 한 소스(표 한 장)가 다른
 * 소스가 세운 키를 쓸어 내지 않는다.
 *
 * ⚠️ 키별 출처(by:auto/user)는 **아직 두지 않는다** — #271 결의 10 의 「사용자 편집 항상
 * 승」은 엣지에서 `by` 열로 집행되는데, 속성의 첫 생산자(#679 ② 표 매핑)는 **사람이 확정해
 * 들이는** 길이라 자동이 사람을 덮는 경로가 아직 없다. 추출이 속성을 낳게 되는 날(LLM 계약
 * 변경 — 별건) 그때 출처 열이 필요해지고, 그 전에 넣는 중첩 꼴은 「속성은 키-값」 결의를
 * 앞서 깨는 것이다.
 */
export function mergeNodeProps(base: NodeProps, patch: Readonly<Record<string, PropValue | null>>): NodeProps {
  const out: NodeProps = { ...base };
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value === null || value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

function nodeRowOf(store: GraphStore, name: string): { id: string; props: string } | null {
  const q = name.trim();
  if (q === "") return null;
  for (const sql of [
    "SELECT id, props FROM nodes WHERE name = ?",
    "SELECT n.id AS id, n.props AS props FROM nodes n JOIN aliases a ON a.node_id = n.id WHERE a.alias = ?",
  ]) {
    const stmt = store.db.prepare(sql);
    try {
      stmt.bind([q] as never);
      if (stmt.step()) {
        const row = stmt.getAsObject();
        return { id: row.id as string, props: row.props as string };
      }
    } finally {
      stmt.free();
    }
  }
  return null;
}

/** 한 노드의 속성 — 이름 또는 별칭으로 찾는다(검색 히트가 별칭으로 와도 같은 속성이 선다). */
export function propsOf(store: GraphStore, name: string): NodeProps {
  const row = nodeRowOf(store, name);
  return row === null ? {} : parseNodeProps(row.props);
}

/**
 * 속성 쓰기 — 읽어서 병합하고 검증한 뒤 한 줄로 쓴다. 노드가 없으면 선다(속성은 노드를
 * 만들지 않는다 — 노드 생성은 추출·파일·표 매핑의 몫이고, 그 경계가 흐려지면 오타 키 하나가
 * 유령 노드를 낳는다). 디스크 반영은 호출부의 `persist` 몫이다 — 표 한 장이 노드 수백 개의
 * 속성을 세우는 동안 파일을 수백 번 쓰지 않게 (#679 ② 의 묶음 경로).
 */
export function writeNodeProps(
  store: GraphStore,
  name: string,
  patch: Readonly<Record<string, PropValue | null>>,
): NodeProps {
  const row = nodeRowOf(store, name);
  if (row === null) throw new StoreError([`그 이름의 노드가 없다: ${name}`]);
  const merged = mergeNodeProps(parseNodeProps(row.props), patch);
  const problems = propsWriteProblems(merged);
  if (problems.length > 0) throw new StoreError(problems);
  store.db.run("UPDATE nodes SET props = ? WHERE id = ?", [serializeNodeProps(merged), row.id]);
  return merged;
}

/** 표시용 한 쌍 — 합집합(병존)에서는 같은 키가 값마다 한 줄로 선다. */
export interface PropEntry {
  key: string;
  value: PropValue;
}

/**
 * 여러 출처의 속성을 표시 줄로 접는다 (조직 합집합 #214·#53 — 멤버마다 자기 그래프의 값을
 * 들고 온다). 같은 키·같은 값은 한 줄로 합쳐지고, **값이 갈리면 두 줄로 선다** — 합의는
 * 접고 불일치는 숨기지 않는다. `unionMapOf` 가 병존을 수(members)로 접고 「상세는 노드 쪽
 * 몫」이라 둔 그 상세가 여기다. 순서는 키 → 값 사전순(결정적).
 */
export function foldProps(sources: readonly string[]): PropEntry[] {
  const seen = new Map<string, PropEntry>();
  for (const text of sources) {
    const props = parseNodeProps(text);
    for (const key of Object.keys(props)) {
      const value = props[key] as PropValue;
      seen.set(`${JSON.stringify(key)}\u0000${JSON.stringify(value)}`, { key, value });
    }
  }
  return [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry);
}

/** 노드 검색 결과 한 줄 — `graph-query.ts` 의 searchNodes 와 pg-store 의 부분 적재가 같은 꼴을 낸다. */
export interface NodeHit {
  name: string;
  kind: string;
  aliases: string[];
  /** 연결 차수 — 검색 결과에서 「굵은 노드」를 먼저 보이게 하는 정렬 재료. */
  degree: number;
  /**
   * 노드 속성 (#679 ①) — 키-값. 검색 결과에서 「이게 그 노드인가」를 가르는 재료다(같은
   * 이름의 사람 둘을 소속·역할이 가른다). 정렬에는 쓰지 않는다 — 속성은 엣지가 아니라
   * 차수에 한 줄도 끼지 않는다(node-props.ts 머리주석).
   */
  props: NodeProps;
}
