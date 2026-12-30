// 공유 확인창 (ISSUE-1770) — 공유하기 전에 무엇이 보이는지 말한다. 셈의 대조는 코어 시험(share-effect.test.ts)이 한다.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shareConfirmView } from "../src/screens.js";
import { PLUGIN_STRINGS } from "../src/strings.js";

const KO = PLUGIN_STRINGS.ko;
const effect = (n: number, relations: number, shared = false) => ({
  shared,
  relations,
  keywords: Array.from({ length: n }, (_, i) => `키워드${i}`),
});

describe("공유 확인창 (ISSUE-1770)", () => {
  it("폴더 없는 제목과 새로 보이는 수를 말한다", () => {
    expect(shareConfirmView("인사/2026/캐시 전략.md", effect(2, 3), KO)).toEqual({
      title: "캐시 전략",
      adds: "새로 보이는 키워드 2개 · 연결 3개",
      words: ["키워드0", "키워드1"],
    });
  });

  it("키워드가 많으면 24개까지 보여 주고 나머지는 수로 말한다", () => {
    expect(shareConfirmView("a.md", effect(24, 1), KO).words).toHaveLength(24);
    const many = shareConfirmView("a.md", effect(30, 1), KO).words;
    expect(many).toHaveLength(25);
    expect(many.at(-1)).toBe("외 6개");
  });

  it("더 보이는 것이 없거나 이미 공유한 노트면 그렇게 말한다", () => {
    expect(shareConfirmView("a.md", effect(0, 0), KO).adds).toBe(KO.shareAddsNone);
    expect(shareConfirmView("a.md", effect(0, 0, true), KO)).toMatchObject({ adds: KO.shareAlready, words: [] });
  });

  it("공유 명령은 확인창을 지나고, 표시는 「공유하기」를 누른 뒤에만 선다", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/id: "share-active-note",\s+name: P\.cmdShareNote,\s+callback: \(\) => void this\.confirmShare\(\)/);
    expect(main.match(/setShare\([^)]*, true\)/g)).toHaveLength(2); // 거부 사유를 묻는 길 하나 · 확인창의 단추 하나
    expect(main).toMatch(/if \(effect === null\) void this\.setShare\(target\.note, true\);\s+else new ShareConfirmModal\(/);
  });
});
