// 엔터티 정규화·별칭 병합 (F3) — 필수 파이프라인 단계: #270 의 재현율 갭 0.27 이 전부
// 표면명 변형이었다 (이슈 #9 · 스펙 AC15·AC16). 판정 수단은 사전 + 엔진뿐 — 임베딩 비범위.
// 허브 면(무상태): 사전은 요청에 실려 오고, 박제·축적은 정본 면(store.ts)이 진다.
import { ENGINE_MODEL, HubError, assertEngineContract, type Engine, type EngineCall } from "./hub.js";
import type { NormalizationDictionary } from "./store.js";

// 자동 병합 임계 — 보수 기본: 오병합보다 미병합이 싸다 (스펙 AC16). 정책 설정값으로 덮어쓴다.
// 0.8 → 0.95 (ISSUE-1266 · 2026-12-07 실측): 기대 쌍 다섯은 전부 0.95 이상이고, 0.8 · 0.9 는 다른 사건을 합쳐 맞던
// 관계를 깨뜨렸다. 수치는 품질 픽스처 README 「쌍 둘 추가」.
// ⭐ 임계 미만은 **묻지도 않는다** (ISSUE-1863 — 옛 「그 구간은 정리 제안으로 간다」 개정): 별도 노드로 두고 아무것도
// 적지 않는다. 확정은 사용하는 자리에서 한다(콘솔 「비슷한 이름」 · 대화 병합).
export const AUTO_MERGE_THRESHOLD = 0.95;

export interface NormalizationRequest {
  names: string[]; // 추출 산출의 표면명들 (s·o)
  dictionary: NormalizationDictionary;
  threshold?: number;
  /**
   * 추출이 관계로 이은 이름 쌍 (ISSUE-1266) — 노트가 「Logseq 는 PKM 도구의 하나다」라고 이은 둘은 서로 다른
   * 것이다. 합치면 자기 자신을 가리키는 관계가 된다. 동사를 가리지 않는다(보수 기본 — AC16).
   */
  linked?: readonly { s: string; o: string }[];
  /**
   * 엔진에 묻지 않는 이름 (ISSUE-1952) — 업무 글에만 나온 이름이다. 사전에 있는 이름 · 별칭에는 그대로 붙고, 없으면
   * 새 노드로 선다. 까닭은 부르는 쪽(`pipeline.ts`)에 있다.
   */
  unasked?: ReadonlySet<string>;
}

export interface NameResolution {
  name: string; // 입력 표면명
  node: string; // 귀속된 노드 이름 — 미병합·신규면 자기 자신
  via: "exact" | "alias" | "merge" | "new";
  confidence?: number; // via:merge 의 판정 확신도
}

// 병합 제안의 꼴 — 정규화는 더는 세우지 않는다 (ISSUE-1863 · 그 전은 임계 미만 판정이 검토 큐(S2) 제안으로 올랐다).
// 꼴이 남는 까닭: 이미 쌓인 보류함 행과 플러그인 검토함의 옛 항목이 이 꼴이다.
export interface MergeProposal {
  kind: "merge";
  name: string;
  node: string;
  confidence: number;
}

export interface NormalizationFailure {
  name: string;
  reason: string;
}

export interface NormalizationResult {
  resolutions: NameResolution[];
  aliases: { node: string; alias: string }[]; // 병합이 보존하는 표기 — recordAliases 입력
  /** 늘 비어 있다 (ISSUE-1863) — 칸은 소비자(플러그인 · 파이프라인)의 꼴을 지키려고 남긴다. */
  proposals: MergeProposal[];
  failures: NormalizationFailure[]; // 판정 실패 기록 (AC4) — 전부 미병합으로 통과했다
}

// 판정 출력 스키마 — match 는 후보 노드 이름 아니면 null (enum 강제).
export function judgmentSchema(candidates: readonly string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      match: { enum: [...candidates, null] },
      confidence: { type: "number", minimum: 0, maximum: 1 },
    },
    required: ["match", "confidence"],
    additionalProperties: false,
  };
}

export function buildJudgmentPrompt(
  name: string,
  candidates: readonly { name: string; aliases: string[] }[],
): string {
  const lines = candidates
    .map((c) => (c.aliases.length > 0 ? `- ${c.name} (별칭: ${c.aliases.join(", ")})` : `- ${c.name}`))
    .join("\n");
  const rules = [
    "새 표기가 기존 노드와 같은 개념의 다른 표기일 때만 그 노드 이름을 match 로 낸다.",
    "의심스러우면 null 이다 — 오병합이 미병합보다 비싸다.",
    "표기가 비슷해도 다른 개념이면 null 이다.",
    "confidence 는 같은 개념이라는 확신도다.",
  ];
  return [
    "너는 지식 그래프의 엔터티 정규화 판정자다. 출력은 JSON 하나 — {match, confidence}.",
    `새 표기: 「${name}」`,
    `기존 노드:\n${lines}`,
    `규칙:\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
  ].join("\n\n");
}

// 후보 상한 (ISSUE-512) — 판정 프롬프트·스키마가 작업 사전 전체를 싣고 자라다, 775건 최초
// 색인에서 컨텍스트 상한(8k)을 넘어 뒤쪽 전 호출이 400 으로 꺾였다(2026-11-17 실측 —
// 86분간 2,019콜 거절). 어휘 유사 상위 K 만 싣는다: K 이하 사전에서는 종전과 동일하고
// (AC1~AC5 계약 무변), 거대 사전에서만 덜 비슷한 후보가 빠진다. 유사도 **바닥은 두지
// 않는다** — 어휘가 멀어도 같은 개념일 수 있다는 것이 이 단의 존재 이유라(잠↔수면),
// 어휘는 순위만 돌리고 판정은 끝까지 엔진 몫이다.
export const MAX_JUDGMENT_CANDIDATES = 16;

// 연속 실패 차단기 (ISSUE-512) — 엔진이 연속으로 거절하면(서빙 다운·전송 계약 결함) 남은
// 이름을 판정 없이 보수 통과시킨다: 수 시간의 거절 두들김 대신 몇 초의 완주다. 성공 하나가
// 카운터를 끊으므로 일시 장애는 스스로 복귀한다.
export const ENGINE_FAILURE_FUSE = 10;

// 표면 꼴 가드 (ISSUE-554) — 파일 경로·URL·백틱 코드 꼴은 평문 개념과 같은 종이 아니다.
// 실측(2026-11-18 라이브 그래프): 「Henry 판정 2026-11-03」 노드에 `packages/core/src/plans.ts`
// 가 별칭으로 붙었다 — 경로를 품은 수다스러운 표기가 먼저 별칭이 되자, 그 안의 경로 조각이
// 포함 유사(0.5)로 딸려 온 연쇄다. 꼴이 다르면 어휘가 아무리 비슷해도 후보가 아니다 —
// 같은 꼴끼리(경로↔경로·평문↔평문)는 종전대로 판정에 선다.
export const CODE_SHAPE_RE = /[/\\`]|^https?:\/\//i;

// 작품 제목 꼴 가드 (ISSUE-597 후보 1) — 『』「」《》〈〉 로 싸인 표기는 평문 개념과 같은
// 종이 아니다. 축 실측(#602): 「깊은 집중」이 확신도 0.8+ 로 「『딥 워크』」에 흡수 —
// 개념↔작품은 related-to 로 이어질 관계지 한 노드가 아니다. 예외 하나 — 괄호를 벗긴 꼴이
// 같으면(『딥 워크』↔딥 워크) 같은 대상의 표기 변형이라 종전대로 판정에 선다.
export const TITLE_SHAPE_RE = /^[『「《〈].+[』」》〉]$/;

const shapeOf = (s: string): "code" | "title" | "plain" =>
  CODE_SHAPE_RE.test(s) ? "code" : TITLE_SHAPE_RE.test(s) ? "title" : "plain";

const strippedOf = (s: string): string => s.toLowerCase().replace(/\s+/g, "");
export const titleStrippedOf = (s: string): string => strippedOf(s.replace(/^[『「《〈]|[』」》〉]$/g, ""));

// 교차 스크립트 다리 (ISSUE-606) — #604 첫 재현율 실측에서 「Obsidian↔옵시디언」만 빗나갔다:
// 어휘 유사(바이그램)가 교차 스크립트에서 정확히 0 이라, 후보 상한 컷(#512)의 유사 0 동률에서
// 가나다/알파벳 앞머리만 실리고 음차 쌍은 판정대에 서 보지도 못한다(재연으로 확정 — 후보 16
// 전부 유사 0 동률). 한글 음절을 로마자로 전개해 영문 원어 철자와 바이그램을 겹친다 —
// 옵시디언↔Obsidian·노션↔Notion·원노트↔OneNote 류의 음차 외래어 일반이 과녁이다.
// 표준 로마자 표기가 아니라 **영문 철자와의 겹침**을 노린 전개다(종성도 유성형) — 정확성이
// 아니라 유사 0 탈출이 목적이고, 순위만 돌린다: 판정은 끝까지 엔진 몫(#512 계약 무변),
// 같은 스크립트 쌍의 순위는 이 다리를 타지 않아 종전과 같다.
const RR_INITIAL = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const RR_MEDIAL = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const RR_FINAL = ["", "g", "kk", "gs", "n", "nj", "nh", "d", "l", "lg", "lm", "lb", "ls", "lt", "lp", "lh", "m", "b", "bs", "s", "ss", "ng", "j", "ch", "k", "t", "p", "h"];
const HANGUL_RE = /[가-힣]/;

export function romanizedOf(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xac00 && code <= 0xd7a3) {
      const idx = code - 0xac00;
      out += `${RR_INITIAL[Math.floor(idx / 588)]}${RR_MEDIAL[Math.floor((idx % 588) / 28)]}${RR_FINAL[idx % 28]}`;
    } else {
      out += ch;
    }
  }
  return out;
}

// 꼴 호환 — 같은 꼴끼리는 종전대로, 제목↔평문은 괄호 벗긴 꼴이 같을 때만 후보다.
function shapesCompatible(a: string, b: string): boolean {
  const sa = shapeOf(a);
  const sb = shapeOf(b);
  if (sa === sb) return true;
  if ((sa === "title" && sb === "plain") || (sa === "plain" && sb === "title")) {
    return titleStrippedOf(a) === titleStrippedOf(b);
  }
  return false;
}

// 어근 포함 변형 (ISSUE-597 후보 2 — 실측 재설계) — 「제텔카스텐」⊂「제텔카스텐 방식」꼴은
// 어느 방향으로 병합해도 본문 어휘와 어긋나는 쪽이 생긴다: 축 실측(#602)에서 방향 규칙은
// 깨짐을 옮길 뿐이었다(골드가 두 표면을 다 쓴다). 보수 기본(AC16)의 연장 — 자동 병합 0.
// ⭐ **묻지도 않는다** (ISSUE-1313 · #1312 판정 1 — 옛 「S2 제안으로만, 확정은 사람 몫」 개정): 쌍은 이미
// 따로 서 있어 카드는 그래프에 하는 일이 0 인 질문이고, 그래프 크기에 비례해 자랐다(Henry 계정 1,114 →
// 2,383 · 처리 0). 확정은 사용하는 자리에서 한다(대화 병합 #1316 · 콘솔 「비슷한 이름」 #1317). 기계는
// 묻지 않을 뿐 기록하지 않는다 — 분리 박제 0. 괄호 벗긴 꼴이 같은 표기 변형(『딥 워크』↔딥 워크)은
// 포함이 아니라 동일이라 이 갈래를 지나지 않는다.
/**
 * 표기만 다른 쌍의 열쇠 (ISSUE-1863) — 대소문자 · 띄어쓰기 · 하이픈 · 밑줄 · 제목 괄호를 걷은 꼴. 열쇠가 같고 이름이
 * 다르면 표기만 다른 쌍이다(「ontoflow」↔「OntoFlow」 · 「지식 그래프」↔「지식그래프」 · 「pull_batch」↔「pull-batch」).
 * ⛔ 자동으로 합치지 않는다 — 저장소에서 온 그래프에서는 대소문자만 다른 이름이 다른 것일 수 있다(타입과 변수).
 * 「비슷한 이름」과 대화 병합이 사람에게 보여 줄 뿐이다. 한 글자 열쇠는 뺀다(「-1」↔「1」).
 */
export const spellingKeyOf = (s: string): string => titleStrippedOf(s).replace(/[-_]/g, "");
export function isSpellingVariant(a: string, b: string): boolean {
  if (a === b) return false;
  const key = spellingKeyOf(a);
  return key.length >= 2 && key === spellingKeyOf(b);
}

export function isRootVariant(a: string, b: string): boolean {
  const x = titleStrippedOf(a);
  const y = titleStrippedOf(b);
  return x !== y && x.length !== y.length && (x.includes(y) || y.includes(x));
}

/**
 * 식별자 꼴 (ISSUE-1017 · #1016 H3) — 「ADR-0008」·「ISSUE-12」·「#123」·「v1.2.0」처럼 이름이
 * 아니라 번호인 표기. 닫힌 목록이다: 넓히면 진짜 표면 변형(「제텔카스텐」⊂「제텔카스텐 방식」)이
 * 섞인다.
 */
export const IDENTIFIER_SHAPES: readonly RegExp[] = [/^[A-Z][A-Z0-9]*-\d+$/, /^#\d+$/, /^v?\d+(\.\d+)+$/];

/**
 * 식별자 접두 변형인가 — 짧은 쪽이 식별자 꼴이고, 긴 쪽이 그 식별자 + 공백 + 꼬리다(「ADR-0008
 * 재판정」↔「ADR-0008」). 그런 쌍은 대개 같은 것이 아니라 그 식별자에 대한 사건·행위다.
 * 정규화는 이 쌍을 병합 후보로 올리지 않는다(#1019) — 엔진 호출도 제안 카드도 0 이고, 아무것도 기록하지
 * 않는다. 분해 진단(insight-breakdown.ts)은 이미 쌓인 옛 제안 행을 같은 판정으로 센다.
 */
export function isIdentifierPrefixVariant(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a.trim(), b.trim()] : [b.trim(), a.trim()];
  if (short === long || !IDENTIFIER_SHAPES.some((r) => r.test(short))) return false;
  return long.startsWith(short) && /^\s+\S/.test(long.slice(short.length));
}

const bigramsOf = (s: string): Set<string> => {
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
};

// 비교용으로 다듬은 표기 — 사전의 표기마다 한 번만 만든다 (ISSUE-1822): 이름마다 사전 전체를 다시 다듬으면
// 노드 1만에서 이름 하나에 약 19ms 가 들었다(실측 2026-12-19).
interface Spelling {
  text: string;
  grams: Set<string>;
}
interface Surface {
  plain: Spelling;
  hangul: boolean;
  shape: "code" | "title" | "plain";
  deictic: boolean;
  identifier: boolean;
  roman: () => Spelling;
}
const spellingOf = (text: string): Spelling => ({ text, grams: bigramsOf(text) });

function surfaceOf(raw: string): Surface {
  let roman: Spelling | undefined;
  return {
    plain: spellingOf(strippedOf(raw)),
    hangul: HANGUL_RE.test(raw),
    shape: shapeOf(raw),
    deictic: DEICTIC_NAME_RE.test(raw),
    identifier: IDENTIFIER_SHAPES.some((r) => r.test(raw.trim())),
    roman: () => (roman ??= spellingOf(strippedOf(romanizedOf(raw)))),
  };
}

// 포함 0.5 + 바이그램 Dice 의 최대 — 표면명 변형(띄어쓰기·어미·축약)이 높게 서는 싼 척도.
function spellingSimilarity(a: Spelling, b: Spelling): number {
  let score = a.text.length > 0 && b.text.length > 0 && (a.text.includes(b.text) || b.text.includes(a.text)) ? 0.5 : 0;
  if (a.grams.size > 0 && b.grams.size > 0) {
    let hit = 0;
    for (const g of a.grams) if (b.grams.has(g)) hit++;
    score = Math.max(score, (2 * hit) / (a.grams.size + b.grams.size));
  }
  return score;
}

function surfaceSimilarity(name: Surface, cand: Surface): number {
  if (cand.plain.text.length === 0) return 0;
  const score = spellingSimilarity(name.plain, cand.plain);
  // 교차 스크립트 다리 (ISSUE-606) — 한쪽만 한글일 때만 탄다: 같은 스크립트 쌍 순위는 무변.
  return name.hangul === cand.hangul ? score : Math.max(score, spellingSimilarity(name.roman(), cand.roman()));
}

interface Judgment {
  match: string | null;
  confidence: number;
}

function parseJudgment(text: string, candidates: ReadonlySet<string>): Judgment {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new HubError(422, [`JSON 오류: ${(e as Error).message}`]);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new HubError(422, ["AI 응답의 형식이 맞지 않습니다 (객체가 아닙니다)"]);
  }
  const { match, confidence } = doc as Record<string, unknown>;
  const problems: string[] = [];
  if (match !== null && (typeof match !== "string" || !candidates.has(match))) {
    problems.push(`match 가 후보 밖입니다: ${JSON.stringify(match)}`);
  }
  if (typeof confidence !== "number" || confidence < 0 || confidence > 1) {
    problems.push(`confidence 가 [0,1] 밖입니다: ${JSON.stringify(confidence)}`);
  }
  if (problems.length > 0) throw new HubError(422, problems);
  return { match: match as string | null, confidence: confidence as number };
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

// 별칭 사전 조회 → 미스 시 엔진 병합 판정(보수 기본). 같은 배치의 앞선 신규 노드도
// 뒤따르는 표기의 후보가 된다 — 「표면명 변형 둘」 이 한 배치로 와도 한 노드가 된다 (AC1).
/**
 * 조직 별칭 시드 (ISSUE-996 · #995 판정 2) — 워크스페이스 문맥의 추출에서 조직 등록부
 * (`org_aliases` — 정식 이름 → 변형들)를 멤버 정규화 사전에 얹는다. 회사가 LLM 으로 쉽게 쓰는
 * 용어집 CSV 가 FDE 없이도 멤버 N 명의 같은 확정 반복을 없애는 자리다.
 *
 * ⭐ 경계 (#797 ⓒ 개정): 시드는 **새로 추출되는 표기만 안내한다.** 멤버가 이미 가진 것이 항상 이긴다 —
 *   · 멤버의 노드 이름인 표기는 그 노드로 남는다(기존 노드의 이름 변경·병합 0 — 소급 0).
 *   · 멤버가 이미 어느 노드의 별칭으로 확정한 표기는 그 노드로 남는다.
 *   · 멤버의 분리 판정(distinctions) 쌍은 접지 않는다.
 * 정식 이름이 멤버의 노드면 그 노드에, 멤버의 별칭이면 그 별칭의 주인 노드에 변형을 붙이고,
 * 어느 쪽도 아니면 정식 이름으로 사전 노드를 하나 세운다(그래프에는 추출 이름이 닿을 때만 선다).
 * 순수 함수 — 입력 사전을 바꾸지 않는다. 엔진 0 · 과금 0.
 */
export function seedDictionaryWithOrgAliases(
  dictionary: NormalizationDictionary,
  orgAliases: Readonly<Record<string, readonly string[]>>,
): NormalizationDictionary {
  const nodes = dictionary.nodes.map((n) => ({ ...n, aliases: [...n.aliases] }));
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const ownerOf = new Map<string, string>(); // 멤버 별칭 → 주인 노드 (멤버 판단 — 시드가 덮지 않는다)
  for (const n of dictionary.nodes) for (const a of n.aliases) ownerOf.set(a, n.name);
  const distinct = new Set(dictionary.distinctions.map(([a, b]) => pairKey(a, b)));
  const claimed = new Set<string>([...byName.keys(), ...ownerOf.keys()]); // 이미 누군가의 표기
  for (const [rawCanonical, variants] of Object.entries(orgAliases)) {
    const canonical = rawCanonical.trim();
    if (canonical.length === 0) continue;
    const targetName = byName.has(canonical) ? canonical : (ownerOf.get(canonical) ?? canonical);
    let target = byName.get(targetName);
    for (const raw of variants) {
      const alias = raw.trim();
      if (alias.length === 0 || alias === targetName || claimed.has(alias)) continue;
      if (distinct.has(pairKey(alias, targetName)) || distinct.has(pairKey(alias, canonical))) continue;
      if (target === undefined) {
        target = { name: targetName, aliases: [] };
        nodes.push(target);
        byName.set(targetName, target);
        claimed.add(targetName);
      }
      target.aliases.push(alias);
      claimed.add(alias);
    }
  }
  return { nodes, distinctions: dictionary.distinctions };
}

interface WorkingNode {
  name: string;
  aliases: string[];
  degree?: number;
}

/**
 * 작업 사전 — 배치가 진행되며 자란다 (신규 노드·병합 별칭). 병합 후보를 고르는 자리이기도 하다.
 * 노드는 빠지지 않고 별칭은 늘기만 한다 — 그래서 유사도는 오르기만 하고, 전에 고른 후보는 그 뒤에 바뀐 노드만
 * 더해 다시 고를 수 있다(`refresh`).
 */
class WorkingDictionary {
  private readonly nodes = new Map<string, WorkingNode & { order: number }>(); // 노드명 → 노드
  private readonly aliasOf = new Map<string, string>(); // 표기 → 노드명
  private readonly distinct = new Map<string, Set<string>>(); // 표기 → 분리 박제된 상대
  private readonly changed: string[] = []; // 새로 서거나 별칭이 붙은 노드 — 순서대로
  private readonly surfaces = new Map<string, Surface>();

  constructor(dictionary: NormalizationDictionary) {
    for (const node of dictionary.nodes) {
      this.nodes.set(node.name, { ...node, aliases: [...node.aliases], order: this.nodes.get(node.name)?.order ?? this.nodes.size });
      for (const a of node.aliases) this.aliasOf.set(a, node.name);
    }
    for (const [a, b] of dictionary.distinctions) {
      this.distinct.set(a, (this.distinct.get(a) ?? new Set()).add(b));
      this.distinct.set(b, (this.distinct.get(b) ?? new Set()).add(a));
    }
  }

  has(name: string): boolean {
    return this.nodes.has(name);
  }
  ownerOf(alias: string): string | undefined {
    return this.aliasOf.get(alias);
  }
  areDistinct(a: string, b: string): boolean {
    return this.distinct.get(a)?.has(b) === true;
  }
  addNode(name: string): void {
    this.nodes.set(name, { name, aliases: [], order: this.nodes.size });
    this.changed.push(name);
  }
  addAlias(node: string, alias: string): void {
    this.nodes.get(node)?.aliases.push(alias);
    this.aliasOf.set(alias, node);
    this.changed.push(node);
  }

  // 후보 — 분리 박제된 쌍은 후보에서 빠진다: 재병합 제안 0 (AC5). 상한(ISSUE-512)은
  // 어휘 유사 순위로 자른다 — K 이하 사전에서는 자르지 않아 종전과 같다.
  // 지시어 노드(기존 오염 그래프의 「이 티켓」류)는 누구의 병합 후보도 되지 않는다 (ISSUE-519).
  // 꼴이 다른 노드(경로↔평문 — ISSUE-554 · 제목↔평문 — ISSUE-597, 표기 변형 예외)도 후보가 아니다.
  // 식별자 접두 변형(#1019 — 「ADR-0008 재판정」↔「ADR-0008」)도 후보가 아니다: 같은 것이 아니라
  // 그 식별자에 대한 사건이고, 노드는 이미 따로 선다. 기계는 **묻지 않을 뿐 기록하지 않는다** —
  // 분리 박제(distinctions)를 쓰면 그 쌍이 영구히 후보에서 빠져 사람 판단을 대신하게 된다(#1016 ②).
  private eligible(name: string, node: WorkingNode): boolean {
    const a = this.surface(name);
    const b = this.surface(node.name);
    return (
      !b.deictic &&
      !this.areDistinct(name, node.name) &&
      (a.shape === b.shape || shapesCompatible(name, node.name)) &&
      !((a.identifier || b.identifier) && isIdentifierPrefixVariant(name, node.name))
    );
  }

  candidatesFor(name: string): Candidates {
    const eligible = [...this.nodes.values()].filter((n) => this.eligible(name, n));
    const cut = eligible.length > MAX_JUDGMENT_CANDIDATES;
    return { nodes: cut ? this.closest(name, eligible) : eligible, cut, seen: this.changed.length };
  }

  /** `names` 가 차례로 새 노드로 선다면 그때 물을 후보 — 사전은 바꾸지 않는다. */
  forecast(name: string, now: Candidates, names: readonly string[]): Candidates {
    const nodes = [...now.nodes];
    for (const [i, n] of names.entries()) {
      const node = { name: n, aliases: [], order: this.nodes.size + i };
      if (this.eligible(name, node)) nodes.push(node);
    }
    const cut = now.cut || nodes.length > MAX_JUDGMENT_CANDIDATES;
    return { nodes: cut ? this.closest(name, nodes) : nodes, cut, seen: now.seen };
  }

  /** 전에 고른 후보를 지금 사전에 맞춘다 — `candidatesFor` 를 새로 부른 것과 같은 답이다. */
  refresh(name: string, before: Candidates): Candidates {
    if (before.seen === this.changed.length) return before;
    if (!before.cut) return this.candidatesFor(name);
    const pool = new Set(before.nodes);
    for (const changed of this.changed.slice(before.seen)) {
      const node = this.nodes.get(changed);
      if (node !== undefined && this.eligible(name, node)) pool.add(node);
    }
    return { nodes: this.closest(name, [...pool]), cut: true, seen: this.changed.length };
  }

  // 동률은 차수 내림차순 (ISSUE-554) — 조망을 가장 크게 바꾸는 허브 병합이 상한에
  // 밀리지 않는다. 어휘가 순위, 차수는 동률의 보조일 뿐 — 바닥 없음 계약(#512) 무변.
  private closest(name: string, nodes: readonly (WorkingNode & { order: number })[]): (WorkingNode & { order: number })[] {
    const target = this.surface(name);
    const top: { node: WorkingNode & { order: number }; score: number }[] = [];
    const before = (a: (typeof top)[number], b: (typeof top)[number]): number =>
      b.score - a.score ||
      (b.node.degree ?? 0) - (a.node.degree ?? 0) ||
      a.node.name.localeCompare(b.node.name) ||
      a.node.order - b.node.order;
    for (const node of nodes) {
      let score = surfaceSimilarity(target, this.surface(node.name));
      for (const alias of node.aliases) score = Math.max(score, surfaceSimilarity(target, this.surface(alias)));
      const entry = { node, score };
      const last = top[top.length - 1];
      if (top.length === MAX_JUDGMENT_CANDIDATES && last !== undefined && before(entry, last) >= 0) continue;
      const at = top.findIndex((t) => before(entry, t) < 0);
      top.splice(at === -1 ? top.length : at, 0, entry);
      if (top.length > MAX_JUDGMENT_CANDIDATES) top.pop();
    }
    return top.map((t) => t.node);
  }

  private surface(raw: string): Surface {
    let s = this.surfaces.get(raw);
    if (s === undefined) this.surfaces.set(raw, (s = surfaceOf(raw)));
    return s;
  }
}

interface Candidates {
  nodes: (WorkingNode & { order: number })[];
  cut: boolean; // 상한에 걸려 잘렸다
  seen: number; // 사전이 어디까지 바뀌었을 때 고른 것인가
}

/** 이름을 미리 물어 두는 수의 상한 (ISSUE-1822) — 허브의 서빙 길만 쓴다. */
export const NAME_LOOKAHEAD = 8;

function judgmentCall(name: string, candidates: Candidates): EngineCall {
  const call: EngineCall = {
    model: ENGINE_MODEL,
    think: false,
    temperature: 0,
    prompt: buildJudgmentPrompt(name, candidates.nodes),
    schema: judgmentSchema(candidates.nodes.map((c) => c.name)),
  };
  assertEngineContract(call as unknown as Record<string, unknown>);
  return call;
}
const sameQuestion = (a: EngineCall, b: EngineCall): boolean =>
  a.prompt === b.prompt && JSON.stringify(a.schema) === JSON.stringify(b.schema);

type Answer = { text: string } | { error: unknown };

export async function normalizeEntities(
  engine: Engine,
  request: NormalizationRequest,
  /** 이름 진행 (ISSUE-517) — 사전 히트도 센다: 분모는 전체 고유 이름 수, 막대의 재료다. */
  onName?: (done: number, total: number) => void,
  /**
   * 미리 묻는 수 (ISSUE-1822) — 1 이면 하나씩 묻는다. 더 크면 뒤 이름들의 질문을 먼저 보내 둔다. 앞 이름은 뒤
   * 이름의 후보가 되므로, 아직 답이 없는 앞 이름들이 새 노드로 선다고 보고 질문을 만든다(대부분 그렇다). 자기
   * 차례의 질문이 그것과 같을 때만 그 답을 쓰고, 앞 이름이 병합돼 달라졌으면 다시 묻는다. 처리 순서와 판정은
   * 그대로라 같은 질문에 같은 답을 내는 엔진이면 결과가 하나씩 물을 때와 같다.
   */
  lookahead = 1,
): Promise<NormalizationResult> {
  const threshold = request.threshold ?? AUTO_MERGE_THRESHOLD;
  const result: NormalizationResult = { resolutions: [], aliases: [], proposals: [], failures: [] };
  const names = [...new Set(request.names.map((n) => n.trim()).filter((n) => n.length > 0))];
  const working = new WorkingDictionary(request.dictionary);
  // 엔진에 묻지 않고 새 노드로 세우는 이름 — 지시어(ISSUE-519)와 부르는 쪽이 가린 이름(ISSUE-1952).
  const neverAsk = (name: string): boolean => DEICTIC_NAME_RE.test(name) || request.unasked?.has(name) === true;
  const partners = new Map<string, Set<string>>(); // 표기 → 관계로 이어진 표기들
  for (const { s, o } of request.linked ?? []) {
    const [a, b] = [s.trim(), o.trim()];
    if (a === b) continue;
    partners.set(a, (partners.get(a) ?? new Set()).add(b));
    partners.set(b, (partners.get(b) ?? new Set()).add(a));
  }
  // 상대가 이미 그 노드에 귀속됐는가. 아직 판정 전인 상대는 자기 차례에 같은 물음을 받는다 — 순서와 무관하다.
  const linkedTo = (name: string, node: string): boolean =>
    [...(partners.get(name) ?? [])].some((p) => (working.has(p) ? p : working.ownerOf(p)) === node);
  let consecutiveFailures = 0;

  const ahead = Math.min(lookahead, NAME_LOOKAHEAD);
  let flying = 0;
  const ask = async (call: EngineCall): Promise<Answer> => {
    flying++;
    try {
      return { text: await engine.complete(call) };
    } catch (error) {
      return { error }; // 쓰이지 않는 답의 실패가 주행을 죽이지 않는다
    } finally {
      flying--;
    }
  };
  const asked = new Map<string, { candidates: Candidates; call: EngineCall; answer: Promise<Answer> }>();
  let scout = 0; // 다음에 미리 볼 이름
  const known = (name: string): boolean => working.has(name) || working.ownerOf(name) !== undefined;
  // 실패가 이어지는 동안은 미리 묻지 않는다. 버린 답도 끝날 때까지 자리를 차지한다 — 떠 있는 호출은 `ahead` + 1
  // (다시 묻는 하나)을 넘지 않는다.
  const askAhead = (from: number): void => {
    scout = Math.max(scout, from);
    while (consecutiveFailures === 0 && flying < ahead && asked.size < ahead && scout < names.length) {
      const name = names[scout++] as string;
      if (known(name) || neverAsk(name)) continue;
      const pending = names.slice(from, scout - 1).filter((n) => !known(n));
      const candidates = working.candidatesFor(name);
      const expected = working.forecast(name, candidates, pending);
      if (expected.nodes.length === 0) continue;
      const call = judgmentCall(name, expected);
      asked.set(name, { candidates, call, answer: ask(call) });
    }
  };

  for (const [index, name] of names.entries()) {
    onName?.(index + 1, names.length);

    // 1) 사전 조회 — 히트면 엔진 호출 0 (AC3).
    if (working.has(name)) {
      result.resolutions.push({ name, node: name, via: "exact" });
      continue;
    }
    const owner = working.ownerOf(name);
    if (owner !== undefined) {
      result.resolutions.push({ name, node: owner, via: "alias" });
      continue;
    }
    const asNew = () => {
      result.resolutions.push({ name, node: name, via: "new" });
      working.addNode(name);
    };

    // 1.5) 지시어는 판정대에 올리지 않는다 (ISSUE-519) — 노트마다 대상이 달라 병합 판정
    //      자체가 성립하지 않는다. 해소(resolveDeixis)가 못 간 자리의 안전망: 신규 통과·엔진 0.
    //      업무 글에만 나온 이름(ISSUE-1952)도 여기서 새 노드가 된다.
    if (neverAsk(name)) {
      asNew();
      continue;
    }

    // 2) 후보 (`WorkingDictionary.candidatesFor`) — 미리 물었으면 그때 고른 것에서 잇는다.
    if (ahead > 1) askAhead(index);
    const early = asked.get(name);
    asked.delete(name);
    const candidates = early === undefined ? working.candidatesFor(name) : working.refresh(name, early.candidates);
    if (candidates.nodes.length === 0) {
      asNew();
      continue;
    }
    if (consecutiveFailures >= ENGINE_FAILURE_FUSE) {
      result.failures.push({ name, reason: "엔진 연속 거절로 판정 생략 — 미병합 통과" });
      asNew();
      continue;
    }

    // 3) 엔진 병합 판정 — 실패는 보수 기본: 미병합으로 통과하고 기록한다 (AC4).
    const call = judgmentCall(name, candidates);
    let judgment: Judgment;
    try {
      let answer = early !== undefined && sameQuestion(early.call, call) ? await early.answer : undefined;
      // 미리 물은 것의 실패는 세지 않고 지금 다시 묻는다 — 잠깐의 끊김에 여덟이 한꺼번에 실패해 차단기를 채우지 않게.
      if (answer === undefined || "error" in answer) answer = await ask(call);
      if ("error" in answer) throw answer.error;
      judgment = parseJudgment(answer.text, new Set(candidates.nodes.map((c) => c.name)));
      consecutiveFailures = 0;
    } catch (e) {
      consecutiveFailures++;
      const reason = e instanceof HubError ? e.problems.join(" · ") : (e as Error).message;
      result.failures.push({ name, reason });
      asNew();
      continue;
    }

    // 4) 보수 기본 — null 이거나 박제 쌍이거나 임계 미만이면 별도 노드다. 제안은 서지 않고 아무것도 적지 않는다
    //    (ISSUE-1863 — 옛 AC2 「임계 미만이면 제안만」 개정). 포함 변형도 같다 (ISSUE-1313). 후보 단계에서 미리 빼지 않는 이유: 엔진이 고를
    //    것이 사라지면 남은 형제(「제텔카스텐 방식」→「제텔카스텐 기법」)에 높은 확신으로 흡수시킬 수 있다.
    //    관계로 이어진 상대(ISSUE-1266)도 같은 이유로 여기서 본다 — 후보에서 빼면 「Logseq」가 형제
    //    「Obsidian」에 붙을 수 있다. 제안도 서지 않는다: 둘이 다르다는 답이 노트에 이미 있다.
    if (
      judgment.match === null ||
      working.areDistinct(name, judgment.match) ||
      isRootVariant(name, judgment.match) ||
      linkedTo(name, judgment.match) ||
      judgment.confidence < threshold
    ) {
      asNew();
      continue;
    }
    result.resolutions.push({
      name,
      node: judgment.match,
      via: "merge",
      confidence: judgment.confidence,
    });
    result.aliases.push({ node: judgment.match, alias: name });
    working.addAlias(judgment.match, name);
  }
  return result;
}

// ---- 지시어 해소 (ISSUE-519) ----
// 「이 티켓」류 표면명은 노트마다 다른 대상을 가리키는데 표기가 같아, 정규화가 수백 노트의
// 관계를 가짜 최대 허브 하나로 뭉쳤다(2026-11-17 첫 실물 그래프 — 최대 허브가 「이 티켓」,
// 모순 거짓 양성의 산지). 해소는 결정적이다: 지시어의 대상은 거의 언제나 그 노트 자신이
// 다루는 대상이라 노트 제목(파일명)으로 바꾼다 — 엔진 0·난수 0, 지시어 없는 입력에서는
// 무연산이라 품질 게이트 기록(#48)과도 무관하다.

export const DEICTIC_NAME_RE =
  /^(?:(?:이|그|본|해당|앞선|위|아래|지난)\s*(?:티켓|이슈|문서|노트|글|결의|판정|스펙|조문|파일|커밋|코멘트|PR)|(?:this|that|the)\s+(?:ticket|issue|note|document|doc|file|commit|comment|pr))$/i;

/** 노트 경로 → 제목 — vault 상대 경로의 파일명에서 확장자를 뗀 것. */
export function noteTitleOf(note: string): string {
  const base = note.split("/").pop() ?? note;
  return base.replace(/\.[A-Za-z0-9]+$/, "").trim();
}

/**
 * 엣지의 지시어 끝점을 그 엣지의 출처 노트 제목으로 바꾼다. 해소가 자기 지시(s===o)를
 * 만들면 그 엣지는 정보가 0 이라 버린다 — 해소가 안 닿은 엣지는 그대로다(기존 자기 지시 포함).
 * 제목 없는 노트는 해소 재료가 없어 그대로 둔다 — 병합만은 아래 블록리스트가 막는다.
 */
export function resolveDeixis<T extends { s: string; o: string }>(
  items: readonly T[],
  noteOf: (item: T) => string,
): T[] {
  const out: T[] = [];
  for (const item of items) {
    const sDeictic = DEICTIC_NAME_RE.test(item.s.trim());
    const oDeictic = DEICTIC_NAME_RE.test(item.o.trim());
    if (!sDeictic && !oDeictic) {
      out.push(item);
      continue;
    }
    const title = noteTitleOf(noteOf(item));
    if (title.length === 0) {
      out.push(item);
      continue;
    }
    const s = sDeictic ? title : item.s;
    const o = oDeictic ? title : item.o;
    if (s.trim() === o.trim()) continue;
    out.push({ ...item, s, o });
  }
  return out;
}

// 패치의 표면명을 귀속 노드명으로 고쳐 쓴다 — 추출(F2) 산출이 정본(F4)에 닿기 전의 마지막 단.
export function applyResolutions<T extends { s: string; o: string }>(
  items: readonly T[],
  resolutions: readonly NameResolution[],
): T[] {
  const nodeOf = new Map(resolutions.map((r) => [r.name, r.node]));
  return items.map((item) => ({
    ...item,
    s: nodeOf.get(item.s.trim()) ?? item.s,
    o: nodeOf.get(item.o.trim()) ?? item.o,
  }));
}

/**
 * 새로 쓸 엣지의 귀속 (ISSUE-1266) — 귀속이 s = o 로 만든 엣지는 정보가 0 이라 버린다(`resolveDeixis` 와 같은
 * 결). 새 병합은 `linked` 가 막으므로, 여기 닿는 것은 사전에 이미 있던 별칭이 만든 고리다. 본래 s = o 이던
 * 엣지는 그대로다. ⚠️ 철회에는 쓰지 않는다 — 정본에 이미 선 고리를 지우는 길이 막힌다.
 */
export function applyResolutionsToWrites<T extends { s: string; o: string }>(
  items: readonly T[],
  resolutions: readonly NameResolution[],
): T[] {
  return applyResolutions(items, resolutions).filter(
    (after, i) => after.s.trim() !== after.o.trim() || items[i]!.s.trim() === items[i]!.o.trim(),
  );
}
