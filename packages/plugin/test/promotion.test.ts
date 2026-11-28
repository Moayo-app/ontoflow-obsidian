import { describe, expect, it } from "vitest";
import {
  chooseVault,
  connectHub,
  grantConsent,
  loadReviewQueue,
  openVault,
  projectionDataFor,
  SEED_REGISTRY,
  type EngineFetchLike,
  type FileIo,
  type PipelineIncrementalResponse,
} from "../src/core.js";
import type { Extractor } from "../src/hub-client.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import { collectEvent, extractorFor, runInitialIndex, sendToHub } from "../src/sync.js";
import { fakeReader, fakeVault } from "./fakes.js";

// 폴백 동사 승격 2차 패스 (ISSUE-857) — 플러그인 쪽: 응답의 후보가 vault 검토함(S2)에만 서고
// 정본은 추출 산출 그대로다. BYO 로컬 엔진(#88)도 같은 단을 지나며, 그 단의 실패는 추출을
// 건드리지 않는다(AC6).

async function ready() {
  const vault = fakeVault();
  const io = obsidianFileIo(vault.adapter);
  const store = await openVault(io, PLUGIN_VAULT_DIR);
  const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);
  await updateOnboarding(io, PLUGIN_VAULT_DIR, (s) => grantConsent(chooseVault(connectHub(s)), "2026-11-01T00:00:00Z"));
  return { io, store, registry };
}

const CONTENT = "흡연은 폐암을 악화시킨다.";

async function collected(io: FileIo) {
  await io.writeText("건강.md", CONTENT);
  const change = await collectEvent(io, PLUGIN_VAULT_DIR, {
    kind: "write",
    path: "건강.md",
    content: CONTENT,
    stat: { mtime: 1, size: CONTENT.length },
  });
  return change!;
}

const FALLBACK_EDGE = {
  s: "흡연",
  v: "related-to",
  o: "폐암",
  confidence: 0.9,
  fallback: true,
  by: "auto" as const,
  src: { note: "건강.md", origin: "extract" as const },
};

const hubResponse = (over: Partial<PipelineIncrementalResponse> = {}): PipelineIncrementalResponse => ({
  add: [FALLBACK_EDGE],
  retract: [],
  proposals: [{ verbRaw: "악화시킨다", superclassHint: "인과", note: "건강.md", pairs: [{ s: "흡연", o: "폐암" }] }],
  held: [],
  aliases: [],
  merges: [],
  ...over,
});

const hubWith = (res: PipelineIncrementalResponse): Extractor => ({
  extractIncremental: async () => res,
  extractReindex: async () => {
    throw new Error("안 쓴다");
  },
});

const CANDIDATE = { kind: "typing" as const, s: "흡연", o: "폐암", note: "건강.md", suggestedVerb: "causes", verbRaw: "악화시킨다" };

describe("AC1 — 응답의 후보가 검토함 타이핑 카드로 서고, 정본은 추출 산출 그대로다", () => {
  it("증분 — 후보·근거가 pending 으로 서고 엣지는 연관 그대로", async () => {
    const { io, store, registry } = await ready();
    const change = await collected(io);
    await sendToHub(io, PLUGIN_VAULT_DIR, store, registry, hubWith(hubResponse({ promotions: [CANDIDATE] })), [change]);
    const queue = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    expect(queue.typings).toContainEqual({
      s: "흡연",
      o: "폐암",
      note: "건강.md",
      status: "pending",
      suggestedVerb: "causes",
      verbRaw: "악화시킨다",
    });
    const edges = projectionDataFor(store, "건강.md").edges;
    expect(edges).toContainEqual(expect.objectContaining({ v: "related-to", fallback: true, to: "폐암" }));
    expect(edges.some((e) => e.v === "causes")).toBe(false); // 자동 적용 0
  });

  it("옛 허브 응답(후보 칸 부재)은 빈 목록이다 — 깨지지 않고 카드 0", async () => {
    const { io, store, registry } = await ready();
    const change = await collected(io);
    const r = await sendToHub(io, PLUGIN_VAULT_DIR, store, registry, hubWith(hubResponse()), [change]);
    expect(r.patch.added).toBe(1);
    expect((await loadReviewQueue(io, PLUGIN_VAULT_DIR)).typings.some((t) => t.suggestedVerb !== undefined)).toBe(false);
  });

  it("최초 색인 길에도 선다", async () => {
    const { io, registry } = await ready();
    const hub: Extractor = {
      extractIncremental: async () => {
        throw new Error("안 쓴다");
      },
      extractReindex: async () => ({
        edges: [FALLBACK_EDGE],
        proposals: [],
        held: [],
        versions: { registry: registry.version, prompt: "p3" },
        aliases: [],
        merges: [],
        promotions: [CANDIDATE],
      }),
    };
    const notes = new Map([["건강.md", { body: CONTENT, mtime: 1 }]]);
    await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, "2026-11-01T00:00:00Z");
    expect((await loadReviewQueue(io, PLUGIN_VAULT_DIR)).typings).toContainEqual(
      expect.objectContaining({ s: "흡연", o: "폐암", suggestedVerb: "causes", status: "pending" }),
    );
  });
});

// BYO 엔드포인트 — 추출 프롬프트에는 폴백 산출을, 승격 판정에는 주어진 응답을 낸다.
function byoFetch(promotion: () => { ok: boolean; status: number; content: string }): EngineFetchLike {
  const extraction = JSON.stringify({
    edges: [{ s: "흡연", v: "related-to", o: "폐암", confidence: 0.9, fallback: true }],
    retracts: [],
    proposals: [{ verbRaw: "악화시킨다", superclass: "인과", s: "흡연", o: "폐암" }],
  });
  return async (_url, init) => {
    const prompt = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[0]!.content;
    const out = prompt.includes("관계 타이핑 판정자")
      ? promotion()
      : prompt.includes("엔터티 정규화 판정자")
        ? { ok: true, status: 200, content: JSON.stringify({ match: null, confidence: 0 }) }
        : { ok: true, status: 200, content: extraction };
    return {
      ok: out.ok,
      status: out.status,
      text: async () => JSON.stringify({ choices: [{ message: { content: out.content } }] }),
    };
  };
}

const BYO = { url: "http://localhost:11434", model: "로컬-모델", apiKey: null };
const hubMustNotBeTouched: Extractor = {
  extractIncremental: () => {
    throw new Error("BYO 면 허브 호출 0");
  },
  extractReindex: () => {
    throw new Error("BYO 면 허브 호출 0");
  },
};

describe("AC6 (negative) — BYO 추출 경로에서 판정 단이 실패해도 추출 산출은 무변이다", () => {
  const INCREMENTAL = {
    registry: SEED_REGISTRY,
    changes: [{ note: "건강.md", diff: "@@\n+흡연은 폐암을 악화시킨다." }],
    context: [],
  };

  it("판정이 500 으로 거절되거나 스키마를 무시해도 — 엣지·관측·보류는 「해당 없음」 주행과 같고 후보만 0", async () => {
    const baseline = await extractorFor(
      BYO,
      hubMustNotBeTouched,
      byoFetch(() => ({ ok: true, status: 200, content: JSON.stringify({ verb: null }) })),
    ).extractIncremental(INCREMENTAL);
    const failures = [
      () => ({ ok: false, status: 500, content: "" }), // 엔드포인트 거절
      () => ({ ok: true, status: 200, content: "자유 서술 — 스키마를 모르는 서버" }), // json_schema 무시
    ];
    for (const promotion of failures) {
      const res = await extractorFor(BYO, hubMustNotBeTouched, byoFetch(promotion)).extractIncremental(INCREMENTAL);
      const { promotions, ...extraction } = res;
      const { promotions: _none, ...baselineExtraction } = baseline;
      expect(extraction).toEqual(baselineExtraction);
      expect(res.held).toEqual([]);
      expect(promotions).toEqual([]);
    }
  });

  it("sendToHub 까지 — 패치는 그대로 정본에 앉고, 검토함에 후보 카드는 서지 않는다", async () => {
    const { io, store, registry } = await ready();
    const change = await collected(io);
    const extractor = extractorFor(BYO, hubMustNotBeTouched, byoFetch(() => ({ ok: false, status: 500, content: "" })));
    const r = await sendToHub(io, PLUGIN_VAULT_DIR, store, registry, extractor, [change]);
    expect(r.patch.added).toBe(1);
    expect(r.held).toEqual([]);
    expect(projectionDataFor(store, "건강.md").edges).toContainEqual(
      expect.objectContaining({ v: "related-to", fallback: true, to: "폐암" }),
    );
    expect((await loadReviewQueue(io, PLUGIN_VAULT_DIR)).typings.some((t) => t.suggestedVerb !== undefined)).toBe(false);
  });

  it("BYO 미설정이면 허브 추출기 그대로다 — 기본값 무변 (판정 단은 허브 안에서 돈다)", () => {
    const hub = hubWith(hubResponse());
    expect(extractorFor(null, hub, byoFetch(() => ({ ok: true, status: 200, content: "" })))).toBe(hub);
  });

  it("BYO 가 판정을 지키면 후보가 선다 — 같은 단이다", async () => {
    const res = await extractorFor(
      BYO,
      hubMustNotBeTouched,
      byoFetch(() => ({ ok: true, status: 200, content: JSON.stringify({ verb: "causes" }) })),
    ).extractIncremental(INCREMENTAL);
    expect(res.promotions).toEqual([CANDIDATE]);
  });
});
