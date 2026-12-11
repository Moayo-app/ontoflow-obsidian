// 묶음으로 나눈 첫 색인 (ISSUE-1514) — 끊기면 남은 노트부터 잇고, 끝난 결과가 끊기지 않은 주행과 같다.
import { describe, expect, it } from "vitest";
import {
  chooseVault,
  connectHub,
  grantConsent,
  loadHoldQueue,
  loadOnboarding,
  openVault,
  projectionDataFor,
  type EdgeWrite,
  type GraphStore,
  type HeldNote,
} from "../src/core.js";
import type { Extractor, ReindexCall } from "../src/hub-client.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import {
  IndexAllHeldError,
  IndexRunElsewhere,
  IndexRunStopped,
  collectEvent,
  inspectInterruptedIndex,
  loadIndexRun,
  runInitialIndex,
} from "../src/sync.js";
import { fakeReader, fakeVault } from "./fakes.js";

const NOW = "2026-12-11T00:00:00Z";
const DEVICE = "기기-가";
const name = (i: number): string => `n${String(i).padStart(3, "0")}.md`;
const topic = (note: string): string => note.replace(".md", "");

async function ready(count: number) {
  const vault = fakeVault();
  const io = obsidianFileIo(vault.adapter);
  const store = await openVault(io, PLUGIN_VAULT_DIR);
  const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);
  await updateOnboarding(io, PLUGIN_VAULT_DIR, (s) => grantConsent(chooseVault(connectHub(s)), NOW));
  const notes = new Map<string, { body: string; mtime: number }>();
  for (let i = 1; i <= count; i++) notes.set(name(i), { body: `${topic(name(i))} 는 결과를 부른다.`, mtime: 1 });
  let live: GraphStore | null = store;
  return { vault, io, registry, notes, reader: fakeReader(notes), current: () => live, setLive: (s: GraphStore) => (live = s) };
}

interface HubState {
  calls: ReindexCall[];
  prompt: string;
  /** n번째 호출에서 던진다(1부터). */
  dieAt: number | null;
  held: (note: string) => HeldNote | null;
}

/** 노트마다 관계 하나(본문이 「고침」을 담으면 다른 관계)를 내는 추출기. */
function hubOf(state: Partial<HubState> = {}): { hub: Extractor; state: HubState } {
  const s: HubState = { calls: [], prompt: "p3", dieAt: null, held: () => null, ...state };
  const hub: Extractor = {
    extractIncremental: async () => {
      throw new Error("첫 색인은 증분을 부르지 않는다");
    },
    extractReindex: async (call) => {
      s.calls.push(call);
      if (s.dieAt !== null && s.calls.length === s.dieAt) throw new Error("연결이 끊겼다");
      const held = call.notes.flatMap((n) => s.held(n.note) ?? []);
      const heldSet = new Set(held.map((h) => h.note));
      const edges: EdgeWrite[] = call.notes
        .filter((n) => !heldSet.has(n.note))
        .map((n) => ({
          s: topic(n.note),
          v: (n.body ?? "").includes("고침") ? "supports" : "causes",
          o: "결과",
          confidence: 0.9,
          fallback: false,
          by: "auto",
          src: { note: n.note, origin: "extract" },
        }));
      return { edges, proposals: [], held, versions: { registry: 1, prompt: s.prompt }, aliases: [], merges: [] };
    },
  };
  return { hub, state: s };
}

const sentNotes = (calls: ReindexCall[]): string[] => calls.flatMap((c) => c.notes.map((n) => n.note));
const graphOf = (store: GraphStore): string => {
  const col = (sql: string): string[] => (store.db.exec(sql)[0]?.values ?? []).map((r) => r.map(String).join(" "));
  return JSON.stringify({
    nodes: col("SELECT name FROM nodes ORDER BY name"),
    edges: col("SELECT a.name, e.v, b.name, e.by, e.origin, COALESCE(e.src_note, '') FROM edges e JOIN nodes a ON a.id = e.s JOIN nodes b ON b.id = e.o ORDER BY 1, 2, 3, 6"),
    aliases: col("SELECT n.name, l.alias FROM aliases l JOIN nodes n ON n.id = l.node_id ORDER BY 1, 2"),
  });
};
const runFiles = (vault: ReturnType<typeof fakeVault>): string[] => [...vault.files.keys()].filter((p) => p.includes("index-run/"));

describe("묶음으로 나눈 첫 색인", () => {
  it("묶음 크기대로 나눠 보내고, 주행의 분모는 첫 묶음에만 싣는다 (AC3 의 재료)", async () => {
    const t = await ready(7);
    const { hub, state } = hubOf();
    const seen: string[] = [];
    const result = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hub, NOW, t.current, {
      device: DEVICE,
      batchNotes: 3,
      onProgress: (done, total) => seen.push(`${String(done)}/${String(total)}`),
    });
    expect(state.calls.map((c) => c.notes.length)).toEqual([3, 3, 1]);
    expect(state.calls[0]?.runNotes).toHaveLength(7);
    expect(state.calls[1]?.runNotes).toBeUndefined();
    expect(state.calls[2]?.runNotes).toBeUndefined();
    expect(seen).toEqual(["0/7", "3/7", "6/7", "7/7", "7/7"]);
    expect(result.total).toBe(7);
    expect((await loadOnboarding(t.io, PLUGIN_VAULT_DIR)).completedAt).toBe(NOW);
  });

  it("AC1 — 끊긴 뒤 다시 열면 남은 노트부터 이어지고, 실린 노트의 합이 남은 수다", async () => {
    const t = await ready(10);
    const first = hubOf({ dieAt: 3 }); // 묶음 둘(8장 중 … 4장씩 → 8장)이 끝난 뒤 셋째에서 죽는다
    await expect(
      runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, first.hub, NOW, t.current, { device: DEVICE, batchNotes: 4 }),
    ).rejects.toThrow("연결이 끊겼다");
    expect((await loadIndexRun(t.io, PLUGIN_VAULT_DIR))?.batches).toBe(2);
    // 「색인 시작」은 다시 열리고, 열린 정본은 아직 비어 있다.
    expect((await loadOnboarding(t.io, PLUGIN_VAULT_DIR)).indexing).toBeNull();
    expect(JSON.parse(graphOf(t.current() as GraphStore)).edges).toEqual([]);
    expect(await inspectInterruptedIndex(t.io, PLUGIN_VAULT_DIR, t.registry.version, DEVICE)).toEqual({ state: "resumable", done: 8, total: 10 });

    const second = hubOf();
    const result = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, second.hub, NOW, t.current, { device: DEVICE, batchNotes: 4 });
    expect(sentNotes(second.state.calls)).toEqual([name(9), name(10)]);
    expect(second.state.calls[0]?.runNotes).toBeUndefined(); // 분모는 다시 싣지 않는다
    expect(JSON.parse(graphOf(result.store)).edges).toHaveLength(10);
  });

  it("AC2 — 두 번 끊겼다 이은 정본이 끊기지 않은 주행의 정본과 같다", async () => {
    const whole = await ready(9);
    const a = await runInitialIndex(whole.io, PLUGIN_VAULT_DIR, whole.reader, whole.registry, hubOf().hub, NOW, whole.current, { device: DEVICE, batchNotes: 2 });

    const t = await ready(9);
    const opts = { device: DEVICE, batchNotes: 2 };
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 2 }).hub, NOW, t.current, opts)).rejects.toThrow();
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 3 }).hub, NOW, t.current, opts)).rejects.toThrow();
    const b = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf().hub, NOW, t.current, opts);
    expect(graphOf(b.store)).toBe(graphOf(a.store));
  });

  it("AC5 — 도는 동안 열린 정본은 그대로다. AC11 — 끝나면 곁의 파일과 진행 기록이 남지 않는다", async () => {
    const t = await ready(6);
    const { hub, state } = hubOf();
    const before = graphOf(t.current() as GraphStore);
    const during: string[] = [];
    const wrapped: Extractor = {
      ...hub,
      extractReindex: async (call) => {
        during.push(graphOf((await openVault(t.io, PLUGIN_VAULT_DIR)) as GraphStore)); // 디스크의 정본
        during.push(graphOf(t.current() as GraphStore)); // 열린 정본
        return hub.extractReindex(call);
      },
    };
    await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, wrapped, NOW, t.current, { device: DEVICE, batchNotes: 2 });
    expect(state.calls).toHaveLength(3);
    expect(new Set(during)).toEqual(new Set([before]));
    expect(runFiles(t.vault)).toEqual([]);
    expect(await loadIndexRun(t.io, PLUGIN_VAULT_DIR)).toBeNull();
  });

  it("멈추기 — 묶음 사이에서 멈추고 끝난 묶음은 남는다. 다시 부르면 이어진다", async () => {
    const t = await ready(6);
    const { hub, state } = hubOf();
    let stop = false;
    const opts = { device: DEVICE, batchNotes: 2, stop: () => stop, onProgress: (done: number) => (stop = done >= 2) };
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hub, NOW, t.current, opts)).rejects.toBeInstanceOf(IndexRunStopped);
    expect(state.calls).toHaveLength(1);
    expect((await loadIndexRun(t.io, PLUGIN_VAULT_DIR))?.batches).toBe(1);
    const again = hubOf();
    await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, again.hub, NOW, t.current, { device: DEVICE, batchNotes: 2 });
    expect(sentNotes(again.state.calls)).toEqual([name(3), name(4), name(5), name(6)]);
  });

  it("⛔ AC6 — 판이 바뀌면 진행 기록을 지우고 처음부터 한다 (등록부 판 · 지시문 판)", async () => {
    const t = await ready(4);
    const opts = { device: DEVICE, batchNotes: 2 };
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 2 }).hub, NOW, t.current, opts)).rejects.toThrow();
    // 등록부 판 — 열 때 본다.
    expect(await inspectInterruptedIndex(t.io, PLUGIN_VAULT_DIR, t.registry.version + 1, DEVICE)).toMatchObject({ state: "reset" });
    expect(await loadIndexRun(t.io, PLUGIN_VAULT_DIR)).toBeNull();
    expect(runFiles(t.vault)).toEqual([]);

    // 지시문 판 — 이어서 보낸 첫 묶음의 응답이 알려 준다.
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 2 }).hub, NOW, t.current, opts)).rejects.toThrow();
    const next = hubOf({ prompt: "p4" });
    const result = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, next.hub, NOW, t.current, opts);
    // 첫 호출(남은 2장)이 판이 다른 것을 알렸고, 그 뒤 4장 전부를 새 주행으로 다시 보냈다.
    expect(next.state.calls.map((c) => c.notes.length)).toEqual([2, 2, 2]);
    expect(next.state.calls[1]?.runNotes).toHaveLength(4);
    expect(JSON.parse(graphOf(result.store)).edges).toHaveLength(4);
  });

  it("⛔ AC7 — 끊긴 사이에 고친 노트는 다시 추출되고, 지운 노트는 추출되지 않는다", async () => {
    const t = await ready(6);
    const opts = { device: DEVICE, batchNotes: 2 };
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 3 }).hub, NOW, t.current, opts)).rejects.toThrow();
    // 이미 처리된 1번을 고치고, 남은 6번을 지운다 — 수집이 본 것으로.
    await collectEvent(t.io, PLUGIN_VAULT_DIR, { kind: "write", path: name(1), content: "n001 는 결과를 돕는다. 고침", stat: { mtime: 2, size: 20 } });
    await collectEvent(t.io, PLUGIN_VAULT_DIR, { kind: "delete", path: name(6) });
    const next = hubOf();
    const result = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, next.hub, NOW, t.current, opts);
    expect(sentNotes(next.state.calls).sort()).toEqual([name(1), name(5)]);
    const data = projectionDataFor(result.store, name(1));
    expect(data.edges.map((e) => e.v)).toEqual(["supports"]); // 옛 결과가 아니라 고친 본문의 결과
    expect(JSON.parse(graphOf(result.store)).edges).toHaveLength(5);
  });

  it("⛔ AC9 — 다른 기기가 남긴 주행은 잇지 않는다", async () => {
    const t = await ready(4);
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hubOf({ dieAt: 2 }).hub, NOW, t.current, { device: DEVICE, batchNotes: 2 })).rejects.toThrow();
    expect(await inspectInterruptedIndex(t.io, PLUGIN_VAULT_DIR, t.registry.version, "기기-나")).toEqual({ state: "elsewhere", done: 2, total: 4 });
    const other = hubOf();
    await expect(
      runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, other.hub, NOW, t.current, { device: "기기-나", batchNotes: 2 }),
    ).rejects.toBeInstanceOf(IndexRunElsewhere);
    expect(other.state.calls).toHaveLength(0);
    expect((await loadIndexRun(t.io, PLUGIN_VAULT_DIR))?.device).toBe(DEVICE); // 기록은 그대로다
  });

  it("⛔ AC10 — 묶음 안에서 보류된 노트만 재시도 큐에 서고 나머지는 반영된다", async () => {
    const t = await ready(4);
    const { hub } = hubOf({ held: (note) => (note === name(2) ? { note, reason: "502" } : null) });
    const result = await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hub, NOW, t.current, { device: DEVICE, batchNotes: 2 });
    expect(result.held.map((h) => h.note)).toEqual([name(2)]);
    expect((await loadHoldQueue(t.io, PLUGIN_VAULT_DIR)).items.map((c) => c.note)).toEqual([name(2)]);
    expect(JSON.parse(graphOf(result.store)).edges).toHaveLength(3);
  });

  it("⛔ 전 노트가 보류면 완료로 찍지 않고 기록도 남기지 않는다", async () => {
    const t = await ready(3);
    const { hub } = hubOf({ held: (note) => ({ note, reason: "502" }) });
    await expect(runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hub, NOW, t.current, { device: DEVICE, batchNotes: 2 })).rejects.toBeInstanceOf(IndexAllHeldError);
    expect((await loadOnboarding(t.io, PLUGIN_VAULT_DIR)).completedAt).toBeNull();
    expect(await loadIndexRun(t.io, PLUGIN_VAULT_DIR)).toBeNull();
  });

  it("⛔ AC8 — 나눠 보내기를 받지 않으면(옛 허브) 호출 하나로 보내고 분모 칸도 없다", async () => {
    const t = await ready(7);
    const { hub, state } = hubOf();
    await runInitialIndex(t.io, PLUGIN_VAULT_DIR, t.reader, t.registry, hub, NOW, t.current, null);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.notes).toHaveLength(7);
    expect(state.calls[0]?.runNotes).toBeUndefined();
    expect(runFiles(t.vault)).toEqual([]);
  });

  it("기록 없이 표식만 남은 옛 꼴의 중단은 시작 전으로 돌린다", async () => {
    const t = await ready(2);
    await updateOnboarding(t.io, PLUGIN_VAULT_DIR, (s) => ({ ...s, indexing: { total: 2, processed: 0 } }));
    expect(await inspectInterruptedIndex(t.io, PLUGIN_VAULT_DIR, t.registry.version, DEVICE)).toMatchObject({ state: "reset" });
    expect((await loadOnboarding(t.io, PLUGIN_VAULT_DIR)).indexing).toBeNull();
    expect(await inspectInterruptedIndex(t.io, PLUGIN_VAULT_DIR, t.registry.version, DEVICE)).toMatchObject({ state: "none" });
  });
});

// ---- 증분 전송의 묶음 ----
import { applyLocal, sendToHubInBatches } from "../src/sync.js";
import { clampBatchNotes, parseSettings } from "../src/settings.js";
import { hubClient } from "../src/hub-client.js";
import { wholeNoteChange } from "../src/core.js";

describe("증분 전송을 묶음으로 나눈다", () => {
  const incremental = (state: { calls: number[]; dieAt?: number; held?: string }): Extractor => ({
    extractReindex: async () => {
      throw new Error("증분은 재색인을 부르지 않는다");
    },
    extractIncremental: async (call) => {
      state.calls.push(call.changes.length);
      if (state.dieAt === state.calls.length) throw new Error("연결이 끊겼다");
      const held = call.changes.filter((c) => c.note === state.held).map((c) => ({ note: c.note, reason: "502" }));
      return {
        add: call.changes
          .filter((c) => c.note !== state.held)
          .map((c) => ({ s: topic(c.note), v: "causes", o: "결과", confidence: 0.9, fallback: false, by: "auto" as const, src: { note: c.note, origin: "extract" as const } })),
        retract: [],
        proposals: [],
        held,
        aliases: [],
        merges: [],
      };
    },
  });
  const changesOf = (count: number) => Array.from({ length: count }, (_, i) => wholeNoteChange(name(i + 1), `${topic(name(i + 1))} 는 결과를 부른다.`));

  it("AC4 — 묶음 하나가 끝난 뒤 멈추면 그 몫은 정본에 남고 나머지는 돌아온다", async () => {
    const t = await ready(0);
    const store = t.current() as GraphStore;
    const changes = changesOf(60);
    await applyLocal(t.io, PLUGIN_VAULT_DIR, store, t.registry, changes, []);
    const state = { calls: [] as number[] };
    let stop = false;
    const seen: string[] = [];
    const got = await sendToHubInBatches(t.io, PLUGIN_VAULT_DIR, store, t.registry, incremental(state), changes, {
      batchNotes: 20,
      stop: () => stop,
      afterBatch: async (_batch, _dispatch, done, total) => {
        seen.push(`${String(done)}/${String(total)}`);
        stop = true; // 첫 묶음이 끝난 뒤 「동기화 멈추기」
      },
    });
    expect(state.calls).toEqual([20]);
    expect(seen).toEqual(["20/60"]);
    expect(got).toMatchObject({ stopped: true, error: null });
    expect(got.sent).toHaveLength(20);
    expect(got.rest.map((c) => c.note)).toEqual(changes.slice(20).map((c) => c.note));
    expect(JSON.parse(graphOf(store)).edges).toHaveLength(20);
  });

  it("한 묶음이 실패하면 그 묶음부터가 남고, 앞의 묶음은 반영돼 있다", async () => {
    const t = await ready(0);
    const store = t.current() as GraphStore;
    const changes = changesOf(5);
    const state = { calls: [] as number[], dieAt: 2 };
    const got = await sendToHubInBatches(t.io, PLUGIN_VAULT_DIR, store, t.registry, incremental(state), changes, { batchNotes: 2 });
    expect(got.stopped).toBe(false);
    expect((got.error as Error).message).toBe("연결이 끊겼다");
    expect(got.sent).toHaveLength(2);
    expect(got.rest).toHaveLength(3);
    expect(JSON.parse(graphOf(store)).edges).toHaveLength(2);
  });

  it("끝까지 가면 묶음들의 합을 돌려준다 — 보류분도 합쳐진다 (AC10)", async () => {
    const t = await ready(0);
    const store = t.current() as GraphStore;
    const state = { calls: [] as number[], held: name(4) };
    const got = await sendToHubInBatches(t.io, PLUGIN_VAULT_DIR, store, t.registry, incremental(state), changesOf(5), { batchNotes: 2 });
    expect(state.calls).toEqual([2, 2, 1]);
    expect(got.rest).toEqual([]);
    expect(got.dispatch.patch.added).toBe(4);
    expect(got.dispatch.held.map((h) => h.note)).toEqual([name(4)]);
  });
});

describe("설정과 허브 판", () => {
  it("묶음 크기는 1~500 의 정수로 맞춘다. 자동 이어하기는 켜진 채 태어난다", () => {
    expect(parseSettings({})).toMatchObject({ batchNotes: 50, autoResumeIndex: true });
    expect(parseSettings({ batchNotes: 20, autoResumeIndex: false })).toMatchObject({ batchNotes: 20, autoResumeIndex: false });
    expect([clampBatchNotes("12"), clampBatchNotes(0), clampBatchNotes("가"), clampBatchNotes(9999), clampBatchNotes(7.9)]).toEqual([12, 50, 50, 500, 7]);
  });

  it("⛔ AC8 — 표지가 없는 옛 허브는 나눠 보내기를 받지 않는 판으로 읽는다", async () => {
    const reply = (doc: unknown) =>
      hubClient("https://hub.example", async () => "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(doc) }));
    expect((await reply({ kinds: [] }).ingestSources("sqlite")).indexRuns).toBe(false);
    expect((await reply({ kinds: [], indexRuns: true }).ingestSources("sqlite")).indexRuns).toBe(true);
  });

  it("첫 묶음의 요청에 주행의 분모가 실려 나간다", async () => {
    const bodies: string[] = [];
    const client = hubClient("https://hub.example", async () => "t", async (_url, init) => {
      bodies.push(init.body ?? "");
      return { ok: true, status: 200, text: async () => JSON.stringify({ edges: [], proposals: [], held: [], versions: { registry: 1, prompt: "p3" }, aliases: [], merges: [] }) };
    });
    await client.extractReindex({ registry: { version: 1, verbs: [] } as never, notes: [{ note: "a.md", body: "가" }], runNotes: ["a.md", "b.md"] });
    expect(JSON.parse(bodies[0] as string).runNotes).toEqual(["a.md", "b.md"]);
  });
});
