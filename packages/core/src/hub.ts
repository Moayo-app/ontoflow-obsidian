// 허브 추출 (F2) · 재색인 (F5) — 허브는 무상태: 모든 요청이 자기완결이다 (이슈 #8 · 스펙 API1·API2).
// 엔진 계약: think:false · temperature 0 · output json_schema(동사 enum = 요청에 실린 등록부).
// 실제 HTTP 층·서빙 스택은 별도 — 여기는 요청 검증·프롬프트·출력 검증·패치 조립의 도메인 로직이다.
import {
  FALLBACK_VERB_ID,
  SUPERCLASSES,
  verbEnum,
  type Observation,
  type Registry,
  type Superclass,
  type Verb,
} from "./registry.js";
import type { EdgeRetract, EdgeWrite } from "./store.js";
import { eraseUniqueIds, hasUniqueId } from "./unique-ids.js";

export const ENGINE_MODEL = "gemma4:26b-a4b"; // moayo-hq#270 결의 1
// ⭕ p2 (2026-11-07, #245 AC1 — Henry 승격 판정): p1 이 실서빙 게이트에서 정밀도 0.667 로
//    미달했고, A/B 4라운드(12후보)의 우승 조합 r4(ab1·ab2·fb2·ex — 정밀도 0.851 · 재현율
//    0.909 · 오귀속 0)를 rulesBlock 에 통합했다. 측정 방법·전 후보 성적은 #245 기록.
// ⭕ p3 (2026-11-21, #554 AC1): 합성 표면명 분리 — 사람 이름+행위·판정 명사 합성 표기
//    (「Henry 검수」 꼴, 라이브 실측 결함)를 끝점으로 만들지 않는 다섯째 줄(extraRulesBlock).
//    선검증(note-35): 합성 끝점 0 · 사람 폴백 엣지 2 · 기존 관계 무변. 게이트 재기록 동반.
// ⚠️ p3 그대로 (2026-12-06, ISSUE-1240): 검증 단 셋이 바뀌었다 — 연관 표시 위반의 내려 받기 ·
//    재시도 요청의 위반 꼬리 · 낫표 복원. **첫 요청은 바이트 단위로 같아** 버전을 올리지 않는다.
//    산출은 달라진다(보류되던 노트가 선다) — 기록은 ISSUE-1245 가 다시 잰다.
export const PROMPT_VERSION = "p3"; // 현행 1본 — A/B 측정은 품질 게이트 하네스 몫
export const MAX_ENGINE_RETRIES = 2; // 스키마 위반 출력의 재시도 상한 (AC8)
// 분할 예산 기본값 — 서빙 설정값으로 덮어쓴다. 단위는 추정 토큰 (estimateTokens).
export const DEFAULT_CONTEXT_BUDGET = 6000;

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly problems: string[],
  ) {
    super(`허브 거부 (${status}):\n- ${problems.join("\n- ")}`);
    this.name = "HubError";
  }
}

/**
 * 잘린 답 (ISSUE-1821) — 엔진이 길이 한도에서 끊었다(`finish_reason: length`). 스키마 위반과 다른 실패다:
 * 같은 요청을 그대로 다시 보내면 또 한도까지 쓴다 — 추출은 본문을 나눈다(되풀이는 그 전에 한 번 알리고 되묻는다 · ISSUE-1841).
 * 나눌 수 없으면 엔진 기각(422)이다.
 */
export class OutputTruncatedError extends HubError {
  /** `repeated` = 길이 한도가 아니라 같은 항목의 되풀이를 보고 우리가 끊었다. */
  constructor(readonly repeated = false) {
    super(422, [repeated ? "AI 답이 같은 내용만 되풀이해 중간에 끊었습니다" : "AI 답이 길이 한도에서 잘렸습니다"]);
    this.name = "OutputTruncatedError";
  }
}

// ---- 엔진 계약 (AC7) ----

/**
 * 추출 답의 길이 한도 (ISSUE-1821) — 토큰. 한도가 없으면 끝내지 못하는 답이 문맥 한도(8,192)까지 쓴다.
 * 운영 실측(2026-12-19): 2,000 을 넘긴 답 392개 중 390개가 잘린 답이었고, 그 390개가 엔진 처리 시간의 66~86% 를 썼다.
 */
export const EXTRACT_MAX_OUTPUT_TOKENS = 2000;

/**
 * 새 항목 없이 이미 낸 항목만 이만큼 이어지면 답을 끊는다 (ISSUE-1821) — 길이 한도까지 기다리지 않는다.
 * 실측(2026-12-20 · 회사 문서와 시험 노트): 한도에서 잘린 답 22개가 전부 같은 항목의 되풀이였고 15 면 전부 걸려 그 토큰의
 * 58% 를 아낀다. 끝까지 간 답 505개에서 가장 긴 되풀이는 9 였다 — 잘못 끊으면 나눌 수 없는 노트가 보류되므로 여유를 둔다.
 */
export const REPEATED_ITEMS_LIMIT = 15;

/** 본문 조각 하나가 쓸 수 있는 잘린 답의 수 (ISSUE-1821) — 다 쓰면 그 노트를 보류한다. 되풀이를 보고 일찍 끊은 답은 절반으로 센다(값이 절반 아래다). */
export const MAX_TRUNCATED_CALLS = 3;

export interface EngineCall {
  model: string;
  think: false; // 계약 — 켜 두면 출력 예산을 싱킹이 소진한다 (#270 운영 발견 1)
  temperature: 0;
  prompt: string;
  schema: Record<string, unknown>; // output json_schema — 동사 enum 포함
  /** 답 길이 한도 (ISSUE-1821) — 실린 호출은 잘린 답을 `OutputTruncatedError` 로 받는다. 전송 여부는 엔진 설정이 정한다. */
  maxTokens?: number;
}

export interface Engine {
  complete(call: EngineCall): Promise<string>;
}

// 싱킹 off 가 계약이다 — 미명시·true 는 거부한다 (AC7).
export function assertEngineContract(call: Record<string, unknown>): asserts call is EngineCall & Record<string, unknown> {
  const problems: string[] = [];
  if (call.think !== false) {
    problems.push(`think 는 명시적 false 여야 합니다 (현재: ${JSON.stringify(call.think)})`);
  }
  if (call.temperature !== 0) {
    problems.push(`temperature 는 0 이어야 합니다 (현재: ${JSON.stringify(call.temperature)})`);
  }
  if (typeof call.schema !== "object" || call.schema === null) {
    problems.push("output json_schema 가 없습니다 — 스키마 강제가 계약입니다");
  }
  if (problems.length > 0) throw new HubError(400, problems);
}

// 엔진 출력 스키마 — 동사 enum = 요청의 등록부 (AC1·AC2 의 구조 보장 자리).
export function engineOutputSchema(registry: Registry): Record<string, unknown> {
  const verbs = verbEnum(registry);
  const edge = {
    type: "object",
    properties: {
      s: { type: "string", minLength: 1 },
      v: { type: "string", enum: verbs },
      o: { type: "string", minLength: 1 },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      fallback: { type: "boolean" },
    },
    required: ["s", "v", "o", "confidence", "fallback"],
    additionalProperties: false,
  };
  return {
    type: "object",
    properties: {
      edges: { type: "array", items: edge },
      retracts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            s: { type: "string", minLength: 1 },
            v: { type: "string", enum: verbs },
            o: { type: "string", minLength: 1 },
          },
          required: ["s", "v", "o"],
          additionalProperties: false,
        },
      },
      proposals: {
        type: "array",
        items: {
          type: "object",
          properties: {
            verbRaw: { type: "string", minLength: 1 },
            superclass: { type: "string", enum: [...SUPERCLASSES] },
            s: { type: "string" },
            o: { type: "string" },
          },
          required: ["verbRaw", "superclass"],
          additionalProperties: false,
        },
      },
    },
    required: ["edges", "retracts", "proposals"],
    additionalProperties: false,
  };
}

export function buildEngineCall(prompt: string, registry: Registry): EngineCall {
  return {
    model: ENGINE_MODEL,
    think: false,
    temperature: 0,
    prompt,
    schema: engineOutputSchema(registry),
    maxTokens: EXTRACT_MAX_OUTPUT_TOKENS,
  };
}

// ---- 엔진 출력 검증 (AC8) — 스키마 강제를 믿지 않고 허브가 재검증한다 ----

export interface RawEdge {
  s: string;
  v: string;
  o: string;
  confidence: number;
  fallback: boolean;
}

export interface RawRetract {
  s: string;
  v: string;
  o: string;
}

export interface RawProposal {
  verbRaw: string;
  superclass: Superclass;
  /** 이 서술이 선 엣지의 끝점 (ISSUE-853) — 스키마가 파 둔 자리를 파서가 보존한다. 계약 밖 꼴이면 없다. */
  s?: string;
  o?: string;
}

export interface EngineOutput {
  edges: RawEdge[];
  retracts: RawRetract[];
  proposals: RawProposal[];
  /** 연관으로 내려 받은 관계 수 (ISSUE-1240) — 등록부 동사에 연관 표시가 붙어 온 것. */
  coerced: number;
}

function isSuperclass(value: unknown): value is Superclass {
  return typeof value === "string" && (SUPERCLASSES as readonly string[]).includes(value);
}

// ---- 연락처 차단 (ISSUE-242 AC2 · #221 A6) — 간접수집 고지 비대행 선언의 전제 ----
//
// 구조가 절반을 진다: 추출 스키마(engineOutputSchema)에는 속성 자리가 아예 없다
// (additionalProperties: false — 연락처가 「속성으로 파싱」될 자리가 없다). 나머지 절반이
// 여기다 — 연락처가 **노드 이름**(s·o)으로 새는 뒷문: 이메일·전화번호 꼴의 이름을 단 엣지는
// 산출에서 떨어진다(기각이 아니라 필터 — 한 문장 때문에 노트 전체가 재시도 루프에 갇히지 않게).
// 전화번호 꼴은 보수적이다(한국 0 접두·국제 + 접두) — 연도 범위(1914-1918)류 오탐을 피한다.

const CONTACT_EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// 두 꼴 — 국내(0 접두)와 국제(+ 접두, 0 탈락 포함). 둘 다 구분자 있는 7자리 이상만이라
// 연도 범위(1914-1918)·포트 번호 같은 수치 이름은 걸리지 않는다.
const CONTACT_PHONE_SHAPE = /(?:\+\d{1,3}[ -]?\d{1,2}[ -]?\d{3,4}[ -]?\d{4})|(?:0\d{1,2}[ -]?\d{3,4}[ -]?\d{4})/;

// ⚠️ 정규식 둘만으로는 **유니코드로 우회된다** (보안 리뷰 P5 ⑤): `kim.cs\u200b@acme.co.kr`(제로폭)
//    이나 전각 `ｋｉｍ＠ａｃｍｅ．ｃｏ．ｋｒ` 는 사람과 모델에게는 이메일로 읽히는데 ASCII 문자
//    클래스에는 걸리지 않는다. 전화번호도 같다(전각 숫자·U+2011). 파이프라인에 NFKC 정규화가
//    없어서(normalize.ts 의 `strippedOf` 는 `\s` 라 제로폭을 지우지 않는다) 그대로 정본·리뷰 큐·
//    합성 노트까지 갔다. ⇒ **잴 때만** 접어서 잰다 — 저장되는 이름은 바꾸지 않는다(노드 정체성과
//    품질 게이트 기록을 건드리지 않기 위해).
const ZERO_WIDTH_AND_BIDI = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

function foldedForContactCheck(name: string): string {
  return name.normalize("NFKC").replace(ZERO_WIDTH_AND_BIDI, "");
}

export function isContactShaped(name: string): boolean {
  const folded = foldedForContactCheck(name);
  return (
    CONTACT_EMAIL_SHAPE.test(name) ||
    CONTACT_PHONE_SHAPE.test(name) ||
    CONTACT_EMAIL_SHAPE.test(folded) ||
    CONTACT_PHONE_SHAPE.test(folded)
  );
}

// ---- 끝점 이름의 한 줄·길이 계약 (보안 리뷰 P5 ②④) ----
//
// 끝점 이름은 **두 번째 프롬프트로 재진입한다** — 합성 서기(synthesis.ts `buildSynthesisCall` 의
// `- ${s} —${v}→ ${o}` 줄)와 정규화 판정(normalize.ts `buildJudgmentPrompt` 의 `새 표기: 「…」`).
// 둘 다 **줄 기반**이라, 이름에 개행이 들어가면 노트가 그 프롬프트에 새 머리글·새 규칙을 세워
// 서기의 규칙을 덮거나(남의 Confluence 에 `written-by: ontoflow` 를 달고 게시된다) 자동 별칭
// 병합을 강제할 수 있었다. 스키마는 `{ type: "string", minLength: 1 }` 뿐이라 상한이 0 이었고,
// `parseEngineOutput` 의 내용 검사도 연락처 꼴 하나였다.
// ⇒ 정본 도달 **전 단일 관문**인 이 자리에서 한 줄로 접고, 상한을 넘는 이름은 산출 0 으로 떨군다
//   (연락처 필터와 같은 꼴 — 한 문장 때문에 노트 전체가 재시도 루프에 갇히지 않게).
const NAME_CHARS_CAP = 200;
// 제어 문자 — 제어 문자가 아닌 것 전부의 여집합으로 적는다(포털 심사가 정규식 안의 제어 문자를 경고한다).
const CONTROL_CHARS = /[^ -~\u0080-\uffff]/g;

/** 개행·제어문자를 공백으로 접고 공백 런을 하나로 — 저장 이름의 한 줄 보장. */
export function flattenEndpointName(name: string): string {
  return name.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
}

// 위반 출력은 기각된다 — 정본 도달 차단 (AC8). 호출 측이 재시도를 진다.
export function parseEngineOutput(text: string, registry: Registry): EngineOutput {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new HubError(422, [`JSON 오류: ${(e as Error).message}`]);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new HubError(422, ["출력 최상위가 객체가 아닙니다"]);
  }
  const raw = doc as Record<string, unknown>;
  const verbs = new Set(verbEnum(registry));
  const problems: string[] = [];
  let coerced = 0;

  const edges: RawEdge[] = [];
  if (!Array.isArray(raw.edges)) {
    problems.push("edges 가 배열이 아닙니다");
  } else {
    raw.edges.forEach((e: unknown, i: number) => {
      if (typeof e !== "object" || e === null) {
        problems.push(`edges[${i}] 가 객체가 아닙니다`);
        return;
      }
      const { s, confidence, fallback, o } = e as Record<string, unknown>;
      let { v } = e as Record<string, unknown>;
      // 내려 받기 (ISSUE-1240) — 등록부 동사에 연관 표시가 붙어 오면 노트를 버리지 않고 그 관계만
      // 연관으로 받는다. 모델은 「등록부에 없는 구체적 동사」라고 말한 것이고(표시), 고른 동사는
      // 가장 가까운 것일 뿐이다 — 표시 쪽을 믿는다. 동사 원문은 모델이 낸 proposals 에 그대로
      // 남는다(여기서 지어내지 않는다). 등록부 **밖** 동사는 여전히 위반이다 — 이탈 0 무변.
      // 전에는 이 한 건이 노트 전체를 기각했고, temperature 0 이라 재시도도 같은 답이었다
      // (품질 픽스처 35장 중 2장이 매 기록 보류 — #1235 실측).
      if (fallback === true && typeof v === "string" && v !== FALLBACK_VERB_ID && verbs.has(v)) {
        v = FALLBACK_VERB_ID;
        coerced += 1;
      }
      if (typeof s !== "string" || s.trim().length === 0) problems.push(`edges[${i}].s 가 비어 있습니다`);
      if (typeof o !== "string" || o.trim().length === 0) problems.push(`edges[${i}].o 가 비어 있습니다`);
      if (typeof v !== "string" || !verbs.has(v)) {
        problems.push(`edges[${i}].v 가 등록부 밖입니다: ${JSON.stringify(v)} — 자유 문자열 동사 0`);
      }
      if (typeof confidence !== "number" || confidence < 0 || confidence > 1) {
        problems.push(`edges[${i}].confidence 가 [0,1] 밖입니다: ${JSON.stringify(confidence)}`);
      }
      if (typeof fallback !== "boolean") {
        problems.push(`edges[${i}].fallback 이 불리언이 아닙니다`);
      }
      if (
        typeof s === "string" && s.trim().length > 0 &&
        typeof o === "string" && o.trim().length > 0 &&
        typeof v === "string" && verbs.has(v) &&
        typeof confidence === "number" && confidence >= 0 && confidence <= 1 &&
        typeof fallback === "boolean"
      ) {
        // 연락처 차단 (ISSUE-242 AC2 · A6) — 이메일·전화번호 꼴 이름의 엣지는 산출 0.
        if (isContactShaped(s) || isContactShaped(o) || hasUniqueId(s) || hasUniqueId(o)) return;
        // 끝점 이름의 한 줄·길이 계약 (보안 리뷰 P5 ②④) — 접은 뒤에도 상한을 넘으면 산출 0.
        const fs = flattenEndpointName(s);
        const fo = flattenEndpointName(o);
        if (fs.length === 0 || fo.length === 0) return;
        if (fs.length > NAME_CHARS_CAP || fo.length > NAME_CHARS_CAP) return;
        edges.push({ s: fs, v, o: fo, confidence, fallback });
      }
    });
  }

  const retracts: RawRetract[] = [];
  if (!Array.isArray(raw.retracts)) {
    problems.push("retracts 가 배열이 아닙니다");
  } else {
    raw.retracts.forEach((r: unknown, i: number) => {
      if (typeof r !== "object" || r === null) {
        problems.push(`retracts[${i}] 가 객체가 아닙니다`);
        return;
      }
      const { s, v, o } = r as Record<string, unknown>;
      if (
        typeof s === "string" && s.trim().length > 0 &&
        typeof v === "string" && verbs.has(v) &&
        typeof o === "string" && o.trim().length > 0
      ) {
        // 엣지와 **같은 접기**를 지난다 (보안 리뷰 P9 ⑤) — add 만 접고 retract 를 접지 않으면
        // 공백·개행을 품은 이름의 자동 철회가 정본의 접힌 이름과 어긋나 조용히 무연산이 된다.
        retracts.push({ s: flattenEndpointName(s), v, o: flattenEndpointName(o) });
      } else {
        problems.push(`retracts[${i}] 가 {s, v∈등록부, o} 계약을 어깁니다`);
      }
    });
  }

  const proposals: RawProposal[] = [];
  if (!Array.isArray(raw.proposals)) {
    problems.push("proposals 가 배열이 아닙니다");
  } else {
    raw.proposals.forEach((p: unknown, i: number) => {
      if (typeof p !== "object" || p === null) {
        problems.push(`proposals[${i}] 가 객체가 아닙니다`);
        return;
      }
      const { verbRaw, superclass, s, o } = p as Record<string, unknown>;
      if (typeof verbRaw === "string" && verbRaw.trim().length > 0 && isSuperclass(superclass)) {
        const proposal: RawProposal = { verbRaw: verbRaw.trim(), superclass };
        // 끝점 귀속 (ISSUE-853) — 계약 밖 꼴(비문자열·빈 값·상한 초과)이면 귀속만 생략한다:
        // 제안 적재는 계속되고 422 는 아니다. 상한은 엣지 끝점과 같은 NAME_CHARS_CAP.
        const sv = typeof s === "string" ? s.trim() : "";
        const ov = typeof o === "string" ? o.trim() : "";
        if (sv.length > 0 && sv.length <= NAME_CHARS_CAP && ov.length > 0 && ov.length <= NAME_CHARS_CAP) {
          proposal.s = sv;
          proposal.o = ov;
        }
        proposals.push(proposal);
      } else {
        problems.push(`proposals[${i}] 가 {verbRaw, superclass∈상위분류} 계약을 어깁니다`);
      }
    });
  }

  if (problems.length > 0) throw new HubError(422, problems);
  return { edges, retracts, proposals, coerced };
}

// ---- 낫표 복원 (ISSUE-1240) ----

/**
 * 본문에 『이름』 꼴로**만** 나오는 끝점을 그 꼴로 되돌린다 — 엔진이 낫표를 떼고 내면 같은 작품이
 * 「명상록」과 「『명상록』」 두 이름으로 갈린다. 결정론이고 엔진 호출 0 이다.
 * ⛔ 낫표 없는 꼴이 본문에 한 번이라도 따로 나오면 손대지 않는다 — 어느 쪽을 가리켰는지 알 수 없다.
 * ⛔ 추가(관계 · 제안의 끝점)에만 쓴다. 철회는 정본에 이미 선 이름과 맞아야 해서 엔진이 낸 그대로 둔다.
 */
export function restoreCornerBrackets(name: string, text: string): string {
  if (name.length === 0 || name.includes("『") || name.includes("』")) return name;
  const bracketed = `『${name}』`;
  if (!text.includes(bracketed)) return name;
  if (text.split(bracketed).join("").includes(name)) return name;
  return bracketed;
}

/** 한 노트의 엔진 산출에 낫표 복원을 적용한다 — 철회는 건드리지 않는다. */
function restoreOutputBrackets(out: EngineOutput, text: string): EngineOutput {
  return {
    ...out,
    edges: out.edges.map((e) => ({ ...e, s: restoreCornerBrackets(e.s, text), o: restoreCornerBrackets(e.o, text) })),
    proposals: out.proposals.map((p) =>
      p.s !== undefined && p.o !== undefined
        ? { ...p, s: restoreCornerBrackets(p.s, text), o: restoreCornerBrackets(p.o, text) }
        : p,
    ),
  };
}

// ---- 두 문장을 합친 인과 관계 빼기 (ISSUE-1665) ----

/** 문장 끝 문장부호 — 뒤보기 정규식은 쓰지 않는다(플러그인 번들 · 옛 엔진). */
const SENTENCE_END = /[.!?。…]+(?:\s+|$)/;
/** 새 덩어리를 여는 줄 — 빈 줄 · 목록 · 머리글 · 인용 · 표. */
const BLOCK_START = /^(?:$|[-*+>|#]|\d+[.)]\s)/;
const DIFF_PREFIX = /^[+\- ]/;

/**
 * 본문을 문장으로 — 줄을 꺾은 글(80자 꺾기)의 한 문장이 두 줄에 걸쳐도 한 문장이다: 줄바꿈은 다음 줄이 새 덩어리를 열 때나
 * 앞 줄이 문장부호 · 쌍점으로 끝날 때만 경계다. 증분의 diff 는 줄머리(+ · - · 공백)를 떼고 읽는다.
 */
function sentencesOf(text: string): string[] {
  const isDiff = /^@@ /m.test(text);
  const lines = text.split("\n").filter((l) => !(isDiff && (l.startsWith("@@") || l.startsWith("+++") || l.startsWith("---")))).map((l) => (isDiff ? l.replace(DIFF_PREFIX, "") : l).trim());
  const blocks: string[] = [];
  let cur = "";
  for (const line of lines) {
    if (cur.length > 0 && (BLOCK_START.test(line) || /[.!?。…:：]$/.test(cur))) {
      blocks.push(cur);
      cur = "";
    }
    cur = cur.length === 0 ? line : `${cur} ${line}`;
  }
  if (cur.length > 0) blocks.push(cur);
  return blocks.flatMap((b) => b.split(SENTENCE_END));
}

/**
 * 두 끝이 본문에 **각각은 나오는데 한 문장 안에 함께는 나오지 않는가.** 지시문 규칙 「한 문장 안에 주어와 목적어가 함께
 * 서술된 관계만」의 결정론 집행이다 — #1659 실측에서 엔진은 장애 회고의 「원인: X」와 「멈춘 것은 Y」를 「X causes Y」
 * 하나로 합쳤다. 대소문자는 가리지 않는다. 거짓(판단하지 않음)인 자리:
 *   · 한쪽이라도 본문에 그대로 나오지 않는다(엔진이 고쳐 쓴 이름).
 *   · 끝점 이름이 문장 경계를 품는다(「e.g. X」 · 줄바꿈) — 어느 문장에도 들 수 없다.
 *   · **노트의 제목**(파일 이름 · 머리글 줄 — 증분의 diff 에서도)에 나온다 — 모든 문장에 함께 있는 것으로 친다. 「새벽 예약 멈춤
 *     장애 회고」의 「원인: DB 연결 고갈」은 그 장애의 원인이다(제목이 문장의 주어다). 이 예외가 없으면 1,000장 그래프의 causes
 *     110 중 93 이 빠졌고 그 대부분이 맞는 관계였다(#1665 실측).
 */
export function splitEndpointsAcrossSentences(s: string, o: string, text: string, note = ""): boolean {
  const low = text.toLowerCase();
  const a = s.toLowerCase();
  const b = o.toLowerCase();
  if (a.length === 0 || b.length === 0 || !low.includes(a) || !low.includes(b)) return false;
  if ([a, b].some((x) => x.includes("\n") || SENTENCE_END.test(x))) return false;
  const headings = [...text.matchAll(/^[+\- ]?#{1,6}[ \t]+(.+)$/gm)].map((m) => m[1]).join("\n");
  const title = `${(note.split("/").at(-1) ?? "").replace(/\.md$/i, "")}\n${headings}`.toLowerCase();
  if (title.includes(a) || title.includes(b)) return false;
  return !sentencesOf(low).some((sentence) => sentence.includes(a) && sentence.includes(b));
}

/**
 * 한 노트의 엔진 산출에서 두 문장을 합친 `causes` 관계를 뺀다 — 결정론 · 엔진 호출 0. 합친 관계가 실제로 틀린 답을 만든 꼴이
 * 「원인 → 멈춘 것」이었다. 같은 인과의 `supports` · `refutes` 는 논증의 관계라 「이 연구는 … 뒷받침한다」처럼 문장을 넘는 것이
 * 정상이어서 그대로 둔다. 분류 · 구성 · 순차 · 연관 · 철회 · 제안도 건드리지 않는다.
 */
function dropSplitCauses(out: EngineOutput, text: string, note: string): EngineOutput {
  return { ...out, edges: out.edges.filter((e) => e.fallback === true || e.v !== "causes" || !splitEndpointsAcrossSentences(e.s, e.o, text, note)) };
}

// ---- 분할 처리 (AC11) ----

// 거친 토큰 근사 — 보수적으로 자수를 쓴다. 정밀 보정은 서빙 설정값(budget)의 몫.
export function estimateTokens(text: string): number {
  return text.length;
}

class SplitError extends Error {}

// ---- 줄 하나가 예산을 넘을 때 (ISSUE-809) ----

const SENTENCE_CUT = /[.!?…]+["'”’」』)\]]*\s+|[。！？]+[”’」』）]*\s*/g;
const WORD_CUT = /\s+|[、，]/g;

/** `end` 가 맞은 자리의 바로 뒤에서 자른다 — 이어 붙이면 원문 그대로다. */
function cutAfter(text: string, end: RegExp): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const m of text.matchAll(end)) {
    const to = m.index + m[0].length;
    parts.push(text.slice(from, to));
    from = to;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/** 이웃한 조각을 `room` 안에서 이어 붙인다. 혼자서도 넘는 조각은 `tooBig` 이 더 나누거나 던진다. */
function joinWithin(parts: readonly string[], room: number, tooBig: (part: string) => string[]): string[] {
  const out: string[] = [];
  let current = "";
  for (const part of parts.flatMap((p) => (estimateTokens(p) <= room ? [p] : tooBig(p)))) {
    if (current !== "" && estimateTokens(current + part) > room) {
      out.push(current);
      current = "";
    }
    current += part;
  }
  if (current !== "") out.push(current);
  return out.map((p) => p.trim()).filter((p) => p !== "");
}

/** 예산을 넘는 줄 하나를 나누는 법. 나눌 수 없으면 `SplitError` 다. */
type BreakLine = (line: string, room: number) => string[];

const cannotBreak: BreakLine = (_line, room) => {
  throw new SplitError(`줄 하나가 예산(${room})을 넘는다 — 더 나눌 수 없다`);
};
const bySentences: BreakLine = (line, room) => joinWithin(cutAfter(line, SENTENCE_CUT), room, (s) => cannotBreak(s, room));
// 문장도 넘으면 낱말 사이에서 나눈다. 빈칸 없이 예산을 넘는 덩어리(base64 · 압축된 코드)는 글이 아니다 — 나눠 보내면
// 뽑을 관계도 없이 엔진과 크레딧만 쓴다. 그 노트는 지금처럼 들이지 않고 알린다.
const byWords: BreakLine = (line, room) =>
  joinWithin(cutAfter(line, SENTENCE_CUT), room, (s) => joinWithin(cutAfter(s, WORD_CUT), room, (w) => cannotBreak(w, room)));

/** 디프의 줄 — 첫 글자(`+` · `-` · 빈칸)를 조각마다 다시 붙인다. */
const signed = (breakLine: BreakLine): BreakLine => (line, room) =>
  breakLine(line.slice(1), room - 1).map((p) => `${line.slice(0, 1)}${p}`);

/**
 * 긴 줄을 고친 헝크를 문장 단위로 다시 견준다 (ISSUE-809). 한 낱말만 고쳐도 디프는 옛 줄 전체와 새 줄 전체를 싣는다.
 * 그대로 나누면 옛 줄만 든 조각이 지워지지도 않은 관계를 철회한다. 양쪽에 다 있는 문장은 빼고, 바뀐 문장 바로 옆의 것만
 * 문맥 줄로 남긴다.
 */
function diffBySentence(lines: readonly string[], room: number): string[] {
  const sentences = (sign: string) =>
    lines.filter((l) => l.startsWith(sign)).flatMap((l) => cutAfter(l.slice(1), SENTENCE_CUT).map((s) => s.trim()));
  const count = (list: readonly string[]): Map<string, number> => {
    const n = new Map<string, number>();
    for (const s of list) n.set(s, (n.get(s) ?? 0) + 1);
    return n;
  };
  const left = { "-": count(sentences("+")), "+": count(sentences("-")) };
  return lines.flatMap((line) => {
    const sign = line.slice(0, 1);
    if (sign !== "-" && sign !== "+") return [line];
    const parts = cutAfter(line.slice(1), SENTENCE_CUT).map((text) => {
      const key = text.trim();
      const n = left[sign].get(key) ?? 0;
      if (n > 0) left[sign].set(key, n - 1);
      return { text, same: n > 0 };
    });
    const out: string[] = [];
    let run = "";
    for (const [i, part] of parts.entries()) {
      if (!part.same) {
        run += part.text;
        continue;
      }
      if (run !== "") out.push(`${sign}${run.trim()}`);
      run = "";
      const beside = parts[i - 1]?.same === false || parts[i + 1]?.same === false;
      if (sign === "+" && beside && estimateTokens(part.text) <= room / 4) out.push(` ${part.text.trim()}`);
    }
    if (run !== "") out.push(`${sign}${run.trim()}`);
    return out;
  });
}

// unified diff 를 예산 안에 나눈다 — 분할 단위: 헝크 → 줄 → 포기 (ISSUE-1085).
// 새로 들어오거나 크게 바뀐 노트는 diff 전체가 헝크 하나다. 헝크 경계로만 나누면 그 노트가 예산을 넘는
// 순간 영구 보류였다(실측 2026-12-04: 최장 줄 297~1,206자인 노트 7건). 헝크 하나가 넘으면 줄 단위로 한 번
// 더 나누고 조각마다 헝크 머리 줄(`@@ …`)을 다시 붙인다 — 번호는 원 헝크의 것 그대로다(추출은 +/- 줄의
// 뜻을 읽는다). 파일 머리는 packUnits 가 조각마다 붙인다. 헝크가 없는 입력(수신함 캡처 본문 — diff 가
// 아니다)은 본문 분할로 간다. 줄 하나가 예산을 넘으면 문장 · 낱말 사이에서 나눈다 (ISSUE-809).
// 바뀐 문장이 하나도 없는 디프(줄바꿈만 옮긴 것)는 빈 목록이다 — 물을 것이 없다.
export function splitDiff(diff: string, budget: number): string[] {
  return splitDiffBy(diff, budget, byWords);
}

function splitDiffBy(diff: string, budget: number, breakLine: BreakLine): string[] {
  if (estimateTokens(diff) <= budget) return [diff];
  const lines = diff.split("\n");
  const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
  if (firstHunk < 0) return splitBodyBy(diff, budget, breakLine);
  const header = lines.slice(0, firstHunk).join("\n");
  const hunks: string[] = [];
  let current: string | null = null;
  for (const line of lines.slice(firstHunk)) {
    if (line.startsWith("@@")) {
      if (current !== null) hunks.push(current);
      current = line;
    } else if (current !== null) {
      current += `\n${line}`;
    }
  }
  if (current !== null) hunks.push(current);
  const room = budget - (header.length > 0 ? header.length + 1 : 0);
  const units = hunks.flatMap((h) => {
    if (estimateTokens(h) <= room) return [h];
    const [at = "", ...all] = h.split("\n");
    const lineRoom = room - estimateTokens(at) - 1;
    const rest = all.filter((l) => !(l.startsWith(" ") && estimateTokens(l) > lineRoom)); // 바뀌지 않은 긴 줄은 묻지 않는다
    const edited = rest.some((l) => estimateTokens(l) > lineRoom) && ["-", "+"].every((sign) => rest.some((l) => l.startsWith(sign)));
    const changed = edited ? diffBySentence(rest, lineRoom) : rest;
    return changed.some((l) => /^[-+]/.test(l)) ? packLines(changed, [at], [], room, signed(breakLine)) : [];
  });
  return packUnits(units, header, budget, "헝크");
}

// 전문을 예산 안에 나눈다 — 분할 단위: 문단(빈 줄) → 줄 (ISSUE-1060) → 문장 → 낱말 (ISSUE-809).
// 빈 줄 없이 이어진 덩어리(표·코드 블록·긴 목록)가 예산을 넘으면 줄 단위로 한 번 더 나눈다.
// 표는 머리 줄 둘(제목 줄 + 구분 줄)을 덩어리마다 다시 붙이고, 코드 블록은 펜스를 덩어리마다
// 닫고 다시 연다. 빈칸 없이 예산을 넘는 덩어리만 분할 실패(= 영구 보류, ISSUE-852)다.
export function splitBody(body: string, budget: number): string[] {
  return splitBodyBy(body, budget, byWords);
}

function splitBodyBy(body: string, budget: number, breakLine: BreakLine): string[] {
  if (estimateTokens(body) <= budget) return [body];
  const paragraphs = body.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const units = paragraphs.flatMap((p) => (estimateTokens(p) <= budget ? [p] : splitBlock(p, budget, breakLine)));
  return packUnits(units, "", budget, "문단");
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

// 예산을 넘는 한 덩어리를 줄 단위로 나눈다. 덩어리마다 표 머리 줄 · 코드 펜스를 다시 씌운다.
function splitBlock(block: string, budget: number, breakLine: BreakLine): string[] {
  const lines = block.split("\n");
  const first = lines[0] ?? "";
  const second = lines[1] ?? "";
  if (first.trimStart().startsWith("|") && second.includes("-") && TABLE_SEPARATOR.test(second)) {
    return packLines(lines.slice(2), [first, second], [], budget, breakLine);
  }
  const fence = FENCE_OPEN.exec(first);
  if (fence !== null) {
    const marker = fence[1] as string;
    const rest = lines.slice(1);
    const last = rest[rest.length - 1];
    const closed = last !== undefined && last.trim().startsWith(marker) && last.trim().replace(/[`~]/g, "") === "";
    return packLines(closed ? rest.slice(0, -1) : rest, [first], [marker], budget, breakLine);
  }
  return packLines(lines, [], [], budget, breakLine);
}

function packLines(lines: string[], header: string[], footer: string[], budget: number, breakLine: BreakLine): string[] {
  const wrap = (body: string[]): string => [...header, ...body, ...footer].join("\n");
  const room = budget - estimateTokens(wrap([""]));
  // 머리 줄이 예산의 절반을 넘으면 조각마다 머리 줄만 되풀이해 보내게 된다 — 나누지 않는다.
  const fit = room < budget / 2 ? cannotBreak : breakLine;
  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of lines.flatMap((l) => (estimateTokens(l) <= room ? [l] : fit(l, room)))) {
    if (current.length > 0 && estimateTokens(wrap([...current, line])) > budget) {
      chunks.push(wrap(current));
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) chunks.push(wrap(current));
  return chunks;
}

function packUnits(units: string[], header: string, budget: number, unitName: string): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    const alone = header.length > 0 ? `${header}\n${unit}` : unit;
    if (estimateTokens(alone) > budget) {
      throw new SplitError(`${unitName} 하나가 예산(${budget})을 넘는다 — 더 나눌 수 없다`);
    }
    const merged = current.length === 0 ? alone : `${current}\n\n${unit}`;
    if (estimateTokens(merged) > budget) {
      chunks.push(current);
      current = alone;
    } else {
      current = merged;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// ---- 프롬프트 — 현행 1본 (PROMPT_VERSION). A/B 후보는 moayo-hq#270, 측정은 하네스 ----

function registryBlock(registry: Registry): string {
  const verbs = registry.verbs
    .map((v) => `- ${v.id} (${v.superclass} · ${v.label})`)
    .join("\n");
  return `동사 등록부 v${registry.version} — 이 목록 밖 동사는 쓰지 않는다:\n${verbs}`;
}

// 추출 규칙 — AC2~AC6 의 명문. 구조는 json_schema 가, 행동은 이 규칙이 강제한다.
function rulesBlock(kind: "incremental" | "reindex"): string {
  const rules = [
    "명시된 관계 서술만 추출한다 — 암시·추론만으로 성립하는 관계는 내지 않는다.",
    "관계 서술이 없으면 edges 는 빈 배열이다 — 억지 트리플을 만들지 않는다.",
    "무관 진술(「A 는 B 와 무관하다」)은 관계의 부재다 — refutes 엣지로 바꾸지 않는다.",
    `등록부에 맞는 동사가 없는 관계 서술은 ${FALLBACK_VERB_ID} 에 fallback: true 로 내려앉고, proposals 에 동사 원문(verbRaw)과 상위분류 추천을 남긴다.`,
    "헤지 서술(「~로 보인다」 「~일 수 있다」)은 confidence 를 1.0 미만으로 낮춰 표현한다.",
    kind === "incremental"
      ? "디프가 더한 서술의 관계만 edges 에, 디프가 지운 서술의 관계만 retracts 에 담는다 — 이미 알려진 엣지와 디프 밖 문단의 관계는 다시 내지 않는다."
      : "전문에서 edges 만 낸다 — retracts 는 항상 빈 배열이다.",
  ];
  return `규칙:\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`;
}

/**
 * p2 의 네 줄 (#245 AC1) — A/B 4라운드 우승 조합 r4(ab1 · ab2 · fb2 · ex) — 과 p3 의
 * 다섯째 줄 (#554 AC1 — 합성 표면명 분리: 사람+행위 합성 표기를 끝점으로 만들지 않는다).
 *
 * ⚠️ **자리가 측정의 일부다.** A/B 하네스는 이 넷을 프롬프트 **맨 끝**(디프·본문 뒤)에
 *    별도 「추가 규칙:」 블록으로 붙여 쟀다 — 그 꼴로 정밀도 0.851 이었다. 같은 문장을
 *    `rulesBlock` 안에 7~10번으로 녹여 보니 **실측 0.76 으로 떨어졌다**(2026-11-07 기록
 *    실행). 문장은 같아도 자리가 다르면 다른 물건이다: 그래서 **측정된 꼴 그대로** 맨 끝에
 *    선다. 자리를 옮기려면 먼저 그 꼴로 다시 측정한다.
 */
function extraRulesBlock(candidateRules: readonly string[] = []): string {
  const rules = [
    "instance-of 의 목적어는 범주 이름 하나다 — 서술구·정의문을 목적어로 쓰지 않고, 인물을 사상·학파에 instance-of 로 걸지 않는다(그런 관계는 related-to 다).",
    "refutes 는 증거·반론이 주어(s)에 선다 — 반박당하는 쪽이 목적어(o)다.",
    "fallback 판정: 노트의 서술이 등록부 다섯 동사의 뜻(분류·구성·인과·순차·연관) 중 하나에 들어맞으면 그 동사에 fallback: false 다. 노트가 등록부에 없는 구체적 동사(예: 악화시킨다·의심한다·치료한다)로 서술했을 때만 related-to 에 fallback: true 로 내려앉고 proposals 에 그 동사 원문을 남긴다.",
    "한 문장 안에 주어와 목적어가 함께 서술된 관계만 추출한다 — 노트 전체의 요지·분류·평가를 새 관계로 만들지 않고, 제목·주제에서 유도한 instance-of·is-a 를 내지 않는다.",
    "끝점 이름에서 사람 이름 뒤에 붙은 행위·판정 명사와 날짜는 뗀다 — 「하림 검수」·「하림 검수 대상」·「하림 지시」·「하림 판정 2026-11-19」 는 끝점이 될 수 없고, 그 자리의 끝점은 「하림」이다(「A 는 하림 검수 대상이다」도 범주 분류가 아니라 하림과의 관계 서술이다). 이 규칙은 끝점 표기만 바꾼다 — 어떤 관계를 추출할지는 규칙 1~6 그대로이고, 이 규칙을 이유로 새 엣지를 만들지 않는다.",
    ...candidateRules, // A/B 후보(ISSUE-1262) — 현행 다섯 줄 뒤에 붙는다. 비면 p3 와 글자까지 같다.
  ];
  return `추가 규칙:\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`;
}

/**
 * 추출 지시문 A/B 후보 (ISSUE-1262 · 결정 #1230) — **측정용이다. 서빙 길은 이것을 읽지 않는다**
 * (`extractReindex` 의 마지막 인자로만 들어오고, 그 인자를 넘기는 것은 품질 하네스뿐이다).
 * 요소마다 「추가 규칙:」 블록 끝에 붙는 문장과, 추출 동사 목록에 더할 동사가 있다.
 * 예시 문장은 픽스처 본문에서 따오지 않는다 — 정답을 가르치는 예시는 측정을 흐린다.
 */
export interface PromptCandidate {
  id: string;
  rules: readonly string[];
  /** 추출 동사 목록(등록부 블록 · json_schema enum)에 더할 동사 — 사용자 등록부에 같은 id 가 있으면 그쪽이 이긴다. */
  verbs: readonly Verb[];
}

export const PROMPT_CANDIDATES: readonly PromptCandidate[] = [
  {
    id: "authorship",
    rules: [
      "authored-by 는 작품·문서가 주어(s)이고 지은 사람이 목적어(o)다 — 「『바람의 기록』은 서윤이 썼다」 → (『바람의 기록』) -[authored-by]-> (서윤). assigned-to 는 일·과제가 주어이고 맡은 사람·팀이 목적어다 — 「배포 점검은 운영팀이 맡는다」 → (배포 점검) -[assigned-to]-> (운영팀). 둘 다 fallback: false 다. 이 두 동사에 한해, 주어가 되는 작품·일의 이름이 그 문장이 아니라 노트의 제목·첫 줄에 있어도 추출한다(「담당은 하림이 맡는다」 → 제목의 일 -[assigned-to]-> 하림).",
    ],
    verbs: [
      { id: "authored-by", superclass: "연관", label: "작성자" },
      { id: "assigned-to", superclass: "연관", label: "담당자" },
    ],
  },
  {
    id: "modifier",
    rules: [
      "끝점 이름은 수식어를 뗀 가장 짧은 이름이다 — 때·횟수·그날의 사정을 꾸미는 말(「어제 읽은」·「이번 달」·「세 번째」)은 뗀다: 「어제 읽은 논문」의 끝점은 「논문」이다. 뜻을 바꾸는 수식어(「과도한」·「잦은」·「높은」)는 남긴다. 이 규칙은 끝점 표기만 바꾼다 — 이 규칙을 이유로 새 엣지를 만들지 않는다.",
    ],
    verbs: [],
  },
  {
    id: "hedge",
    rules: [
      "판단을 유보한 서술(「~인지는 확신이 없다」·「단정하기 어렵다」·「아직 모르겠다」)은 causes·supports·refutes 로 올리지 않는다 — 노트가 「관련이 있어 보인다」고만 적었으면 related-to 에 fallback: false 다. 부정문(「A 는 B 를 일으키지 않는다」·「A 는 B 의 일부가 아니다」)은 관계의 부재다 — 엣지를 내지 않는다.",
    ],
    verbs: [],
  },
  // 둘째 판 (ISSUE-1324) — 합친 분모 첫 정식 기록의 미달 원인 둘을 겨냥한다: 골드에 없는 관계(개발 분할 오답
  // 22건 중 20건) · 함정 두 꼴(나열을 순차로 · 겸하는 역할을 분류로). 문장은 옛 분모와 개발 분할만 보고 썼다.
  {
    id: "claims",
    rules: [
      "노트가 일반적인 사실·원리·절차·구성으로 적은 관계만 추출한다 — 지나가는 언급, 한 번 있었던 일의 경위(「그날은 A 를 하고 나서 B 를 했다」), 예시·비유 속에만 나오는 관계는 엣지로 내지 않는다. 이 규칙은 엣지를 줄일 뿐이다 — 이 규칙을 이유로 새 엣지를 만들지 않는다.",
    ],
    verbs: [],
  },
  {
    id: "sequence",
    rules: [
      "precedes 는 본문이 앞뒤를 말할 때만 고른다(「먼저」·「다음에」·「~한 뒤」·「~하기 전에」). 나란히 든 항목, 함께 하는 일, 번갈아 하는 일은 순서가 아니다 — 「장보기와 설거지를 같은 날 한다」에서 precedes 를 내지 않는다.",
    ],
    verbs: [],
  },
  {
    id: "kind",
    rules: [
      "is-a·instance-of 는 「X 는 Y 의 한 종류·한 사례다」일 때만 고른다. 역할을 겸한다, 어디에 속한다, 무엇을 맡는다·한다는 분류가 아니다 — 「편집장이 교열도 겸한다」에서 (편집장) -[is-a]-> (교열) 을 내지 않는다. 전체의 부분·구성 요소는 part-of 다.",
    ],
    verbs: [],
  },
  // 셋째 판 (지도 #1616 · 수단 고르기 #1626) — 영어 개인 노트 5차분 개발 분할의 못 맞춘 45건 중 약 16건이 「관계는
  // 찾았는데 끝점이 길다」였다(#1787 측정). 그 두 꼴을 따로 겨냥한다. 옛 `modifier`(때 · 횟수를 꾸미는 말)와 다른 문장이다.
  {
    id: "thing",
    rules: [
      "끝점은 사물·사람·개념의 이름이다 — 일어난 일이나 동작을 풀어 쓴 구(「~하기」·「~되는 것」, 영어의 동명사구·동사구)는 끝점이 될 수 없고, 그 구 안의 이름만 끝점으로 쓴다: 「switching to oat flour」의 끝점은 「oat flour」이고 「varnish cracking early」의 끝점은 「varnish」다. 이 규칙은 끝점 표기만 바꾼다 — 이 규칙을 이유로 새 엣지를 만들지 않는다.",
    ],
    verbs: [],
  },
  {
    id: "bare",
    rules: [
      "끝점 이름은 본문의 낱말 그대로 쓰되 가장 짧은 이름이다 — 앞에 붙은 관사·소유격·수량과 크기·상태·인상을 말하는 꾸밈말은 뗀다: 「my wobbly rented tripod」의 끝점은 「tripod」다. 종류를 가르는 말(「oat flour」의 「oat」)은 남긴다. 이 규칙은 끝점 표기만 바꾼다 — 이 규칙을 이유로 새 엣지를 만들지 않는다.",
    ],
    verbs: [],
  },
];

/** 후보 id 들 → 후보. 모르는 id · 겹친 id 는 선다 — 오타 난 후보가 조용히 p3 로 재어지면 안 된다. */
export function promptCandidatesOf(ids: readonly string[]): PromptCandidate[] {
  if (new Set(ids).size !== ids.length) throw new HubError(400, [`후보가 겹친다: ${ids.join(" + ")}`]);
  return ids.map((id) => {
    const found = PROMPT_CANDIDATES.find((c) => c.id === id);
    if (found === undefined) throw new HubError(400, [`모르는 후보다: ${id} (${PROMPT_CANDIDATES.map((c) => c.id).join(" · ")})`]);
    return found;
  });
}

/**
 * 후보가 연 동사를 더한 등록부 — 추출 요청과 채점이 같은 것을 쓴다. 사용자 등록부에 같은 id 가 이미 서
 * 있으면 더하지 않는다: 동사 목록에 그 id 는 한 번이고 사용자의 정의가 이긴다(`activeSystemVerbs` 와 같은 규칙).
 */
export function registryWithCandidates(registry: Registry, candidates: readonly PromptCandidate[]): Registry {
  const have = new Set(registry.verbs.map((v) => v.id));
  const added: Verb[] = [];
  for (const c of candidates) {
    for (const v of c.verbs) {
      if (have.has(v.id)) continue;
      have.add(v.id);
      added.push({ ...v });
    }
  }
  return added.length === 0 ? registry : { ...registry, verbs: [...registry.verbs, ...added] };
}

/**
 * 지시문에 싣는 기존 관계의 글자 상한 (ISSUE-2023) — 관계가 많은 노트(운영 실측: 225개 · 약 9,000자)는 본문 없이도
 * 문맥 8,192토큰을 넘어 엔진이 400 으로 거절했고, 그 노트는 가져올 때마다 보류됐다(2026-12-22 부터).
 * 본문 6,000자 · 지시문 약 800토큰 · 답 2,000토큰을 빼고 남는 자리다.
 */
export const EXTRACT_MAX_CONTEXT_CHARS = 2400;

const contextLine = (e: ContextEdge): string => `- (${e.s}) -[${e.v}]-> (${e.o})`;

/**
 * 상한 안에 들 기존 관계를 고른다 — 이 조각의 글에 두 이름이 다 나오는 관계, 하나가 나오는 관계, 나머지 순이다.
 * 고른 것은 원래 순서로 싣는다. 상한 안이면 그대로다(지시문이 글자까지 같다). 빠진 관계도 「이미 알려진 것」으로
 * 걸러지는 것은 같다(mergeOutputs 는 노트의 기존 관계 전부를 본다).
 */
export function contextForChunk(context: readonly ContextEdge[], chunk: string, maxChars = EXTRACT_MAX_CONTEXT_CHARS): ContextEdge[] {
  const size = (e: ContextEdge): number => contextLine(e).length + 1;
  if (context.reduce((n, e) => n + size(e), 0) <= maxChars) return [...context];
  const near = (e: ContextEdge): number => (chunk.includes(e.s) ? 1 : 0) + (chunk.includes(e.o) ? 1 : 0);
  const ranked = [...context].sort((a, b) => near(b) - near(a)); // 동률은 입력 순서(안정 정렬)
  const kept = new Set<ContextEdge>();
  let left = maxChars;
  for (const e of ranked) {
    if (size(e) > left) continue;
    kept.add(e);
    left -= size(e);
  }
  return context.filter((e) => kept.has(e));
}

function contextBlock(context: readonly ContextEdge[]): string {
  if (context.length === 0) return "이미 알려진 엣지: 없음";
  const lines = context.map(contextLine).join("\n");
  return `이미 알려진 엣지 (이 노트 출처):\n${lines}`;
}

/** 두 이름이 모두 앞선 메일에만 있는 관계는 그 메일의 것이다 — 답장의 관계로 다시 내지 않는다 (ISSUE-2097). */
function ownEdgesOnly(out: EngineOutput, thread: string, text: string): EngineOutput {
  if (thread === "") return out;
  const own = (e: { s?: string; o?: string }): boolean => [e.s, e.o].some((name) => name !== undefined && text.includes(name));
  return { ...out, edges: out.edges.filter(own), proposals: out.proposals.filter((p) => (p.s === undefined && p.o === undefined) || own(p)) };
}

/** 답장이 가리키는 말의 이름을 찾을 재료 (ISSUE-2097) — 앞선 메일이 없으면 아무것도 붙지 않는다(지시문이 글자까지 같다). */
const threadBlock = (thread: string): string[] =>
  thread === ""
    ? []
    : [
        `앞서 오간 메일 (참고용 — 여기에만 적힌 관계는 내지 않는다. 대상 노트가 「그 안」·「말씀하신 것」처럼 가리키기만 한 것의 이름을 여기서 찾아 끝점에 쓴다):\n${thread}`,
      ];

export function buildIncrementalPrompt(
  note: string,
  diffChunk: string,
  context: readonly ContextEdge[],
  registry: Registry,
  thread = "",
): string {
  return [
    "너는 노트의 관계 서술을 닫힌 동사의 그래프로 추출한다. 출력은 JSON 하나 — {edges, retracts, proposals}.",
    registryBlock(registry),
    rulesBlock("incremental"),
    contextBlock(contextForChunk(context, diffChunk)),
    ...threadBlock(thread),
    `대상 노트: ${note}`,
    `디프:\n${diffChunk}`,
    extraRulesBlock(), // ⚠️ 맨 끝 — 측정된 자리다 (extraRulesBlock 머리주석)
  ].join("\n\n");
}

export function buildReindexPrompt(
  note: string,
  bodyChunk: string,
  registry: Registry,
  /** A/B 후보의 추가 규칙 (ISSUE-1262) — 하네스만 넘긴다. 서빙 길은 넘기지 않는다. */
  candidateRules: readonly string[] = [],
  thread = "",
): string {
  return [
    "너는 노트의 관계 서술을 닫힌 동사의 그래프로 추출한다. 출력은 JSON 하나 — {edges, retracts, proposals}.",
    registryBlock(registry),
    rulesBlock("reindex"),
    ...threadBlock(thread),
    `대상 노트: ${note}`,
    `본문:\n${bodyChunk}`,
    extraRulesBlock(candidateRules), // ⚠️ 맨 끝 — 측정된 자리다 (extraRulesBlock 머리주석)
  ].join("\n\n");
}

// ---- API1 — POST /v1/extract/incremental ----

// 그래프 문맥 — 변경 노트 출처의 기존 엣지. 허브는 저장하지 않으므로 요청에 실려 온다.
export interface ContextEdge {
  s: string;
  v: string;
  o: string;
  note: string;
}

export interface IncrementalChange {
  note: string; // vault 상대 경로
  diff: string; // 수집(F1)이 세운 unified diff
}

export interface IncrementalRequest {
  registry: Registry;
  changes: IncrementalChange[];
  context: ContextEdge[];
  budget?: number; // 엔진 컨텍스트 예산 (서빙 설정값) — 추정 토큰
}

export interface HeldNote {
  note: string;
  reason: string;
  /**
   * 영구 보류 (ISSUE-852) — 같은 입력이면 다음에도 반드시 같은 보류가 서는 결정론 사유
   * (분할 실패 꼴: 빈칸 없이 이어진 덩어리가 예산을 넘는다). 재시도가 결과를 바꾸지 못하므로 호출 측의
   * 재시도 길(보류 소스 커서 백지 — ISSUE-503)에서 빠져야 한다 — 안 빼면 보류 1건이 그 소스
   * **전량** 재수집·재추출을 당김마다 부른다. 미설정 = 일시(전송 502·엔진 거절 꼴) — 현행
   * 재시도 유지. ⚠️ additive 만 — 이 꼴은 플러그인도 소비한다: 기존 필드의 변경·제거 금지.
   */
  permanent?: boolean;
  /**
   * 엔진 기각 (ISSUE-1139) — 재시도를 다 쓰도록 출력이 스키마에서 기각됐다(422). 일시 보류로 남지만,
   * 같은 입력이 당김마다 같은 기각을 낸다면 그것은 결정론이다 — 그 판정의 재료로 **수만** 센다.
   * 미설정 = 기각이 아니다(전송·분할 등). ⚠️ additive 만 — 플러그인도 소비하는 꼴이다.
   */
  engineRejected?: boolean;
}

/** 엔진 예외 → 보류 항목. 422(스키마 기각 소진)만 기각 표지를 단다 (ISSUE-1139). */
function heldFromEngineFailure(note: string, e: HubError): HeldNote {
  const reason = e.problems.join(" · ");
  return e.status === 422 ? { note, reason, engineRejected: true } : { note, reason };
}

/**
 * 분할 실패의 보류 항목 (ISSUE-852) — SplitError 만 결정론(영구)이다. 그 밖의 예외를 영구로
 * 단정하면 재시도 길(ISSUE-503)의 자가 치유가 조용히 꺼지므로, 일시로 둔다.
 */
function heldFromSplitFailure(note: string, e: unknown): HeldNote {
  const reason = (e as Error).message;
  return e instanceof SplitError ? { note, reason, permanent: true } : { note, reason };
}

export interface IncrementalResponse {
  add: EdgeWrite[];
  retract: EdgeRetract[];
  proposals: Observation[];
  held: HeldNote[]; // 보류·통지 대상 — 파이프라인 전체 중단 0 (AC11)
  /**
   * 연관으로 내려 받은 관계 수 (ISSUE-1240) — 등록부 동사에 연관 표시가 붙어 온 것. 0 이면 싣지 않는다.
   * ⚠️ additive 만 — 이 꼴은 플러그인도 소비한다.
   */
  coerced?: number;
}

// 허브는 등록부를 저장하지 않는다 — 안 실려 오면 400 (AC12, 무상태의 집행).
function validateRegistry(registry: Registry | undefined): asserts registry is Registry {
  const problems: string[] = [];
  if (!registry || !Array.isArray(registry.verbs) || registry.verbs.length === 0) {
    problems.push("등록부가 실리지 않았습니다 — 허브는 무상태라 요청마다 실려야 합니다");
  } else if (!registry.verbs.some((v) => v.id === FALLBACK_VERB_ID)) {
    problems.push(`등록부에 폴백 동사 ${FALLBACK_VERB_ID} 가 없습니다 — 폴백이 내려앉을 자리가 없습니다`);
  }
  if (problems.length > 0) throw new HubError(400, problems);
}

/** 재시도 요청에 붙는 위반 내용의 상한 — 위반이 길어도 본문의 문맥 예산을 먹지 않게. */
export const RETRY_FEEDBACK_MAX_PROBLEMS = 5;
export const RETRY_FEEDBACK_MAX_CHARS = 600;

/**
 * 재시도 요청 (ISSUE-1240) — 첫 요청 뒤에 직전 출력의 위반 내용을 붙인다. 전에는 같은 요청을 그대로
 * 다시 보냈다: temperature 0 이라 같은 답이 왔고 재시도 둘이 헛돌았다(#1235 실측 — 세 시도가 글자까지
 * 같았다). ⚠️ **첫 요청은 건드리지 않는다** — 지시문(PROMPT_VERSION)은 그대로이고 이 꼬리는 위반이
 * 났을 때만 선다. 위반 내용은 허브가 만든 문장이고, 그 안의 값은 모델 자신의 직전 출력이다.
 */
export function buildRetryPrompt(prompt: string, problems: readonly string[]): string {
  const listed = problems.slice(0, RETRY_FEEDBACK_MAX_PROBLEMS).map((p) => `- ${p}`).join("\n");
  const feedback = listed.length > RETRY_FEEDBACK_MAX_CHARS ? `${listed.slice(0, RETRY_FEEDBACK_MAX_CHARS)}…` : listed;
  return `${prompt}\n\n직전 출력은 아래 계약을 어겨 버려졌다. 같은 입력에서 이 위반만 고쳐 다시 출력한다.\n${feedback}`;
}

/**
 * 되풀이해 끊은 답을 한 번 되물을 때 붙이는 말 (ISSUE-1841) — 첫 요청의 지시문은 그대로다.
 * 나눠 물으면 본문 앞뒤에 걸친 관계를 잃을 수 있다(실측 한 노트: 정답 16건 중 되묻기 9 · 나누기 3).
 */
export const REPEATED_FEEDBACK = "같은 관계를 되풀이해 답이 끝나지 않았다 — 관계마다 한 번만 쓰고, 본문에 더 없으면 배열을 닫고 끝낸다";

// 스키마 위반 출력은 기각·재시도, 소진되면 호출 측이 그 노트만 보류한다 (AC8·AC11).
async function callEngine(engine: Engine, prompt: string, registry: Registry): Promise<EngineOutput> {
  const problems: string[] = [];
  let last: readonly string[] = [];
  for (let attempt = 0; attempt <= MAX_ENGINE_RETRIES; attempt += 1) {
    const call = buildEngineCall(attempt === 0 ? prompt : buildRetryPrompt(prompt, last), registry);
    assertEngineContract(call as unknown as Record<string, unknown>);
    const text = await engine.complete(call);
    try {
      return parseEngineOutput(text, registry);
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      last = e.problems;
      problems.push(`시도 ${attempt + 1}: ${e.problems.join(" · ")}`);
    }
  }
  throw new HubError(422, problems);
}

/** 조각을 둘 이상으로 나눈다 (ISSUE-1821). 나눌 수 없으면 빈 목록이다. */
type Bisect = (chunk: string) => string[];

// 반에서 시작해 조금씩 크게 나눠 본다 — 문단 하나가 절반을 넘으면 반으로는 나눌 수 없지만 그 문단을 떼어 낼 수는 있다.
// 줄 사이에서 나눌 수 없으면 문장 사이에서 나눈다 (ISSUE-809) — 줄바꿈 없는 긴 글이 여기로 온다. 문장 안은 자르지 않는다.
function bisectBy(split: (text: string, budget: number, breakLine: BreakLine) => string[], chunk: string): string[] {
  const tries = [cannotBreak, bySentences].flatMap((breakLine) => [1 / 2, 2 / 3, 4 / 5].map((share) => ({ breakLine, share })));
  for (const { breakLine, share } of tries) {
    try {
      const parts = split(chunk, Math.ceil(estimateTokens(chunk) * share), breakLine);
      if (parts.length > 1) return parts;
    } catch (e) {
      if (!(e instanceof SplitError)) throw e;
    }
  }
  return [];
}

const bisectBody: Bisect = (chunk) => bisectBy(splitBodyBy, chunk);

// 디프는 헝크 사이에서 먼저 나눈다. 지운 줄이 있는 헝크는 나누지 않는다 — 고친 문장의 옛 줄과 새 줄이 다른 조각에 가면
// 앞 조각이 멀쩡한 관계를 철회하고, 뒤 조각의 같은 관계는 「이미 있는 관계」로 걸러져 사라진다.
const bisectDiff: Bisect = (chunk) => {
  const lines = chunk.split("\n");
  const starts = lines.flatMap((l, i) => (/^@@ -\d/.test(l) ? [i] : []));
  const first = starts[0];
  if (first === undefined) return bisectBody(chunk); // 수신함 캡처 본문 — 디프가 아니다
  const middle = starts[Math.ceil(starts.length / 2)];
  if (middle !== undefined) {
    return [lines.slice(0, middle).join("\n"), [...lines.slice(0, first), ...lines.slice(middle)].join("\n")];
  }
  return lines.slice(first).some((l) => l.startsWith("-")) ? [] : bisectBy(splitDiffBy, chunk);
};

/**
 * 본문 조각 하나의 추출 (ISSUE-1821) — 답이 잘리면 조각을 나눠 원래 순서로 다시 묻는다.
 * 첫 답이 되풀이로 끊겼으면 나누기 전에 같은 본문을 한 번 되묻는다 (ISSUE-1841). 그 답도 못 쓰면(되풀이 · 잘림 · 위반)
 * 그다음은 되묻지 않았을 때와 같다 — 되물은 답은 아래 횟수에 세지 않는다. 세면 나눠서 살던 노트가 새로 보류된다.
 * 잘린 답은 조각 하나에 `MAX_TRUNCATED_CALLS` 번까지다(일찍 끊은 답은 두 배까지): 그 하나가 정상 답 여러 개의 값이라, 다 쓰면 남은 조각을 묻지 않고 노트를 보류한다.
 */
async function extractChunk(
  engine: Engine,
  registry: Registry,
  chunk: string,
  promptOf: (chunk: string) => string,
  bisect: Bisect,
): Promise<EngineOutput[]> {
  let truncated = 0;
  const ask = async (part: string): Promise<EngineOutput[]> => {
    try {
      return [await callEngine(engine, promptOf(part), registry)];
    } catch (e) {
      if (!(e instanceof OutputTruncatedError)) throw e;
      if (e.repeated && part === chunk) {
        try {
          return [await callEngine(engine, buildRetryPrompt(promptOf(part), [REPEATED_FEEDBACK]), registry)];
        } catch (again) {
          if (!(again instanceof HubError && again.status === 422)) throw again; // 전송 실패는 지금처럼 노트를 보류한다
        }
      }
      truncated += e.repeated ? 0.5 : 1;
      const parts = truncated >= MAX_TRUNCATED_CALLS ? [] : bisect(part);
      if (parts.length < 2) throw e; // 일시 보류다 — 분할 실패(영구)로 바꾸지 않는다
      const outputs: EngineOutput[] = [];
      for (const p of parts) outputs.push(...(await ask(p)));
      return outputs;
    }
  };
  return ask(chunk);
}

const edgeKey = (e: { s: string; v: string; o: string }) => `${e.s}\u0000${e.v}\u0000${e.o}`;

// ---- 노트 동시성 (ISSUE-855) ----

/** 노트 동시성의 설정 상한 — #849 판정 1 (Henry 2026-11-28): 기본 4 · 상한 8. */
export const MAX_EXTRACT_CONCURRENCY = 8;

/**
 * 동시성 설정의 클램프 (ISSUE-855 AC5) — 0·음수·비수치는 안전 기본값으로, 상한 초과는 상한으로.
 * 예외를 던지지 않는다: 설정이 틀려도 기동이 서지 않는다.
 */
export function clampExtractConcurrency(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < 1) return fallback;
  return Math.min(floored, MAX_EXTRACT_CONCURRENCY);
}

/**
 * 입력 순서를 보존하는 동시 실행 (ISSUE-855) — 발행은 워커 N 이 동시에, 결과는 입력 자리에.
 * 추출 문맥이 노트 한정이라 노트 간 병렬은 의미론 무변이고, 호출 측이 결과를 **입력 순서로**
 * 병합하므로 산출이 직렬 실행과 동일하다. fn 이 던지면(비-HubError 꼴 — 요청 전체가 죽는 현행
 * 의미론) 그대로 전파하고, 남은 워커는 새 노트를 집지 않는다.
 * 승격 패스(promote.ts — ISSUE-857)도 같은 풀을 쓴다: 판정끼리 독립이라 같은 계약이 선다.
 */
export async function mapNotePool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next;
      next += 1;
      const item = items[i];
      if (failed || item === undefined) return;
      try {
        results[i] = await fn(item);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}

export async function extractIncremental(
  engine: Engine,
  request: IncrementalRequest,
  /** 진행 보고 (ISSUE-487 F6) — 노트 하나가 닫힐 때마다 부른다(보류도 닫힘이다). */
  onNote?: (done: number, total: number) => void,
  /**
   * 노트 동시성 (ISSUE-855) — 기본 1(직렬). 서빙 허브만 올린다(기본 4 · 상한 8). 게이트
   * record(#575 단독 규율)와 BYO(남의 끝점)는 이 인자를 넘기지 않아 직렬 그대로다.
   */
  concurrency?: number,
  /** 노트마다의 앞선 메일 (ISSUE-2097) — 허브의 가져오기만 넘긴다. 요청 본문에서 오지 않는다(크레딧을 세지 않는 글이다). */
  threads?: ReadonlyMap<string, string>,
): Promise<IncrementalResponse> {
  validateRegistry(request.registry);
  const budget = request.budget ?? DEFAULT_CONTEXT_BUDGET;
  const response: IncrementalResponse = { add: [], retract: [], proposals: [], held: [] };
  const changes = request.changes ?? [];
  const total = changes.length;
  let done = 0;
  const tick = (): void => {
    done += 1;
    onNote?.(done, total);
  };

  type NoteResult = { held: HeldNote } | { outputs: EngineOutput[]; context: ContextEdge[] };
  // 노트 하나의 추출 — 청크는 노트 안 직렬이다 (AC2: 뒤 청크의 retract 의미 보존).
  const extractNote = async (change: IncrementalChange): Promise<NoteResult> => {
    const context = (request.context ?? []).filter((e) => e.note === change.note);
    const thread = threads?.get(change.note) ?? "";
    let chunks: string[];
    try {
      chunks = splitDiff(eraseUniqueIds(change.diff), budget - estimateTokens(thread)); // 옛 플러그인이 보낸 글에서도 지운다 (ISSUE-2080)
    } catch (e) {
      return { held: heldFromSplitFailure(change.note, e) }; // 분할 실패 = 영구 (ISSUE-852)
    }

    const outputs: EngineOutput[] = [];
    try {
      for (const chunk of chunks) {
        const outs = await extractChunk(
          engine,
          request.registry,
          chunk,
          (part) => buildIncrementalPrompt(change.note, part, context, request.registry, thread),
          bisectDiff,
        );
        for (const out of outs) outputs.push(dropSplitCauses(restoreOutputBrackets(ownEdgesOnly(out, thread, change.diff), `${thread}\n${change.diff}`), change.diff, change.note));
      }
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      // 그 노트만 보류 — 다른 노트의 처리는 계속된다 (AC8·AC11 · ISSUE-855 AC3)
      return { held: heldFromEngineFailure(change.note, e) };
    }
    return { outputs, context };
  };

  const results = await mapNotePool(changes, clampExtractConcurrency(concurrency, 1), async (change) => {
    const result = await extractNote(change);
    tick(); // 닫힘(진행 보고)은 완료 순 — 병합은 아래에서 입력 순으로 수렴한다
    return result;
  });

  for (const [i, change] of changes.entries()) {
    const result = results[i];
    if (result === undefined) throw new HubError(500, ["동시 실행 결과 누락 — 도달 불가"]);
    if ("held" in result) response.held.push(result.held);
    else mergeOutputs(response, result.outputs, change.note, result.context);
  }
  return response;
}

// 청크 산출 병합 — 중복 제거 + 이미 알려진 엣지 걸러내기(churn 0, AC9).
function mergeOutputs(
  response: IncrementalResponse,
  outputs: EngineOutput[],
  note: string,
  context: readonly ContextEdge[],
): void {
  const known = new Set(context.map(edgeKey));
  const seenAdds = new Set(response.add.map(edgeKey));
  const seenRetracts = new Set(response.retract.map(edgeKey));
  const seenProposals = new Set(response.proposals.map((p) => `${p.verbRaw}\u0000${p.note}`));

  for (const out of outputs) {
    if (out.coerced > 0) response.coerced = (response.coerced ?? 0) + out.coerced;
    for (const e of out.edges) {
      const key = edgeKey(e);
      if (known.has(key) || seenAdds.has(key)) continue;
      seenAdds.add(key);
      response.add.push({
        s: e.s,
        v: e.v,
        o: e.o,
        confidence: e.confidence,
        fallback: e.fallback,
        by: "auto",
        src: { note, origin: "extract" },
      });
    }
    for (const r of out.retracts) {
      const key = edgeKey(r);
      if (seenRetracts.has(key)) continue;
      seenRetracts.add(key);
      response.retract.push({ s: r.s, v: r.v, o: r.o, note });
    }
    for (const p of out.proposals) pushObservation(response.proposals, seenProposals, p, note);
  }
}

// 관측 적재 — 증분·재색인 공용. 같은 (원문, 노트)는 한 관측이고 끝점 쌍만 더한다 (ISSUE-853) —
// 관측 수(승격 임계의 분모)는 무변. 재색인도 쌍을 싣는다 (ISSUE-857): 최초 색인 길에서 폴백
// 엣지↔동사 원문 귀속이 끊기면 승격 패스가 근거 없이 서게 된다.
function pushObservation(proposals: Observation[], seen: Set<string>, p: RawProposal, note: string): void {
  const key = `${p.verbRaw}\u0000${note}`;
  const pair = p.s !== undefined && p.o !== undefined ? { s: p.s, o: p.o } : null;
  if (seen.has(key)) {
    if (pair !== null) {
      const existing = proposals.find((q) => q.verbRaw === p.verbRaw && q.note === note);
      if (existing && !(existing.pairs ?? []).some((x) => x.s === pair.s && x.o === pair.o)) {
        existing.pairs = [...(existing.pairs ?? []), pair];
      }
    }
    return;
  }
  seen.add(key);
  proposals.push({
    verbRaw: p.verbRaw,
    superclassHint: p.superclass,
    note,
    ...(pair !== null ? { pairs: [pair] } : {}),
  });
}

// ---- API2 — POST /v1/extract/reindex ----

export interface ReindexNote {
  note: string;
  body: string; // 전문 — 수집(F1)과 같은 입력 규칙(투영 제외)을 플러그인이 이미 적용했다
}

export interface ReindexRequest {
  registry: Registry;
  notes: ReindexNote[];
  budget?: number;
}

export interface ReindexResponse {
  edges: EdgeWrite[]; // 전체 재생성 산출물 — 원자 교체(rebuild)는 정본 쪽이 진다 (AC10)
  proposals: Observation[];
  held: HeldNote[];
  versions: { registry: number; prompt: string }; // meta 기록용 버전 메타
  /**
   * 연관으로 내려 받은 관계 수 (ISSUE-1240) — 등록부 동사에 연관 표시가 붙어 온 것. 0 이면 싣지 않는다.
   * ⚠️ additive 만 — 이 꼴은 플러그인도 소비한다.
   */
  coerced?: number;
}

export async function extractReindex(
  engine: Engine,
  request: ReindexRequest,
  /** 진행 보고 (ISSUE-487 F6) — 노트 하나가 닫힐 때마다 부른다(보류도 닫힘이다: 막대가 멈추면 안 된다). */
  onNote?: (done: number, total: number) => void,
  /**
   * 노트 동시성 (ISSUE-855) — 기본 1(직렬). 서빙 허브만 올린다(기본 4 · 상한 8). 게이트
   * record(#575 단독 규율)와 BYO(남의 끝점)는 이 인자를 넘기지 않아 직렬 그대로다.
   */
  concurrency?: number,
  /** A/B 후보의 추가 규칙 (ISSUE-1262) — **품질 하네스만 넘긴다.** 요청 본문에서 오지 않는다(지시문 주입 길이 된다). */
  candidateRules?: readonly string[],
  /** 노트마다의 앞선 메일 (ISSUE-2097) — `extractIncremental` 과 같다. */
  threads?: ReadonlyMap<string, string>,
): Promise<ReindexResponse> {
  validateRegistry(request.registry);
  const budget = request.budget ?? DEFAULT_CONTEXT_BUDGET;
  const response: ReindexResponse = {
    edges: [],
    proposals: [],
    held: [],
    versions: { registry: request.registry.version, prompt: PROMPT_VERSION },
  };
  const seenEdges = new Set<string>();
  const seenProposals = new Set<string>();
  const notes = request.notes ?? [];
  const total = notes.length;
  let done = 0;
  const tick = (): void => {
    done += 1;
    onNote?.(done, total);
  };

  type NoteResult = { held: HeldNote } | { outputs: EngineOutput[] };
  // 노트 하나의 추출 — 청크는 노트 안 직렬이다 (AC2).
  const extractNote = async ({ note, body }: ReindexNote): Promise<NoteResult> => {
    const thread = threads?.get(note) ?? "";
    let chunks: string[];
    try {
      chunks = splitBody(body, budget - estimateTokens(thread));
    } catch (e) {
      return { held: heldFromSplitFailure(note, e) }; // 분할 실패 = 영구 (ISSUE-852)
    }

    const outputs: EngineOutput[] = [];
    try {
      for (const chunk of chunks) {
        const outs = await extractChunk(
          engine,
          request.registry,
          chunk,
          (part) => buildReindexPrompt(note, part, request.registry, candidateRules, thread),
          bisectBody,
        );
        for (const out of outs) outputs.push(dropSplitCauses(restoreOutputBrackets(ownEdgesOnly(out, thread, body), `${thread}\n${body}`), body, note));
      }
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      return { held: heldFromEngineFailure(note, e) };
    }
    return { outputs };
  };

  const results = await mapNotePool(notes, clampExtractConcurrency(concurrency, 1), async (noteInput) => {
    const result = await extractNote(noteInput);
    tick(); // 닫힘(진행 보고)은 완료 순 — 병합은 아래에서 입력 순으로 수렴한다
    return result;
  });

  for (const [i, { note }] of notes.entries()) {
    const result = results[i];
    if (result === undefined) throw new HubError(500, ["동시 실행 결과 누락 — 도달 불가"]);
    if ("held" in result) {
      response.held.push(result.held);
      continue;
    }

    for (const out of result.outputs) {
      if (out.coerced > 0) response.coerced = (response.coerced ?? 0) + out.coerced;
      // 재색인에 철회는 없다 — 전체 재생성이므로 엔진의 retracts 는 버린다
      for (const e of out.edges) {
        const key = `${note}\u0000${edgeKey(e)}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        response.edges.push({
          s: e.s,
          v: e.v,
          o: e.o,
          confidence: e.confidence,
          fallback: e.fallback,
          by: "auto",
          src: { note, origin: "extract" },
        });
      }
      for (const p of out.proposals) pushObservation(response.proposals, seenProposals, p, note);
    }
  }
  return response;
}
