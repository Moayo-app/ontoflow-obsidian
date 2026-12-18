// 플러그인이 스스로 세우는 오류 (ISSUE-1793) — 코어 오류와 같은 꼴로 안정 키를 든다.
// 문장은 로그용 한 벌이고, 화면은 키로 카탈로그의 문장을 고른다(locale-text.ts).
import type { ProblemCode, ProblemCodeName } from "./core.js";

export type PluginProblemCode =
  | ProblemCodeName
  | "serverAddressMissing"
  | "apiKeyMissing"
  | "workspaceMissing"
  | "serverRefused"
  | "registryMissing"
  | "desktopOnly"
  | "bearMacOnly";

export class PluginError extends Error {
  constructor(
    message: string,
    readonly codes: readonly ProblemCode<PluginProblemCode>[] = [],
  ) {
    super(message);
    this.name = "PluginError";
  }
}
