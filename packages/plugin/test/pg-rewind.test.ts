// PG 정본 409 되감기 (ISSUE-939 — #936 D3b·D3c). 허브가 먼저 쓰면(자동 당김·콘솔 평결) 플러그인
// 반영이 rev 가드 409 를 맞는다 — 전에는 알림뿐이었고 rev 가 고정돼 세션 내내 409, 재시작 때 PG 가
// 작업본을 덮어 그 세션 추출분이 영구 유실이었다. 워크스페이스 투영은 409 뒤 전량 치환으로 허브의
// 조직 소스 엣지를 지웠다. 가짜 허브는 rev 가드를 실물처럼 건다(불일치 = HubClientError 409).
import { describe, expect, it } from "vitest";
import { decideCreditSpend, emptyUsage, type UsageRecord } from "../../core/src/billing.js";
import { PLANS } from "../../core/src/plans.js";
import {
  applyPatch,
  chooseVault,
  connectHub,
  dumpCanonical,
  grantConsent,
  loadHoldQueue,
  loadRewindJournal,
  markShared,
  restoreCanonical,
  type CanonicalDump,
  type CollectedChange,
  type EdgeWrite,
  type FileIo,
  type GraphStore,
  type HeldNote,
  type VaultReader,
} from "../src/core.js";
import { HubClientError, type HubClient } from "../src/hub-client.js";
import { PLUGIN_VAULT_DIR as DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import {
  CONFLICT_RETRIES,
  applyLocal,
  collectEvents,
  flushPgCanonicalWithRewind,
  loadPgCanonical,
  mergeProjectionDump,
  projectWorkspace,
  reholdFromDispatch,
  rewindAndCatchUp,
  sendToHub,
  touchedPaths,
  withoutHeld,
  workspaceOwnership,
  type RewoundBatch,
} from "../src/sync.js";
import { fakeVault } from "./fakes.js";

const edge = (s: string, o: string, note: string): EdgeWrite => ({
  s,
  v: "causes",
  o,
  confidence: 0.9,
  fallback: false,
  by: "auto",
  src: { note, origin: "extract" },
});

const unused = (name: string) => async (): Promise<never> => {
  throw new Error(`이 테스트는 ${name} 을 부르지 않는다`);
};

/** 빈 정본(rev 0)에서 시작하는 가짜 사용자 PG — 개인 정본과 워크스페이스 멤버 스키마 둘. */
async function fakeHub(opts: { extract?: Record<string, EdgeWrite[]>; held?: HeldNote[] } = {}) {
  const io = obsidianFileIo(fakeVault().adapter);
  const born = async (): Promise<CanonicalDump> => {
    const { openWorkingStore } = await import("../../core/src/store.js");
    const { SEED_REGISTRY } = await import("../src/core.js");
    return dumpCanonical(await openWorkingStore(io), SEED_REGISTRY, 0);
  };
  const pg = { personal: await born(), member: await born() };
  const calls = { extract: [] as string[][], workspaceLoad: 0 };
  const guard = (cur: CanonicalDump, d: CanonicalDump) => {
    if (d.rev !== cur.rev) throw new HubClientError(409, ["rev 가드 불일치 — 다른 반영이 먼저 섰다"]);
  };
  // 허브 쪽 쓰기 — 자동 당김·콘솔 평결과 같은 꼴: 적재 → 패치 → rev +1.
  const hubWrites = async (which: "personal" | "member", add: EdgeWrite[]) => {
    const work = await restoreCanonical(io, pg[which]);
    await applyPatch(work.store, work.registry, { add, retract: [] });
    pg[which] = dumpCanonical(work.store, work.registry, pg[which].rev + 1);
  };
  const hub = {
    ...Object.fromEntries(
      ["synthesize", "synthesizeTo", "canonicalPeekInbox", "canonicalAckInbox", "ingestSources", "ingestPull", "listWorkspaces", "ping", "projectTo", "extractReindex"].map((n) => [n, unused(n)]),
    ),
    canonicalLoad: async () => structuredClone(pg.personal),
    canonicalFlush: async (d: CanonicalDump) => {
      guard(pg.personal, d);
      pg.personal = { ...structuredClone(d), rev: d.rev + 1 };
      return { rev: pg.personal.rev };
    },
    workspaceLoad: async () => {
      calls.workspaceLoad += 1;
      return structuredClone(pg.member);
    },
    workspaceFlush: async (d: CanonicalDump) => {
      guard(pg.member, d);
      pg.member = { ...structuredClone(d), rev: d.rev + 1 };
      return { rev: pg.member.rev };
    },
    extractIncremental: async (call: { changes: { note: string }[] }) => {
      calls.extract.push(call.changes.map((c) => c.note));
      const notes = new Set(call.changes.map((c) => c.note));
      return {
        add: call.changes.flatMap((c) => opts.extract?.[c.note] ?? []),
        retract: [],
        proposals: [],
        held: (opts.held ?? []).filter((h) => notes.has(h.note)),
        aliases: [],
        merges: [],
      };
    },
  } as unknown as HubClient;
  return { hub, pg, calls, hubWrites, io };
}

/** 가짜 PG 덤프의 의미 뷰 — 이름 기반 엣지 목록(ulid 는 난수라 이름으로 본다). */
function edgesOf(dump: CanonicalDump): string[] {
  const names = new Map(dump.nodes.map((n) => [n.id, n.name]));
  return dump.edges.map((e) => `${names.get(e.s)} -${e.v}-> ${names.get(e.o)} @${e.src_note}`).sort();
}

/** vault 한 벌 — 이벤트로 쓰고, 따라잡기 리더가 같은 파일을 본다. */
function vaultFiles() {
  const notes = new Map<string, { content: string; mtime: number }>();
  const reader: VaultReader = {
    list: async () => [...notes.entries()].map(([path, n]) => ({ path, mtime: n.mtime, size: n.content.length })),
    read: async (path) => notes.get(path)?.content ?? "",
  };
  const write = (path: string, content: string, mtime: number) => {
    notes.set(path, { content, mtime });
    return { kind: "write" as const, path, content, stat: { mtime, size: content.length } };
  };
  return { reader, write };
}

async function grantAll(io: FileIo): Promise<void> {
  await updateOnboarding(io, DIR, (s) => grantConsent(chooseVault(connectHub(s)), "2026-11-01T00:00:00Z"));
}

// main.processChanges 의 처리 몫 — 로컬 효과 → (보류 큐에 이미 있는 디프는 빼고) 추출 → 보류 재큐.
async function processBatch(
  io: FileIo,
  store: GraphStore,
  hub: HubClient,
  changes: readonly CollectedChange[],
  alreadyHeld: ReadonlySet<string> = new Set(),
  vacated: readonly string[] = [],
): Promise<void> {
  const registry = await loadRegistryFile(io, DIR);
  await applyLocal(io, DIR, store, registry, changes, vacated);
  const send = withoutHeld(changes, alreadyHeld);
  const dispatch = await sendToHub(io, DIR, store, registry, hub, send);
  await reholdFromDispatch(io, DIR, send, dispatch.held);
}

const reprocessWith = (io: FileIo, hub: HubClient) => (store: GraphStore, batch: RewoundBatch) =>
  processBatch(io, store, hub, batch.changes, batch.alreadyHeld, batch.vacated);

describe("PG 정본 409 되감기 (ISSUE-939 — D3b)", () => {
  async function conflictedSession(opts: Parameters<typeof fakeHub>[0] = {}) {
    const h = await fakeHub({ extract: { "A.md": [edge("카페인", "불면", "A.md")] }, ...opts });
    const vault = obsidianFileIo(fakeVault().adapter);
    await grantAll(vault);
    const files = vaultFiles();
    const handle = await loadPgCanonical(vault, DIR, h.hub);
    const changes = await collectEvents(vault, DIR, [files.write("A.md", "카페인이 불면을 부른다.", 1)], { rewind: true });
    await processBatch(vault, handle.store, h.hub, changes);
    // 그 사이 허브가 먼저 쓴다 — 자동 당김이 엣지 E 를 PG 에 세우고 rev 를 올렸다.
    await h.hubWrites("personal", [edge("회의", "결정", "notion:/회의록.md")]);
    return { ...h, vault, files, handle, changes };
  }

  it("AC1·AC2 — 409 → 재적재 → A 를 다시 처리해 반영이 서고, A 의 엣지와 허브가 먼저 쓴 E 가 둘 다 PG 에 있다", async () => {
    const s = await conflictedSession();
    const r = await flushPgCanonicalWithRewind(
      s.vault, DIR, s.hub, s.files.reader, s.handle.store, s.handle.rev, reprocessWith(s.vault, s.hub), touchedPaths(s.changes, []),
    );
    expect(r.error).toBeNull();
    expect(r.reloads).toBe(1);
    expect(edgesOf(s.pg.personal)).toEqual([
      "카페인 -causes-> 불면 @A.md", // AC1 — 되감아 다시 반영
      "회의 -causes-> 결정 @notion:/회의록.md", // AC2 — 허브 쓰기 보존
    ]);
    expect((await loadRewindJournal(s.vault, DIR)).entries).toEqual({}); // 반영이 섰다 — 장부가 걷혔다
  });

  it.each(["409 회복", "재시작"])("ISSUE-1409 — 공유한 노트를 지우고 같은 경로에 새로 만든 묶음이 반영되지 못해도, %s 뒤 새 노트는 공유되지 않는다 (negative)", async (path) => {
    const s = await conflictedSession();
    const first = await flushPgCanonicalWithRewind(
      s.vault, DIR, s.hub, s.files.reader, s.handle.store, s.handle.rev, reprocessWith(s.vault, s.hub), touchedPaths(s.changes, []),
    );
    await markShared(first.store, "note", "A.md", "2026-12-07T00:00:00Z");
    const shared = await flushPgCanonicalWithRewind(s.vault, DIR, s.hub, s.files.reader, first.store, first.rev, reprocessWith(s.vault, s.hub));
    expect(s.pg.personal.shares).toHaveLength(1);

    const changes = await collectEvents(
      s.vault, DIR, [{ kind: "delete", path: "A.md" }, s.files.write("A.md", "비공개 새 노트.", 2)], { rewind: true },
    );
    await processBatch(s.vault, shared.store, s.hub, changes);
    await s.hubWrites("personal", [edge("회의", "후속", "notion:/회의록.md")]);
    let { store, rev } = shared;
    let settle = touchedPaths(changes, []);
    if (path === "재시작") {
      ({ store, rev } = await loadPgCanonical(s.vault, DIR, s.hub));
      await rewindAndCatchUp(s.vault, DIR, s.files.reader); // 되감은 직후에 또 꺼져도 떠난 경로는 남는다
      const batch = await rewindAndCatchUp(s.vault, DIR, s.files.reader);
      await processBatch(s.vault, store, s.hub, batch.changes, batch.alreadyHeld, batch.vacated);
      settle = [...touchedPaths(batch.changes, batch.observed), ...batch.vacated];
    }
    const r = await flushPgCanonicalWithRewind(s.vault, DIR, s.hub, s.files.reader, store, rev, reprocessWith(s.vault, s.hub), settle);
    expect(r.error).toBeNull();
    expect(s.pg.personal.shares).toEqual([]);
    expect((await loadRewindJournal(s.vault, DIR)).vacated ?? []).toEqual([]); // 남으면 다음 공유까지 거둔다
  });

  it("AC4 — 409 를 한 번 맞은 세션의 다음 반영은 409 가 아니다 (negative)", async () => {
    const s = await conflictedSession({ extract: { "A.md": [edge("카페인", "불면", "A.md")], "B.md": [edge("운동", "숙면", "B.md")] } });
    const first = await flushPgCanonicalWithRewind(
      s.vault, DIR, s.hub, s.files.reader, s.handle.store, s.handle.rev, reprocessWith(s.vault, s.hub), touchedPaths(s.changes, []),
    );
    const changes = await collectEvents(s.vault, DIR, [s.files.write("B.md", "운동이 숙면을 돕는다.", 2)], { rewind: true });
    await processBatch(s.vault, first.store, s.hub, changes);
    const next = await flushPgCanonicalWithRewind(
      s.vault, DIR, s.hub, s.files.reader, first.store, first.rev, reprocessWith(s.vault, s.hub), touchedPaths(changes, []),
    );
    expect(next.error).toBeNull();
    expect(next.reloads).toBe(0); // rev 가 재적재본으로 갈아 끼워졌다 — 고정 rev 의 세션 내내 409 가 없다
    expect(edgesOf(s.pg.personal)).toContain("운동 -causes-> 숙면 @B.md");
  });

  it("AC5 — 같은 달 되감기 재처리는 같은 노트만 다시 보내고, 추가 소비가 0 이다 (negative)", async () => {
    const s = await conflictedSession();
    await flushPgCanonicalWithRewind(
      s.vault, DIR, s.hub, s.files.reader, s.handle.store, s.handle.rev, reprocessWith(s.vault, s.hub), touchedPaths(s.changes, []),
    );
    expect(s.calls.extract).toEqual([["A.md"], ["A.md"]]); // 새 노트 0 — 그 세션에 손댄 경로뿐
    // 허브 과금 판정(같은 달 같은 노트 무소비 — #193 유지권)에 두 호출을 차례로 태운다.
    const plan = PLANS.find((p) => p.id === "standard")!;
    let usage: UsageRecord = emptyUsage("acct", "2026-11-30T00:00:00Z");
    const spent: number[] = [];
    for (const notes of s.calls.extract) {
      const d = decideCreditSpend(plan, plan.monthlyCredits, usage, [], { kind: "incremental", notes: notes.map((id) => ({ id, chars: 4000 })) }, "2026-11-30T01:00:00Z");
      if (!d.allowed) throw new Error("허용돼야 한다");
      spent.push(d.creditsSpent);
      usage = d.usage;
    }
    expect(spent[0]).toBeGreaterThan(0);
    expect(spent[1]).toBe(0);
  });

  it("AC6 — 영구 보류(#852) 노트는 되감기에서 재전송되지 않고, 보류 큐에 한 번만 남는다 (negative)", async () => {
    const h = await fakeHub({
      extract: { "A.md": [edge("카페인", "불면", "A.md")] },
      held: [{ note: "P.md", reason: "문단 하나가 예산을 넘는다", permanent: true }],
    });
    const vault = obsidianFileIo(fakeVault().adapter);
    await grantAll(vault);
    const files = vaultFiles();
    const handle = await loadPgCanonical(vault, DIR, h.hub);
    const changes = await collectEvents(
      vault,
      DIR,
      [files.write("A.md", "카페인이 불면을 부른다.", 1), files.write("P.md", "아주 긴 문단 — [[원고]]", 1)],
      { rewind: true },
    );
    await processBatch(vault, handle.store, h.hub, changes);
    expect((await loadHoldQueue(vault, DIR)).items.map((c) => c.note)).toEqual(["P.md"]);
    await h.hubWrites("personal", [edge("회의", "결정", "notion:/회의록.md")]);

    const r = await flushPgCanonicalWithRewind(
      vault, DIR, h.hub, files.reader, handle.store, handle.rev, reprocessWith(vault, h.hub), touchedPaths(changes, []),
    );
    expect(r.error).toBeNull();
    expect(h.calls.extract).toEqual([["A.md", "P.md"], ["A.md"]]); // 되감기의 재전송에 P 가 없다
    expect((await loadHoldQueue(vault, DIR)).items.map((c) => c.note)).toEqual(["P.md"]); // 추출은 보류 큐가 쥔다
    // 로컬 효과(위키링크 폴백)는 다시 섰다 — 재적재가 지운 것을 되세운다
    expect(edgesOf(h.pg.personal)).toContain("P -related-to-> 원고 @P.md");
  });

  it("무한 409 고리 0 — 허브가 계속 앞서면 상한에서 멈추고 장부를 남긴다; 재시작 되감기가 다시 줍는다", async () => {
    const s = await conflictedSession();
    // 쉬지 않는 허브 — 매 반영이 409 다(회복마다 다시 앞선다).
    const r = await flushPgCanonicalWithRewind(
      s.vault,
      DIR,
      { ...s.hub, canonicalFlush: async () => { throw new HubClientError(409, ["rev 가드 불일치"]); } } as HubClient,
      s.files.reader,
      s.handle.store,
      s.handle.rev,
      reprocessWith(s.vault, s.hub),
      touchedPaths(s.changes, []),
    );
    expect(r.reloads).toBe(CONFLICT_RETRIES);
    expect(r.error).toBeInstanceOf(HubClientError);
    expect(Object.keys((await loadRewindJournal(s.vault, DIR)).entries)).toEqual(["A.md"]); // 장부가 남는다

    // 재시작 — PG 가 작업본을 덮은 뒤 남은 장부를 되감아 따라잡기가 A 를 다시 줍는다.
    const fresh = await loadPgCanonical(s.vault, DIR, s.hub);
    const batch = await rewindAndCatchUp(s.vault, DIR, s.files.reader);
    expect(batch.changes.map((c) => [c.kind, c.note])).toEqual([["created", "A.md"]]);
    await processBatch(s.vault, fresh.store, s.hub, batch.changes, batch.alreadyHeld);
    expect(projectionNotes(fresh.store)).toContain("A.md");
  });
});

function projectionNotes(store: GraphStore): string[] {
  const rows = store.db.exec("SELECT DISTINCT src_note FROM edges")[0]?.values ?? [];
  return rows.map((r) => String(r[0]));
}

describe("워크스페이스 투영 — 전량 치환 금지 (ISSUE-939 — D3c)", () => {
  it("AC3 — 허브 당김이 멤버 스키마에 쓴 조직 소스 엣지가 409 뒤 재투영에도, 그다음 투영에도 남는다", async () => {
    const h = await fakeHub();
    const local = await restoreCanonical(h.io, h.pg.personal);
    const owns = workspaceOwnership([], new Set());
    await applyPatch(local.store, local.registry, { add: [edge("카페인", "불면", "A.md")], retract: [] });
    let base = await projectWorkspace(h.hub, local.store, local.registry, null, owns);

    // 허브 당김 — 관리자가 연결한 조직 소스를 멤버 스키마에 쓴다(rev +1). 플러그인의 base 는 묵었다.
    await h.hubWrites("member", [edge("회의", "결정", "notion:/org/회의록.md")]);
    await applyPatch(local.store, local.registry, { add: [edge("운동", "숙면", "B.md")], retract: [] });
    base = await projectWorkspace(h.hub, local.store, local.registry, base, owns); // 409 → 재적재 → 합쳐 다시
    expect(edgesOf(h.pg.member)).toEqual([
      "운동 -causes-> 숙면 @B.md",
      "카페인 -causes-> 불면 @A.md",
      "회의 -causes-> 결정 @notion:/org/회의록.md",
    ]);
    expect(h.calls.workspaceLoad).toBe(2); // 첫 적재 + 409 재적재

    // 평시 투영(409 없음) — 기억한 base 위에 합친다: 전량 치환이었다면 여기서 E 가 지워진다.
    const { retractNote } = await import("../src/core.js");
    await retractNote(local.store, "A.md"); // 내가 지운 노트는 멤버 스키마에서도 지워진다
    base = await projectWorkspace(h.hub, local.store, local.registry, base, owns);
    expect(edgesOf(h.pg.member)).toEqual([
      "운동 -causes-> 숙면 @B.md",
      "회의 -causes-> 결정 @notion:/org/회의록.md",
    ]);
    expect(h.calls.workspaceLoad).toBe(2); // 평시엔 다시 적재하지 않는다
    expect(base.rev).toBe(h.pg.member.rev);
  });

  it("합치기 — 허브 몫 엣지·공유 표시가 남고 노드는 이름으로 이어진다; 지운 vault 노트·내가 가진 소스 노트의 옛 판은 따라오지 않는다 (negative)", async () => {
    const h = await fakeHub();
    const ORG = "notion:/org/회의록.md";
    // 멤버 스키마(base) — 지난 투영(a.md·gone.md·notion:/p1.md 의 옛 판) + 허브 당김의 조직 소스 엣지.
    const base = await restoreCanonical(h.io, h.pg.member);
    await applyPatch(base.store, base.registry, {
      add: [edge("카페인", "불면", "a.md"), edge("소음", "불면", "gone.md"), edge("옛 표현", "관계", "notion:/p1.md"), edge("회의", "불면", ORG)],
      retract: [],
    });
    // 문서류 유래 노트의 공유 표시는 이제 거부된다(ISSUE-1188) — 여기 것은 그 전에 선 옛 행이라 표에 직접 심는다.
    // 합치기는 행을 고르지 않고 나른다(거르는 자리는 sharedProjection 이다).
    base.store.db.run("INSERT INTO shares(kind, ref, shared_at) VALUES ('note', ?, ?)", [ORG, "2026-11-30T00:00:00Z"]);
    // 내 그래프(ours) — gone.md 는 지웠고 notion:/p1.md 는 새 판이다. 「불면」은 base 와 다른 id 로 선다.
    const ours = await restoreCanonical(h.io, h.pg.personal);
    await applyPatch(ours.store, ours.registry, { add: [edge("카페인", "불면", "a.md"), edge("새 표현", "관계", "notion:/p1.md")], retract: [] });

    const merged = mergeProjectionDump(
      dumpCanonical(base.store, base.registry, 7),
      dumpCanonical(ours.store, ours.registry, 0),
      workspaceOwnership([], new Set()),
    );
    expect(merged.rev).toBe(7); // 가드는 base 의 rev 다
    expect(edgesOf(merged)).toEqual([
      "새 표현 -causes-> 관계 @notion:/p1.md",
      "카페인 -causes-> 불면 @a.md",
      `회의 -causes-> 불면 @${ORG}`,
    ]);
    expect(merged.nodes.filter((n) => n.name === "불면")).toHaveLength(1);
    expect(merged.shares).toEqual([{ kind: "note", ref: ORG, shared_at: "2026-11-30T00:00:00Z" }]);
    // 작업본 복원 — 이름 UNIQUE·논리 엣지 유일·행 검증(ISSUE-569)이 PG 반영과 같은 잣대로 선다
    await expect(restoreCanonical(h.io, merged)).resolves.toBeDefined();
  });

  it("소유 판정 — vault 노트·내 파일 소스·이번 창에 내가 지운 소스 노트는 내 몫, 그 밖의 소스 노트는 허브 몫", () => {
    const owns = workspaceOwnership(["my-folder"], new Set(["notion:/지운.md"]));
    expect(owns("일기/오늘.md")).toBe(true);
    expect(owns("my-folder:/a.md")).toBe(true);
    expect(owns("notion:/지운.md")).toBe(true);
    expect(owns("notion:/org/회의록.md")).toBe(false);
    expect(owns("capture:/c1.md")).toBe(false);
  });
});
