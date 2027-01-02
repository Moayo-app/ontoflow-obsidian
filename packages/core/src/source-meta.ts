// 소스 메타 줄 직발행 (ISSUE-856 · #849 판정 2 「허용」) — 「한 판단의 재적용」.
//
// API 소스 수집기는 이슈·문서를 노트로 합성할 때 메타 줄을 스스로 싣는다(`sources.ts`
// `sourceIssueMd` — `작성: [[작성자]]` · `담당: [[담당자]] · …` · 코멘트 절의 `### [[작성자]] — 시각`).
// 위키링크 승격은 그것을 폴백 연관 + 타이핑 제안으로 바꾸므로, 기계가 **아는** 관계의 종류를
// 버리고 사람에게 매번 복원을 요구했다 — #797 실측 타이핑 1,281 의 몸통이다.
//
// ⭕ 개정 (#1044 · #1016 판정 Q3) — 이 낱말들은 수집기가 **스스로 합성한** 우리 어휘라, 끄지 않은 기본은
//    사람에게 묻지 않고 system 동사(registry.ts `SYSTEM_META_VERBS`)로 첫 수집부터 직발행한다. 아래 「한 번
//    확정」 흐름은 사용자가 「되돌리기」로 끈 원문(`systemOff`)과, 사용자가 다른 동사로 확정한 원문에서 산다.
//
// 여기서 하는 일:
// - 메타 줄의 원문(작성·담당·코멘트)을 동사 관측으로 올린다 → 기존 동사 검토 큐 꼴 그대로
//   사람이 **한 번** 확정한다(AI 제안 + 사용자 확정 — moayo-hq#271 결의 4). system 동사가 켜진 원문은
//   관측하지 않는다(#1044).
// - 확정 뒤에는 그 원문의 메타 링크를 확정 동사로 **직발행**한다(결정론 · 엔진 0 · 타이핑 제안 0).
// - 확정 순간에는 같은 원문의 기존 폴백 엣지에 그 동사를 재적용한다(`reapplyPatch`).
//
// ⛔ 일괄 수락(#797 cut)과 다른 종이다 — 서로 다른 N건에 도장을 찍는 것이 아니라, 사람이 내린
//    판단 하나(「이 원문은 이 동사다」)를 같은 원문에 다시 쓰는 것이다(#192 「증분 재적용」).
// ⛔ 사용자가 쓴 위키링크는 건드리지 않는다 — 메타 줄은 합성하는 API 소스의 노트에서만 읽는다.
import { collectWrite, emptyCollectState, extractWikilinks, noteName, type CollectedChange, type CollectState } from "./collect.js";
import { FALLBACK_VERB_ID, sameVerbRaw, systemVerbForRaw, verbForRaw, type Observation, type Registry } from "./registry.js";
import { autoFallbackEdge, type GraphStore, type Patch } from "./store.js";

/** 메타 줄을 합성하는 API 소스 (`sourceIssueMd` 소비처). Dropbox·OneNote·Confluence 는 합성하지 않는다. */
export const SOURCE_META_KINDS = ["github", "gitlab", "linear", "asana", "jira", "gdrive", "onedrive", "evernote", "notion", "gcal", "mscal", "dooray", "clickup"] as const;

/** 메타 원문 — 합성기가 쓰는 낱말 그대로다(동사 원문 보존 · moayo-hq#271). */
export const SOURCE_META_RAWS = ["작성", "담당", "코멘트"] as const;

/** 소스 id(`<kind>` · 복수 닻이면 `<kind>--<slug>`)가 메타 줄을 합성하는 종류인가. */
export function isSourceMetaSource(sourceId: string): boolean {
  return SOURCE_META_KINDS.some((k) => sourceId === k || sourceId.startsWith(`${k}--`));
}

const linkTargets = (text: string): string[] => extractWikilinks(text);

/**
 * 합성 메타 줄의 링크 대상 → 원문. 처음 선 자리가 이긴다(작성자가 코멘트도 달았으면 「작성」).
 * 머리 메타 줄은 본문 앞에 붙은 연속 줄만 — 첫 비메타 줄에서 멈춘다. 코멘트 머리글은 마지막
 * `## 코멘트` 절 안에서만 읽는다(합성기가 본문 **뒤**에 붙이는 절이다).
 */
export function sourceMetaLinks(body: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = body.split("\n");
  for (const line of lines) {
    const m = /^(작성|담당): (.*)$/.exec(line);
    if (m === null) break;
    for (const t of linkTargets(m[2] ?? "")) if (!out.has(t)) out.set(t, m[1] ?? "");
  }
  const at = lines.lastIndexOf("## 코멘트");
  if (at !== -1) {
    for (const line of lines.slice(at + 1)) {
      const m = /^### (\[\[[^\]]+\]\]) — /.exec(line);
      if (m === null) continue;
      for (const t of linkTargets(m[1] ?? "")) if (!out.has(t)) out.set(t, "코멘트");
    }
  }
  return out;
}

/**
 * 수집 산출에 메타 링크 사실을 싣는다 — 대조 전후 본문을 받아 `sourceMeta` 를 붙인다. 생성·수정
 * 만이다(삭제는 정본의 retractNote 가 노트째 걷는다). 메타 줄이 없는 노트는 그대로 둔다.
 */
export function attachSourceMeta(
  changes: readonly CollectedChange[],
  before: ReadonlyMap<string, string>,
  state: CollectState,
): CollectedChange[] {
  return changes.map((c) => {
    if (c.kind !== "created" && c.kind !== "modified") return c;
    const now = sourceMetaLinks(state.files[c.note]?.body ?? "");
    const old = sourceMetaLinks(before.get(c.note) ?? "");
    if (now.size === 0 && old.size === 0) return c;
    return { ...c, sourceMeta: { now: Object.fromEntries(now), before: Object.fromEntries(old) } };
  });
}

/**
 * 저장해 둔 본문에서 「새로 본 노트」의 변경을 다시 만든다 (ISSUE-1512) — 대기로 남긴 새 노트를 이어서 처리할 때
 * 원본을 다시 받지 않는다. 수집이 처음 봤을 때와 같은 부품(`collectWrite` · `attachSourceMeta`)을 빈 상태 위에서 돌린다.
 */
export function createdChangeOf(sourceId: string, path: string, body: string): CollectedChange | null {
  const scratch = emptyCollectState();
  const change = collectWrite(scratch, path, body, { mtime: 0, size: 0 });
  if (change === null) return null;
  return isSourceMetaSource(sourceId) ? (attachSourceMeta([change], new Map(), scratch)[0] ?? change) : change;
}

export interface SourceMetaResolution {
  changes: CollectedChange[];
  /** 미확정 원문의 관측 — 동사 검토 큐(registry.observe · 허브 보류함)로 간다. */
  observations: Observation[];
  /** 확정 동사로 직발행된 링크 수 — 타이핑 제안이 서지 않은 수와 같다. */
  direct: number;
}

/**
 * 메타 링크를 지금 등록부로 해석한다 (AC1·AC2·AC4). 확정된 원문(`Verb.raws`)이면 그 동사로
 * 직발행하고 타이핑 제안을 내지 않는다. 미확정이면 현행 그대로(폴백 연관 + 타이핑 제안)에
 * 원문 관측을 더한다. 사라진 메타 링크는 폴백과 함께 확정 동사 엣지도 걷는다(옛 본문 기준).
 * 결정론이다 — 엔진 호출 0 · 크레딧 0 (AC7).
 */
export function resolveSourceMeta(changes: readonly CollectedChange[], registry: Registry): SourceMetaResolution {
  const observations: Observation[] = [];
  let direct = 0;
  const out = changes.map((c) => {
    const meta = c.sourceMeta;
    if (meta === undefined) return c;
    const emitted = new Set<string>();
    const pending = new Map<string, { s: string; o: string }[]>();
    const wikilinkAdds = c.wikilinkAdds.map((e) => {
      const raw = meta.now[e.o];
      if (raw === undefined || e.v !== FALLBACK_VERB_ID) return e;
      // 사용자 확정 원문이 먼저, 없으면 켜진 system 동사(#1044 — 우리 어휘). 둘 다 없으면 현행(폴백 + 관측).
      const verb = verbForRaw(registry, raw) ?? systemVerbForRaw(registry, raw);
      if (verb === null) {
        pending.set(raw, [...(pending.get(raw) ?? []), { s: e.s, o: e.o }]);
        return e;
      }
      emitted.add(e.o);
      return { ...e, v: verb.id, fallback: false };
    });
    const verbRetracts = c.wikilinkRetracts.flatMap((r) => {
      const raw = meta.before[r.o];
      const verb = raw === undefined ? null : (verbForRaw(registry, raw) ?? systemVerbForRaw(registry, raw));
      return verb === null ? [] : [{ ...r, v: verb.id }];
    });
    for (const [verbRaw, pairs] of pending) {
      observations.push({ verbRaw, superclassHint: "연관", note: c.note, pairs });
    }
    direct += emitted.size;
    return {
      ...c,
      wikilinkAdds,
      wikilinkRetracts: [...c.wikilinkRetracts, ...verbRetracts],
      typingProposals: c.typingProposals.filter((t) => !emitted.has(t.o)),
    };
  });
  return { changes: out, observations, direct };
}

/** 재적용 대상 한 건 — 폴백 엣지의 논리 키다(출처 노트 포함). */
export interface ReapplyTarget {
  s: string;
  o: string;
  note: string;
}

/**
 * 수집 상태 본문에서 그 원문의 메타 링크를 역으로 줍는다 — 확정 이전에 선 엣지(관측 기록이
 * 없던 옛 수집분 포함)까지 재적용이 닿게 하는 자리다. 메타를 합성하는 소스의 상태만 본다.
 */
export function sourceMetaTargets(states: Readonly<Record<string, CollectState>>, verbRaw: string): ReapplyTarget[] {
  const raw = verbRaw.trim();
  const out: ReapplyTarget[] = [];
  for (const [sourceId, state] of Object.entries(states)) {
    if (!isSourceMetaSource(sourceId)) continue;
    for (const [path, f] of Object.entries(state.files)) {
      const name = noteName(path);
      for (const [o, key] of sourceMetaLinks(f.body)) {
        if (sameVerbRaw(key, raw) && o !== name) out.push({ s: name, o, note: path });
      }
    }
  }
  return out;
}

/** 관측 기록의 끝점 쌍(#853 귀속)을 재적용 대상으로 편다. */
export function observationTargets(observations: readonly Observation[]): ReapplyTarget[] {
  return observations.flatMap((ob) => (ob.pairs ?? []).map((p) => ({ s: p.s, o: p.o, note: ob.note })));
}

/**
 * 확정 순간의 재적용 패치 (AC3·AC5) — 대상 중 **지금 그래프에 기계 폴백 엣지로 서 있는 것만**
 * 확정 동사로 바꾼다. 사람이 만진 엣지(`by:user`)·이미 타이핑된 링크·없는 엣지는 지나간다.
 * 신뢰도·출처 꼴은 원래 엣지 것을 지킨다(재적용은 관계의 이름만 바꾼다).
 */
export function reapplyPatch(
  store: GraphStore,
  verbId: string,
  targets: readonly ReapplyTarget[],
): { patch: Patch; applied: ReapplyTarget[] } {
  const patch: Patch = { add: [], retract: [] };
  const applied: ReapplyTarget[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    const key = `${t.s}\u0000${t.o}\u0000${t.note}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const edge = autoFallbackEdge(store, t.s, t.o, t.note);
    if (edge === null) continue;
    patch.add.push({
      s: t.s,
      v: verbId,
      o: t.o,
      confidence: edge.confidence,
      fallback: false,
      by: "auto",
      src: { note: t.note, origin: edge.origin },
    });
    patch.retract.push({ s: t.s, v: FALLBACK_VERB_ID, o: t.o, note: t.note });
    applied.push(t);
  }
  return { patch, applied };
}
