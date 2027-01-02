// 이름 변경을 저장할 때 함께 알린다 (ISSUE-1683) — 409 회복과 재시작은 이름 변경을 「삭제 + 새 노트」로 보므로 파일에 적어 둔다.
import { describe, expect, it } from "vitest";
import { dumpCanonical, grantConsent, chooseVault, connectHub, loadRewindJournal, SEED_REGISTRY, type CanonicalDump, type NoteMove, type VaultReader } from "../src/core.js";
import { openWorkingStore } from "../../core/src/store.js";
import { HubClientError, type HubClient } from "../src/hub-client.js";
import { PERSONAL_MOVES, pendingMoves, queueMoves, settleMoves } from "../src/note-moves.js";
import { PLUGIN_VAULT_DIR as DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import { applyLocal, collectEvents, flushPgCanonicalWithRewind, loadPgCanonical, projectWorkspace, touchedPaths } from "../src/sync.js";
import { fakeVault } from "./fakes.js";

const stat = { mtime: 1, size: 1 };
const paths = (moves: readonly NoteMove[]) => moves.map((m) => [m.from, m.to]);

async function session() {
  const io = obsidianFileIo(fakeVault().adapter);
  await updateOnboarding(io, DIR, (s) => grantConsent(chooseVault(connectHub(s)), "2027-01-02T00:00:00Z"));
  let pg: CanonicalDump = dumpCanonical(await openWorkingStore(io), SEED_REGISTRY, 0);
  const sent: NoteMove[][] = [];
  const failures: Error[] = [];
  const flush = async (d: CanonicalDump, moved: readonly NoteMove[] = []) => {
    sent.push([...moved]);
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    if (d.rev !== pg.rev) throw new HubClientError(409, ["rev"]);
    pg = { ...structuredClone(d), rev: d.rev + 1 };
    return { rev: pg.rev };
  };
  const load = async () => structuredClone(pg);
  const hub = { canonicalLoad: load, canonicalFlush: flush, workspaceLoad: load, workspaceFlush: flush } as unknown as HubClient;
  const handle = await loadPgCanonical(io, DIR, hub);
  const registry = await loadRegistryFile(io, DIR);
  /** A.md 를 만들고 B.md 로 이름을 바꾼 뒤의 자리 — 저장은 아직이다. */
  const changes = await collectEvents(
    io,
    DIR,
    [
      { kind: "write", path: "A.md", content: "본문", stat },
      { kind: "rename", from: "A.md", to: "B.md", content: "본문", stat },
    ],
    { rewind: true },
  );
  const reader: VaultReader = { list: async () => [{ path: "B.md", ...stat }], read: async () => "본문" };
  const apply = (places: string[]) => applyLocal(io, DIR, handle.store, registry, changes, [], places);
  const save = () =>
    flushPgCanonicalWithRewind(
      io, DIR, hub, reader, handle.store, handle.rev,
      async (store, batch) => void (await applyLocal(io, DIR, store, registry, batch.changes, batch.vacated, [PERSONAL_MOVES])),
      touchedPaths(changes, []),
    );
  return { io, hub, handle, registry, apply, save, sent, failures };
}

describe("이름 변경을 알린다 (ISSUE-1683)", () => {
  it("저장에 싣고, 저장이 서면 지운다", async () => {
    const s = await session();
    await s.apply([PERSONAL_MOVES]);
    expect((await s.save()).error).toBeNull();
    expect(s.sent.map(paths)).toEqual([[["A.md", "B.md"]]]);
    expect(await pendingMoves(s.io, DIR, PERSONAL_MOVES)).toEqual([]);
  });

  it("⭐ 409 로 다시 처리해도 같은 것을 다시 보낸다 — 되감은 묶음에는 이름 변경이 없다", async () => {
    const s = await session();
    await s.apply([PERSONAL_MOVES]);
    s.failures.push(new HubClientError(409, ["rev"]));
    const r = await s.save();
    expect([r.error, r.reloads]).toEqual([null, 1]);
    expect(paths(s.sent[1]!)).toEqual([["A.md", "B.md"]]);
    expect(s.sent[1]).toEqual(s.sent[0]); // id 까지 같다 — 받는 쪽이 두 번 적용하지 않는다
    expect((await loadRewindJournal(s.io, DIR)).entries).toEqual({});
  });

  it("저장하지 못하면 남아서 다음 저장이 싣는다", async () => {
    const s = await session();
    await s.apply([PERSONAL_MOVES]);
    s.failures.push(new Error("offline"));
    expect((await s.save()).error).toBeInstanceOf(Error);
    expect(paths(await pendingMoves(s.io, DIR, PERSONAL_MOVES))).toEqual([["A.md", "B.md"]]);
    expect((await s.save()).error).toBeNull();
    expect(s.sent[1]).toEqual(s.sent[0]);
  });

  it("워크스페이스는 따로 센다 — 개인 저장이 서도 워크스페이스의 몫은 남는다", async () => {
    const s = await session();
    await s.apply([PERSONAL_MOVES, "org-1"]);
    await s.save();
    const moved = await pendingMoves(s.io, DIR, "org-1");
    expect(paths(moved)).toEqual([["A.md", "B.md"]]);
    s.failures.push(new HubClientError(409, ["rev"]));
    await projectWorkspace(s.hub, s.handle.store, s.registry, null, () => true, moved);
    expect(s.sent.slice(1).map(paths)).toEqual([[["A.md", "B.md"]], [["A.md", "B.md"]]]);
  });

  it("⛔ 알릴 자리가 없으면 아무것도 적지 않고, 지운 노트는 싣지 않는다", async () => {
    const s = await session();
    await s.apply([]);
    await queueMoves(s.io, DIR, [PERSONAL_MOVES], [{ from: "C.md", to: null }]);
    expect(await pendingMoves(s.io, DIR, PERSONAL_MOVES)).toEqual([]);
    await s.save();
    expect(s.sent).toEqual([[]]);
  });

  it("⛔ 저장하는 사이 적힌 이름 변경은 지우지 않는다", async () => {
    const io = obsidianFileIo(fakeVault().adapter);
    await queueMoves(io, DIR, ["p"], [{ from: "1", to: "2" }]);
    const sent = await pendingMoves(io, DIR, "p");
    await Promise.all([settleMoves(io, DIR, "p", sent), queueMoves(io, DIR, ["p"], [{ from: "2", to: "3" }])]);
    expect(paths(await pendingMoves(io, DIR, "p"))).toEqual([["2", "3"]]);
  });
});
