// 첫 색인의 누락 (ISSUE-1411) — 보류 노트의 재시도 큐와 위키링크 관계. 중단·재실행·이미 색인을 마친 사용자까지.
import { describe, expect, it } from "vitest";
import {
  applyPatch,
  chooseVault,
  connectHub,
  grantConsent,
  loadHoldQueue,
  loadOnboarding,
  loadReviewQueue,
  openVault,
  projectionDataFor,
  type EdgeWrite,
  type HeldNote,
} from "../src/core.js";
import { HubClientError, type Extractor } from "../src/hub-client.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import {
  IndexAllHeldError,
  applyLocal,
  backfillVaultLinks,
  collectEvent,
  holdBareNotes,
  resetInterruptedIndex,
  runInitialIndex,
  sendHeld,
  settleHeld,
} from "../src/sync.js";
import { fakeReader, fakeVault } from "./fakes.js";

const NOW = "2026-12-07T00:00:00Z";

async function ready() {
  const vault = fakeVault();
  const io = obsidianFileIo(vault.adapter);
  const store = await openVault(io, PLUGIN_VAULT_DIR);
  const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);
  await updateOnboarding(io, PLUGIN_VAULT_DIR, (s) => grantConsent(chooseVault(connectHub(s)), NOW));
  return { vault, io, store, registry };
}

const edge = (s: string, v: string, o: string, note: string, by: "auto" | "user" = "auto"): EdgeWrite => ({
  s,
  v,
  o,
  confidence: 0.9,
  fallback: false,
  by,
  src: { note, origin: "extract" },
});

const vaultOf = (bodies: Record<string, string>) =>
  new Map(Object.entries(bodies).map(([path, body]) => [path, { body, mtime: 1 }]));

/** 첫 색인 응답을 정해 둔 추출기. `during` 은 추출이 도는 동안 일어난 일이다. */
function indexer(edges: EdgeWrite[], held: HeldNote[] = [], during?: () => Promise<void>): Extractor {
  return {
    extractIncremental: async () => {
      throw new Error("첫 색인은 증분을 부르지 않는다");
    },
    extractReindex: async () => {
      await during?.();
      return { edges, proposals: [], held, versions: { registry: 1, prompt: "p3" }, aliases: [], merges: [] };
    },
  };
}

const triples = (store: Parameters<typeof projectionDataFor>[0], note: string) => {
  const data = projectionDataFor(store, note);
  return data.edges.map((e) => `${e.s ?? data.node} ${e.v} ${e.to}`).sort();
};

describe("첫 색인의 누락", () => {
  it("보류로 돌아온 노트가 전문 디프로 재시도 큐에 선다", async () => {
    const { io, registry } = await ready();
    const notes = vaultOf({ "흡연.md": "흡연은 폐암을 부른다.", "요리.md": "김치를 볶는다." });
    const hub = indexer([edge("흡연", "causes", "폐암", "흡연.md")], [{ note: "요리.md", reason: "502" }]);
    await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW);
    const { items } = await loadHoldQueue(io, PLUGIN_VAULT_DIR);
    expect(items.map((c) => c.note)).toEqual(["요리.md"]);
    expect(items[0]?.diff).toContain("+김치를 볶는다.");
  });

  it("노트의 위키링크가 관계로 선다", async () => {
    const { io, registry } = await ready();
    const notes = vaultOf({ "에픽테토스.md": "[[스토아 철학]]을 다시 본다." });
    const { store } = await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, indexer([]), NOW);
    expect(triples(store, "에픽테토스.md")).toEqual(["에픽테토스 related-to 스토아 철학"]);
  });

  it("링크 카드는 새로 세우지 않는다 — 검토함이 링크 수만큼 차지 않는다", async () => {
    const { io, registry } = await ready();
    const notes = vaultOf({ "가.md": "[[나]] [[다]] [[라]]" });
    await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, indexer([]), NOW);
    expect((await loadReviewQueue(io, PLUGIN_VAULT_DIR)).typings).toEqual([]);
  });

  it("사람이 정한 관계와 다른 소스의 관계가 교체를 지나 남고, 그 쌍에 연관이 되살아나지 않는다", async () => {
    const { io, store, registry } = await ready();
    await applyPatch(store, registry, {
      add: [
        edge("흡연", "causes", "폐암", "흡연.md", "user"),
        edge("흡연", "supports", "옛 추출", "흡연.md"),
        edge("회의", "precedes", "결정", "notion:/회의.md"),
      ],
      retract: [],
    });
    const notes = vaultOf({ "흡연.md": "[[폐암]]과 [[담배]]" });
    const r = await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, indexer([]), NOW, () => store);
    expect(triples(r.store, "흡연.md")).toEqual(["흡연 causes 폐암", "흡연 related-to 담배"]);
    expect(triples(r.store, "notion:/회의.md")).toEqual(["회의 precedes 결정"]);
  });

  it("별칭 이름의 링크는 확정된 노드로 이어진다", async () => {
    const { io, registry } = await ready();
    const notes = vaultOf({ "수면.md": "[[잠들기 지연]]" });
    const base = indexer([edge("카페인", "causes", "입면 지연", "수면.md")]);
    const hub: Extractor = {
      ...base,
      extractReindex: async (call) => ({
        ...(await base.extractReindex(call)),
        aliases: [{ node: "입면 지연", alias: "잠들기 지연" }],
      }),
    };
    const { store } = await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW);
    expect(triples(store, "수면.md")).toContain("수면 related-to 입면 지연");
  });

  it("색인이 도는 동안 고친 노트의 새 관계가 교체에 덮이지 않는다", async () => {
    const { io, store, registry } = await ready();
    const notes = vaultOf({ "가.md": "옛 본문" });
    const during = async () => {
      const change = await collectEvent(io, PLUGIN_VAULT_DIR, {
        kind: "write",
        path: "가.md",
        content: "새 본문 [[나]]",
        stat: { mtime: 2, size: 9 },
      });
      await applyLocal(io, PLUGIN_VAULT_DIR, store, registry, [change!]);
      await applyPatch(store, registry, { add: [edge("가", "causes", "새 결과", "가.md")], retract: [] });
    };
    const hub = indexer([edge("가", "causes", "옛 결과", "가.md")], [], during);
    const r = await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW, () => store);
    expect(triples(r.store, "가.md")).toEqual(["가 causes 새 결과", "가 causes 옛 결과", "가 related-to 나"]);
  });
});

describe("첫 색인의 중단", () => {
  const notes = vaultOf({ "흡연.md": "흡연은 폐암을 부른다. [[담배]]", "요리.md": "김치를 볶는다." });
  const hub = indexer([edge("흡연", "causes", "폐암", "흡연.md")], [{ note: "요리.md", reason: "502" }]);

  it("그래프 교체에서 죽어도 보류 노트가 큐에 있고, 다시 돌리면 겹치지 않는다", async () => {
    const { vault, io, store, registry } = await ready();
    const write = vault.adapter.writeBinary;
    vault.adapter.writeBinary = async (path, data) => {
      if (path.endsWith("graph.sqlite")) throw new Error("디스크가 찼다");
      return write(path, data);
    };
    const run = () => runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW, () => store);
    await expect(run()).rejects.toThrow("디스크가 찼다");
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items.map((c) => c.note)).toEqual(["요리.md"]);
    expect((await loadOnboarding(io, PLUGIN_VAULT_DIR)).completedAt).toBeNull();

    vault.adapter.writeBinary = write;
    const r = await run();
    expect(triples(r.store, "흡연.md")).toEqual(["흡연 causes 폐암", "흡연 related-to 담배"]);
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items.map((c) => c.note)).toEqual(["요리.md"]);
  });

  it("색인 도중 앱이 닫히면 다음 시작이 시작 전으로 돌리고, 끝난 색인은 건드리지 않는다", async () => {
    const { io, registry } = await ready();
    await updateOnboarding(io, PLUGIN_VAULT_DIR, (s) => ({ ...s, indexing: { total: 2, processed: 0 } }));
    expect(await resetInterruptedIndex(io, PLUGIN_VAULT_DIR)).toBe(true);
    await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW);
    expect(await resetInterruptedIndex(io, PLUGIN_VAULT_DIR)).toBe(false);
    expect((await loadOnboarding(io, PLUGIN_VAULT_DIR)).completedAt).toBe(NOW);
  });

  it("전 노트가 보류면 완료로 찍지 않는다 — 크레딧이 드는 재시도 대신 무료 첫 색인이 남는다", async () => {
    const { io, registry } = await ready();
    const held = [...notes.keys()].map((note) => ({ note, reason: "502" }));
    await expect(
      runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, indexer([], held), NOW),
    ).rejects.toThrow(IndexAllHeldError);
    const state = await loadOnboarding(io, PLUGIN_VAULT_DIR);
    expect([state.indexing, state.completedAt]).toEqual([null, null]);
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items).toEqual([]);
  });

  it("PG 재적재본에도 같은 결과를 다시 세울 수 있다", async () => {
    const { io, registry } = await ready();
    const r = await runInitialIndex(io, PLUGIN_VAULT_DIR, fakeReader(notes), registry, hub, NOW);
    const { store: fresh } = await ready();
    await r.apply(fresh);
    expect(triples(fresh, "흡연.md")).toEqual(triples(r.store, "흡연.md"));
  });
});

describe("보류 재시도", () => {
  async function queued() {
    const ctx = await ready();
    const notes = vaultOf({ "가.md": "가", "나.md": "나", "다.md": "다", "라.md": "라", "끝.md": "끝" });
    const held = ["가.md", "나.md", "다.md", "라.md"].map((note) => ({ note, reason: "502" }));
    const { store } = await runInitialIndex(ctx.io, PLUGIN_VAULT_DIR, fakeReader(notes), ctx.registry, indexer([], held), NOW);
    return { ...ctx, store, items: (await loadHoldQueue(ctx.io, PLUGIN_VAULT_DIR)).items };
  }
  const wallet = (left: number): Extractor => ({
    extractIncremental: async (call) => {
      if (call.changes.length > left) throw new HubClientError(402, ["지갑 소진"]);
      return { add: [], retract: [], proposals: [], held: [{ note: "가.md", reason: "502" }], aliases: [], merges: [] };
    },
    extractReindex: async () => {
      throw new Error("안 쓴다");
    },
  });

  it("지갑보다 많이 쌓였으면 들어가는 만큼 보내고, 큐는 결과가 선 뒤에 걷힌다", async () => {
    const { io, store, registry, items } = await queued();
    const { sent, dispatch } = await sendHeld(io, PLUGIN_VAULT_DIR, store, registry, wallet(2), items);
    expect(sent.map((c) => c.note)).toEqual(["가.md", "나.md"]);
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items).toHaveLength(4); // 여기서 죽어도 유실 0
    expect(await settleHeld(io, PLUGIN_VAULT_DIR, sent, dispatch.held)).toBe(1);
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items.map((c) => c.note)).toEqual(["다.md", "라.md", "가.md"]);
  });

  it("한 건도 안 들어가면 402 를 그대로 던지고 큐는 무변이다", async () => {
    const { io, store, registry, items } = await queued();
    await expect(sendHeld(io, PLUGIN_VAULT_DIR, store, registry, wallet(0), items)).rejects.toMatchObject({ status: 402 });
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items).toEqual(items);
  });
});

describe("이미 첫 색인을 마친 사용자", () => {
  /** 옛 판이 남긴 꼴 — 수집 상태와 완료 표식은 있고, 링크 관계와 표식은 없다. */
  async function legacy(bodies: Record<string, string>) {
    const ctx = await ready();
    const { store } = await runInitialIndex(ctx.io, PLUGIN_VAULT_DIR, fakeReader(vaultOf(bodies)), ctx.registry, indexer([]), NOW);
    store.db.run("DELETE FROM edges");
    store.db.run("DELETE FROM meta WHERE key = 'vault_links'");
    return { ...ctx, store };
  }

  it("빠진 링크를 한 번만 채우고, 사람이 정한 쌍과 사람이 지운 링크는 되살리지 않는다", async () => {
    const { io, store, registry } = await legacy({ "흡연.md": "[[폐암]] [[담배]]" });
    await applyPatch(store, registry, { add: [edge("흡연", "causes", "폐암", "흡연.md", "user")], retract: [] });
    const change = await collectEvent(io, PLUGIN_VAULT_DIR, {
      kind: "write",
      path: "흡연.md",
      content: "[[폐암]] [[담배]] [[금연]]",
      stat: { mtime: 2, size: 20 },
    });
    await applyLocal(io, PLUGIN_VAULT_DIR, store, registry, [change!]); // 증분이 「금연」을 세웠고
    await applyPatch(store, registry, { add: [], retract: change!.wikilinkAdds.map((e) => ({ s: e.s, v: e.v, o: e.o, note: e.src.note })) }); // 사람이 지웠다

    expect(await backfillVaultLinks(io, PLUGIN_VAULT_DIR, store, registry)).toEqual({ added: 1, bare: 0 });
    expect(triples(store, "흡연.md")).toEqual(["흡연 causes 폐암", "흡연 related-to 담배"]);
    const reopened = await openVault(io, PLUGIN_VAULT_DIR);
    expect(await backfillVaultLinks(io, PLUGIN_VAULT_DIR, reopened, registry)).toBeNull();
  });

  it("추출한 관계가 없는 노트는 세기만 하고, 부를 때만 큐에 선다", async () => {
    const { io, store, registry } = await legacy({ "흡연.md": "흡연", "요리.md": "[[김치]]", "빈.md": " \n" });
    await applyPatch(store, registry, { add: [edge("흡연", "causes", "폐암", "흡연.md")], retract: [] });
    expect(await backfillVaultLinks(io, PLUGIN_VAULT_DIR, store, registry)).toEqual({ added: 1, bare: 1 });
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items).toEqual([]);
    expect(await holdBareNotes(io, PLUGIN_VAULT_DIR, store)).toBe(1);
    expect(await holdBareNotes(io, PLUGIN_VAULT_DIR, store)).toBe(0); // 이미 큐에 있다
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items.map((c) => c.note)).toEqual(["요리.md"]);
  });

  it("첫 색인 전이면 아무것도 하지 않는다", async () => {
    const { io, store, registry } = await ready();
    expect(await backfillVaultLinks(io, PLUGIN_VAULT_DIR, store, registry)).toBeNull();
    // 수집 상태는 동의 전에도 쌓인다 — 다시 추출이 그것을 보내면 안 된다.
    await collectEvent(io, PLUGIN_VAULT_DIR, { kind: "write", path: "일기.md", content: "본문", stat: { mtime: 1, size: 1 } });
    expect(await holdBareNotes(io, PLUGIN_VAULT_DIR, store)).toBeNull();
    expect((await loadHoldQueue(io, PLUGIN_VAULT_DIR)).items).toEqual([]);
  });
});
