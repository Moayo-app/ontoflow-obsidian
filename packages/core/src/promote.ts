// 폴백 동사 승격 2차 패스 (ISSUE-857 · #849 판정 3·4·6) — 추출이 등록부 밖 서술을 연관
// (related-to + fallback)으로 접은 엣지에 한해, 「이 서술은 닫힌 동사 중 어디인가 / 해당 없음」을
// 1회 판정한다. FDE 노동의 기계 몫(맥락 대조)을 기계가 지고, 확정은 사람이 한다.
//
// ⭐ 지위 — moayo-hq#270 재론이 아니라 **정규화 2차 패스(normalize.ts) 선례의 연장**이다:
//    같은 강한 1모델 + 스키마 강제(enum)의 후처리 판정이고, 기각된 것은 추출의 3단 분해였다.
//    추출 프롬프트·PROMPT_VERSION 무변이라 게이트 재기준선이 없다.
// ⛔ 산출은 S2 타이핑 제안뿐이다 — 그래프(노드·엣지) 무변, 자동 적용 0 (#80 AC2 · #797 ⓔ).
// ⛔ 과금 0 — 소비처는 출시 시점에 닫혔다(제8조③). 과금 입력은 요청 노트뿐이라(server.ts
//    extract 의 billedNotes) 이 단의 호출은 장부에 닿을 길이 없다 — 전 플랜 동일.
// 실패는 보수 기본이다 — 판정이 서지 않으면 후보가 없을 뿐, 추출 산출은 그대로 간다
// (AC3 · AC6 — BYO 로컬 엔진도 같은 단을 지난다).
//
// 분모 유계 — 근거(동사 원문 — ISSUE-853 귀속)가 있는 추출발 폴백 엣지만 판정대에 오른다.
// 폴백율 기준선 0.12 ⇒ 추가 호출 ≈ 노트 3건당 1콜. 위키링크 폴백은 원문이 없어 오르지 않는다.
import {
  ENGINE_MODEL,
  HubError,
  MAX_ENGINE_RETRIES,
  assertEngineContract,
  clampExtractConcurrency,
  flattenEndpointName,
  mapNotePool,
  type Engine,
  type EngineCall,
} from "./hub.js";
import { ENGINE_FAILURE_FUSE, applyResolutions, resolveDeixis, type NameResolution } from "./normalize.js";
import { FALLBACK_VERB_ID, type Observation, type Registry, type Verb } from "./registry.js";
import type { EdgeWrite } from "./store.js";

/** S2 타이핑 제안 한 건 — collect.ts `TypingProposal` 꼴에 후보와 근거를 더한 것. */
export interface PromotionCandidate {
  kind: "typing";
  s: string;
  o: string;
  note: string;
  /** 기계가 대는 닫힌 동사 후보 — 요청 등록부 안의 비폴백 동사 id. 확정은 사람이다. */
  suggestedVerb: string;
  /** 후보의 근거 — 그 엣지가 선 서술의 동사 원문 (ISSUE-853 귀속). 출처는 `note`. */
  verbRaw: string;
}

/** 판정 실패 기록 — 후보 없이 통과했다. 응답에는 싣지 않는다(정규화 failures 와 같은 결). */
export interface PromotionFailure {
  s: string;
  o: string;
  note: string;
  reason: string;
}

export interface PromotionResult {
  candidates: PromotionCandidate[];
  failures: PromotionFailure[];
  /** 판정대에 오른 폴백 엣지 수 — 분모. 근거가 귀속된 것만 오르고, 「해당 없음」·실패도 센다. */
  judged: number;
}

// 동사 원문 상한 — 끝점 이름의 상한(hub.ts NAME_CHARS_CAP)과 같은 값. 원문은 두 번째 프롬프트로
// 재진입하므로(보안 리뷰 P5 ②④ 의 결) 한 줄로 접고, 넘으면 근거로 쓰지 않는다.
const VERB_RAW_CAP = 200;

/** 판정 출력 스키마 — verb 는 비폴백 등록부 동사 id 아니면 null(해당 없음) (enum 강제). */
export function promotionSchema(verbIds: readonly string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      verb: { enum: [...verbIds, null] },
    },
    required: ["verb"],
    additionalProperties: false,
  };
}

export function buildPromotionPrompt(s: string, verbRaw: string, o: string, verbs: readonly Verb[]): string {
  const lines = verbs.map((v) => `- ${v.id} (${v.superclass} · ${v.label})`).join("\n");
  const rules = [
    "서술의 동사 원문이 아래 동사 하나의 뜻에 들어맞을 때만 그 동사 id 를 verb 로 낸다.",
    "들어맞는 동사가 없거나 의심스러우면 null 이다 — 억지로 고르지 않는다: 연관으로 남는 것이 잘못 고른 동사보다 싸다.",
    "주어(왼쪽)와 목적어(오른쪽)의 방향은 서술 그대로다 — 방향을 뒤집어야만 맞는 동사는 null 이다.",
  ];
  return [
    "너는 지식 그래프의 관계 타이핑 판정자다. 출력은 JSON 하나 — {verb}.",
    `서술: 「${s}」 —${verbRaw}→ 「${o}」`,
    `닫힌 동사:\n${lines}`,
    `규칙:\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
  ].join("\n\n");
}

// 위반 출력은 기각된다 — 등록부 밖 동사(폴백 포함)는 enum 밖이다 (AC5). 호출 측이 재시도를 진다.
export function parsePromotion(text: string, verbIds: ReadonlySet<string>): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new HubError(422, [`JSON 오류: ${(e as Error).message}`]);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new HubError(422, ["AI 응답의 형식이 맞지 않습니다 (객체가 아닙니다)"]);
  }
  if (!("verb" in doc)) throw new HubError(422, ["verb 가 없습니다"]);
  const { verb } = doc as Record<string, unknown>;
  if (verb === null) return null;
  if (typeof verb !== "string" || !verbIds.has(verb)) {
    throw new HubError(422, [`등록되지 않은 관계 이름입니다: ${JSON.stringify(verb)}`]);
  }
  return verb;
}

// 재시도 상한은 추출(hub.ts callEngine)과 같은 꼴 — 스키마 위반은 MAX_ENGINE_RETRIES 회까지
// 다시 묻고, 전송 실패(비-HubError)는 그대로 던진다: 호출 측이 실패 한 건으로 센다.
async function judge(engine: Engine, call: EngineCall, verbIds: ReadonlySet<string>): Promise<string | null> {
  const problems: string[] = [];
  for (let attempt = 0; attempt <= MAX_ENGINE_RETRIES; attempt += 1) {
    const text = await engine.complete(call);
    try {
      return parsePromotion(text, verbIds);
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      problems.push(`시도 ${attempt + 1}: ${e.problems.join(" · ")}`);
    }
  }
  throw new HubError(422, problems);
}

const pairKey = (note: string, s: string, o: string): string => `${note}\u0000${s}\u0000${o}`;

/**
 * 근거 색인 — 관측의 끝점 쌍(ISSUE-853, 추출이 낸 표면명)을 엣지가 지난 것과 **같은 변환**
 * (한 줄 접기 → 지시어 해소 → 정규화 귀속)에 통과시켜, 정본 이름의 (note, s, o) 에서 동사
 * 원문을 찾는다. 같은 자리에 원문이 여럿이면 먼저 본 것이다(입력 순 — 결정론).
 */
export function evidenceIndex(
  observations: readonly Observation[],
  resolutions: readonly NameResolution[],
): Map<string, string> {
  const items: { s: string; o: string; note: string; verbRaw: string }[] = [];
  for (const obs of observations) {
    const verbRaw = flattenEndpointName(obs.verbRaw);
    if (verbRaw.length === 0 || verbRaw.length > VERB_RAW_CAP) continue;
    for (const pair of obs.pairs ?? []) {
      items.push({ s: flattenEndpointName(pair.s), o: flattenEndpointName(pair.o), note: obs.note, verbRaw });
    }
  }
  const index = new Map<string, string>();
  for (const item of applyResolutions(resolveDeixis(items, (i) => i.note), resolutions)) {
    const key = pairKey(item.note, item.s.trim(), item.o.trim());
    if (!index.has(key)) index.set(key, item.verbRaw);
  }
  return index;
}

/**
 * 승격 판정 — 추출발 폴백 엣지마다 1회. 산출은 후보 목록뿐이고 입력 엣지는 건드리지 않는다.
 * 던지지 않는다: 판정 실패·연속 실패 퓨즈는 후보 없음으로 통과한다 (AC3).
 * 동시성은 추출 단과 같은 값을 받는다(ISSUE-855 — 판정끼리 독립이라 의미론 무변, 결과는 입력 순).
 */
export async function promoteFallbacks(
  engine: Engine,
  registry: Registry,
  edges: readonly EdgeWrite[],
  observations: readonly Observation[],
  resolutions: readonly NameResolution[] = [],
  concurrency?: number,
): Promise<PromotionResult> {
  return judgePromotions(engine, registry, promotionTargets(edges, observations, resolutions), concurrency);
}

/** 판정 대상 한 건 — 근거(동사 원문)가 귀속된 폴백 엣지. */
export interface PromotionTarget {
  s: string;
  o: string;
  note: string;
  verbRaw: string;
}

/**
 * 판정 대상을 고른다 (ISSUE-1512) — 엔진 호출 0. 묶음 처리는 묶음마다 대상만 모으고, 판정은 주행 끝에 한 번 한다
 * (`judgePromotions`). 한 번에 하는 길(`promoteFallbacks`)은 이 둘을 이어 부른다 — 결과가 같다.
 */
export function promotionTargets(
  edges: readonly EdgeWrite[],
  observations: readonly Observation[],
  resolutions: readonly NameResolution[] = [],
): PromotionTarget[] {
  const evidence = evidenceIndex(observations, resolutions);
  // 판정 대상 — 추출이 낸 폴백 엣지 가운데 근거(동사 원문)가 귀속된 것, (note, s, o) 당 한 번.
  const targets: PromotionTarget[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (!e.fallback || e.v !== FALLBACK_VERB_ID || e.src.origin !== "extract" || e.src.note === null) continue;
    const s = e.s.trim();
    const o = e.o.trim();
    const key = pairKey(e.src.note, s, o);
    if (seen.has(key)) continue;
    seen.add(key);
    const verbRaw = evidence.get(key);
    if (verbRaw === undefined) continue; // 근거 없음 — 이름만으로 고르면 억지 후보다
    targets.push({ s, o, note: e.src.note, verbRaw });
  }
  return targets;
}

/** 대상마다 1회 판정한다. 던지지 않는다 — 실패 · 연속 실패 퓨즈는 후보 없음으로 통과한다. */
export async function judgePromotions(
  engine: Engine,
  registry: Registry,
  targets: readonly PromotionTarget[],
  concurrency?: number,
): Promise<PromotionResult> {
  const result: PromotionResult = { candidates: [], failures: [], judged: 0 };
  const verbs = registry.verbs.filter((v) => v.id !== FALLBACK_VERB_ID);
  if (verbs.length === 0) return result; // 고를 닫힌 동사가 없다 — 판정 0
  const verbIds = new Set(verbs.map((v) => v.id));
  result.judged = targets.length;
  if (targets.length === 0) return result;

  // 연속 실패 차단기 (normalize.ts 와 같은 문턱) — 서빙이 죽었으면 남은 판정을 몇 초에 접는다.
  // 성공(「해당 없음」 포함) 하나가 카운터를 끊으므로 일시 장애는 스스로 복귀한다.
  let consecutiveFailures = 0;
  type Target = PromotionTarget;
  type Outcome = { failure: PromotionFailure } | { verb: string | null; target: Target };
  const outcomes = await mapNotePool(targets, clampExtractConcurrency(concurrency, 1), async (t): Promise<Outcome> => {
    if (consecutiveFailures >= ENGINE_FAILURE_FUSE) {
      return { failure: { s: t.s, o: t.o, note: t.note, reason: "엔진 연속 거절로 판정 생략 — 후보 없음 통과" } };
    }
    const call: EngineCall = {
      model: ENGINE_MODEL,
      think: false,
      temperature: 0,
      prompt: buildPromotionPrompt(t.s, t.verbRaw, t.o, verbs),
      schema: promotionSchema([...verbIds]),
    };
    try {
      assertEngineContract(call as unknown as Record<string, unknown>);
      const verb = await judge(engine, call, verbIds);
      consecutiveFailures = 0;
      return { verb, target: t };
    } catch (e) {
      consecutiveFailures += 1;
      const reason = e instanceof HubError ? e.problems.join(" · ") : e instanceof Error ? e.message : String(e);
      return { failure: { s: t.s, o: t.o, note: t.note, reason } };
    }
  });

  for (const outcome of outcomes) {
    if ("failure" in outcome) {
      result.failures.push(outcome.failure);
      continue;
    }
    if (outcome.verb === null) continue; // 해당 없음 — 억지 후보 0 (AC2)
    const { s, o, note, verbRaw } = outcome.target;
    result.candidates.push({ kind: "typing", s, o, note, suggestedVerb: outcome.verb, verbRaw });
  }
  return result;
}
