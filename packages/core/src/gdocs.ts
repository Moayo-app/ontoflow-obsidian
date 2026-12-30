// Google Docs 동기화 (ISSUE-1282) — 그래프→정본 노트 합성(#53 Q4·Q5)을 사용자가 고른 Drive 폴더에
// **구글 문서**로 쓴다. Confluence 동기화(#617)의 Google 판: written-by 마커 · 덮어쓰기 의미론 · 메아리 차단.
//
// 쓰기 길은 Drive API 의 변환 업로드다(html → `application/vnd.google-apps.document`). Docs API 는 쓰지
// 않는다 — 수집과 같은 Drive API 라 표면 +0 이다. 스코프는 `drive.file` 하나라, 이 앱이 만든 파일만
// 보이고 고칠 수 있다(사용자가 직접 만든 문서는 목록에도 오지 않는다 — AC3 의 집행이 스코프다).
//
// ⭐ 폴더는 **우리가 만든다**(이름은 사용자가 정한다). `drive.file` 은 이 앱이 만들었거나 Google Picker 로
//    고른 파일만 보이므로, 사용자가 원래 갖고 있던 폴더를 부모로 쓰는 길이 보장되지 않는다(Picker 는 별도
//    프런트 표면이다). 앱이 만든 폴더는 사용자가 Drive 어디로 옮기든 이름을 바꾸든 같은 폴더로 찾는다 —
//    짝은 이름이 아니라 appProperties 다.
//
// 잎 모듈이다 — 수집(gdrive.ts)이 메아리 판정 하나 때문에 이 파일을 물어도 금고·HTTP 를 끌고 가지 않는다.

/** 문서 머리 문단의 마커 자구 — Confluence 와 같은 글자다(#617). 수집이 이 문단을 frontmatter 마커로 접는다. */
export const GDOCS_MARKER_TEXT = "written-by: ontoflow";

/** 우리가 쓴 문서에 다는 appProperties 키 — 값은 합성 소스 id. 덮어쓰기의 짝 찾기 열쇠다(AC2). */
export const GDOCS_SYNTHESIS_PROPERTY = "ontoflowSynthesis";

/** 우리가 만든 동기화 폴더에 다는 appProperties 키 — 값은 연결 때 정한 폴더 이름(닻). */
export const GDOCS_FOLDER_PROPERTY = "ontoflowSyncFolder";

/** 폴더 이름의 기본값 — 연결 화면이 미리 채운다. */
export const GDOCS_DEFAULT_FOLDER_NAME = "OntoFlow";

/** Drive 폴더 mimeType. */
export const GDRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";

/** 변환 업로드의 목적 mimeType — 구글 문서. */
export const GDOCS_DOCUMENT_MIME = "application/vnd.google-apps.document";

/** 쓰기 한도 — Drive 쓰기는 사용자 분당 60이다: 간격 바닥 1초 + 429·503 후퇴. */
export const GDOCS_WRITE_MIN_INTERVAL_MS = 1000;

export const GDOCS_BACKOFF_BASE_MS = 1000;
export const GDOCS_BACKOFF_MAX_RETRIES = 3;

export class GdocsError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
  }
}

/** Drive 쓰기 호출의 실패 — 상태만 싣는다(응답 원문은 되비치지 않는다). */
export class GdocsApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GdocsApiError";
  }
}

/** 후퇴 대상 — 스로틀 429 · 과부하 503(사용자 한도 초과 403 은 어댑터가 429 로 접는다). */
export function isGdocsBackoffTarget(e: unknown): boolean {
  return e instanceof GdocsApiError && (e.status === 429 || e.status === 503);
}

const esc = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** `[[이름]]` 에서 이름만 남긴다 — 구글 문서에서는 링크가 되지 않아 괄호가 글자로 보인다. */
const plainNames = (t: string): string => t.replace(/\[\[(.+?)\]\](?!\])/g, "$1");

/**
 * 합성 노트(#59) md → 변환 업로드용 html — 결정적: 마커 문단이 먼저 서고(AC1), 꼴은 decideSynthesis 산출
 * (제목·요약·섹션 머리글·불릿)의 블록 집합만 안다. 위키링크는 이름만 남긴다(ISSUE-2063 —
 * `docs/guides/synthesis-note-style.md` §3). 나머지는 Confluence `synthesisPageAdf` 와 같은 블록 해석이다.
 */
export function synthesisDocHtml(title: string, md: string): string {
  const blocks: string[] = [`<p>${esc(GDOCS_MARKER_TEXT)}</p>`];
  let bullets: string[] = [];
  const flushBullets = (): void => {
    if (bullets.length === 0) return;
    blocks.push(`<ul>${bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`);
    bullets = [];
  };
  for (const raw of plainNames(md).split("\n")) {
    const line = raw.trim();
    if (line === "") {
      flushBullets();
      continue;
    }
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2).trim());
      continue;
    }
    flushBullets();
    const h = /^(#{1,6}) (.*)$/.exec(line);
    if (h !== null) {
      const level = h[1]?.length ?? 1;
      blocks.push(`<h${level}>${esc(h[2] ?? "")}</h${level}>`);
    } else blocks.push(`<p>${esc(line)}</p>`);
  }
  flushBullets();
  return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>${esc(plainNames(title))}</title>\n</head>\n<body>\n${blocks.join("\n")}\n</body>\n</html>`;
}

/**
 * 메아리 판정 (AC4) — Drive 가 내보낸 markdown 의 첫 글자 줄이 마커 자구인가. 내보내기는 문단을 이스케이프
 * (`written\-by`)하거나 강조로 감쌀 수 있어 그 둘을 벗기고 비교한다. 이 자구를 첫 문단에 직접 쓴 사용자
 * 문서는 기계 소유물로 읽혀 가져오기에서 빠진다 — Confluence 와 같은 마커 소유 의미론이다.
 */
export function isGdocsMachineExport(exported: string): boolean {
  const first = exported.split("\n").find((l) => l.trim().length > 0);
  if (first === undefined) return false;
  const bare = first
    .replace(/\\(.)/g, "$1")
    .replace(/^[*_\s]+|[*_\s]+$/g, "")
    .trim();
  return bare === GDOCS_MARKER_TEXT;
}

/** 마커 문단을 frontmatter 마커로 접는다 — 수집의 `isMachineAuthored` 가 스스로 걸러 낸다(OneNote·Confluence 와 같은 기전). */
export function foldGdocsMarker(exported: string): string {
  const lines = exported.split("\n");
  const i = lines.findIndex((l) => l.trim().length > 0);
  const rest = lines.slice(i + 1).join("\n").replace(/^\n+/, "");
  return `---\nwritten-by: ontoflow\n---\n${rest}`;
}

/** 동기화 어댑터 — 전송·후퇴는 허브 몫. 목록은 drive.file 이라 이 앱이 만든 파일만 돌아온다. */
export interface GdocsSynthesisClient {
  /** appProperties `ontoflowSyncFolder = key`(기본은 이름) 인 우리 폴더 — 없으면 내 드라이브 맨 위에 만든다. */
  ensureFolder(name: string, key?: string): Promise<{ id: string }>;
  /** 폴더 안에서 appProperties `ontoflowSynthesis = sourceId` 인 우리 문서 — 없으면 null. */
  findSynthesisDoc(folderId: string, sourceId: string): Promise<{ id: string } | null>;
  /** 폴더 안에 이미 문서가 있는 합성 소스 id — 아직 없는 소스를 첫 동기화에서 채우는 재료다. */
  listSynthesisSources(folderId: string): Promise<string[]>;
  /** 변환 업로드로 새 구글 문서 — 폴더 · 제목 · appProperties 를 함께 싣는다. */
  createDoc(folderId: string, sourceId: string, title: string, html: string): Promise<{ id: string }>;
  /** 같은 문서의 내용 덮어쓰기 — 제목도 함께 맞춘다. */
  updateDoc(id: string, title: string, html: string): Promise<void>;
}

/**
 * 합성 노트 한 장을 그 소스의 문서 하나로 — 폴더는 이름(닻)으로 찾거나 만들고, — 있으면 덮어쓰고(AC2), 없으면 만든다(AC1).
 * 짝은 appProperties 로 찾는다: 사용자가 제목을 바꿔도 같은 문서이고, 같은 제목의 사용자 문서와 섞이지 않는다.
 */
export async function deliverGdocsSynthesis(
  client: GdocsSynthesisClient,
  folderName: string,
  sourceId: string,
  title: string,
  md: string,
  folderKey?: string,
): Promise<{ id: string; created: boolean }> {
  const name = folderName.trim();
  if (name.length === 0) throw new GdocsError(["쓸 폴더가 없습니다 — 드라이브 전역은 최소 스코프 초과입니다"]);
  const docTitle = plainNames(title);
  const html = synthesisDocHtml(docTitle, md);
  const folder = (await client.ensureFolder(name, folderKey)).id;
  const existing = await client.findSynthesisDoc(folder, sourceId);
  if (existing !== null) {
    await client.updateDoc(existing.id, docTitle, html);
    return { id: existing.id, created: false };
  }
  const made = await client.createDoc(folder, sourceId, docTitle, html);
  return { id: made.id, created: true };
}
