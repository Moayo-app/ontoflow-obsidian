// 내 AI 서버로 처리할 때 OntoFlow 서버로 가는 것 (ISSUE-1765) — 트러스트 페이지 · 가이드 · 설정 화면의 약속이 이 시험이 재는 만큼이다.
// 진짜 허브 클라이언트에 요청을 잡는 전송을 꽂아 나간 글자를 통째로 본다.
import { describe, expect, it } from "vitest";
import { SEED_REGISTRY, chooseVault, connectHub, dumpCanonical, grantConsent, openVault, type CanonicalDump, type EngineFetchLike } from "../src/core.js";
import { hubClient, type FetchLike } from "../src/hub-client.js";
import { PLUGIN_VAULT_DIR as DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import { applyLocal, catchUp, extractorFor, projectWorkspace, sendToHub, workspaceOwnership } from "../src/sync.js";
import { TYPING_EXCERPT_CAP } from "../../core/src/collect.js";
import { fakeReader, fakeVault } from "./fakes.js";

const PLAIN = "환불 기한을 열흘로 줄이자는 말이 나왔지만 아직 정하지 않았다.";
const LINKED = `캐시가 느려져서 [[응답 속도]] 를 다시 재기로 했다. ${"뒤에 이어지는 긴 문장이다. ".repeat(20)}끝까지가지않는다`;
const NOTE = "회의/캐시.md";
const OWN = "http://localhost:11434";

async function run(workspace: string | null) {
  const io = obsidianFileIo(fakeVault().adapter);
  const store = await openVault(io, DIR);
  const registry = await loadRegistryFile(io, DIR);
  await updateOnboarding(io, DIR, (s) => grantConsent(chooseVault(connectHub(s)), "2026-12-27T00:00:00Z"));
  const empty: CanonicalDump = dumpCanonical(store, SEED_REGISTRY, 0);

  const own: string[] = [];
  const ownFetch: EngineFetchLike = async (url, init) => {
    expect(url.startsWith(`${OWN}/`)).toBe(true);
    own.push(init.body);
    const content = JSON.stringify({
      edges: [{ s: "캐시", v: "causes", o: "지연", confidence: 0.9, fallback: false, note: NOTE }],
      retracts: [],
      proposals: [],
    });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  const sent: { path: string; body: string }[] = [];
  const serverFetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    sent.push({ path, body: init.body ?? "" });
    const doc = path.endsWith("/load") ? empty : { rev: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(doc) };
  };
  const hub = hubClient("https://hub.test", async () => "k", serverFetch, () => workspace);
  const extractor = extractorFor({ url: OWN, model: "m", apiKey: null }, hub, ownFetch);

  const reader = fakeReader(new Map([[NOTE, { body: `# 캐시\n\n${PLAIN}\n\n${LINKED}\n`, mtime: 1 }]]));
  const { changes } = await catchUp(io, DIR, reader);
  await applyLocal(io, DIR, store, registry, changes);
  const dispatch = await sendToHub(io, DIR, store, registry, extractor, changes);
  if (workspace !== null) await projectWorkspace(hub, store, registry, null, workspaceOwnership([], new Set()));
  return { own, sent, dispatch, dump: dumpCanonical(store, registry, 0) };
}

describe("내 AI 서버로 처리할 때 OntoFlow 서버로 가는 것 (ISSUE-1765)", () => {
  it("개인 · 기기의 데이터베이스 — 본문은 내 AI 서버로만 가고 OntoFlow 서버 요청은 0이다", async () => {
    const { own, sent, dispatch } = await run(null);
    expect(own.join("\n")).toContain(PLAIN);
    expect(dispatch.held).toEqual([]);
    expect(dispatch.patch.added).toBeGreaterThan(0);
    expect(sent).toEqual([]);
  });

  it("워크스페이스 — 끝까지 돌고, 처리 요청은 가지 않고 그래프만 간다", async () => {
    const { own, sent, dispatch } = await run("org-1");
    expect(own.join("\n")).toContain(PLAIN);
    expect(dispatch.held).toEqual([]);
    expect(sent.map((s) => s.path)).toEqual(["/v1/canonical/pg/load", "/v1/canonical/pg/flush"]);
    const flushed = sent.at(-1)?.body ?? "";
    expect(flushed).toContain("지연"); // 뽑은 키워드
    expect(flushed).toContain(NOTE); // 노트의 경로
    expect(flushed).not.toContain(PLAIN);
  });

  it("워크스페이스 — 링크가 걸린 줄은 그래프와 함께 앞 160자까지 간다", async () => {
    const flushed = (await run("org-1")).sent.at(-1)?.body ?? "";
    expect(TYPING_EXCERPT_CAP).toBe(160); // 트러스트 페이지와 가이드가 적은 수
    expect(flushed).toContain("[[응답 속도]] 를 다시 재기로 했다");
    expect(flushed).not.toContain("끝까지가지않는다");
  });
});
