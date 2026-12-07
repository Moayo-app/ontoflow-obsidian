import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopVaultPath, mcpConfigSnippet } from "../src/mcp-config.js";

afterEach(() => vi.unstubAllGlobals());

describe("로컬 MCP 설정 조각 (ISSUE-879)", () => {
  it.each([
    "/Users/me/My Vault",
    "/Users/me/문서/내 노트",
    "C:\\Users\\me\\new vault",
    '/home/me/a "quoted" vault',
  ])("경로가 JSON 을 깨지 않는다: %s (AC3)", (path) => {
    // 전체를 대조한다 — 키·계정 같은 다른 칸이 끼면 여기서 깨진다 (AC6).
    expect(JSON.parse(mcpConfigSnippet(path))).toEqual({
      mcpServers: { ontoflow: { command: "npx", args: ["-y", "@moayo/ontoflow-mcp", "--vault", path] } },
    });
  });

  it("데스크톱은 vault 의 절대 경로를 읽는다 (AC1)", () => {
    vi.stubGlobal("window", { require: () => ({}) });
    const adapter = { base: "/Users/me/vault", getBasePath(): string { return this.base; } };
    expect(desktopVaultPath(adapter)).toBe("/Users/me/vault");
  });

  it("모바일과 경로를 주지 않는 어댑터는 null 이다 (AC4)", () => {
    vi.stubGlobal("window", {});
    expect(desktopVaultPath({ getBasePath: () => "/data/vault" })).toBeNull();
    vi.stubGlobal("window", { require: () => ({}) });
    expect(desktopVaultPath({})).toBeNull();
  });
});
