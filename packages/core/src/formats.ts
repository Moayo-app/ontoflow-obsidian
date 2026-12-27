// 읽는 형식의 판정 — **한 자리** (ISSUE-672 선행 조건).
//
// ⛔ 왜 이 파일이 생겼나: 확장자 판정이 네 군데에 사본으로 살았고 **이미 갈라져 있었다** —
//    `gdrive.ts`·`dropbox.ts`·콘솔 업로드는 `md|markdown|txt`, 그런데 플러그인
//    `source-io.ts` 는 `.md` 만 읽어 `.txt` 가 조용히 빠졌다. 형식을 늘리기 전에 판정을
//    여기로 모은 이유다: 사본이 넷이면 넷을 각각 고치고 또 갈린다.
//    ⇒ 네 표면은 이 파일의 함수만 부른다. 정규식 사본을 다시 쓰면
//      `packages/core/test/formats.test.ts` 의 전수 스캔이 문다.
//
// ⭐ 이 모듈은 **브라우저 콘솔에도 그대로 선다** — 허브 콘솔 셸은 코어 함수를
//    `Function.prototype.toString()` 으로 인라인해 싣는다(`console-html.ts` 의 기존 규율:
//    `judgeAge`·`consoleModel` 과 같은 자리). 그래서 이 파일의 함수는 **자기 완결**이다 —
//    모듈 스코프 상수 참조가 0 이고(판정 표는 `sourceFormatOf` 안에 산다), 함수끼리의 참조만
//    남는다. 상수를 참조하면 번들러의 이름 변경이 **번들에서만** 터진다.

/** `none` = 분모 밖(이미지·바이너리·확장자 없음) — 이름도 내용도 나르지 않고 건수만 센다. */
export type SourceFormat = "text" | "docx" | "pptx" | "hwpx" | "pdf" | "sheet" | "caption" | "none";

/**
 * 파일 이름·경로의 형식 — **판정의 분모**다. 여기 없는 확장자는 읽지 않는다 (닫힌 기본).
 *
 * - `text` — 그대로 읽는다 (md·txt). ISSUE-672 전에는 이것뿐이었다.
 * - `docx`·`pptx`·`hwpx` — zip + XML. 런타임 의존 0 으로 텍스트를 뽑는다 (`doc-text.ts`).
 * - `pdf` — 텍스트 레이어만. 의존 1(파서)이 붙는 유일한 자리 — 스캔본은 읽지 않는다.
 * - `sheet` — xlsx·csv·tsv. **표는 문장이 아니다**: 글자로 읽어 추출에 먹이지 않고 노드+속성
 *   으로 매핑한다([#679](https://github.com/Moayo-app/OntoFlow/issues/679) ② · `table-source.ts`).
 *   그래서 `isSourceText`·`isSourceReadable` 둘 다 거짓이다 — 노트의 길이 아니라 표의 길이다.
 * - `caption` — vtt·srt (ISSUE-2014). 콘솔 업로드만 읽는다(`isUploadReadable`).
 *
 * ⭐ 표가 **함수 안에** 사는 이유: 이 함수는 콘솔 셸에 `toString()` 으로 실려 브라우저에서도
 *    돈다. 모듈 스코프 상수를 참조하면 번들러가 이름을 바꾸는 순간(동명 충돌) **번들에서만**
 *    터진다 — 테스트는 소스를 그대로 읽어 안 걸리는, 이 리포가 이미 데인 꼴이다(허브
 *    esbuild 배너 주석의 `__dirname` 사고). 그래서 자기 완결이다.
 * ⚠️ MIME 은 보지 않는다 — Drive 의 구글 문서처럼 MIME 만 아는 길은 소스별 어댑터가 덧댄다.
 */
export function sourceFormatOf(name: string): SourceFormat {
  const byExt: Record<string, string> = {
    md: "text",
    markdown: "text",
    txt: "text",
    docx: "docx",
    pptx: "pptx",
    hwpx: "hwpx",
    pdf: "pdf",
    xlsx: "sheet",
    csv: "sheet",
    tsv: "sheet",
    vtt: "caption",
    srt: "caption",
  };
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "none"; // 확장자 없음 · `.gitignore` 처럼 점으로 시작하는 것도 아니다
  return (byExt[base.slice(dot + 1).toLowerCase()] ?? "none") as SourceFormat;
}

/** 그대로 읽는 텍스트 파일인가 — API 소스(Drive·Dropbox)가 지금 받는 범위다. */
export function isSourceText(name: string): boolean {
  return sourceFormatOf(name) === "text";
}

/**
 * 클라이언트가 텍스트를 뽑아 올릴 수 있는가 — 콘솔 업로드·플러그인 폴더의 범위.
 * 표(`sheet`)는 **여기서 거짓이다** — 노트로 올라가는 길이 아니라 노드+속성으로 가는 다른
 * 길이기 때문이다(#679 ② · `isSourceTable`). 스캔본 PDF 는 여기서 참이고 변환에서 떨어진다
 * (텍스트 레이어 유무는 이름으로 알 수 없다 — 열어 봐야 안다).
 */
export function isSourceReadable(name: string): boolean {
  const f = sourceFormatOf(name);
  return f === "text" || f === "docx" || f === "pptx" || f === "hwpx" || f === "pdf";
}

/**
 * 콘솔 「폴더에서 올리기」가 읽는가 (ISSUE-2014) — 자막(vtt·srt)은 여기서만 참이다. 클라우드 폴더와 플러그인 폴더에는
 * 영상 옆의 자막이 흔해, 거기서까지 읽으면 사용자가 고르지 않은 글이 들어와 크레딧을 쓴다.
 */
export function isUploadReadable(name: string): boolean {
  return isSourceReadable(name) || sourceFormatOf(name) === "caption";
}

/**
 * 표로 읽는 파일인가 (#679 ②) — 콘솔의 「표로 가져오기」가 받는 범위. 노트 업로드
 * (`isSourceReadable`)와 **겹치지 않는다**: 한 파일이 두 길로 동시에 들어가는 일이 없다.
 */
export function isSourceTable(name: string): boolean {
  return sourceFormatOf(name) === "sheet";
}

/** 노트 제목 꼴 — 아는 확장자만 떼고 모르는 꼬리는 남긴다(`버전 1.2` 의 `.2` 를 먹지 않게). */
export function stripSourceExt(name: string): string {
  if (sourceFormatOf(name) === "none") return name;
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

/**
 * MIME → 형식 — **Drive 의 길**이다. 확장자 없는 업로드·이름이 빈 파일이 있어 Drive 는 MIME
 * 을 함께 본다(ISSUE-672 ⓑ). 판정 자체는 여기 한 자리라 확장자 길과 갈리지 않는다.
 *
 * ⚠️ 구글 문서(`application/vnd.google-apps.*`)는 여기 없다 — 내려받는 것이 아니라 **export**
 *    하는 Drive 만의 길이라 `gdrive.ts` 가 진다.
 */
export function sourceFormatOfMime(mime: string): SourceFormat {
  const byMime: Record<string, string> = {
    "text/markdown": "text",
    "text/x-markdown": "text",
    "text/plain": "text",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "sheet",
    "application/hwp+zip": "hwpx",
    "application/haansofthwpx": "hwpx",
    "application/pdf": "pdf",
  };
  return (byMime[mime.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "none") as SourceFormat;
}

/**
 * 이름과 MIME 을 함께 본 형식 — 이름이 먼저다(확장자가 사용자가 아는 사실이고, 서버가 붙인
 * MIME 은 `application/octet-stream` 으로 뭉개지는 일이 잦다). 이름이 모르면 MIME 이 받는다.
 */
export function sourceFormatOfEntry(name: string, mime: string): SourceFormat {
  const byName = sourceFormatOf(name);
  return byName === "none" ? sourceFormatOfMime(mime) : byName;
}

/**
 * 허브가 **변환하려고 받아오는** 바이너리 한 개의 상한 (ISSUE-672 ⓑ).
 *
 * ⭐ 이 상한이 있는 이유는 자리의 차이다: 콘솔 업로드는 사용자 **자기 탭**의 메모리를 쓰지만,
 *    Drive·Dropbox 변환은 **여럿이 함께 쓰는 허브 프로세스**에서 돈다 — 한 사람의 큰 파일이
 *    남의 당김을 굶기면 안 된다. 넘는 파일은 받지 않고 **건너뛴 수에 더해** 화면이 말한다
 *    (조용히 사라지지 않는다).
 * ⚠️ 받아온 바이너리와 중간 산출은 `deps.retention.withBuffer` 스코프 안에서만 산다 — 당김
 *    라우트가 이미 그 안이고, 변환은 그 호출 안에서 끝난다 (저장하지 않음 규율).
 */
export const SOURCE_DOC_MAX_BYTES = 10 * 1024 * 1024;
