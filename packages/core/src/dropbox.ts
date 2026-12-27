// Dropbox 수집 어댑터 경계 (ISSUE-62) — 서버 API 직결 수집 (#53 2차), #61 Drive 와 같은 꼴.
// 이 어댑터의 효용은 데스크톱 동기화 앱 없이 쓰는 사용자다 — 동기화 폴더 사용자는 #55 가
// 이미 커버한다. 쓰기 일절 비범위 — 이 경계에는 쓰기 연산 자체가 없다 (AC2 의 구조면).
// HTTP 는 허브 어댑터(dropbox-http.ts), 자격증명·스코프 규율은 #60 금고가 진다.
import type { CollectState, VaultFileStat } from "./collect.js";
import { sourceEntryPath, sourceKnownStats, type SourceReader } from "./sources.js";
import { pdfEmptyPagesNotice, type PdfEmptyPages } from "./doc-text.js";
import { DROPBOX_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다
import { isSourceReadable, isSourceText, stripSourceExt } from "./formats.js"; // 형식 판정은 한 자리다 (ISSUE-672)

export class DropboxError extends Error {
  constructor(readonly problems: string[]) {
    super(`Dropbox 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "DropboxError";
  }
}

// ---- 스코프 핀 · 레이트리밋 · 후퇴 ----

/** 요청 스코프의 전부 — 읽기 둘(목록은 metadata.read 가 필요하다): 쓰기 스코프 0 이 AC2 다. */
export const DROPBOX_INGEST_SCOPES = DROPBOX_ALLOWED_SCOPES;

/** 호출 간격 바닥 — 규율은 다른 어댑터와 같다 (어댑터 집행). */
export const DROPBOX_MIN_INTERVAL_MS = 200;
/** 429 후퇴 — Retry-After 준수가 우선, 없으면 1s·2배, 최대 3회 뒤 그대로 던진다 (AC5). */
export const DROPBOX_BACKOFF_BASE_MS = 1000;
export const DROPBOX_BACKOFF_MAX_RETRIES = 3;

// 전송 오류 — 어댑터가 상태와 retry_after(초→ms)를 실어 던진다 (단절은 status 0).
export class DropboxApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
    /** 오류 태그 (ISSUE-1211) — 409 의 `error_summary` 머리(예: `path/not_found`). 본문 원문은 싣지 않는다. */
    readonly tag?: string,
  ) {
    super(message);
    this.name = "DropboxApiError";
  }
}

/** 닻 경로가 없다 (ISSUE-1211) — 409 `path/not_found`. 죽은 토큰은 401 이라 이 답은 토큰이 살아 있다는 뜻이다. */
export const DROPBOX_PATH_NOT_FOUND = "path/not_found";
/**
 * 가져올 폴더를 찾지 못했을 때 화면에 서는 문구 (ISSUE-1228) — 원본의 영어 요약(`path/not_found/..`) 대신
 * 무엇을 하면 되는지 말한다. 경로 · 폴더 이름은 싣지 않는다(「내용 0」). 통일어 가드(#619)가 잰다.
 */
export const DROPBOX_FOLDER_NOT_FOUND =
  "Dropbox 에서 가져올 폴더를 찾을 수 없습니다. 폴더가 옮겨졌거나 지워졌거나 공유가 해제되었을 수 있습니다. 가져오기 화면에서 폴더를 다시 골라 주세요.";
export const isDropboxPathNotFound = (e: unknown): boolean =>
  e instanceof DropboxApiError && e.status === 409 && e.tag === DROPBOX_PATH_NOT_FOUND;

/** 후퇴 대상 판정 (AC5) — 429 뿐이다: 그 밖은 재시도 폭주의 입구라 즉시 실패다. */
export function isDropboxBackoffTarget(e: unknown): boolean {
  return e instanceof DropboxApiError && e.status === 429;
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface DropboxEntry {
  /** ".tag" — file 만 수집 후보다 (folder 는 재귀 목록이 이미 편다, deleted 는 재대조가 가린다). */
  tag: "file" | "folder" | "deleted";
  /** 파일 id ("id:…") — 이름이 바뀌어도 불변이라 노트 경로의 닻이다. file 만 든다. */
  id?: string;
  name: string;
  /** RFC3339 server_modified — file 만 든다. */
  serverModified?: string;
  /** `is_downloadable` (ISSUE-1269) — false 면 직수가 안 되고 export 로만 읽힌다(Paper 문서 `.paper`). */
  downloadable?: boolean;
  /** `export_info.export_options` (ISSUE-1269) — 내보낼 수 있는 형식(`markdown` · `html` …). */
  exportFormats?: string[];
}

/** Paper 문서 export 의 결과 (ISSUE-1269) — 일시 오류(`retry_error`)는 「이번엔 못 읽었다」로 따로 센다. */
export type DropboxExportResult = { md: string } | "retry" | null;

export interface DropboxIngestClient {
  /** 닻 폴더의 재귀 전량 목록 — 페이지 소비(has_more)는 어댑터 몫, 커서는 끝 커서다. */
  listFolder(rootPath: string): Promise<{ entries: DropboxEntry[]; cursor: string }>;
  /** 커서 이후 변경 유무 — 건수와 새 커서만 나른다 (AC4 의 싼 문). */
  listFolderContinue(cursor: string): Promise<{ entryCount: number; cursor: string }>;
  /** md·txt 본문 직수. */
  /** `null` = 원본이 상한을 넘었다 — 건너뛴 수로 간다. */
  downloadText(fileId: string): Promise<string | null>;
  /**
   * 변환 가능한 문서(docx·pptx·hwpx·텍스트 레이어 PDF) → 텍스트 (ISSUE-672 ⓑ · Drive 와 같은 꼴).
   * 바이트를 받아 변환하는 것은 어댑터 몫이고(상한·저장하지 않음 스코프), 코어는 결과만 본다.
   * `null` = 읽지 못했다(상한 초과·글자 0·깨짐) → 건너뛴 수. 없으면 그 형식은 건너뛴다.
   * 글자를 찾지 못한 쪽이 있는 PDF 면 `onEmptyPages` 로 쪽 번호를 알린다 (ISSUE-2004).
   */
  downloadDocument?(file: { id: string; name: string }, onEmptyPages?: (pages: number[]) => void): Promise<string | null>;
  /**
   * Paper 문서 → 마크다운 (ISSUE-1269) — `/files/export`. `format` 은 코어가 `export_options` 에서 고른다
   * (markdown 이 먼저 · 없으면 html 을 어댑터가 풀어 준다). `"retry"` = Dropbox 가 아직 못 냈다(`retry_error`) ·
   * `null` = 읽지 못했다(내보낼 수 없음 · 상한 초과 · 글자 0). 선택 구현 — 없으면 건너뛴다(닫힌 기본).
   */
  exportPaper?(file: { id: string; format: "markdown" | "html" }): Promise<DropboxExportResult>;
}

// ---- 꼴 판별 — md·txt 만 들어온다 (AC1·AC3). Paper 문서는 export 로 들어온다 (ISSUE-1269) ----

export function isDropboxDocument(entry: DropboxEntry): boolean {
  return entry.tag === "file" && isSourceText(entry.name);
}

/**
 * 꼴 판별 (ISSUE-672 ⓑ) — Dropbox 는 **확장자**가 길이다(목록 응답에 MIME 이 없다).
 * `document` = 받아서 변환해 들이는 형식 · `skip` = 이미지·바이너리·표(#679).
 */
export function dropboxEntryKind(entry: DropboxEntry): "text" | "document" | "paper" | "skip" {
  if (entry.tag !== "file") return "skip";
  // 내보내기로만 읽히는 파일 (ISSUE-1269) — 판정은 확장자가 아니라 Dropbox 의 표지(`is_downloadable=false`)다.
  if (entry.downloadable === false) return paperExportFormat(entry) === null ? "skip" : "paper";
  if (isSourceText(entry.name)) return "text";
  return isSourceReadable(entry.name) ? "document" : "skip";
}

/** Paper 문서를 무엇으로 내보낼까 (ISSUE-1269) — markdown 이 먼저, 없으면 html, 둘 다 없으면 못 읽는다. */
export function paperExportFormat(entry: Pick<DropboxEntry, "exportFormats">): "markdown" | "html" | null {
  const formats = entry.exportFormats ?? [];
  if (formats.includes("markdown")) return "markdown";
  if (formats.includes("html")) return "html";
  return null;
}

/** 노트 경로의 꼴 — API 소스 공통: `<파일id>/<이름(확장자 제거)>.md`. */
export function dropboxFilePath(file: { id: string; name: string }): string {
  return sourceEntryPath({ id: file.id, title: stripSourceExt(file.name) });
}

/** 노트 제목 — `.paper` 는 형식 표에 없는 확장자라 여기서 뗀다(「회의록.paper」 → 「회의록」). */
function dropboxTitle(name: string): string {
  return stripSourceExt(name).replace(/\.paper$/i, "");
}

// ---- 커서 증분 (AC4) ----

export interface DropboxPulledFile {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 파일은 본문 호출 0. */
  md: string | null;
}

export interface DropboxPull {
  /** 다음 known.cursor — list_folder 의 끝 커서. 닻을 잃은 묶음(`accessLost`)은 null — 옛 커서를 버린다. */
  cursor: string | null;
  /** true 면 커서 이후 변경 0 — continue 1호출로 끝났다 (AC4). */
  unchanged: boolean;
  files: DropboxPulledFile[];
  /** 비문서 건수 — 이름·내용은 나르지 않는다 (AC3 · zero-retention 지표 규율). */
  skippedBinaries: number;
  /** 닻 폴더를 잃었다 (ISSUE-1211) — 빈 전량 묶음이다: 대조가 이 소스 유래를 전부 걷는다. */
  accessLost?: true;
  /** 사람에게 한 줄씩 말할 것 (ISSUE-2004) — 글자를 찾지 못한 쪽이 있는 PDF. 없으면 싣지 않는다. */
  notices?: string[];
}

export interface DropboxKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228) — 가져온 것이 없어도 같은 답을 「여전히 못 들어간다」로 읽는다. */
  accessLost?: boolean;
}

/**
 * 닻 폴더의 전량 목록 — 닻을 잃었으면 null (ISSUE-1211 · 실호출 #1187, 2026-12-05).
 *
 * Dropbox 는 닻 폴더가 사라지면(삭제 — 실측 · 공유 해제 — 문서) 목록도 옛 커서의 continue 도
 * 409 `path/not_found` 로 답한다. 그대로 던지면 삭제 0 · 매 동기화가 같은 오류라, #1187 AC1(접근권을
 * 잃으면 다음 동기화에 걷는다)이 폴더 단위로 서지 않는다. Drive 는 같은 일에 200 · 0건이라 이미 걷힌다.
 * 접는 조건은 GitLab · Asana(#1175)와 같은 결이다:
 *   - 전에 가져온 것이 있다 — 첫 수집의 `path/not_found` 는 닻 오타일 수 있어 오류 그대로다
 *   - 한 번 더 물어도 같은 답이다 — 일시적 오답에 지우지 않는다
 * 토큰 생존은 따로 묻지 않는다: 죽은 토큰은 401 이고 409 는 인증을 지난 뒤의 답이다.
 * 그 밖의 409(버린 커서 등) · 429 · 5xx 는 그대로 던진다 — 삭제 0.
 */
async function listAnchorOrLost(
  client: DropboxIngestClient,
  rootPath: string,
  known: DropboxKnown,
): Promise<{ entries: DropboxEntry[]; cursor: string } | null> {
  try {
    return await client.listFolder(rootPath);
  } catch (e) {
    if (!isDropboxPathNotFound(e) || (Object.keys(known.files).length === 0 && known.accessLost !== true)) throw e;
  }
  try {
    return await client.listFolder(rootPath); // 재확인 — 돌아왔으면 평소대로 간다
  } catch (e) {
    if (!isDropboxPathNotFound(e)) throw e;
    return null;
  }
}

/**
 * 허브 면의 증분 판정 — ① 커서가 있으면 continue 로 변경 유무만 묻는다: 0 이면 그대로 끝
 * (AC4). ② 변경이 있거나 첫 수집이면 전량 재목록 — continue 의 델타는 삭제·이동을 따로
 * 나르는 꼴이라, #55 재대조(목록 부재 = 삭제)의 한 꼴로 통일하는 쪽이 싸고 균일하다.
 * 본문 호출은 스탯(server_modified) 선별로 변경분만이라 폭은 같다.
 */
export async function pullDropboxChanges(
  client: DropboxIngestClient,
  rootPath: string,
  known: DropboxKnown,
): Promise<DropboxPull> {
  if (known.cursor !== null) {
    try {
      const delta = await client.listFolderContinue(known.cursor);
      if (delta.entryCount === 0) return { cursor: delta.cursor, unchanged: true, files: [], skippedBinaries: 0 };
    } catch (e) {
      // 커서 거절 (ISSUE-1142) — Dropbox 는 버린 커서를 409(reset)·400 으로 돌려준다. 그대로 던지면 이 소스의
      // 증분이 영구 불능이라 첫 수집 꼴로 접는다(Drive 의 410 과 같은 결 — #441). 한도·단절·자격은 그대로 던진다.
      if (!(e instanceof DropboxApiError) || (e.status !== 409 && e.status !== 400)) throw e;
    }
  }
  const listed = await listAnchorOrLost(client, rootPath, known);
  if (listed === null) return { cursor: null, unchanged: false, files: [], skippedBinaries: 0, accessLost: true };
  const files: DropboxPulledFile[] = [];
  const emptyPages: PdfEmptyPages[] = [];
  let skippedBinaries = 0;
  let retried = false; // Paper export 가 「잠시 뒤」로 답했다 — 커서를 넘기면 다음 가져오기가 무변으로 닫혀 다시 묻지 않는다
  for (const entry of listed.entries) {
    if (entry.tag !== "file") continue; // folder 는 재귀 목록이 이미 폈고, deleted 는 부재가 가린다
    const kind = dropboxEntryKind(entry);
    // 변환 경로가 없는 클라이언트(구판·플러그인 직결)에서는 문서도 건너뛴다 — 닫힌 기본.
    if (
      kind === "skip" ||
      (kind === "document" && client.downloadDocument === undefined) ||
      (kind === "paper" && client.exportPaper === undefined)
    ) {
      skippedBinaries += 1;
      continue;
    }
    if (typeof entry.id !== "string" || entry.id === "") {
      throw new DropboxError([`파일 id 가 없다: 목록 응답이 어긋난다`]);
    }
    const mtime = Date.parse(entry.serverModified ?? "");
    if (Number.isNaN(mtime)) throw new DropboxError([`파일 수정 시각이 날짜가 아니다: ${entry.id}`]);
    const changed = known.files[entry.id] !== mtime;
    let md: string | null = null;
    if (changed) {
      if (kind === "document") {
        const text = await (client.downloadDocument as NonNullable<DropboxIngestClient["downloadDocument"]>)(
          { id: entry.id, name: entry.name },
          (pages) => emptyPages.push({ title: dropboxTitle(entry.name), pages }),
        );
        // 글자를 못 얻으면 목록에서 빼고 건너뛴 수에 더한다 — 빈 노트를 만들지 않는다.
        if (text === null) {
          skippedBinaries += 1;
          continue;
        }
        md = text;
      } else if (kind === "paper") {
        const got = await (client.exportPaper as NonNullable<DropboxIngestClient["exportPaper"]>)({
          id: entry.id,
          format: paperExportFormat(entry) as "markdown" | "html",
        });
        if (got === "retry") {
          retried = true;
          // Dropbox 가 아직 못 냈다 — 이번엔 건너뛰되 **지우지 않는다**: 들어와 있던 것은 옛 스탯으로 남겨
          // 대조가 무변으로 보게 하고(본문 재독 0), 다음 가져오기가 다시 시도한다. 처음 보는 문서는 이번엔 없다.
          const before = known.files[entry.id];
          if (before !== undefined) files.push({ id: entry.id, title: dropboxTitle(entry.name), mtime: before, md: null });
          continue;
        }
        if (got === null || got.md.trim().length === 0) {
          skippedBinaries += 1;
          continue;
        }
        md = got.md;
      } else {
        md = await client.downloadText(entry.id);
        if (md === null) {
          skippedBinaries += 1;
          continue;
        }
      }
    }
    files.push({ id: entry.id, title: dropboxTitle(entry.name), mtime, md });
  }
  // 다시 물을 것이 남았으면 커서를 비운다 — 다음 가져오기가 전량 목록으로 가서 그 문서를 다시 시도한다.
  return {
    cursor: retried ? null : listed.cursor,
    unchanged: false,
    files,
    skippedBinaries,
    ...(emptyPages.length === 0 ? {} : { notices: [pdfEmptyPagesNotice(emptyPages)] }),
  };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function dropboxKnownOf(state: CollectState, sourceId: string): DropboxKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function dropboxPulledReader(pull: DropboxPull): SourceReader {
  if (pull.unchanged) {
    throw new DropboxError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  const byPath = new Map(pull.files.map((f) => [dropboxFilePath({ id: f.id, name: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      return [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new DropboxError([`본문이 실려 오지 않은 파일이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
