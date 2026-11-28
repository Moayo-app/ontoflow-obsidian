// 네이티브 폴더 선택의 경계 (ISSUE-673) — 대화상자 자체는 Electron 몫이라 단위 밖이고, 여기서
// 재는 것은 **언제 비노출인가**와 **대화상자의 답을 어떻게 읽는가** 둘이다.
import { afterEach, describe, expect, it } from "vitest";
import { electronFolderPicker } from "../src/folder-picker.js";

interface Win {
  require?: (m: string) => unknown;
}

/** `window.require` 를 세워 데스크톱 꼴을 흉내 낸다 — 모듈이 보는 유일한 사실이다. */
function withRequire(req: ((m: string) => unknown) | undefined): void {
  (globalThis as unknown as { window?: Win }).window = req === undefined ? {} : { require: req };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: Win }).window;
});

describe("비노출의 조건 (AC — 심이 없으면 버튼이 없다)", () => {
  it("window 가 없는 런타임은 null 이다 — 모바일과 같은 조건", () => {
    expect(electronFolderPicker()).toBeNull();
  });

  it("window 는 있으나 require 가 없으면 null 이다", () => {
    withRequire(undefined);
    expect(electronFolderPicker()).toBeNull();
  });

  it("electron 이 없거나 dialog 가 없으면 null 이다 — 던지지 않는다", () => {
    withRequire(() => {
      throw new Error("Cannot find module 'electron'");
    });
    expect(electronFolderPicker()).toBeNull();
    withRequire(() => ({})); // electron 은 있는데 dialog 가 없는 판
    expect(electronFolderPicker()).toBeNull();
  });
});

describe("대화상자의 답 읽기", () => {
  const dialogWith = (res: { canceled?: boolean; filePaths?: string[] }, where: "remote" | "top") => {
    const dialog = { showOpenDialog: async () => res };
    withRequire((m) => (m === "electron" ? (where === "remote" ? { remote: { dialog } } : { dialog }) : {}));
  };

  it("고른 폴더들을 그대로 돌려준다 — remote 아래든 위든", async () => {
    dialogWith({ filePaths: ["/a/notes", "/b/logs"] }, "remote");
    expect(await electronFolderPicker()?.pick()).toEqual(["/a/notes", "/b/logs"]);
    dialogWith({ filePaths: ["/a/notes"] }, "top");
    expect(await electronFolderPicker()?.pick()).toEqual(["/a/notes"]);
  });

  it("취소는 빈 배열이다 — 오류가 아니다", async () => {
    dialogWith({ canceled: true, filePaths: [] }, "remote");
    expect(await electronFolderPicker()?.pick()).toEqual([]);
  });

  it("여러 폴더를 한 번에 고를 수 있게 연다 (multiSelections)", async () => {
    let seen: string[] = [];
    withRequire((m) =>
      m === "electron"
        ? {
            dialog: {
              showOpenDialog: async (o: { properties: string[] }) => {
                seen = o.properties;
                return { filePaths: [] };
              },
            },
          }
        : {},
    );
    await electronFolderPicker()?.pick();
    expect(seen).toContain("openDirectory");
    expect(seen).toContain("multiSelections");
  });
});

describe("종류 추정의 재료", () => {
  const dirent = (name: string, dir: boolean) => ({ name, isDirectory: () => dir });

  it("바로 아래 **디렉터리만** 추린다 — 파일은 종류의 근거가 아니다", async () => {
    withRequire((m) =>
      m === "electron"
        ? { dialog: { showOpenDialog: async () => ({ filePaths: [] }) } }
        : { readdir: async () => [dirent("journals", true), dirent("pages", true), dirent("a.md", false)] },
    );
    expect(await electronFolderPicker()?.childDirs("/a")).toEqual(["journals", "pages"]);
  });

  it("읽지 못하면 빈 배열이다 — 고르기는 이미 끝났고 추정만 못 할 뿐이다", async () => {
    withRequire((m) =>
      m === "electron"
        ? { dialog: { showOpenDialog: async () => ({ filePaths: [] }) } }
        : {
            readdir: async () => {
              throw new Error("EACCES");
            },
          },
    );
    expect(await electronFolderPicker()?.childDirs("/a")).toEqual([]);
  });
});
