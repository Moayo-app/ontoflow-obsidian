// 수집 소스 배선 (ISSUE-55) — 설정 목록의 복원과 폴더 리더(데스크톱 node fs)의 꼴.
import * as fsp from "node:fs/promises";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderSourceReader, nodeFolderFs, type FolderFs } from "../src/source-io.js";
import { DEFAULT_SETTINGS, parseSettings } from "../src/settings.js";
import { docxXml, makeZip, sectionXml, slideXml } from "../../core/test/zip-fixture.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("설정의 소스 목록 (#55 — 등록부가 수집의 분모)", () => {
  it("저장·복원이 왕복하고, 꼴이 어긋난 항목은 버린다", () => {
    const parsed = parseSettings({
      hubBaseUrl: "https://hub",
      sources: [
        { id: "logseq-main", kind: "logseq", root: "/Users/u/logseq" },
        { id: "나쁜 id", kind: "md", root: "/x" },
      ],
    });
    expect(parsed.sources).toEqual([{ id: "logseq-main", kind: "logseq", root: "/Users/u/logseq" }]);
    expect(parseSettings({}).sources).toEqual([]);
    expect(DEFAULT_SETTINGS.sources).toEqual([]);
  });
});

describe("폴더 리더 (데스크톱 전용)", () => {
  it("실제 폴더를 루트 상대 경로·`/` 구분으로 열고 md 만 올린다", async () => {
    const root = await mkdtemp(join(tmpdir(), "ontoflow-src-"));
    dirs.push(root);
    await fsp.mkdir(join(root, "journals"), { recursive: true });
    await fsp.writeFile(join(root, "journals", "2026_11_01.md"), "- 블록 [[a]]\n");
    await fsp.writeFile(join(root, "루트노트.md"), "본문\n");
    await fsp.writeFile(join(root, "그림.png"), "");

    const reader = folderSourceReader(root, fsp as unknown as FolderFs);
    const listed = (await reader.list()).map((f) => f.path).sort();
    expect(listed).toEqual(["journals/2026_11_01.md", "루트노트.md"]);
    expect(await reader.read("journals/2026_11_01.md")).toBe("- 블록 [[a]]\n");
    const stat = (await reader.list()).find((f) => f.path === "루트노트.md");
    expect(stat?.size).toBeGreaterThan(0);
    expect(stat?.mtime).toBeGreaterThan(0);
  });

  it("require 가 없는 런타임(모바일)에서는 명시 오류다 — 조용한 0 수집 금지", () => {
    // vitest(ESM)에는 globalThis.require 가 없다 — 모바일과 같은 조건이다.
    expect(() => nodeFolderFs()).toThrow(/데스크톱 전용/);
  });
});

// ---- 읽는 형식 (ISSUE-672) ----
//
// 이 describe 가 재는 것은 ISSUE-672 가 실측한 사고 둘이다: ⑴ 이 리더만 `.txt` 를 잃고 있었다
// ⑵ 폴더에는 docx·pptx·hwpx·PDF 가 대부분인데 전부 버려졌다. 픽스처 zip 은 코어 test 의
// 빌더를 쓴다 — 사본을 두면 픽스처가 갈린다(이 이슈가 고친 바로 그 병).
describe("폴더 리더가 읽는 형식 (#672)", () => {
  it("`.txt`·`.markdown` 을 읽는다 — Drive·Dropbox·업로드와 같은 답이다", async () => {
    const root = await mkdtemp(join(tmpdir(), "ontoflow-fmt-"));
    dirs.push(root);
    await fsp.writeFile(join(root, "메모.txt"), "텍스트 본문\n");
    await fsp.writeFile(join(root, "옛.markdown"), "# 머리\n");
    await fsp.writeFile(join(root, "노트.md"), "본문\n");
    await fsp.writeFile(join(root, "사진.png"), "");

    const reader = folderSourceReader(root, fsp as unknown as FolderFs);
    const listed = (await reader.list()).map((f) => f.path).sort();
    // 변환본은 꼬리에 `.md` 가 붙는다 — `.md` 를 요구하는 수집 문을 그대로 쓰고, 원본
    // 확장자가 남아 `메모.txt` 와 `메모.md` 가 한 노트로 덮이지 않는다.
    expect(listed).toEqual(["노트.md", "메모.txt.md", "옛.markdown.md"]);
    expect(await reader.read("메모.txt.md")).toBe("텍스트 본문\n");
    expect(await reader.read("노트.md")).toBe("본문\n");
  });

  it("docx·pptx·hwpx 를 텍스트로 바꿔 올린다 — 허브는 바이너리를 받지 않는다", async () => {
    const root = await mkdtemp(join(tmpdir(), "ontoflow-fmt-"));
    dirs.push(root);
    await fsp.mkdir(join(root, "보고"), { recursive: true });
    await fsp.writeFile(
      join(root, "보고", "회의록.docx"),
      await makeZip([{ name: "word/document.xml", text: docxXml(["회의록 — 11월", "결정 하나"]) }]),
    );
    await fsp.writeFile(
      join(root, "발표.pptx"),
      await makeZip([{ name: "ppt/slides/slide1.xml", text: slideXml(["첫 장"]) }]),
    );
    await fsp.writeFile(
      join(root, "계약서.hwpx"),
      await makeZip([
        { name: "mimetype", text: "application/hwp+zip", stored: true },
        { name: "Contents/section0.xml", text: sectionXml(["제1조"]) },
      ]),
    );

    const reader = folderSourceReader(root, fsp as unknown as FolderFs);
    expect((await reader.list()).map((f) => f.path).sort()).toEqual(["계약서.hwpx.md", "발표.pptx.md", "보고/회의록.docx.md"]);
    expect(await reader.read("보고/회의록.docx.md")).toBe("회의록 — 11월\n\n결정 하나");
    expect(await reader.read("발표.pptx.md")).toBe("첫 장");
    expect(await reader.read("계약서.hwpx.md")).toBe("제1조");
  });

  it("글자를 못 얻은 파일은 **목록에서 빠진다** — 빈 노트를 그래프에 넣지 않는다", async () => {
    const root = await mkdtemp(join(tmpdir(), "ontoflow-fmt-"));
    dirs.push(root);
    await fsp.writeFile(join(root, "빈.docx"), await makeZip([{ name: "word/document.xml", text: docxXml([]) }]));
    await fsp.writeFile(join(root, "깨진.docx"), "zip 이 아니다");
    await fsp.writeFile(join(root, "표.xlsx"), await makeZip([{ name: "xl/workbook.xml", text: "<workbook/>" }]));
    await fsp.writeFile(join(root, "살아있는.docx"), await makeZip([{ name: "word/document.xml", text: docxXml(["본문"]) }]));

    const reader = folderSourceReader(root, fsp as unknown as FolderFs);
    expect((await reader.list()).map((f) => f.path)).toEqual(["살아있는.docx.md"]);
  });

  it("PDF 는 파서를 주입할 때만 읽는다 — 없으면 목록에서 빠진다 (이 표면의 경계)", async () => {
    const root = await mkdtemp(join(tmpdir(), "ontoflow-fmt-"));
    dirs.push(root);
    await fsp.writeFile(join(root, "논문.pdf"), "%PDF-1.7\n");

    const fs = fsp as unknown as FolderFs;
    expect((await folderSourceReader(root, fs).list()).length).toBe(0);

    const reader = folderSourceReader(root, fs, () =>
      Promise.resolve({ extractText: async () => ({ totalPages: 1, text: ["초록\n\n본문"] }) }),
    );
    expect((await reader.list()).map((f) => f.path)).toEqual(["논문.pdf.md"]);
    expect(await reader.read("논문.pdf.md")).toBe("초록\n\n본문");
  });
});

describe("사본 금지 스캔 (#672 — 정규식이 다시 갈라지면 여기서 선다)", () => {
  it("폴더 리더는 제 확장자 규칙을 들지 않고 코어 판정을 쓴다", () => {
    const src = readFileSync(new URL("../src/source-io.ts", import.meta.url), "utf8");
    expect(/endsWith\("\.md"\)\s*\)/.test(src)).toBe(false); // 옛 `.md` 전용 필터의 꼴
    expect(/\(\s*md\s*\|\s*markdown/i.test(src)).toBe(false);
    expect(src.includes("isSourceReadable")).toBe(true);
  });
});
