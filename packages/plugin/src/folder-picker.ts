// 네이티브 폴더 선택 (ISSUE-673) — 사람이 경로를 손으로 치던 자리를 파인더·파일 탐색기가 대신한다.
//
// 왜 플러그인인가: 브라우저는 **로컬 절대 경로를 주지 않는다**(`webkitdirectory` 는 파일 목록만,
// `showDirectoryPicker` 는 핸들만). 경로를 받아 그 폴더를 계속 읽는 길은 사용자 기계에서 도는
// 코드에만 있고, 옵시디언 데스크톱은 Electron 이라 그 길이 이미 열려 있다.
// ⚠️ 옵시디언을 쓰지 않는 사용자의 길은 **콘솔 폴더 업로드**(#677)다 — 거기서는 한 번 올려
//    그래프를 세우고, 지속 연결은 API 소스가 진다. 이 모듈은 그 길을 대신하지 않는다.
//
// ⛔ 경계: 이 모듈은 **고르고 들여다볼 뿐** 등록하지 않는다. 등록은 `registerSource` 가 꼴을 재고
//    사람이 누를 때 선다 — 고른 것이 곧 등록이면 잘못 고른 폴더를 되돌릴 자리가 없다.
import { nodeRequire } from "./node-bridge.js";

/** 고르기와 들여다보기 둘뿐 — 쓰기 연산이 없는 것이 이 경계의 구조 증명이다. */
export interface FolderPicker {
  /** 네이티브 대화상자. 취소하면 빈 배열이다(취소는 오류가 아니다). */
  pick(): Promise<string[]>;
  /** 바로 아래 디렉터리 이름들 — 종류 추정의 재료. 읽지 못하면 빈 배열이다. */
  childDirs(path: string): Promise<string[]>;
}

interface DialogLike {
  showOpenDialog(options: {
    properties: string[];
  }): Promise<{ canceled?: boolean; filePaths?: string[] }>;
}

interface DirentLike {
  name: string;
  isDirectory(): boolean;
}

/** Electron 의 dialog — 옵시디언 판에 따라 `remote` 아래 있기도 하고 위에 있기도 하다. */
function electronDialog(req: (m: string) => unknown): DialogLike | null {
  try {
    const electron = req("electron") as { remote?: { dialog?: DialogLike }; dialog?: DialogLike };
    return electron.remote?.dialog ?? electron.dialog ?? null;
  } catch {
    return null; // electron 자체가 없다 — 모바일이거나 우리가 모르는 런타임이다
  }
}

/**
 * 데스크톱이면 피커, 아니면 **null**. null 은 「버튼을 내지 않는다」는 뜻이고, 호출부는 그
 * 하나로 비노출을 정한다(`isMacDesktop` 이 Bear 를 숨기는 것과 같은 꼴 — AC4).
 */
export function electronFolderPicker(): FolderPicker | null {
  const req = nodeRequire();
  if (req === null) return null;
  const dialog = electronDialog(req);
  if (dialog === null) return null;
  return {
    async pick() {
      // multiSelections — 폴더가 여럿일 때 사람이 대화상자를 n 번 여는 것이 이 기능의 요점이었다.
      const res = await dialog.showOpenDialog({ properties: ["openDirectory", "multiSelections"] });
      return res.canceled === true ? [] : (res.filePaths ?? []);
    },
    async childDirs(path: string) {
      try {
        const fsp = req("node:fs/promises") as {
          readdir(p: string, o: { withFileTypes: true }): Promise<DirentLike[]>;
        };
        const entries = await fsp.readdir(path, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        return []; // 권한·부재 전부 같은 답 — 추정이 못 될 뿐 고르기는 이미 끝났다
      }
    },
  };
}
