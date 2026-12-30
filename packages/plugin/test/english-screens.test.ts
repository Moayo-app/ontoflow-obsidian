// 영어 화면의 한글 0 (ISSUE-1793) — 카탈로그만 재면 「카탈로그를 거치지 않은 글」을 놓친다. 그래서 플러그인을
// 실제로 켜고 온보딩 · 검토함 · 설정 · 알림 · 주간 리포트가 그린 글을 전부 모아 잰다.
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import {
  SENSITIVE_CONSENT_TEXT,
  applyPatch,
  chooseVault,
  connectHub,
  enqueueMerges,
  enqueueTypings,
  grantConsent,
  loadReviewQueue,
  observeVerbs,
  openVault,
  recordIndexProgress,
  saveReviewQueue,
  startInitialIndex,
  type EdgeWrite,
} from "../src/core.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { loadRegistryFile } from "../src/registry-io.js";
import { updateOnboarding } from "../src/screens.js";
import { fakeVault } from "./fakes.js";

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/;

interface SettingTab {
  containerEl: unknown;
  display: () => void;
  update?: () => void;
  getSettingDefinitions: () => { heading?: string; items: { name: string; desc?: string; searchable?: boolean }[] }[];
}

// ---- 기록하는 옵시디언 — 화면에 닿는 글을 전부 `seen` 에 남긴다 ----
const stub = (() => {
  const seen: string[] = [];
  const buttons: { text: string; click: () => unknown }[] = [];
  const inputs: { placeholder: string; change: (v: string) => unknown }[] = [];
  const element = (): Record<string, unknown> => ({
    empty: () => {},
    setCssStyles: () => {},
    setAttribute: (_name: string, v: string) => void seen.push(v),
    createEl: (_tag: string, o?: { text?: string }) => {
      if (o?.text !== undefined) seen.push(o.text);
      return element();
    },
  });
  // 어떤 손잡이든 받아 글은 남기고 자신을 돌려준다.
  const control = (): Record<string, unknown> => {
    const button = { text: "", click: (): unknown => undefined };
    const input = { placeholder: "", change: (_v: string): unknown => undefined };
    const self: Record<string, unknown> = { inputEl: element() };
    const on = (name: string, run: (...args: never[]) => void) => {
      self[name] = (...args: never[]) => {
        run(...args);
        return self;
      };
    };
    on("setButtonText", (t: string) => {
      seen.push(t);
      button.text = t;
      buttons.push(button);
    });
    on("onClick", (f: () => unknown) => void (button.click = f));
    on("setPlaceholder", (t: string) => {
      seen.push(t);
      input.placeholder = t;
      inputs.push(input);
    });
    let options = false; // 고르는 칸의 값은 저장값이라 보이지 않는다 — 보이는 것은 이름이다
    on("setValue", (v: unknown) => void (!options && typeof v === "string" && seen.push(v)));
    on("addOption", (_value: string, t: string) => {
      options = true;
      seen.push(t);
    });
    on("onChange", (f: (v: string) => unknown) => void (input.change = f));
    on("setDisabled", () => {});
    on("setCta", () => {});
    return self;
  };
  class Setting {
    settingEl = element();
    infoEl = element();
    descEl = element();
    controlEl = element();
    setName(t: string) { seen.push(t); return this; }
    setDesc(t: string) { seen.push(t); return this; }
    setHeading() { return this; }
    add(build: (c: unknown) => unknown) { build(control()); return this; }
    addText = this.add;
    addTextArea = this.add;
    addButton = this.add;
    addDropdown = this.add;
    addToggle = this.add;
  }
  class Plugin {
    commands: { id: string; name: string; callback?: () => unknown }[] = [];
    settingTab: SettingTab | null = null;
    data: unknown = null;
    constructor(readonly app: unknown, readonly manifest: unknown) {}
    async loadData() { return this.data; }
    async saveData(d: unknown) { this.data = d; }
    addCommand(c: { id: string; name: string; callback?: () => unknown }) { seen.push(c.name); this.commands.push(c); return c; }
    addSettingTab(t: SettingTab) { this.settingTab = t; }
    addStatusBarItem() { return { setText: (t: string) => void seen.push(t) }; }
    registerEvent() {}
    registerInterval(id: number) { return id; }
  }
  class Modal {
    contentEl = element();
    constructor(readonly app: unknown) {}
    open() { (this as unknown as { onOpen: () => void }).onOpen(); }
    close() {}
  }
  class PluginSettingTab {
    containerEl = element();
    constructor(readonly app: unknown, readonly plugin: unknown) {}
  }
  class Notice { constructor(t: string) { seen.push(t); } }
  class TFile {}
  const version = { declarative: false }; // 1.13 이상인가 — 설정 화면을 옵시디언이 그린다
  return { version, seen, buttons, inputs, Setting, Plugin, Modal, PluginSettingTab, Notice, TFile };
})();

const obsidian = {
  ...stub,
  getLanguage: () => "en",
  requireApiVersion: () => stub.version.declarative,
  normalizePath: (p: string) => p,
  requestUrl: async () => ({ status: 402, text: JSON.stringify({ problems: ["크레딧이 없다"], hold: true }) }),
};

/**
 * 조립 뿌리(main.ts)를 묶어서 싣는다 — npm 의 obsidian 은 타입뿐이라 시험 실행기가 import 를 풀지 못한다.
 * 내장 wasm 은 빌드 때 심는 값이라 빼고, sql.js 는 node 가 제 파일을 찾게 둔다.
 */
async function loadPlugin(): Promise<new (app: unknown, manifest: unknown) => InstanceType<typeof stub.Plugin>> {
  const require = createRequire(import.meta.url);
  const dir = await mkdtemp(join(tmpdir(), "ontoflow-screens-"));
  const out = await build({
    entryPoints: [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["obsidian"],
    plugins: [
      { name: "sql-js-on-disk", setup: (b) => b.onResolve({ filter: /^sql\.js$/ }, () => ({ path: require.resolve("sql.js"), external: true })) },
      {
        name: "no-embedded-wasm",
        setup: (b) => b.onLoad({ filter: /sql-wasm\.ts$/ }, () => ({ contents: "export const configureEmbeddedSqlJs = () => {};" })),
      },
    ],
  });
  // 설치 연기 시험과 같은 길 — 파일로 쓰고 require 한다. obsidian 자리에는 위 스텁이 선다.
  (globalThis as Record<string, unknown>).__ontoflowObsidianStub = obsidian;
  await writeFile(join(dir, "main.cjs"), (out.outputFiles[0]?.text ?? "").replaceAll('require("obsidian")', "globalThis.__ontoflowObsidianStub"));
  const loaded = require(join(dir, "main.cjs")) as { default: Awaited<ReturnType<typeof loadPlugin>> };
  await rm(dir, { recursive: true, force: true });
  return loaded.default;
}

const edge = (s: string, v: string, o: string, note = "n.md"): EdgeWrite => ({
  s, v, o, confidence: 0.9, fallback: false, by: "auto", src: { note, origin: "extract" },
});

/** 화면이 조용해질 때까지 — 새 글이 멎은 채 60ms 가 지나야 끝난다(부하가 걸려도 앞서 나가지 않는다). */
async function settle(): Promise<void> {
  let quiet = 0;
  for (let count = stub.seen.length; quiet < 6; ) {
    await new Promise((r) => setTimeout(r, 10));
    quiet = stub.seen.length === count ? quiet + 1 : 0;
    count = stub.seen.length;
  }
}
const vault = fakeVault();
const io = obsidianFileIo(vault.adapter);
let plugin: InstanceType<typeof stub.Plugin>;

async function run(id: string): Promise<string[]> {
  const from = stub.seen.length;
  const command = plugin.commands.find((c) => c.id === id);
  expect(command, id).toBeDefined();
  await command?.callback?.();
  await settle();
  return stub.seen.slice(from);
}

/** 법무 동의의 한국어 원문 병기만 뺀다 — 구속력 있는 원문이라 영어 화면에도 선다. */
const korean = (texts: readonly string[]) => texts.filter((t) => HANGUL.test(t.split(SENSITIVE_CONSENT_TEXT).join("")));

describe("영어 화면 — 한글 0", () => {
  beforeAll(async () => {
    const store = await openVault(io, PLUGIN_VAULT_DIR);
    const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);
    await applyPatch(store, registry, {
      add: [
        edge("Coffee", "causes", "Insomnia"),
        edge("Insomnia", "causes", "Coffee"),
        edge("Exercise", "supports", "Sleep", "a.md"),
        edge("Exercise", "refutes", "Sleep", "b.md"),
        ...Array.from({ length: 6 }, (_, i) => edge("Hub", "related-to", `x${i}`, "one.md")),
        edge("Far", "related-to", "Away", "island.md"),
      ],
      retract: [],
    });
    const at = "2026-12-01T00:00:00Z";
    await updateOnboarding(io, PLUGIN_VAULT_DIR, (s) => recordIndexProgress(startInitialIndex(grantConsent(chooseVault(connectHub(s)), at), 1), 1, at));
    let queue = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    queue = enqueueMerges(queue, [{ kind: "merge", name: "Cofee", node: "Coffee", confidence: 0.9 }]);
    queue = enqueueTypings(queue, [{ kind: "typing", s: "Coffee", o: "Sleep", note: "n.md", suggestedVerb: "precedes", verbRaw: "goes before" }]);
    queue = observeVerbs(
      queue,
      Array.from({ length: 5 }, (_, i) => ({ verbRaw: "points at", superclassHint: "인과" as const, note: `v${i}.md` })),
    );
    await saveReviewQueue(io, PLUGIN_VAULT_DIR, queue);

    const OntoFlowPlugin = await loadPlugin();
    const layout: (() => void)[] = [];
    const app = {
      vault: {
        adapter: vault.adapter,
        getMarkdownFiles: () => [],
        getAbstractFileByPath: () => null,
        cachedRead: async () => "",
        on: () => ({}),
      },
      workspace: { onLayoutReady: (f: () => void) => layout.push(f), getActiveFile: () => ({ path: "Missing.md" }), openLinkText: () => {} },
    };
    plugin = new OntoFlowPlugin(app, { id: "ontoflow", dir: "x" });
    plugin.data = { hubBaseUrl: "https://example.test", hubToken: "t", workspaceId: "org-x", sources: [{ id: "bear", kind: "bear", root: "(기본 자리)" }] };
    await (plugin as unknown as { onload: () => Promise<void> }).onload();
    for (const f of layout) f();
    await settle();
    expect((plugin as unknown as { store: unknown }).store).not.toBeNull();
  });

  it("주간 리포트 — 파일 이름과 본문이 영어다", async () => {
    const notices = await run("weekly-report");
    expect(notices.join("\n")).toContain("ontoflow-notes/OntoFlow weekly report.md");
    const body = (await io.readText(`${PLUGIN_VAULT_DIR}/ontoflow-notes/OntoFlow weekly report.md`)) ?? "";
    expect(body).toContain("# OntoFlow weekly report");
    expect(body).toContain("## Conflicting relationships — awaiting review 2");
    expect(body).toContain("“Hub”: 6 connections");
    expect(body).not.toMatch(HANGUL);
  });

  it("검토함 — 다섯 무리의 카드가 다 서고 영어다, 큐의 저장값은 한국어 그대로다", async () => {
    const texts = await run("open-review");
    expect(texts).toContain("“Coffee” ↔ “Insomnia”: “causes” is recorded in both directions");
    expect(texts).toContain("“points at”");
    expect(texts).toContain("“Cofee” → Coffee");
    expect(texts).toContain("is a kind of (is-a)");
    expect(texts).toEqual(expect.arrayContaining(["Kind", "Part", "Cause", "Order", "Association"]));
    expect(texts.some((t) => t.includes("suggested “comes before”"))).toBe(true);
    expect(korean(texts)).toEqual([]);
    const stored = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
    expect(stored.inferences.every((i) => HANGUL.test(i.summary))).toBe(true);
    expect((await loadRegistryFile(io, PLUGIN_VAULT_DIR)).verbs.find((v) => v.id === "causes")).toMatchObject({ label: "유발한다", superclass: "인과" });
  });

  it("온보딩 — 하이라이트 셋이 영어다, 남는 한글은 동의 원문뿐이다", async () => {
    const texts = await run("open-onboarding");
    expect(texts).toEqual(expect.arrayContaining(["Conflicting relationships", "Concept lacking support", "Unexpected connection"]));
    expect(texts.some((t) => /comes up in \d+ different notes/.test(t))).toBe(true);
    expect(texts.join("\n")).toContain(SENSITIVE_CONSENT_TEXT); // 예외가 실재한다 — 사라지면 이 시험의 예외도 지운다
    expect(korean(texts)).toEqual([]);
  });

  it("설정 — 화면과, 잘못 넣었을 때의 알림이 영어다 (negative)", async () => {
    const from = stub.seen.length;
    plugin.settingTab?.display();
    const type = async (placeholder: string, v: string) => {
      const input = stub.inputs.filter((i) => i.placeholder === placeholder).pop();
      expect(input, placeholder).toBeDefined();
      await input?.change(v);
    };
    const click = async (text: string, nth = -1) => {
      await stub.buttons.filter((b) => b.text === text).at(nth)?.click();
      await settle();
    };
    await type("id (e.g. logseq-main)", "Bad Id");
    await click("Register");
    await click("Move", -2); // 그래프 홈 — 빈 경로
    await type("e.g. 90-system/digests", "../out");
    await click("Move");
    await click("My workspaces");
    const texts = stub.seen.slice(from);
    expect(texts.some((t) => t.startsWith("Registering the source failed: An id can only contain"))).toBe(true);
    expect(texts).toContain("Moving home failed: Enter a folder to move to.");
    expect(texts.some((t) => t.startsWith("Could not move the organized notes folder: Enter a folder path"))).toBe(true);
    expect(texts).toContain("Could not list workspaces: Your credits are used up. Buy a pack or upgrade in the OntoFlow console.");
    expect(texts).toContain("Bear default location");
    expect(korean(texts)).toEqual([]);
  });

  it("설정 검색 — 옵시디언 1.13 이상에 넘기는 목록에 화면의 설정이 다 있고, 이름 없는 줄은 검색에서 빠진다", () => {
    const tab = plugin.settingTab;
    if (tab === null) throw new Error("설정 탭이 없다");
    const rows = tab.getSettingDefinitions().flatMap((g) => g.items);
    expect(rows.map((r) => r.name)).toEqual(expect.arrayContaining(["Server address", "API key", "Workspace", "Register a source", "Organized notes folder"]));
    expect(rows.filter((r) => r.name === "" && r.searchable !== false)).toEqual([]);

    // 옛 옵시디언이 그리는 화면에도 같은 이름이 다 선다.
    const from = stub.seen.length;
    tab.display();
    const drawn = stub.seen.slice(from);
    expect(rows.map((r) => r.name).filter((n) => n !== "" && !drawn.includes(n))).toEqual([]);
  });

  it("소스를 해제하면 다시 그린다 — 1.13 이상은 update, 그 아래는 손으로", async () => {
    const tab = plugin.settingTab;
    if (tab === null) throw new Error("설정 탭이 없다");
    const settings = (plugin as unknown as { settings: { sources: unknown[] } }).settings;
    const remove = async (): Promise<string[]> => {
      settings.sources = [{ id: "journal", kind: "md", root: "/notes" }];
      tab.display();
      const from = stub.seen.length;
      await stub.buttons.filter((b) => b.text === "Remove").at(-1)?.click();
      await settle();
      expect(settings.sources).toEqual([]);
      return stub.seen.slice(from);
    };
    expect(await remove()).toContain("Register a source"); // 손으로 다시 그렸다

    let updates = 0;
    tab.update = () => void (updates += 1);
    stub.version.declarative = true;
    try {
      expect(await remove()).not.toContain("Register a source");
      expect(updates).toBe(1);
    } finally {
      stub.version.declarative = false;
      delete tab.update;
    }
  });

  it("커맨드 전부를 실행해도 알림이 영어다 (negative)", async () => {
    const texts: string[] = [];
    for (const c of plugin.commands) texts.push(...(await run(c.id)));
    expect(texts.some((t) => t.startsWith("Sharing failed: This note is not in your graph yet"))).toBe(true);
    expect(texts.some((t) => t.startsWith("Sync failed: The note could not be found"))).toBe(true);
    expect(korean(texts)).toEqual([]);
    expect(korean(stub.seen)).toEqual([]); // 켜는 동안의 알림까지
  });
});

describe("카탈로그를 비켜 가는 길 0", () => {
  it("화면 코드는 오류의 문장을 직접 싣지 않는다 — errorText 만 지난다", async () => {
    const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).not.toMatch(/\.message\b/);
    expect(main).not.toMatch(/\.problems\b/);
    expect(main).not.toMatch(/\.summary\b/);
  });

  it("플러그인의 한국어 오류는 전부 꼴이 있는 오류다 — 맨 Error 는 영어 화면에 그대로 샌다", async () => {
    const dir = new URL("../src/", import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".ts"))) {
      const src = await readFile(new URL(file, dir), "utf8");
      for (const m of src.matchAll(/new Error\(([^\n]*)/g)) expect(m[1], file).not.toMatch(HANGUL);
    }
  });
});
