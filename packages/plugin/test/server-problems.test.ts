// 서버가 거절한 이유 — 영어 화면 (ISSUE-1797). 서버는 한국어 사유 옆에 안정 키를 싣고, 플러그인은 영어 화면에서
// 그 키의 문장을 쓴다. 키를 모르면 전처럼 상태로만 말한다.
import { describe, expect, it } from "vitest";
import { hubClient, type HubClientError } from "../src/hub-client.js";
import { errorText } from "../src/locale-text.js";

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/;

async function refusal(status: number, doc: unknown): Promise<HubClientError> {
  const client = hubClient("https://example.test", async () => "t", async () => ({ ok: false, status, text: async () => JSON.stringify(doc) }));
  return client.canonicalLoad().then(
    () => {
      throw new Error("거절이 오지 않았다");
    },
    (e: unknown) => e as HubClientError,
  );
}

describe("errorText — 서버 거절 (ISSUE-1797)", () => {
  it("같은 409 라도 할 일이 다르면 문장이 다르고, 값이 채워지며, 한글이 0자다", async () => {
    const docs = [
      { problems: ["만료"], codes: ["source-expired"], values: [{ source: "OneNote" }] },
      { problems: ["대상 밖"], codes: ["source-preset-mismatch"] },
      { problems: ["멈춤"], codes: ["repo-stopped-shared"] },
    ];
    const lines = await Promise.all(docs.map(async (d) => errorText("en", await refusal(409, d))));
    expect(new Set(lines).size).toBe(3);
    expect(lines[0]).toContain("The OneNote connection has expired");
    expect(lines.join("\n")).not.toMatch(HANGUL);
    expect(lines.join("\n")).not.toMatch(/[{}]/);
  });

  it("한국어 화면은 서버의 사유 그대로다", async () => {
    expect(errorText("ko", await refusal(409, { problems: ["만료됐습니다"], codes: ["source-expired"], values: [{ source: "OneNote" }] }))).toBe("만료됐습니다");
  });

  it("negative — 모르는 키 · 빠진 값 · 길이가 어긋난 키 · 키 없음은 상태의 문장이고 한국어가 새지 않는다", async () => {
    const plain = errorText("en", await refusal(409, { problems: ["사유"] }));
    for (const extra of [
      { codes: ["from-the-future"] },
      { codes: ["source-expired"] },
      { codes: ["source-expired", "auth-session"] },
      { codes: [""] },
    ]) {
      expect(errorText("en", await refusal(409, { problems: ["사유"], ...extra })), JSON.stringify(extra)).toBe(plain);
    }
    expect(plain).not.toMatch(HANGUL);
  });

  it("이 기기에서 난 정본 오류도 같은 키로 말한다 — 깨진 행", () => {
    const broken = Object.assign(new Error("x"), { problems: ["행", "nodes id=N1: kind 'x' — 사유"], codes: ["db-rows-broken", { code: "db-row", values: { row: "nodes id=N1: kind 'x'" } }] });
    expect(errorText("en", broken)).toBe("Some rows in your database are damaged. Please fix the rows below and try again. nodes id=N1: kind 'x'");
    expect(errorText("ko", broken)).toBe("행 · nodes id=N1: kind 'x' — 사유");
  });
});
