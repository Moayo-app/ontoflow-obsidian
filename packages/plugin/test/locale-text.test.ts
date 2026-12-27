// 코어의 값을 화면 언어로 (ISSUE-1793) — 저장값은 한국어 한 벌 그대로 두고 그릴 때 고른다.
import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  SEED_REGISTRY,
  SUPERCLASSES,
  StoreError,
  findContradictions,
  findGaps,
  markShared,
  parseRegistry,
  registerSource,
  applyPatch,
  openVault,
  type EdgeWrite,
} from "../src/core.js";
import { HubClientError, hubClient } from "../src/hub-client.js";
import { errorText, findingText, superclassName, verbName, verbOption } from "../src/locale-text.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "../src/obsidian-io.js";
import { PluginError } from "../src/plugin-error.js";
import { PLUGIN_STRINGS } from "../src/strings.js";
import { fakeVault } from "./fakes.js";

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/;

const edge = (s: string, v: string, o: string, note = "n.md"): EdgeWrite => ({
  s, v, o, confidence: 0.9, fallback: false, by: "auto", src: { note, origin: "extract" },
});

describe("영어 카탈로그 — 한글 0", () => {
  it.each(Object.entries(PLUGIN_STRINGS.en))("en.%s", (_key, value) => {
    expect(value).not.toMatch(HANGUL);
  });
});

describe("관계 이름 · 큰 갈래", () => {
  it("기본 관계 전부와 큰 갈래 전부에 영어 이름이 있고, 한국어 이름은 등록부와 같다", () => {
    for (const v of SEED_REGISTRY.verbs) {
      expect(verbName("en", v), v.id).not.toMatch(HANGUL);
      expect(verbName("ko", v)).toBe(v.label);
    }
    for (const s of SUPERCLASSES) {
      expect(superclassName("en", s)).not.toMatch(HANGUL);
      expect(superclassName("ko", s)).toBe(s);
    }
  });

  it("사용자가 고친 이름과 직접 만든 이름은 그대로다 (negative)", () => {
    expect(verbName("en", { id: "causes", label: "leads to" })).toBe("leads to");
    expect(verbName("en", { id: "refers-to", label: "가리킨다" })).toBe("가리킨다");
  });

  it("고르는 칸은 이름과 id 가 같으면 한 번만 적는다", () => {
    expect(verbOption("en", { id: "causes", label: "유발한다" })).toBe("causes");
    expect(verbOption("en", { id: "is-a", label: "종류다" })).toBe("is a kind of (is-a)");
    expect(verbOption("ko", { id: "causes", label: "유발한다" })).toBe("유발한다 (causes)");
  });
});

describe("인사이트 문장", () => {
  it("판정이 찍는 다섯 꼴이 전부 영어 문장이 되고 저장된 요약은 무변이다", async () => {
    const store = await openVault(obsidianFileIo(fakeVault().adapter), PLUGIN_VAULT_DIR);
    await applyPatch(store, SEED_REGISTRY, {
      add: [
        edge("Coffee", "causes", "Insomnia"),
        edge("Insomnia", "causes", "Coffee"),
        edge("Exercise", "supports", "Sleep"),
        edge("Exercise", "refutes", "Sleep"),
        edge("A", "is-a", "B"),
        edge("B", "is-a", "C"),
        edge("C", "is-a", "A"),
        ...Array.from({ length: 6 }, (_, i) => edge("Hub", "related-to", `x${i}`, "one.md")),
        edge("Far", "related-to", "Away", "island.md"),
      ],
      retract: [],
    });
    const findings = [...findContradictions(store, SEED_REGISTRY), ...findGaps(store)];
    const before = JSON.stringify(findings);
    const en = findings.map((f) => findingText("en", SEED_REGISTRY, f));
    expect(en).toContain("“Coffee” ↔ “Insomnia”: “causes” is recorded in both directions");
    expect(en).toContain("“Exercise” → “Sleep”: both “supports” and “refutes” are recorded");
    expect(en).toContain("These relationships lead back to where they start: A → B → C → A");
    expect(en).toContain("“Hub”: 6 connections, but only 1 source note(s)");
    expect(en.some((t) => t.startsWith("“Away·Far”: not connected"))).toBe(true);
    for (const t of en) expect(t).not.toMatch(HANGUL);
    expect(JSON.stringify(findings)).toBe(before);
  });

  it("이름에 치환 글자가 있어도 그대로 싣는다 (negative)", () => {
    const f = { fingerprint: "공백:섬:$& {names}", summary: "x", edges: [] };
    expect(findingText("en", SEED_REGISTRY, f)).toContain("“$& {names}”");
  });

  it("모르는 꼴은 비우지 않고 저장된 문장을 보인다 (negative)", () => {
    expect(findingText("en", SEED_REGISTRY, { fingerprint: "new:x", summary: "stored", edges: [] })).toBe("stored");
  });
});

describe("오류 문장", () => {
  const caught = (run: () => unknown): unknown => {
    try {
      run();
    } catch (e) {
      return e;
    }
    throw new Error("던지지 않았다");
  };

  it("소스 등록의 잘못을 무엇이 틀렸는지로 말한다 — 여럿이면 다 말한다", () => {
    const list = [{ id: "main", kind: "md" as const, root: "/x" }];
    const e = caught(() => registerSource(list, { id: "main", kind: "md", root: " " }));
    expect(errorText("en", e)).toBe("Enter a folder path. This id is already in use: main");
    expect(errorText("ko", e)).toBe("폴더 경로를 적어 주세요. 이미 쓰고 있는 id 입니다: main");
    expect(errorText("en", caught(() => registerSource([], { id: "메모", kind: "md", root: "/x" })))).toMatch(/lowercase letters/);
  });

  it("공유할 수 없는 노트의 사유가 갈린다", async () => {
    const store = await openVault(obsidianFileIo(fakeVault().adapter), PLUGIN_VAULT_DIR);
    const why = async (ref: string) => errorText("en", await markShared(store, "note", ref, "2026-12-19T00:00:00Z").catch((e: unknown) => e));
    expect(await why("jira:/A-1/Login.md")).toBe(PLUGIN_STRINGS.en.errShareTracker);
    expect(await why("Nowhere.md")).toContain("Nowhere.md");
    expect(await why("Nowhere.md")).not.toMatch(/\{\w+\}/);
  });

  it("키 없는 내부 오류 — 영어는 종류만, 한국어는 사유만(내부 머리말 없이)", () => {
    const e = new StoreError(["내부 사유"]);
    expect(errorText("en", e)).toBe("Something unexpected went wrong (StoreError)");
    expect(errorText("ko", e)).toBe("내부 사유");
    expect(errorText("en", new PluginError("내부 사유"))).not.toMatch(HANGUL);
  });

  it("운영체제의 오류는 그대로 보낸다", () => {
    expect(errorText("en", new Error("ENOENT: no such file"))).toBe("ENOENT: no such file");
  });

  const refuse = (status: number, body: unknown) =>
    hubClient("https://example.test", async () => "t", async () => ({ ok: false, status, text: async () => JSON.stringify(body) }))
      .ping()
      .catch((e: unknown) => e);

  it.each([400, 401, 402, 403, 404, 409, 422, 429, 500, 503])("서버 %i — 한국어 사유를 영어 화면에 싣지 않는다", async (status) => {
    const e = await refuse(status, { problems: ["서버 사유"] });
    expect(e).toBeInstanceOf(HubClientError);
    expect(errorText("en", e)).not.toMatch(HANGUL);
    expect(errorText("ko", e)).toBe("서버 사유");
  });

  // 같은 상태가 서버에서 실제로 지는 뜻들(server.ts) — 문장이 그중 하나라도 거짓으로 만들면 안 된다.
  it.each([
    [403, "errServerForbidden", /email verification, sensitive-data consent and workspace settings/],
    [409, "errServerConnection", /Check your connections/],
    [422, "errServerConnection", /Check your connections/],
    [428, "errServerNoDatabase", /choose one in the OntoFlow console/],
    [502, "errServerDown", /try again/],
    [507, "errServerStorageFull", /Free up space or upgrade/],
  ] as const)("서버 %i — 할 일을 맞게 말한다", async (status, key, todo) => {
    const text = errorText("en", await refuse(status, { problems: ["서버 사유"] }));
    expect(text).toBe(PLUGIN_STRINGS.en[key]);
    expect(text).toMatch(todo);
    if (status !== 502) expect(text).not.toMatch(/try again/i); // 기다려서 풀리는 일이 아니다
  });

  it("428 이라도 거주 국가를 확인해야 하는 계정에는 데이터베이스를 고르라고 하지 않는다 (ISSUE-2032)", async () => {
    const text = errorText("en", await refuse(428, { problems: ["서버 사유"], codes: ["personal-country"] }));
    expect(text).toMatch(/Confirm the country you live in/);
    expect(text).not.toMatch(HANGUL);
  });

  it("직접 고치는 파일이 깨지면 한국어 화면은 어디가 틀렸는지 덧붙인다", () => {
    const e = caught(() => parseRegistry("[]"));
    expect(errorText("ko", e)).toMatch(/registry\.yml.*\(.+\)$/);
    expect(errorText("en", e)).toBe(PLUGIN_STRINGS.en.errRegistryBroken);
  });

  it("402 — 크레딧이 다한 것과 결제 문제를 가른다", async () => {
    expect(errorText("en", await refuse(402, { problems: ["x"], hold: true }))).toBe(PLUGIN_STRINGS.en.errServerCredits);
    expect(errorText("en", await refuse(402, { problems: ["x"] }))).toBe(PLUGIN_STRINGS.en.errServerPayment);
  });

  it("사유 없는 거절은 두 언어 모두 상태로 말한다 (negative)", async () => {
    const e = await refuse(500, "not problems");
    expect(errorText("ko", e)).toBe(PLUGIN_STRINGS.ko.errServerDown);
    expect(errorText("en", e)).toBe(PLUGIN_STRINGS.en.errServerDown);
  });

  it("서버에 닿기 전의 오류 — 주소 · 키 · 워크스페이스", async () => {
    const never = async () => {
      throw new Error("불리면 안 된다");
    };
    const fail = async (base: string, token: string | null, call: "ping" | "workspaceLoad") => {
      try {
        return await hubClient(base, async () => token, never)[call]();
      } catch (e) {
        return e;
      }
    };
    expect(errorText("en", await fail("", "t", "ping"))).toBe(PLUGIN_STRINGS.en.errServerAddressMissing);
    expect(errorText("en", await fail("https://example.test", null, "ping"))).toBe(PLUGIN_STRINGS.en.errApiKeyMissing);
    expect(errorText("en", await fail("https://example.test", "t", "workspaceLoad"))).toBe(PLUGIN_STRINGS.en.errWorkspaceMissing);
  });
});

describe("오류 키와 값의 짝", () => {
  it("던지는 자리가 주는 값이 문장의 빈칸을 전부 채운다", async () => {
    const dirs = [new URL("../../core/src/", import.meta.url), new URL("../src/", import.meta.url)];
    let seen = 0;
    for (const dir of dirs) {
      for (const file of (await readdir(dir)).filter((f) => f.endsWith(".ts"))) {
        const src = await readFile(new URL(file, dir), "utf8");
        for (const m of src.matchAll(/\{ code: "(\w+)"(?:, values: \{([^}]*)\})?/g)) {
          const key = `err${m[1]?.charAt(0).toUpperCase()}${m[1]?.slice(1)}` as keyof typeof PLUGIN_STRINGS.en;
          const text = PLUGIN_STRINGS.en[key];
          if (text === undefined) continue; // 다른 축의 코드(허브 응답 등)
          seen += 1;
          const given = (m[2] ?? "").split(",").map((v) => v.split(":")[0]?.trim() ?? "");
          for (const [, token] of text.matchAll(/\{(\w+)\}/g)) expect(given, `${file} ${m[1]}`).toContain(token);
        }
      }
    }
    expect(seen).toBeGreaterThan(25); // 분모가 비면 녹색이 거짓이다
  });
});
