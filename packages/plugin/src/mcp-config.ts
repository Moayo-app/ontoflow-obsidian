// 로컬 MCP 설정 조각 (ISSUE-879) — vault 의 절대 경로를 아는 것은 플러그인이라, 사용자가 손으로 치던
// 경로를 여기서 채운다. 보여 주고 복사만 한다: 클라이언트 설정 파일을 쓰지 않고 네트워크도 부르지 않는다.
// 조각에 키·계정은 없다 — 로컬 MCP 는 둘 다 쓰지 않는다.
import { nodeRequire } from "./node-bridge.js";

/** `mcpServers` 꼴 하나. 경로의 백슬래시·따옴표는 JSON.stringify 가 이스케이프한다. */
export function mcpConfigSnippet(vaultPath: string): string {
  return JSON.stringify(
    { mcpServers: { ontoflow: { command: "npx", args: ["-y", "@moayo/ontoflow-mcp", "--vault", vaultPath] } } },
    null,
    2,
  );
}

/** 이 vault 의 절대 경로. 모바일이면 null 이고, 호출부는 그때 칸을 내지 않는다. */
export function desktopVaultPath(adapter: object): string | null {
  if (nodeRequire() === null) return null;
  const { getBasePath } = adapter as { getBasePath?: unknown };
  if (typeof getBasePath !== "function") return null;
  const path: unknown = getBasePath.call(adapter);
  return typeof path === "string" && path !== "" ? path : null;
}
