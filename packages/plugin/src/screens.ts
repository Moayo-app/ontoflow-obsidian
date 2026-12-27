// 화면 뷰모델 (S1 온보딩 · S2 검토함) — 옵시디언 UI 와 분리된 헤드리스 판단층.
// S1: `§23` 동의 전 「색인 시작」 비활성 (AC2). S2: 수락·기각 호출 하나하나만이 정본을 움직인다 —
// 일괄 수락 API 를 일부러 두지 않는 것이 자동 수락 0 의 구조적 보장이다 (AC6).
import {
  dismissInference,
  acceptInferenceRetract,
  FALLBACK_VERB_ID,
  SENSITIVE_CONSENT_TEXT,
  acceptMerge,
  acceptTyping,
  applyPatch,
  confirmProposal,
  loadOnboarding,
  loadReviewQueue,
  loadSourceStates,
  observationTargets,
  pendingItems,
  progressLabel,
  recordAliases,
  recordDistinction,
  rejectMerge,
  rejectProposal,
  rejectTyping,
  reapplyPatch,
  saveOnboarding,
  saveReviewQueue,
  sourceMetaTargets,
  type FileIo,
  type GraphStore,
  type NoteShareEffect,
  type OnboardingState,
  type PendingView,
  type Registry,
  type ReviewQueue,
  type TypingItem,
  type Verb,
} from "./core.js";
import { loadRegistryFile, saveRegistryFile } from "./registry-io.js";
import { PLUGIN_STRINGS, fmt } from "./strings.js";

export interface OnboardingView {
  hubConnected: boolean;
  vaultChosen: boolean;
  consentGranted: boolean;
  /** `§23` 별도 동의 문안 — 화면이 이 문구를 그대로 그린다. */
  consentText: string;
  /** AC2 — 동의(와 선행 단계) 전 false: 「색인 시작」 버튼 비활성의 근거. */
  canStartIndex: boolean;
  indexing: boolean;
  /** 처리/전체 — 시작 전이면 null(화면이 로케일 문구로 채운다). */
  progress: string | null;
  completed: boolean;
}

export function onboardingView(state: OnboardingState): OnboardingView {
  return {
    hubConnected: state.hubConnected,
    vaultChosen: state.vaultChosen,
    consentGranted: state.consent !== null,
    consentText: SENSITIVE_CONSENT_TEXT,
    canStartIndex:
      state.hubConnected && state.vaultChosen && state.consent !== null && state.indexing === null,
    indexing: state.indexing !== null && state.completedAt === null,
    progress: state.indexing === null ? null : progressLabel(state),
    completed: state.completedAt !== null,
  };
}

// 온보딩 전이의 영속 — 코어 전이 함수(connectHub·chooseVault·grantConsent…)를 받아 적용·저장한다.
export async function updateOnboarding(
  io: FileIo,
  vaultDir: string,
  advance: (state: OnboardingState) => OnboardingState,
): Promise<OnboardingState> {
  const next = advance(await loadOnboarding(io, vaultDir));
  await saveOnboarding(io, vaultDir, next);
  return next;
}

// ---- 공유 확인 (ISSUE-1770) — 공유하기 전에 동료에게 새로 보이는 것을 보여 준다 ----

const SHARE_WORDS_SHOWN = 24;

export interface ShareConfirmView {
  /** 폴더 없는 제목 — 워크스페이스에 보이는 그대로다. */
  title: string;
  adds: string;
  words: string[];
}

export function shareConfirmView(
  note: string,
  effect: NoteShareEffect,
  s: Pick<(typeof PLUGIN_STRINGS)["ko"], "shareAdds" | "shareAddsNone" | "shareAlready" | "shareMoreWords">,
): ShareConfirmView {
  const { keywords, relations } = effect;
  const more = keywords.length - SHARE_WORDS_SHOWN;
  return {
    title: note.slice(note.lastIndexOf("/") + 1).replace(/\.md$/i, ""),
    adds: effect.shared
      ? s.shareAlready
      : keywords.length === 0 && relations === 0
        ? s.shareAddsNone
        : fmt(s.shareAdds, { keywords: keywords.length, relations }),
    words: effect.shared ? [] : [...keywords.slice(0, SHARE_WORDS_SHOWN), ...(more > 0 ? [fmt(s.shareMoreWords, { n: more })] : [])],
  };
}

// ---- S2 — 검토함. 확정의 효과는 코어가 값으로 돌려주고, 정본 반영과 큐 영속을 여기서 잇는다 ----

export async function reviewView(io: FileIo, vaultDir: string): Promise<PendingView> {
  return pendingItems(await loadReviewQueue(io, vaultDir));
}

/**
 * 검토 행동 되돌림 (ISSUE-939) — 행동 전(before)과 직후(after)가 갈린 카드만 지금 큐(current)에서
 * 행동 전으로 돌린다. PG 반영이 409 로 재적재되면 행동의 정본 효과가 덮이는데 큐는 「확정」이라
 * 카드가 다시 서지 않는다 — 같은 행동을 새 작업본에 다시 세우는 앞단이다. 큐째 되돌리면 그 사이
 * 재처리가 쌓은 카드까지 사라진다. 큐의 카드는 뒤에 붙거나 제자리에서 갱신될 뿐이라(지우는 전이
 * 없음) 같은 자리가 같은 카드다.
 */
export function revertActed(before: ReviewQueue, after: ReviewQueue, current: ReviewQueue): ReviewQueue {
  const lane = <T>(b: readonly T[], a: readonly T[], c: readonly T[]): T[] =>
    c.map((card, i) => (i < b.length && JSON.stringify(b[i]) !== JSON.stringify(a[i]) ? (b[i] as T) : card));
  return {
    ...current,
    verbs: lane(before.verbs, after.verbs, current.verbs),
    merges: lane(before.merges, after.merges, current.merges),
    typings: lane(before.typings, after.typings, current.typings),
    inferences: lane(before.inferences, after.inferences, current.inferences),
  };
}

// 병합 수락 → 별칭 박제. 정본 반영이 먼저다 — 실패하면 큐는 pending 그대로 남는다.
export async function acceptMergeAction(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  name: string,
  node: string,
): Promise<void> {
  const { queue, alias } = acceptMerge(await loadReviewQueue(io, vaultDir), name, node);
  await recordAliases(store, [alias]);
  await saveReviewQueue(io, vaultDir, queue);
}

// 병합 기각 → 분리 판정 박제 — 같은 쌍은 다시 제안되지 않는다 (#9 AC5).
export async function rejectMergeAction(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  name: string,
  node: string,
): Promise<void> {
  const { queue, distinction } = rejectMerge(await loadReviewQueue(io, vaultDir), name, node);
  await recordDistinction(store, distinction[0], distinction[1]);
  await saveReviewQueue(io, vaultDir, queue);
}

/**
 * 다듬기 카드의 추천 줄 (ISSUE-857 · Henry 판정 2026-11-28 「힌트 한 줄」) — 기계가 노트의
 * 표현(동사 원문)을 보고 댄 관계를 화면 언어의 이름(`verbName`)으로 보인다. 고르는 칸은 채우지 않는다
 * (미리 채움 아님 — #797 cut 유지). 후보가 없거나, 등록부에서 빠졌거나 폴백인 동사면 null —
 * 줄이 서지 않는다(고를 수 없는 것을 권하지 않는다).
 */
export function typingHint(item: TypingItem, registry: Registry, template: string, nameOf: (verb: Verb) => string): string | null {
  if (item.suggestedVerb === undefined || item.verbRaw === undefined) return null;
  const verb = registry.verbs.find((v) => v.id === item.suggestedVerb && v.id !== FALLBACK_VERB_ID);
  if (verb === undefined) return null;
  return fmt(template, { verb: nameOf(verb), raw: item.verbRaw });
}

// 타이핑 수락 → 폴백 엣지가 사람이 고른 동사로 바뀐다 (by:user — 사용자 편집 항상 승).
export async function acceptTypingAction(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  s: string,
  o: string,
  note: string,
  verbId: string,
): Promise<void> {
  const { queue, patch } = acceptTyping(await loadReviewQueue(io, vaultDir), s, o, note, verbId);
  await applyPatch(store, registry, patch);
  await saveReviewQueue(io, vaultDir, queue);
}

export async function rejectTypingAction(
  io: FileIo,
  vaultDir: string,
  s: string,
  o: string,
  note: string,
): Promise<void> {
  const queue = rejectTyping(await loadReviewQueue(io, vaultDir), s, o, note);
  await saveReviewQueue(io, vaultDir, queue);
}

// 재부상 판정 (#80) — 무시는 기록만, 철회는 사용자 승인의 정본 반영이다 (사용자 편집 항상 승).
export async function dismissInferenceAction(io: FileIo, vaultDir: string, fingerprint: string): Promise<void> {
  const queue = dismissInference(await loadReviewQueue(io, vaultDir), fingerprint);
  await saveReviewQueue(io, vaultDir, queue);
}

export async function retractInferenceAction(
  io: FileIo,
  vaultDir: string,
  store: GraphStore,
  registry: Registry,
  fingerprint: string,
  edgeIndex: number,
): Promise<void> {
  const { queue, retract } = acceptInferenceRetract(await loadReviewQueue(io, vaultDir), fingerprint, edgeIndex);
  await applyPatch(store, registry, { add: [], retract: [retract] });
  await saveReviewQueue(io, vaultDir, queue);
}

// 동사 확정 → 등록부 버전 업 — 재색인 경로의 트리거다 (moayo-hq#271 결의 2).
// 그래프가 주어지면 같은 원문의 기존 폴백 엣지에 그 동사를 재적용한다 (ISSUE-856 AC3) — 대상은
// 그 제안의 관측 귀속(#853)과 API 소스 수집 상태의 메타 링크다. 사람이 만진 엣지는 지나가고,
// 재적용이 닿은 링크의 타이핑 카드는 같은 답으로 닫힌다(이미 그 동사로 섰다).
export async function confirmVerbAction(
  io: FileIo,
  vaultDir: string,
  verbRaw: string,
  verb: Verb,
  store?: GraphStore,
): Promise<Registry> {
  const queue = await loadReviewQueue(io, vaultDir);
  const registry = await loadRegistryFile(io, vaultDir);
  const result = confirmProposal(registry, queue.verbs, verbRaw, verb);
  await saveRegistryFile(io, vaultDir, result.registry);
  let next = { ...queue, verbs: result.proposals };
  if (store !== undefined) {
    const proposal = queue.verbs.find((p) => p.verbRaw === verbRaw.trim());
    const states = await loadSourceStates(io, vaultDir);
    const { patch, applied } = reapplyPatch(store, verb.id, [
      ...observationTargets(proposal?.observations ?? []),
      ...sourceMetaTargets(states.sources, verbRaw),
    ]);
    if (patch.add.length > 0) await applyPatch(store, result.registry, patch);
    const hit = new Set(applied.map((t) => `${t.s}\u0000${t.o}\u0000${t.note}`));
    next = {
      ...next,
      typings: next.typings.map((t) =>
        t.status === "pending" && hit.has(`${t.s}\u0000${t.o}\u0000${t.note}`) ? { ...t, status: "accepted" as const } : t,
      ),
    };
  }
  await saveReviewQueue(io, vaultDir, next);
  return result.registry;
}

export async function rejectVerbAction(io: FileIo, vaultDir: string, verbRaw: string): Promise<void> {
  const queue = await loadReviewQueue(io, vaultDir);
  await saveReviewQueue(io, vaultDir, { ...queue, verbs: rejectProposal(queue.verbs, verbRaw) });
}
