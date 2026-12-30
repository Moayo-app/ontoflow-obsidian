// 동사 등록부 (F6) — 닫힌 집합 · 커스텀 동사 제안 수명주기.
// 데이터 계약의 정본은 스펙(#1 「데이터 계약 — 동사 등록부」), 결의는 moayo-hq#271.
import type { ProblemCode } from "./problem-code.js";
import { parse, stringify } from "yaml";

// 상위분류 다섯 — moayo-hq#271 결의 1. 속성은 관계가 아니라 노드 키-값.
export const SUPERCLASSES = ["분류", "구성", "인과", "순차", "연관"] as const;
export type Superclass = (typeof SUPERCLASSES)[number];

// 등록부 밖 관계가 내려앉는 폴백 자리 — 제거 불가.
export const FALLBACK_VERB_ID = "related-to";

/**
 * 동사 id 꼴 (ISSUE-360) — kebab 식별자. 지표 신호의 ID_SHAPE(retention — `[A-Za-z0-9_.:-]`)의
 * 부분집합이라, 등록부를 통과한 id 는 과금 커밋 뒤의 지표 기록에서 결코 던지지 않는다
 * (그 던짐이 「크레딧은 빠지고 엣지는 유실, 같은 노트 영구 반복」이었다). 원문·한글은 label 의
 * 자리다 — 동사 원문 보존(moayo-hq#271)은 id 가 아니라 label·verbRaw 가 진다.
 */
export const VERB_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 라벨·원문 → id 제안 (ISSUE-360) — ASCII 로 눕힌 kebab. 한글 원문처럼 남는 게 없으면 빈 문자열. */
export function suggestVerbId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

// 같은 미등록 관계 후보가 이 횟수 이상 관측되면 제안으로 승격된다 (스펙 AC21).
// 5 (#1037 — #1016 1.3.0 실측): 2 는 「한 번 본 것으로 사람을 부르지 않는다」의 최소값이었는데, 노트
// 수천 장짜리 그래프에서 두 번은 신호가 아니라 우연에 가깝다 — Henry 계정 동사 카드 484 중 387(80%)이
// 2~4회였다. 문턱은 보기만 거른다: 관측은 계속 쌓이고(보류함 seen · 큐 observations) 다섯 번째에 선다.
// 한 상수라 플러그인 큐 · 허브 보류함 목록 · 개요 수치 · 분해 진단 · 검토 부담 측정이 함께 따른다.
export const PROPOSAL_THRESHOLD = 5;

export interface Verb {
  id: string;
  superclass: Superclass;
  label: string;
  /**
   * 확정 원문 (ISSUE-856) — 사람이 이 동사로 확정한 동사 원문들(제안 수명주기의 verbRaw).
   * 「한 판단의 재적용」의 열쇠다: 수집기는 소스 메타 줄의 원문이 여기 있으면 이 동사로
   * 직발행하고, 확정 시에는 같은 원문의 폴백 엣지가 이 동사로 재적용된다. 원문을 빼면
   * (`withdrawRaw`) 직발행이 멈추고 폴백으로 돌아간다 — 이미 선 엣지는 건드리지 않는다.
   * 없으면 재적용 0(옛 등록부 · 씨앗 동사).
   */
  raws?: string[];
}

export interface Registry {
  version: number;
  superclasses: readonly Superclass[];
  verbs: Verb[];
  /**
   * 끈 system 원문 (#1044) — 사용자가 「되돌리기」로 끈 수집기 메타 원문. 여기 있는 원문은 system 동사로
   * 직발행·재적용하지 않는다(폴백 + 타이핑 제안 · 동사 관측의 현행으로 돌아간다). 없거나 빈 목록이면 전부 켜짐.
   */
  systemOff?: string[];
}

/**
 * 수집기 메타 낱말의 system 동사 (#1044 · #1016 판정 Q3 — Henry 2026-12-02). 수집기(`sources.ts`
 * `sourceIssueMd`)가 **스스로 합성한** 메타 줄의 낱말이라 뜻을 우리가 안다 — 사용자에게 확정을 묻지
 * 않고 첫 수집부터 이 동사로 세운다(#856 「사람이 한 번 확정」의 이 범위 개정). moayo-hq#271 결의 4
 * (커스텀 동사는 AI 제안 + 사용자 확정)는 **사용자 노트의 원문** 규칙이라 여기 걸리지 않는다는 해석이다.
 *
 * ⛔ 씨앗이 아니다 — 사용자 등록부에 적히지 않고(`verbs` 밖), 추출 프롬프트의 등록부 블록·json_schema
 *    enum(`verbEnum`)·품질 게이트에 들어가지 않는다: PROMPT_VERSION · 게이트 기록 · A/B 기준선 영향 0.
 *    정본 저장의 검증(`storableVerbs`)만 이 id 를 받는다.
 * ⭐ 사용자 확정이 이긴다 — 사용자가 같은 원문을 어느 동사로 확정했거나(`raws`), 같은 id 의 동사를
 *    이미 두었거나, 「되돌리기」로 껐으면(`systemOff`) 그 system 동사는 서지 않는다(`activeSystemVerbs`).
 * 방향: 주어 = 이슈·문서 노트, 목적어 = 사람 — 「로그인 오류」 authored-by 「alice」.
 */
export const SYSTEM_META_VERBS: readonly Verb[] = [
  { id: "authored-by", superclass: "연관", label: "작성자", raws: ["작성"] },
  { id: "assigned-to", superclass: "연관", label: "담당자", raws: ["담당"] },
  { id: "commented-on", superclass: "연관", label: "코멘트 작성자", raws: ["코멘트"] },
];

/** 지금 이 등록부에서 켜진 system 동사 — 사용자 확정·같은 id·끔이 이긴다. */
export function activeSystemVerbs(registry: Registry): Verb[] {
  const off = new Set(registry.systemOff ?? []);
  return SYSTEM_META_VERBS.filter((sv) => {
    const raw = (sv.raws ?? [])[0] ?? "";
    if (off.has(raw)) return false;
    if (registry.verbs.some((v) => v.id === sv.id)) return false;
    return !registry.verbs.some((v) => (v.raws ?? []).includes(raw));
  });
}

/** 원문 → 켜진 system 동사 (#1044). 사용자 확정 원문(`verbForRaw`)을 먼저 본 뒤에만 부른다. */
export function systemVerbForRaw(registry: Registry, verbRaw: string): Verb | null {
  const raw = verbRaw.trim();
  if (raw.length === 0) return null;
  return activeSystemVerbs(registry).find((v) => (v.raws ?? []).includes(raw)) ?? null;
}

/**
 * 정본에 저장할 수 있는 동사 id — 등록부 동사 + 켜진 system 동사 (#1044). 꺼진 system 동사의 엣지도 이미
 * 서 있을 수 있어(되돌리기 직전) 검증은 SYSTEM_META_VERBS 전부를 받는다. ⛔ 추출 json_schema 는 이것이 아니라
 * `verbEnum` 이다 — system 동사는 추출이 낼 수 있는 동사가 아니다.
 */
export function storableVerbs(registry: Registry): string[] {
  return [...new Set([...verbEnum(registry), ...SYSTEM_META_VERBS.map((v) => v.id)])];
}

/**
 * 정본에 설 수 있는 동사 → 상위분류 (ISSUE-2099). `storableVerbs` 와 같은 집합이고 같은 id 는 사용자 등록부가 이긴다.
 * 정본을 밖으로 쓰는 자리(내보내기 · Notion · PostgreSQL)는 `registry.verbs` 가 아니라 이 표로 검사한다 — 등록부만 보면
 * 작성자 · 담당자 · 댓글 관계가 있는 그래프를 통째로 거절한다.
 */
export function superclassByVerb(registry: Registry): Map<string, Superclass> {
  return new Map([...SYSTEM_META_VERBS, ...registry.verbs].map((v) => [v.id, v.superclass]));
}

export class RegistryError extends Error {
  constructor(
    readonly problems: string[],
    /** 화면이 제 언어로 말할 재료 (ISSUE-1793) — 사용자가 고칠 수 있는 오류에만 있다. */
    readonly codes: readonly ProblemCode[] = [],
  ) {
    super(`등록부 검증 실패:\n- ${problems.join("\n- ")}`);
    this.name = "RegistryError";
  }
}

// 씨앗 — moayo-hq#270 측정 등록부 8동사 승계.
export const SEED_REGISTRY: Registry = {
  version: 1,
  superclasses: SUPERCLASSES,
  verbs: [
    { id: "is-a", superclass: "분류", label: "종류다" },
    { id: "instance-of", superclass: "분류", label: "사례다" },
    { id: "part-of", superclass: "구성", label: "부분이다" },
    { id: "causes", superclass: "인과", label: "유발한다" },
    { id: "supports", superclass: "인과", label: "뒷받침한다" },
    { id: "refutes", superclass: "인과", label: "반박한다" },
    { id: "precedes", superclass: "순차", label: "선행한다" },
    { id: "related-to", superclass: "연관", label: "연관된다" },
  ],
};

function isSuperclass(value: unknown): value is Superclass {
  return typeof value === "string" && (SUPERCLASSES as readonly string[]).includes(value);
}

function validate(doc: unknown): Registry {
  const problems: string[] = [];
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new RegistryError(["등록부 최상위가 매핑이 아니다"], [{ code: "registryBroken" }]);
  }
  const raw = doc as Record<string, unknown>;

  if (!Number.isInteger(raw.version) || (raw.version as number) < 1) {
    problems.push(`version 은 1 이상의 정수여야 한다 (현재: ${JSON.stringify(raw.version)})`);
  }

  const sc = raw.superclasses;
  if (
    !Array.isArray(sc) ||
    sc.length !== SUPERCLASSES.length ||
    SUPERCLASSES.some((s, i) => sc[i] !== s)
  ) {
    problems.push(`superclasses 는 정확히 [${SUPERCLASSES.join(", ")}] 이어야 한다`);
  }

  const verbs: Verb[] = [];
  if (!Array.isArray(raw.verbs)) {
    problems.push("verbs 는 목록이어야 한다");
  } else {
    const seen = new Set<string>();
    const rawOwner = new Map<string, string>(); // 확정 원문 → 동사 id (한 원문은 한 동사에만)
    raw.verbs.forEach((v: unknown, i: number) => {
      if (typeof v !== "object" || v === null) {
        problems.push(`verbs[${i}] 가 매핑이 아니다`);
        return;
      }
      const { id, superclass, label } = v as Record<string, unknown>;
      if (typeof id !== "string" || id.length === 0) {
        problems.push(`verbs[${i}].id 가 비어 있다`);
        return;
      }
      if (!VERB_ID_SHAPE.test(id)) {
        // 꼴 강제 (ISSUE-360) — 사용자 0명 시점 추가라 마이그레이션 0: 꼴 밖 id 는 명시 거부다.
        problems.push(`verbs[${i}].id 는 kebab 식별자 꼴이어야 한다 (${VERB_ID_SHAPE}): "${id}" — 원문·한글은 label 의 자리다`);
      }
      if (seen.has(id)) problems.push(`중복 id: ${id}`);
      seen.add(id);
      if (!isSuperclass(superclass)) {
        problems.push(`verbs[${i}](${id}).superclass 가 미지다: ${JSON.stringify(superclass)}`);
      }
      if (typeof label !== "string" || label.length === 0) {
        problems.push(`verbs[${i}](${id}).label 이 비어 있다`);
      }
      // 확정 원문 (ISSUE-856) — 선택 칸. 꼴이 틀리면 임의 보정 없이 거부한다(스펙 AC23 규율).
      const raws = (v as Record<string, unknown>).raws;
      let rawList: string[] | undefined;
      if (raws !== undefined) {
        if (!Array.isArray(raws) || raws.some((r) => typeof r !== "string" || r.trim().length === 0)) {
          problems.push(`verbs[${i}](${id}).raws 는 비지 않은 문자열 목록이어야 한다`);
        } else if (id === FALLBACK_VERB_ID) {
          problems.push(`폴백 동사 ${FALLBACK_VERB_ID} 에는 확정 원문을 둘 수 없다 — 폴백은 확정이 아니다`);
        } else {
          rawList = (raws as string[]).map((r) => r.trim());
          for (const r of rawList) {
            const owner = rawOwner.get(r);
            if (owner !== undefined && owner !== id) problems.push(`확정 원문 "${r}" 이 두 동사(${owner} · ${id})에 걸려 있다`);
            rawOwner.set(r, id);
          }
        }
      }
      if (isSuperclass(superclass) && typeof label === "string" && label.length > 0) {
        verbs.push(rawList === undefined ? { id, superclass, label } : { id, superclass, label, raws: rawList });
      }
    });
    const fallback = verbs.find((v) => v.id === FALLBACK_VERB_ID);
    if (!fallback) {
      problems.push(`폴백 동사 ${FALLBACK_VERB_ID} 가 없다 — 등록부 밖 관계가 내려앉을 자리가 사라진다`);
    } else if (fallback.superclass !== "연관") {
      problems.push(`폴백 동사 ${FALLBACK_VERB_ID} 의 상위분류는 연관이어야 한다`);
    }
  }

  // 끈 system 원문 (#1044) — 선택 칸. 꼴이 틀리면 거부(임의 보정 0 — AC23 규율).
  let systemOff: string[] | undefined;
  if (raw.systemOff !== undefined) {
    if (!Array.isArray(raw.systemOff) || raw.systemOff.some((r) => typeof r !== "string" || r.trim().length === 0)) {
      problems.push("systemOff 는 비지 않은 문자열 목록이어야 한다");
    } else {
      systemOff = [...new Set((raw.systemOff as string[]).map((r) => r.trim()))];
    }
  }
  if (problems.length > 0) throw new RegistryError(problems, [{ code: "registryBroken" }]);
  return systemOff === undefined || systemOff.length === 0
    ? { version: raw.version as number, superclasses: SUPERCLASSES, verbs }
    : { version: raw.version as number, superclasses: SUPERCLASSES, verbs, systemOff };
}

// 손상 등록부는 거부·보고한다 — 임의 보정 0 (스펙 AC23).
export function parseRegistry(yamlText: string): Registry {
  let doc: unknown;
  try {
    doc = parse(yamlText);
  } catch (e) {
    throw new RegistryError([`YAML 오류: ${(e as Error).message}`], [{ code: "registryBroken" }]);
  }
  return validate(doc);
}

export function serializeRegistry(registry: Registry): string {
  return stringify({
    version: registry.version,
    superclasses: [...registry.superclasses],
    verbs: registry.verbs.map((v) => ({ ...v })),
    ...(registry.systemOff !== undefined && registry.systemOff.length > 0 ? { systemOff: [...registry.systemOff] } : {}),
  });
}

// 허브 추출 호출의 json_schema 동사 enum 제약 (스펙 AC1·AC2 의 구조 보장 자리).
export function verbEnum(registry: Registry): string[] {
  return registry.verbs.map((v) => v.id);
}

// ---- 커스텀 동사 제안 수명주기 — 생성은 기계, 확정은 사람 (moayo-hq#271 결의 4) ----

export type ProposalStatus = "observed" | "proposed" | "confirmed" | "rejected";

export interface Observation {
  verbRaw: string; // 관계 서술의 동사 원문
  superclassHint?: Superclass; // 추출이 실어 온 상위분류 추천
  note: string; // 관측 출처 노트 (vault 상대 경로)
  /**
   * 이 원문이 선 폴백 엣지의 끝점들 (ISSUE-853) — 엣지 단위 귀속: (note, s, o) 로 폴백
   * 엣지에서 동사 원문이 복원된다. 옛 데이터·위키링크 폴백에는 없다(선택 필드).
   */
  pairs?: { s: string; o: string }[];
}

export interface Proposal {
  verbRaw: string;
  status: ProposalStatus;
  observations: Observation[];
  recommendedSuperclass: Superclass;
}

function recommend(observations: Observation[]): Superclass {
  const counts = new Map<Superclass, number>();
  for (const o of observations) {
    if (o.superclassHint) counts.set(o.superclassHint, (counts.get(o.superclassHint) ?? 0) + 1);
  }
  let best: Superclass = "연관";
  let bestCount = 0;
  for (const s of SUPERCLASSES) {
    const c = counts.get(s) ?? 0;
    if (c > bestCount) {
      best = s;
      bestCount = c;
    }
  }
  return best;
}

/**
 * 동사 원문의 원형 키 (ISSUE-1146 · 넓힘 ISSUE-1164) — 같은 동사의 활용형을 한 키로 묶는다. 결정론 규칙 넷:
 *   ① `…는다` → `…다`(막는다/막다) ② 끝 앞 글자의 받침 ㄴ 을 뗀 `…다`(가리킨다/가리키다)
 *   ③ 관형형 `…는` → `…다`(가리키는/가리키다) ④ `…하다` 의 「하다」를 뗀다(기각하다/기각 · 포함한다/포함).
 * 키는 **비교에만** 쓴다 — 저장·표시되는 것은 관측된 원문 그대로다(moayo-hq#271 원문 보존).
 * ⛔ ㄹ 탈락(문다↔물다 · 만든다↔만들다)은 묶지 않는다: 받침 ㄹ 을 떼는 규칙은 다른 동사를 합친다
 * (가다/갈다 · 사다/살다 · 파다/팔다). 피동(막는다/막힌다)도 다른 동사다.
 */
export function verbLemma(verbRaw: string): string {
  const t = conjugationLemma(verbRaw.trim());
  return t.length > 2 && t.endsWith("하다") ? t.slice(0, -2) : t;
}

function conjugationLemma(t: string): string {
  if (t.length >= 3 && t.endsWith("는다")) return t.slice(0, -2) + "다";
  if (t.length >= 2 && t.endsWith("다")) {
    const code = t.charCodeAt(t.length - 2) - 0xac00;
    if (code >= 0 && code < 11172 && code % 28 === 4) {
      return t.slice(0, -2) + String.fromCharCode(0xac00 + code - 4) + "다";
    }
    return t;
  }
  if (t.length >= 2 && t.endsWith("는")) return t.slice(0, -1) + "다";
  return t;
}

/**
 * 기본 관계 「연관」과 같은 말인 서술어 (ISSUE-1864) — 등록해도 그래프가 새로 아는 것이 없어 관계 이름 후보로 세우지
 * 않는다. **닫힌 목록**이다: 뜻이 같은 다른 낱말을 찾는 판정이 아니다(「유발한다」↔「일으킨다」는 범위 밖).
 * 원문 그대로 견준다 — 보류함의 열쇠가 관측된 원문이라 SQL 에서 바로 뺀다.
 */
export const FALLBACK_VERB_RAWS: readonly string[] = [
  ...["연관", "관련"].flatMap((stem) =>
    ["된다", "되다", "된", "되는", "됨", "되어 있다", "되어있다", "돼 있다", "돼있다", "이 있다", "있다", "한다", "하다"].map((end) => stem + end),
  ),
  "related to",
  "is related to",
  "relates to",
  "related-to",
];
export const isFallbackVerbRaw = (verbRaw: string): boolean => FALLBACK_VERB_RAWS.includes(verbRaw.trim());

/** 두 원문이 같은 동사인가 (ISSUE-1146). */
export const sameVerbRaw = (a: string, b: string): boolean => verbLemma(a) === verbLemma(b);

// 미등록 관계의 관측 하나를 접수한다. 같은 원문이 PROPOSAL_THRESHOLD 회 이상 쌓이면
// 제안으로 승격된다 — 등록부는 건드리지 않는다 (스펙 AC21·AC22).
export function observe(proposals: readonly Proposal[], observation: Observation): Proposal[] {
  const verbRaw = observation.verbRaw.trim();
  if (verbRaw.length === 0) throw new RegistryError(["관측의 동사 원문이 비어 있다"]);
  const next = proposals.map((p) => ({ ...p, observations: [...p.observations] }));
  // 활용형은 한 제안에 쌓인다 (ISSUE-1146) — 제안의 원문은 처음 본 꼴 그대로다.
  const existing = next.find((p) => sameVerbRaw(p.verbRaw, verbRaw));
  if (!existing) {
    next.push({
      verbRaw,
      status: PROPOSAL_THRESHOLD <= 1 ? "proposed" : "observed",
      observations: [observation],
      recommendedSuperclass: recommend([observation]),
    });
    return next;
  }
  existing.observations.push(observation);
  // 확정·기각된 제안은 되살아나지 않는다 — 기각 기록은 재노출 0 의 근거다.
  if (existing.status === "observed" && existing.observations.length >= PROPOSAL_THRESHOLD) {
    existing.status = "proposed";
  }
  if (existing.status === "observed" || existing.status === "proposed") {
    existing.recommendedSuperclass = recommend(existing.observations);
  }
  return next;
}

// 사람의 확정 — 이때만 등록부가 바뀌고 버전이 오른다 (스펙 AC21 확정 쪽 · 이슈 AC5).
export function confirmProposal(
  registry: Registry,
  proposals: readonly Proposal[],
  verbRaw: string,
  verb: Verb,
): { registry: Registry; proposals: Proposal[] } {
  const target = proposals.find((p) => p.verbRaw === verbRaw.trim());
  if (!target) throw new RegistryError([`제안이 없다: ${verbRaw}`], [{ code: "alreadyDecided" }]);
  if (target.status !== "proposed") {
    throw new RegistryError([`확정 대상은 proposed 제안뿐이다 (현재: ${target.status})`], [{ code: "alreadyDecided" }]);
  }
  if (registry.verbs.some((v) => v.id === verb.id)) {
    throw new RegistryError([`이미 등록된 id 다: ${verb.id}`], [{ code: "verbIdTaken", values: { id: verb.id } }]);
  }
  if (!isSuperclass(verb.superclass)) {
    throw new RegistryError([`미지 상위분류다: ${JSON.stringify(verb.superclass)}`]);
  }
  if (!VERB_ID_SHAPE.test(verb.id)) {
    // AI 제안 확정 경로 포함 (ISSUE-360) — suggestVerbId(라벨→kebab)가 기본값을 깔아 준다.
    throw new RegistryError([`동사 id 는 kebab 식별자 꼴이어야 한다 (${VERB_ID_SHAPE}): "${verb.id}" — 원문·한글은 label 의 자리다`], [{ code: "verbIdShape" }]);
  }
  if (verb.label.length === 0) {
    throw new RegistryError(["동사 label 은 비어 있을 수 없다"]);
  }
  const owner = verbForRaw(registry, target.verbRaw);
  if (owner !== null) {
    throw new RegistryError([`원문 "${target.verbRaw}" 은 이미 ${owner.id} 로 확정돼 있다`], [
      { code: "verbRawTaken", values: { raw: target.verbRaw, id: owner.id } },
    ]);
  }
  // 확정 원문을 박는다 (ISSUE-856) — 이 확정이 이후 수집·재적용에서 재사용되는 「한 판단」이다.
  const raws = [...new Set([...(verb.raws ?? []), target.verbRaw])];
  return {
    registry: {
      ...registry,
      version: registry.version + 1, // 버전 업이 재색인 경로의 트리거다
      verbs: [...registry.verbs, { ...verb, raws }],
    },
    proposals: proposals.map((p) =>
      p.verbRaw === target.verbRaw ? { ...p, status: "confirmed" as const } : p,
    ),
  };
}

/** 확정 원문의 주인 동사 (ISSUE-856) — 없으면 null(미확정 · 철회됨 · 폴백). */
export function verbForRaw(registry: Registry, verbRaw: string): Verb | null {
  const raw = verbRaw.trim();
  if (raw.length === 0) return null;
  // 활용형까지 덮는다 (ISSUE-1146) — 「가리키다」 확정은 「가리킨다」에도 같은 판단이다.
  return registry.verbs.find((v) => v.id !== FALLBACK_VERB_ID && (v.raws ?? []).some((r) => sameVerbRaw(r, raw))) ?? null;
}

/**
 * 확정 철회 (ISSUE-856 AC4) — 그 원문을 동사에서 뗀다. 동사 자체와 이미 선 엣지는 그대로다
 * (소급 변경 0): 이후 수집부터 직발행이 멈추고 폴백으로 돌아갈 뿐이다. 걸린 동사가 없으면
 * 등록부 무변(버전도 그대로) — 같은 철회를 두 번 해도 무해하다.
 */
export function withdrawRaw(registry: Registry, verbRaw: string): Registry {
  const raw = verbRaw.trim();
  if (verbForRaw(registry, raw) === null) return registry;
  return {
    ...registry,
    version: registry.version + 1,
    verbs: registry.verbs.map((v) => {
      if (!(v.raws ?? []).some((r) => sameVerbRaw(r, raw))) return v;
      const rest = (v.raws ?? []).filter((r) => !sameVerbRaw(r, raw));
      const bare: Verb = { id: v.id, superclass: v.superclass, label: v.label };
      return rest.length === 0 ? bare : { ...bare, raws: rest };
    }),
  };
}

export function rejectProposal(proposals: readonly Proposal[], verbRaw: string): Proposal[] {
  const target = proposals.find((p) => p.verbRaw === verbRaw.trim());
  if (!target) throw new RegistryError([`제안이 없다: ${verbRaw}`], [{ code: "alreadyDecided" }]);
  return proposals.map((p) =>
    p.verbRaw === target.verbRaw ? { ...p, status: "rejected" as const } : p,
  );
}

// 동사 제거 — 참조 엣지가 있으면 거부한다: 고아 동사 엣지 0 (이슈 AC6).
// 재분류는 등록부 버전 업 + 재색인 경로가 담당한다 (moayo-hq#271 결의 2).
export function removeVerb(
  registry: Registry,
  verbId: string,
  referencingEdges: number,
): Registry {
  if (verbId === FALLBACK_VERB_ID) {
    throw new RegistryError([`폴백 동사 ${FALLBACK_VERB_ID} 는 제거할 수 없다`]);
  }
  if (!registry.verbs.some((v) => v.id === verbId)) {
    throw new RegistryError([`등록부에 없는 동사다: ${verbId}`]);
  }
  if (referencingEdges > 0) {
    throw new RegistryError([
      `동사 ${verbId} 를 참조하는 엣지가 ${referencingEdges}건 있다 — 제거 대신 재분류(등록부 버전 업 + 재색인) 경로를 쓴다`,
    ]);
  }
  return {
    ...registry,
    version: registry.version + 1,
    verbs: registry.verbs.filter((v) => v.id !== verbId),
  };
}
