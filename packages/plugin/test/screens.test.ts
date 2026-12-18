import { describe, expect, it } from "vitest";
import {
  SENSITIVE_CONSENT_TEXT,
  SEED_REGISTRY,
  applyPatch,
  chooseVault,
  collectWrite,
  connectHub,
  emptyOnboarding,
  enqueueMerges,
  enqueueTypings,
  grantConsent,
  loadDictionary,
  loadReviewQueue,
  observeVerbs,
  openVault,
  projectionDataFor,
  saveReviewQueue,
  startInitialIndex,
  type Verb,
} from "../src/core.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { PLUGIN_STRINGS } from "../src/strings.js";
import { loadRegistryFile, saveRegistryFile } from "../src/registry-io.js";
import {
  acceptMergeAction,
  acceptTypingAction,
  confirmVerbAction,
  onboardingView,
  rejectMergeAction,
  rejectTypingAction,
  rejectVerbAction,
  revertActed,
  reviewView,
  typingHint,
  updateOnboarding,
} from "../src/screens.js";
import { fakeVault } from "./fakes.js";
import { emptyCollectState } from "../../core/src/collect.js";
import { attachSourceMeta } from "../../core/src/source-meta.js";
import { emptySourceStates, saveSourceStates, sourceIssueMd } from "../../core/src/sources.js";
import { applyLocal } from "../src/sync.js";
import { PROPOSAL_THRESHOLD } from "../../core/src/registry.js"; // 동사 제안 임계 (#1037)

async function openTestVault() {
  const io = obsidianFileIo(fakeVault().adapter);
  const store = await openVault(io, PLUGIN_VAULT_DIR);
  const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);
  return { io, store, registry };
}

describe("S1 온보딩 뷰모델 (이슈 #42 AC2)", () => {
  it("시작 전 진행 표기는 화면 로케일이 채운다 — 영어 화면에 코어의 한국어 「색인 전」이 새지 않는다", () => {
    const ready = grantConsent(chooseVault(connectHub(emptyOnboarding())), "2026-11-01T00:00:00Z");
    expect(onboardingView(ready).progress).toBeNull();
    expect(onboardingView(startInitialIndex(ready, 128)).progress).toBe("0/128");
    expect(PLUGIN_STRINGS.ko.notStartedProgress).toBe("시작 전");
    expect(PLUGIN_STRINGS.en.notStartedProgress).not.toMatch(/[\uAC00-\uD7A3]/);
  });

  it("동의 전 「색인 시작」 비활성 — 문안은 `§23` 동의문 그대로다", () => {
    const before = onboardingView(emptyOnboarding());
    expect(before.canStartIndex).toBe(false);
    expect(before.consentText).toBe(SENSITIVE_CONSENT_TEXT);
    // 허브·vault 가 돼도 동의 전에는 비활성이고, 시작 함수 자체가 선다
    const almost = chooseVault(connectHub(emptyOnboarding()));
    expect(onboardingView(almost).canStartIndex).toBe(false);
    expect(() => startInitialIndex(almost, 5)).toThrow(/동의/);
    const ready = grantConsent(almost, "2026-11-01T00:00:00Z");
    expect(onboardingView(ready).canStartIndex).toBe(true);
  });

  it("전이 영속 — updateOnboarding 가 저장까지 잇는다", async () => {
    const { io } = await openTestVault();
    await updateOnboarding(io, PLUGIN_VAULT_DIR, connectHub);
    const state = await updateOnboarding(io, PLUGIN_VAULT_DIR, chooseVault);
    expect(state.hubConnected).toBe(true);
    expect(state.vaultChosen).toBe(true);
    expect(onboardingView(state).canStartIndex).toBe(false); // 동의는 아직
  });
});

describe("S2 검토함 — 수락·기각만이 정본을 움직인다 (이슈 #42 AC6)", () => {
  it("병합 수락 → 별칭 박제 · 기각 → 분리 박제, 행동 전에는 영원히 pending 이다", async () => {
    const { io, store, registry } = await openTestVault();
    await applyPatch(store, registry, {
      add: [
        {
          s: "에픽테토스",
          v: "related-to",
          o: "스토아 철학",
          confidence: 0.5,
          fallback: true,
          by: "auto",
          src: { note: "스토아.md", origin: "wikilink" },
        },
      ],
      retract: [],
    });
    const queue = enqueueMerges(await loadReviewQueue(io, PLUGIN_VAULT_DIR), [
      { kind: "merge", name: "엡틱테토스", node: "에픽테토스", confidence: 0.82 },
      { kind: "merge", name: "스토아철학", node: "스토아 철학", confidence: 0.75 },
    ]);
    await saveReviewQueue(io, PLUGIN_VAULT_DIR, queue);
    // 자동 수락 0 — 다시 읽어도 pending 그대로다
    expect((await reviewView(io, PLUGIN_VAULT_DIR)).merges).toHaveLength(2);

    await acceptMergeAction(io, PLUGIN_VAULT_DIR, store, "엡틱테토스", "에픽테토스");
    expect(loadDictionary(store).nodes.find((n) => n.name === "에픽테토스")?.aliases).toContain(
      "엡틱테토스",
    );

    await rejectMergeAction(io, PLUGIN_VAULT_DIR, store, "스토아철학", "스토아 철학");
    expect(loadDictionary(store).distinctions).toContainEqual(["스토아 철학", "스토아철학"]);

    expect((await reviewView(io, PLUGIN_VAULT_DIR)).merges).toHaveLength(0);
    // 같은 확정의 중복 호출은 선다 — 두 번 수락되는 길이 없다
    await expect(
      acceptMergeAction(io, PLUGIN_VAULT_DIR, store, "엡틱테토스", "에픽테토스"),
    ).rejects.toThrow(/이미 확정/);
  });

  it("타이핑 수락 → 폴백 엣지가 사람 동사(by:user)로 바뀐다 · 기각은 정본 무변이다", async () => {
    const { io, store, registry } = await openTestVault();
    await applyPatch(store, registry, {
      add: [
        {
          s: "리허설 부족",
          v: "related-to",
          o: "긴장",
          confidence: 0.5,
          fallback: true,
          by: "auto",
          src: { note: "회고.md", origin: "wikilink" },
        },
        {
          s: "긴장",
          v: "related-to",
          o: "말이 꼬임",
          confidence: 0.5,
          fallback: true,
          by: "auto",
          src: { note: "회고.md", origin: "wikilink" },
        },
      ],
      retract: [],
    });
    const queue = enqueueTypings(await loadReviewQueue(io, PLUGIN_VAULT_DIR), [
      { kind: "typing", s: "리허설 부족", o: "긴장", note: "회고.md" },
      { kind: "typing", s: "긴장", o: "말이 꼬임", note: "회고.md" },
    ]);
    await saveReviewQueue(io, PLUGIN_VAULT_DIR, queue);

    await acceptTypingAction(io, PLUGIN_VAULT_DIR, store, registry, "리허설 부족", "긴장", "회고.md", "causes");
    const typed = projectionDataFor(store, "회고.md").edges.find((e) => e.s === "리허설 부족");
    expect(typed).toMatchObject({ v: "causes", by: "user", fallback: false });

    await rejectTypingAction(io, PLUGIN_VAULT_DIR, "긴장", "말이 꼬임", "회고.md");
    const still = projectionDataFor(store, "회고.md").edges.find((e) => e.s === "긴장");
    expect(still).toMatchObject({ v: "related-to", fallback: true }); // 기각은 정본 무변

    expect((await reviewView(io, PLUGIN_VAULT_DIR)).typings).toHaveLength(0);
  });

  it("동사 확정 → 등록부 버전 업(재색인 트리거) · 기각 → 박제", async () => {
    const { io } = await openTestVault();
    let queue = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    // 두 원문 다 임계(#1037)만큼 서로 다른 노트에서 관측 → 제안 승격
    queue = observeVerbs(queue, [
      ...Array.from({ length: PROPOSAL_THRESHOLD }, (_, i) => ({ verbRaw: "대표한다", superclassHint: "연관" as const, note: `a${String(i)}.md` })),
      ...Array.from({ length: PROPOSAL_THRESHOLD }, (_, i) => ({ verbRaw: "스친다", note: `c${String(i)}.md` })),
    ]);
    await saveReviewQueue(io, PLUGIN_VAULT_DIR, queue);
    expect((await reviewView(io, PLUGIN_VAULT_DIR)).verbs).toHaveLength(2);

    const registry = await confirmVerbAction(io, PLUGIN_VAULT_DIR, "대표한다", {
      id: "represents",
      label: "대표한다",
      superclass: "연관",
    });
    expect(registry.version).toBe(2);
    expect(registry.verbs.some((v) => v.id === "represents")).toBe(true);
    // 파일에도 섰다 — 다음 로드가 새 버전을 본다
    expect((await loadRegistryFile(io, PLUGIN_VAULT_DIR)).version).toBe(2);

    await rejectVerbAction(io, PLUGIN_VAULT_DIR, "스친다");
    expect((await reviewView(io, PLUGIN_VAULT_DIR)).verbs).toHaveLength(0);
  });
});

// 소스 메타 줄 (ISSUE-856) — 옵시디언 검토함 쪽 확정 경로. 콘솔(허브)과 같은 코어 함수를 탄다.
describe("소스 메타 원문 확정 — 재적용과 카드 닫힘 (ISSUE-856)", () => {
  it("API 소스의 「작성」 관측이 동사 제안으로 서고, 확정하면 같은 원문의 폴백 엣지가 재적용된다", async () => {
    const { io, store, registry: seeded } = await openTestVault();
    // #856 의 「사람이 한 번 확정」 계약은 #1044 뒤로 system 동사를 **끈** 등록부에서 산다(되돌리기 뒤의 꼴).
    const registry = { ...seeded, systemOff: ["작성", "담당", "코멘트"] };
    await saveRegistryFile(io, PLUGIN_VAULT_DIR, registry);
    const state = emptyCollectState();
    // alice 가 작성한 이슈를 임계(#1037)만큼 둔다 — 「작성」이 그만큼 관측돼야 제안이 선다. 「담당」은 1회.
    const issues = [
      { path: "github:/i-1/로그인 오류.md", md: sourceIssueMd({ author: "alice", assignees: ["bob"], body: "재현" }, []) },
      { path: "github:/i-2/검색 느림.md", md: sourceIssueMd({ author: "alice", body: "색인" }, []) },
      ...Array.from({ length: PROPOSAL_THRESHOLD - 2 }, (_, i) => ({
        path: `github:/i-${String(i + 3)}/기록 ${String(i + 3)}.md`,
        md: sourceIssueMd({ author: "alice", body: "메모" }, []),
      })),
    ];
    const changes = issues.map(({ path, md }) => {
      const before = new Map(Object.entries(state.files).map(([p, f]) => [p, f.body]));
      const change = collectWrite(state, path, md, { mtime: 1, size: md.length })!;
      return attachSourceMeta([change], before, state)[0]!;
    });
    await saveSourceStates(io, PLUGIN_VAULT_DIR, { ...emptySourceStates(), sources: { github: state } });

    // 미확정 — 현행 그대로(폴백 + 타이핑) + 「작성」 관측이 임계만큼 쌓여 제안이 선다 (AC1).
    await applyLocal(io, PLUGIN_VAULT_DIR, store, registry, changes);
    const view = await reviewView(io, PLUGIN_VAULT_DIR);
    expect(view.verbs.map((v) => v.verbRaw)).toEqual(["작성"]);
    expect(view.typings.filter((t) => t.o === "alice")).toHaveLength(PROPOSAL_THRESHOLD);

    const grown = await confirmVerbAction(
      io,
      PLUGIN_VAULT_DIR,
      "작성",
      { id: "authored-by", label: "작성", superclass: "연관" },
      store,
    );
    expect(grown.verbs.find((v) => v.id === "authored-by")?.raws).toEqual(["작성"]);
    for (const { path: note } of issues) {
      const edges = projectionDataFor(store, note).edges.filter((e) => e.to === "alice");
      expect(edges.map((e) => e.v)).toEqual(["authored-by"]); // 재적용 (AC3)
    }
    expect(projectionDataFor(store, "github:/i-1/로그인 오류.md").edges.find((e) => e.to === "bob")?.v).toBe(
      "related-to", // 다른 원문은 그대로 (AC5)
    );
    const after = await reviewView(io, PLUGIN_VAULT_DIR);
    expect(after.typings.filter((t) => t.o === "alice")).toEqual([]); // 카드가 닫혔다
    expect(after.typings.filter((t) => t.o === "bob")).toHaveLength(1);
  });
});

describe("다듬기 추천 줄 (ISSUE-857 · Henry 판정 「힌트 한 줄」)", () => {
  const item = { s: "흡연", o: "폐암", note: "건강.md", status: "pending" as const };
  const template = "추천 「{verb}」 · 노트의 표현 「{raw}」";
  const label = (v: Verb) => v.label;

  it("후보를 등록부 이름(label)으로 보이고 노트의 표현을 곁들인다", () => {
    expect(typingHint({ ...item, suggestedVerb: "causes", verbRaw: "악화시킨다" }, SEED_REGISTRY, template, label)).toBe(
      "추천 「유발한다」 · 노트의 표현 「악화시킨다」",
    );
  });

  it("후보가 없거나 근거가 없으면 줄이 서지 않는다 — 위키링크 카드·옛 큐 파일", () => {
    expect(typingHint(item, SEED_REGISTRY, template, label)).toBeNull();
    expect(typingHint({ ...item, suggestedVerb: "causes" }, SEED_REGISTRY, template, label)).toBeNull();
  });

  it("⛔ 고를 수 없는 동사는 권하지 않는다 — 등록부에서 빠진 동사·폴백", () => {
    expect(typingHint({ ...item, suggestedVerb: "worsens", verbRaw: "악화시킨다" }, SEED_REGISTRY, template, label)).toBeNull();
    expect(typingHint({ ...item, suggestedVerb: "related-to", verbRaw: "악화시킨다" }, SEED_REGISTRY, template, label)).toBeNull();
  });
});

// ---- 검토 행동 다시 세우기 (ISSUE-939) — 409 재적재가 행동의 정본 효과를 덮으면, 큐의 그 카드만
// 행동 전으로 돌리고 같은 행동을 새 작업본에 다시 한다. 큐째 되돌리면 재처리가 쌓은 카드가 사라진다 ----

describe("검토 행동 되돌림 (ISSUE-939)", () => {
  const fallback = (s: string, o: string, note: string) => ({
    s,
    v: "related-to",
    o,
    confidence: 0.5,
    fallback: true,
    by: "auto" as const,
    src: { note, origin: "wikilink" as const },
  });

  it("행동이 바꾼 카드만 행동 전으로 돌고, 그 사이 쌓인 카드는 남는다 — 새 작업본에 같은 행동이 다시 선다", async () => {
    const { io, store, registry } = await openTestVault();
    await applyPatch(store, registry, { add: [fallback("리허설 부족", "긴장", "회고.md")], retract: [] });
    await saveReviewQueue(
      io,
      PLUGIN_VAULT_DIR,
      enqueueTypings(await loadReviewQueue(io, PLUGIN_VAULT_DIR), [{ kind: "typing", s: "리허설 부족", o: "긴장", note: "회고.md" }]),
    );
    const before = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    await acceptTypingAction(io, PLUGIN_VAULT_DIR, store, registry, "리허설 부족", "긴장", "회고.md", "causes");
    const after = await loadReviewQueue(io, PLUGIN_VAULT_DIR);

    // 409 회복의 재처리가 그 사이 새 카드를 쌓았다 — 그리고 작업본은 PG 의 것으로 갈렸다.
    const current = enqueueTypings(after, [{ kind: "typing", s: "긴장", o: "말이 꼬임", note: "회고.md" }]);
    const reverted = revertActed(before, after, current);
    expect(reverted.typings.map((t) => [t.o, t.status])).toEqual([
      ["긴장", "pending"], // 행동 전으로
      ["말이 꼬임", "pending"], // 재처리 몫은 남는다
    ]);

    await saveReviewQueue(io, PLUGIN_VAULT_DIR, reverted);
    const fresh = await openTestVault();
    await applyPatch(fresh.store, fresh.registry, { add: [fallback("리허설 부족", "긴장", "회고.md")], retract: [] });
    await acceptTypingAction(io, PLUGIN_VAULT_DIR, fresh.store, registry, "리허설 부족", "긴장", "회고.md", "causes");
    expect(projectionDataFor(fresh.store, "회고.md").edges.map((e) => [e.v, e.by])).toContainEqual(["causes", "user"]);
  });

  it("행동이 큐를 바꾸지 않았으면(정본만 움직인 행동) 되돌릴 것이 없다 (negative)", async () => {
    const { io } = await openTestVault();
    const q = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    const current = enqueueTypings(q, [{ kind: "typing", s: "a", o: "b", note: "n.md" }]);
    expect(revertActed(q, q, current)).toEqual(current);
  });
});

// system 동사 (#1044) — 옵시디언 쪽도 같은 코어 해석을 탄다: 끄지 않은 기본은 첫 수집부터 우리 어휘로 선다.
describe("수집기 메타 낱말의 system 동사 (#1044)", () => {
  it("끄지 않은 기본 — API 소스의 작성자 링크가 authored-by 로 서고 그 다듬기 카드가 서지 않는다", async () => {
    const { io, store, registry } = await openTestVault();
    const state = emptyCollectState();
    const md = sourceIssueMd({ author: "alice", body: "재현" }, []);
    const change = collectWrite(state, "github:/i-1/로그인 오류.md", md, { mtime: 1, size: md.length })!;
    const [withMeta] = attachSourceMeta([change], new Map(), state);
    await saveSourceStates(io, PLUGIN_VAULT_DIR, { ...emptySourceStates(), sources: { github: state } });
    await applyLocal(io, PLUGIN_VAULT_DIR, store, registry, [withMeta!]);
    expect(projectionDataFor(store, "github:/i-1/로그인 오류.md").edges.find((e) => e.to === "alice")?.v).toBe("authored-by");
    const view = await reviewView(io, PLUGIN_VAULT_DIR);
    expect(view.typings.filter((t) => t.o === "alice")).toEqual([]);
    expect(view.verbs.map((v) => v.verbRaw)).not.toContain("작성");
  });
});
