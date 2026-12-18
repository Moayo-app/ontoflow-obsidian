// 소스 폴더 리더 (ISSUE-55) — vault 밖 md 폴더(일반·Logseq·클라우드 동기화 폴더)를 코어
// SourceReader 로 편다. 데스크톱 전용: 옵시디언 모바일에는 node fs 가 없다 — 그때는 조용한
// 0 수집이 아니라 명시 오류로 선다 (임의 보정 0). 번들은 browser 플랫폼이라 node 모듈을
// 정적 import 하지 않고, 데스크톱 런타임의 require 를 실행 시점에 집는다.
//
// ---- 읽는 형식 (ISSUE-672) ----
// ⛔ 이 리더는 `.md` 만 읽었다 — Drive·Dropbox·콘솔 업로드가 `.txt` 를 읽는데 **여기만 빠져
//    있었다**(같은 정규식의 네 번째 사본이 갈린 자리). 이제 판정은 코어 한 자리
//    (`core/src/formats.ts`)가 지고, 이 파일은 그 답을 쓴다.
// ⭐ docx·pptx·hwpx 는 **클라이언트에서** 텍스트로 바꿔 올린다 (`core/src/doc-text.ts` —
//    허브는 바이너리를 받지 않는다). 변환은 `list()` 에서 돌고 결과를 캐시한다:
//    ⑴ 글자를 못 얻은 파일(빈 문서·깨진 파일)을 **목록에서 빼야** 빈 노트가 그래프에 들어오지
//       않는다 — 목록은 수집의 분모다 ⑵ md·txt 는 종전대로 이름만 보고 지나가므로(변환 0)
//       큰 vault 의 따라잡기 비용이 그대로다 ⑶ `read()` 가 캐시를 먹으므로 변환은 한 번뿐이다.
// ⚠️ **PDF 는 이 표면에서 읽지 않는다** — 파서 주입(`loadPdf`)이 없으면 목록에서 빠지고
//    사용자에게는 「연결된 AI 에 읽히고 저장하세요」가 공식 경로다(#1 결의). 옵시디언 마켓
//    번들은 원격 코드 금지라 파서를 **상주**로 싣게 되는데, 그러면 「만났을 때만 받는다」는
//    설계가 성립하지 않는다 — 들일지는 번들 비용 판정이 따로 서야 한다 (ISSUE-672 PR 기록).
//    주입 자리는 열어 두었다: 켜는 것은 인자 하나다.
import { PluginError } from "./plugin-error.js";
import { docTextOf, isSourceReadable, sourceFormatOf, type PdfLoader, type SourceReader } from "./core.js";

// node:fs/promises 의 구조적 부분집합 — 테스트는 실제 모듈을 그대로 꽂는다.
export interface FolderFs {
  readdir(root: string, opts: { recursive: true }): Promise<string[]>;
  stat(path: string): Promise<{ mtimeMs: number; size: number; isFile(): boolean }>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  /** 바이너리 직수 — docx·pptx·hwpx 변환의 입력 (node 는 Buffer 를 주고 그것이 Uint8Array 다). */
  readFile(path: string): Promise<Uint8Array>;
}

export function nodeFolderFs(): FolderFs {
  // window 기준 — 옵시디언 팝아웃 호환 규약(globalThis 비사용). 창·require 가 없으면 모바일이다.
  const req =
    typeof window === "undefined" ? undefined : (window as unknown as { require?: (m: string) => unknown }).require;
  if (typeof req !== "function") {
    throw new PluginError("소스 폴더 수집은 데스크톱 전용이다 — 이 기기에는 파일시스템 접근이 없다", [{ code: "desktopOnly" }]);
  }
  return req("node:fs/promises") as FolderFs;
}

/**
 * 변환한 파일의 노트 경로 — 꼬리에 `.md` 를 덧붙인다 (`회의록.docx` → `회의록.docx.md`).
 *
 * ⭐ 떼지 않고 **덧붙이는** 이유: ⑴ 수집 대상 판정(`isCollectable`·`isSourceCollectable`)이
 *    `.md` 를 요구한다 — vault 수집과 같은 문을 쓰는 것이 이 경계의 값이다 ⑵ 원본 확장자가
 *    남아 `회의록.docx` 와 `회의록.md` 가 **충돌하지 않는다**(떼면 둘이 한 노트로 덮인다)
 *    ⑶ 상태 키가 경로라 되돌릴 수 있는 꼴이어야 한다 — 제목에 출처 형식이 남는 것은 값이다.
 */
function notePathOf(rel: string): string {
  return rel.endsWith(".md") ? rel : `${rel}.md`;
}

/** 폴더 하나를 읽기 전용으로 편다 — 경로는 소스 루트 상대·`/` 구분(수집 상태의 키 꼴)이다. */
export function folderSourceReader(root: string, fs: FolderFs, loadPdf?: PdfLoader | null): SourceReader {
  const abs = (rel: string) => `${root}/${rel}`;
  // 노트 경로 → 디스크 경로. `list()` 가 채우고 `read()` 가 먹는다 — 규칙으로 되돌리지 않고
  // 표를 쓰는 이유는 `일지.md.md` 같은 실파일이 규칙을 속일 수 있어서다.
  const source = new Map<string, string>();
  // 변환 캐시 — mtime·크기가 같으면 다시 풀지 않는다 (목록 1회 + 읽기 1회 = 변환 1회).
  const converted = new Map<string, { mtime: number; size: number; text: string | null }>();

  async function convert(rel: string, mtime: number, size: number): Promise<string | null> {
    const hit = converted.get(rel);
    if (hit !== undefined && hit.mtime === mtime && hit.size === size) return hit.text;
    const got = await docTextOf(rel, await fs.readFile(abs(rel)), loadPdf);
    converted.set(rel, { mtime, size, text: got.text });
    return got.text;
  }

  return {
    async list() {
      const entries = await fs.readdir(root, { recursive: true });
      const out = [];
      // 정렬은 결정성이다 — 같은 폴더가 같은 목록을 내야 상태 키가 흔들리지 않는다.
      const rels = entries
        .map((e) => e.replace(/\\/g, "/"))
        .filter((e) => isSourceReadable(e))
        .sort();
      for (const rel of rels) {
        const st = await fs.stat(abs(rel));
        if (!st.isFile()) continue;
        if (sourceFormatOf(rel) !== "text") {
          // 글자를 못 얻은 파일은 분모에서 빠진다 — 빈 노트를 만들지 않는다.
          if ((await convert(rel, st.mtimeMs, st.size)) === null) continue;
        }
        source.set(notePathOf(rel), rel);
        out.push({ path: notePathOf(rel), mtime: st.mtimeMs, size: st.size });
      }
      return out;
    },
    async read(notePath) {
      const rel = source.get(notePath) ?? notePath;
      // md·txt 는 종전 그대로 utf8 직수다 — BOM·CRLF 를 고르면 기존 사용자의 모든 노트가
      // 한 번 「변경」으로 떠서 추출이 공짜로 돌지 않는다 (디프가 상태의 분모다).
      if (sourceFormatOf(rel) === "text") return fs.readFile(abs(rel), "utf8");
      const st = await fs.stat(abs(rel));
      return (await convert(rel, st.mtimeMs, st.size)) ?? "";
    },
  };
}
