// 파이프라인 조립 (F2 → F3) — 추출 산출이 정본(F4)에 닿기 전의 마지막 단: 엔터티 정규화
// (이슈 #47 · CLAUDE.md §1 「필수 파이프라인 단계」 — #270 재현율 갭 0.27 이 전부 표면명
// 변형이었다). hub.ts(추출)와 normalize.ts(정규화 판정)를 순수 조립한다 — 두 모듈은 서로를
// 모른다(순환 의존 0). API1·API2 의 서빙 경로는 extract* 가 아니라 이 모듈의 process* 다.
// 정규화 뒤에 폴백 동사 승격 2차 패스(promote.ts — ISSUE-857)가 선다: 산출은 S2 타이핑
// 제안뿐이라 엣지(add·edges)는 그 단을 지나도 한 글자도 바뀌지 않는다.
import {
  extractIncremental,
  extractReindex,
  type Engine,
  type IncrementalRequest,
  type IncrementalResponse,
  type ReindexRequest,
  type ReindexResponse,
} from "./hub.js";
import {
  applyResolutions,
  applyResolutionsToWrites,
  normalizeEntities,
  resolveDeixis,
  type MergeProposal,
  type NameResolution,
} from "./normalize.js";
import { judgePromotions, promotionTargets, type PromotionCandidate, type PromotionTarget } from "./promote.js";
import type { Observation, Registry } from "./registry.js";
import type { EdgeRetract, EdgeWrite, NormalizationDictionary } from "./store.js";
import { isWorkSourceNote } from "./work-sources.js";

// 정규화가 응답에 더하는 것 — 둘 다 정본 면의 입력 재료다.
export interface NormalizedExtras {
  /** 임계 위 병합이 보존한 표기 — recordAliases 의 입력 (AC1). */
  aliases: { node: string; alias: string }[];
  /** 임계 미만 병합 후보 — S2 검토함 제안: 정본 자동 병합 0 (AC2), 확정은 사람 몫. */
  merges: MergeProposal[];
}

// 승격 패스가 응답에 더하는 것 (ISSUE-857) — 폴백 엣지의 닫힌 동사 후보와 근거(동사 원문).
// S2 타이핑 제안으로만 간다: 그래프 직행 0 (#80 AC2). 이 모듈의 process* 는 언제나 싣지만,
// 선택 칸인 이유는 **선 너머의 꼴**이라서다 — 플러그인은 배포 판이 제각각인 허브와 말하고,
// 옛 허브 응답에는 이 칸이 없다. 소비 측은 부재를 빈 목록으로 읽는다.
export interface PromotionExtras {
  promotions?: PromotionCandidate[];
  /**
   * 미룬 판정의 대상 (ISSUE-1512) — `deferPromotion` 으로 부른 호출만 싣는다. 그때 `promotions` 는 빈 목록이다:
   * 부른 쪽이 묶음마다 대상을 모아 주행 끝에 한 번 판정한다(`judgePromotions`).
   */
  promotionTargets?: PromotionTarget[];
}

/** 서빙 경로의 선택 (ISSUE-1512). */
export interface ProcessOptions {
  /** 승격 판정을 미룬다 — 엔진 호출 없이 대상만 돌려준다. */
  deferPromotion?: boolean;
  /** 정규화 단이 미리 묻는 이름 수 (ISSUE-1822) — 기본 1(하나씩). 품질 기록은 넘기지 않는다. */
  nameLookahead?: number;
  /** 노트마다의 앞선 메일 (ISSUE-2097) — 허브의 가져오기만 싣는다. */
  threads?: ReadonlyMap<string, string>;
}

async function promotionOf(
  engine: Engine,
  registry: Registry,
  edges: readonly EdgeWrite[],
  observations: readonly Observation[],
  resolutions: readonly NameResolution[],
  concurrency: number | undefined,
  options: ProcessOptions | undefined,
): Promise<PromotionExtras> {
  const targets = promotionTargets(edges, observations, resolutions);
  if (options?.deferPromotion === true) return { promotions: [], promotionTargets: targets };
  return { promotions: (await judgePromotions(engine, registry, targets, concurrency)).candidates };
}

// 허브는 무상태라 별칭 사전도 요청에 실려 온다 (설계 결정 ⓐ — 출처는 언제나 정본).
// 안 실리면 빈 사전으로 돈다 — 배치 안 변형 병합과 문맥 노드 대조는 그래도 선다.
export interface PipelineIncrementalRequest extends IncrementalRequest {
  dictionary?: NormalizationDictionary;
}
export type PipelineIncrementalResponse = IncrementalResponse & NormalizedExtras & PromotionExtras;

export interface PipelineReindexRequest extends ReindexRequest {
  dictionary?: NormalizationDictionary;
}
export type PipelineReindexResponse = ReindexResponse & NormalizedExtras & PromotionExtras;

// 문맥 엣지의 s·o 는 정본 노드명이다(projectionDataFor 출처) — 사전이 부분적이어도
// 문맥에 보이는 노드는 병합 후보가 된다 (AC1 의 「문맥에 있고」).
function withNames(dictionary: NormalizationDictionary, names: Iterable<string>): NormalizationDictionary {
  const present = new Set<string>();
  for (const node of dictionary.nodes) {
    present.add(node.name);
    for (const alias of node.aliases) present.add(alias);
  }
  const nodes = [...dictionary.nodes];
  for (const raw of names) {
    const name = raw.trim();
    if (name.length === 0 || present.has(name)) continue;
    present.add(name);
    nodes.push({ name, aliases: [] });
  }
  return { nodes, distinctions: dictionary.distinctions };
}

const emptyDictionary = (): NormalizationDictionary => ({ nodes: [], distinctions: [] });

// 정규화로 같은 트리플이 된 중복만 접는다 — 출처 노트가 다르면 다른 기록이라 남긴다.
function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 업무 글에만 나온 이름 (ISSUE-1952) — 새 이름이면 엔진에 묻지 않고 따로 둔다. 업무 글 85장으로 재니(#1947) 엔진이 합친
 * 쌍의 약 절반이 서로 다른 것이었고, 합친 뒤 정답과 맞는 관계가 는 회가 없었다. 개인 노트에도 나온 이름은 전처럼 묻는다.
 * */
function namesOnlyInWorkNotes(items: readonly { s: string; o: string; note: string | null }[]): Set<string> {
  const work = new Set<string>();
  const others = new Set<string>();
  for (const { s, o, note } of items) {
    const into = note !== null && isWorkSourceNote(note) ? work : others;
    into.add(s.trim()).add(o.trim());
  }
  for (const name of others) work.delete(name);
  return work;
}

async function normalizeOutputs(
  engine: Engine,
  dictionary: NormalizationDictionary,
  add: EdgeWrite[],
  retract: EdgeRetract[],
  onName?: (done: number, total: number) => void,
  nameLookahead?: number,
): Promise<{ add: EdgeWrite[]; retract: EdgeRetract[]; resolutions: NameResolution[] } & NormalizedExtras> {
  // 지시어 해소 (ISSUE-519) — 「이 티켓」이 이름으로 판정대에 오르기 전에 출처 노트 제목으로
  // 풀린다. 결정 연산(엔진 0)이라 이 단의 비용은 0 이고, 지시어 없는 입력은 그대로 지난다.
  const addResolved = resolveDeixis(add, (e) => e.src.note ?? "");
  const retractResolved = resolveDeixis(retract, (e) => e.note ?? "");
  const linked = [...addResolved, ...retractResolved];
  const names = linked.flatMap((e) => [e.s, e.o]);
  if (names.length === 0) {
    return { add: addResolved, retract: retractResolved, aliases: [], merges: [], resolutions: [] };
  }
  // 판정 실패는 normalize.ts 의 보수 기본(미병합 통과·기록)이 삼킨다 (#9 AC4) — 여기서
  // 추출 산출이 유실되는 경로는 없다.
  const unasked = namesOnlyInWorkNotes([
    ...addResolved.map((e) => ({ s: e.s, o: e.o, note: e.src.note })),
    ...retractResolved.map((e) => ({ s: e.s, o: e.o, note: e.note })),
  ]);
  const result = await normalizeEntities(engine, { names, dictionary, linked, unasked }, onName, nameLookahead);
  return {
    add: dedupeBy(
      applyResolutionsToWrites(addResolved, result.resolutions),
      (e) => `${e.s}\u0000${e.v}\u0000${e.o}\u0000${e.src.note}`,
    ),
    retract: dedupeBy(
      applyResolutions(retractResolved, result.resolutions),
      (e) => `${e.s}\u0000${e.v}\u0000${e.o}\u0000${e.note}`,
    ),
    aliases: result.aliases,
    merges: result.proposals,
    resolutions: result.resolutions,
  };
}

// ---- API1 서빙 경로 — 추출 → 정규화 ----

export async function processIncremental(
  engine: Engine,
  request: PipelineIncrementalRequest,
  /** 진행 보고 (ISSUE-487 F6) — 추출 단의 노트 닫힘을 센다. */
  onNote?: (done: number, total: number) => void,
  /** 이름 진행 (ISSUE-517) — 정규화 단은 분모가 다르다(노트가 아니라 고유 이름): 제 콜백이 있다. */
  onName?: (done: number, total: number) => void,
  /**
   * 노트 동시성 (ISSUE-855) — 추출 단과 승격 단(ISSUE-857 — 판정끼리 독립)에 전달한다.
   * 정규화 단은 사전 순서 의존이라 따로 정한다(`ProcessOptions.nameLookahead`).
   */
  concurrency?: number,
  options?: ProcessOptions,
): Promise<PipelineIncrementalResponse> {
  const extracted = await extractIncremental(engine, request, onNote, concurrency, options?.threads);
  const dictionary = withNames(
    request.dictionary ?? emptyDictionary(),
    (request.context ?? []).flatMap((e) => [e.s, e.o]),
  );
  const normalized = await normalizeOutputs(engine, dictionary, extracted.add, extracted.retract, onName, options?.nameLookahead);
  // 승격 판정은 정규화가 끝난 엣지 위에 선다 — 후보의 (s, o, note) 가 정본에 박힐 그 엣지라,
  // 수락 패치(폴백 철회 + 사람이 고른 동사)가 엇나갈 자리가 없다. 실패는 후보 0 으로 접힌다.
  const promoted = await promotionOf(engine, request.registry, normalized.add, extracted.proposals, normalized.resolutions, concurrency, options);
  return {
    add: normalized.add,
    retract: normalized.retract,
    proposals: extracted.proposals,
    held: extracted.held,
    aliases: normalized.aliases,
    merges: normalized.merges,
    ...promoted,
  };
}

// ---- API2 서빙 경로 — 재색인도 같은 단을 지난다 ----

// 재색인 정규화 단의 공개 꼴 (ISSUE-597) — processReindex 가 지나는 바로 그 단이다. 품질
// 게이트의 정규화 포함 측정축이 서빙 경로를 재구현하지 않고 이 함수를 같이 쓴다. resolutions
// 는 축 디프가 엣지 단위 전후를 짝짓는 재료 — 서빙 응답(PipelineReindexResponse)에는 싣지
// 않아 API2 꼴 무변이다.
export interface ReindexNormalization extends NormalizedExtras {
  edges: EdgeWrite[];
  resolutions: NameResolution[];
}

export async function normalizeReindexEdges(
  engine: Engine,
  edges: readonly EdgeWrite[],
  dictionary?: NormalizationDictionary,
  onName?: (done: number, total: number) => void,
  nameLookahead?: number,
): Promise<ReindexNormalization> {
  const normalized = await normalizeOutputs(engine, dictionary ?? emptyDictionary(), [...edges], [], onName, nameLookahead);
  return {
    edges: normalized.add,
    aliases: normalized.aliases,
    merges: normalized.merges,
    resolutions: normalized.resolutions,
  };
}

export async function processReindex(
  engine: Engine,
  request: PipelineReindexRequest,
  /** 진행 보고 (ISSUE-487 F6) — 추출 단의 노트 닫힘을 센다. */
  onNote?: (done: number, total: number) => void,
  /** 이름 진행 (ISSUE-517) — 최초 색인의 정규화는 수십 분이다: 침묵이 멈춤으로 읽히지 않게. */
  onName?: (done: number, total: number) => void,
  /**
   * 노트 동시성 (ISSUE-855) — 추출 단과 승격 단(ISSUE-857)에 전달한다. 정규화 단은 사전 순서
   * 의존이라 따로 정한다(`ProcessOptions.nameLookahead`).
   */
  concurrency?: number,
  options?: ProcessOptions,
): Promise<PipelineReindexResponse> {
  const extracted = await extractReindex(engine, request, onNote, concurrency, undefined, options?.threads);
  const normalized = await normalizeReindexEdges(engine, extracted.edges, request.dictionary, onName, options?.nameLookahead);
  const promoted = await promotionOf(engine, request.registry, normalized.edges, extracted.proposals, normalized.resolutions, concurrency, options);
  return {
    edges: normalized.edges,
    proposals: extracted.proposals,
    held: extracted.held,
    versions: extracted.versions,
    aliases: normalized.aliases,
    merges: normalized.merges,
    ...promoted,
  };
}
