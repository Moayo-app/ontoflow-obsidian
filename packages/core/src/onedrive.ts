// OneDrive·SharePoint 수집 어댑터 경계 (ISSUE-1127) — Microsoft Graph 파일 API 한 표면이다:
// OneDrive 폴더와 SharePoint 문서 라이브러리는 둘 다 `drives/{driveId}/items/{itemId}` 로 읽힌다.
// Drive 수집(gdrive.ts)과 같은 꼴로 #55 수집 경계(SourceReader)에 꽂힌다 — 이 모듈은 변환·판정만
// 들고, HTTP 는 허브 어댑터(onedrive-http.ts), 자격증명·스코프 규율은 금고가 진다.
//
// 쓰기 일절 비범위 — 이 경계에는 쓰기 연산 자체가 없다.
//
// ⭐ 증분은 **목록 재대조**다(커서 없음): 닻 폴더 아래를 걷고 수정 시각이 known 과 다른 파일만 본문을
//    읽는다. Graph 의 delta 는 쓰지 않았다 — 폴더 범위 delta 가 OneDrive 개인·회사·SharePoint 에서
//    같은 꼴로 서는지 실왕복으로 확인하지 못했고, 재대조는 세 곳에서 같은 호출로 선다(삭제도 목록에서
//    빠지는 것으로 드러난다). 비용은 목록 호출이고 본문 호출은 변경분뿐이라 Drive 수집의 걷는 길과 같다.
//    재론 = 큰 라이브러리에서 목록 호출이 스로틀(사용자 3,000요청/5분)에 닿을 때.
import { pdfEmptyPagesNotice, type PdfEmptyPages } from "./doc-text.js";
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { ONEDRIVE_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다
import { isSourceText, sourceFormatOfEntry, stripSourceExt } from "./formats.js"; // 형식 판정은 한 자리다 (ISSUE-672)

export class OneDriveError extends Error {
  constructor(readonly problems: string[]) {
    super(`OneDrive 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "OneDriveError";
  }
}

/** 요청 스코프의 전부 — 읽기 둘: 쓰기 스코프 0 (금고 허용목록과 같은 값). */
export const ONEDRIVE_INGEST_SCOPES = ONEDRIVE_ALLOWED_SCOPES;

/** 호출 간격 바닥 — OneNote 와 같은 Graph 지만 파일 쪽 스로틀은 넉넉하다(사용자 3,000요청/5분 = 100ms). */
export const ONEDRIVE_MIN_INTERVAL_MS = 200;
/** 429/503 지수 후퇴 — 바닥 1s, 2배씩, 최대 3회 뒤 그대로 던진다. Retry-After 가 있으면 그것이 우선이다. */
export const ONEDRIVE_BACKOFF_BASE_MS = 1000;
export const ONEDRIVE_BACKOFF_MAX_RETRIES = 3;

export class OneDriveApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "OneDriveApiError";
  }
}

/** 후퇴 대상 — Graph 스로틀은 429, 과부하는 503 이다. 권한 403 은 재시도가 무의미하다. */
export function isOneDriveBackoffTarget(e: unknown): boolean {
  return e instanceof OneDriveApiError && (e.status === 429 || e.status === 503);
}

// ---- 닻 — `<driveId>:<itemId>` ----
//
// Graph 는 드라이브와 항목을 따로 묻는다: OneDrive 폴더도 SharePoint 라이브러리의 폴더도 이 쌍 하나로
// 가리킨다. 두 id 는 영숫자와 `!` `-` `_` `.` 뿐이라 `:` 로 가른다(둘 다 `:` 를 쓰지 않는다).

const ID_SHAPE = /^[A-Za-z0-9!_.-]+$/;

export interface OneDriveAnchor {
  driveId: string;
  itemId: string;
}

export function oneDriveAnchorOf(driveId: string, itemId: string): string {
  return `${driveId}:${itemId}`;
}

/** 꼴 밖이면 null — 호출자가 422 로 세운다. 꼴 검사는 URL 경로 주입을 막는 문이기도 하다. */
export function parseOneDriveAnchor(raw: string): OneDriveAnchor | null {
  const at = raw.indexOf(":");
  if (at <= 0) return null;
  const driveId = raw.slice(0, at);
  const itemId = raw.slice(at + 1);
  if (!ID_SHAPE.test(driveId) || !ID_SHAPE.test(itemId)) return null;
  return { driveId, itemId };
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface OneDriveEntry {
  id: string;
  name: string;
  folder: boolean;
  /** 파일만 든다 — Graph `file.mimeType`. */
  mimeType?: string;
  /** RFC3339 — `lastModifiedDateTime`. */
  modifiedTime?: string;
  /** 만든 사람 표시 이름 — `createdBy.user.displayName`. */
  owner?: string | null;
  /** 만든 사람의 사용자 id (ISSUE-1189) — `createdBy.user.id`. 참여 대조의 재료다(표시 이름으로 대조하지 않는다). */
  createdById?: string | null;
  /** 바이트 수 — Graph `size`. Loop 파일의 변환 상한을 호출 전에 거르는 재료다 (ISSUE-1270). */
  size?: number;
}

/**
 * Loop 변환의 결과 (ISSUE-1270) — 마크다운 · `null`(못 읽는다 — 그 파일만 건너뛴다) ·
 * `"retry"`(일시 오류 429·5xx — 이번엔 못 읽었다: 들어와 있던 노트를 지우지 않고 다음에 다시 묻는다).
 */
export type OneDriveLoopResult = { md: string } | "retry" | null;

/**
 * Loop 변환의 원본 상한 (ISSUE-1270) — Graph `?format=html` 이 받는 원본은 2 MB 까지다. 넘는 파일은 호출
 * 전에 `size` 로 거른다(변환 호출 0). 2 MB 를 이진 단위로 읽었다 — 십진 단위였다면 그 틈의 파일은 Graph 가
 * 거절하고 어댑터가 `null` 로 접는다(건너뛴 수).
 */
export const ONEDRIVE_LOOP_MAX_BYTES = 2 * 1024 * 1024;

export interface OneDriveIngestClient {
  /** 폴더 직속 항목 — 하위 폴더는 코어가 걷는다. */
  listChildren(driveId: string, itemId: string): Promise<OneDriveEntry[]>;
  /** md·txt 직수. */
  /** `null` = 원본이 상한을 넘었다 — 건너뛴 수로 간다. */
  downloadText(driveId: string, itemId: string): Promise<string | null>;
  /**
   * 변환 가능한 문서(docx·pptx·hwpx·텍스트 레이어 PDF) → 텍스트. 변환은 어댑터 몫이고 코어는 결과만 본다.
   * `null` = 읽지 못했다(상한 초과 · 글자 0 · 깨짐) → 건너뛴 수로 센다. 없으면 그 형식은 통째로 건너뛴다.
   * 글자를 찾지 못한 쪽이 있는 PDF 면 `onEmptyPages` 로 쪽 번호를 알린다 (ISSUE-2004).
   */
  downloadDocument?(
    file: { driveId: string; id: string; name: string; mimeType: string },
    onEmptyPages?: (pages: number[]) => void,
  ): Promise<string | null>;
  /**
   * Loop · Fluid 파일 → 마크다운 (ISSUE-1270) — Graph 가 html 로 바꾸고 어댑터가 마크다운으로 푼다.
   * 없으면 Loop 파일은 통째로 건너뛴다(닫힌 기본).
   */
  downloadLoop?(file: { driveId: string; id: string }): Promise<OneDriveLoopResult>;
  /** 이 연결의 나 (ISSUE-1189) — 사용자 id. 선택 구현: 없으면 참여 꼴을 싣지 않는다. */
  viewerId?(): Promise<string | null>;
}

const TEXT_MIMES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);

type EntryKind = "text" | "document" | "loop" | "folder" | "skip";

/** Loop 파일의 확장자 (ISSUE-1270) — `.loop`(지금 꼴) · `.fluid`(옛 꼴). 형식 표 밖이라 여기서 판정한다. */
const LOOP_EXT = /\.(loop|fluid)$/i;

export function oneDriveEntryKind(entry: Pick<OneDriveEntry, "name" | "folder" | "mimeType">): EntryKind {
  if (entry.folder) return "folder";
  if (LOOP_EXT.test(entry.name)) return "loop";
  const mime = entry.mimeType ?? "";
  if (TEXT_MIMES.has(mime) || isSourceText(entry.name)) return "text";
  const format = sourceFormatOfEntry(entry.name, mime);
  if (format === "docx" || format === "pptx" || format === "hwpx" || format === "pdf") return "document";
  return "skip"; // 이미지·바이너리·스프레드시트(#679)·OneNote 전자 필기장 — 산출 0, 건수만
}

/** 노트 제목 — `.loop` · `.fluid` 는 형식 표에 없는 확장자라 여기서 뗀다(「회의.loop」 → 「회의」). */
export function oneDriveTitle(name: string): string {
  return stripSourceExt(name).replace(LOOP_EXT, "");
}

/** 노트 경로의 꼴 — API 소스 공통: `<항목id>/<이름(확장자 제거)>.md`. */
export function oneDriveFilePath(file: { id: string; name: string }): string {
  return sourceEntryPath({ id: file.id, title: oneDriveTitle(file.name) });
}

export interface OneDrivePulledFile {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 파일은 본문 호출 0. */
  md: string | null;
  /** 호출자의 참여 꼴 (ISSUE-1189) — 만든 사람이면 강, 아니면 없음(이 소스는 댓글을 읽지 않는다). */
  participation?: Participation;
}

export interface OneDrivePull {
  /** 목록 재대조라 무변 묶음이 없다 — 늘 false 다(삭제가 목록에서 빠지는 것으로 드러나야 한다). */
  unchanged: false;
  files: OneDrivePulledFile[];
  /** 들이지 못한 파일 수 — 이름·내용은 나르지 않는다. */
  skippedBinaries: number;
  /** 이 연결의 나를 알았는가 (ISSUE-1189). */
  viewerKnown?: boolean;
  /** 원본에서 확인한 이 연결의 내 이름 (ISSUE-2080) — 허브가 개인 데이터베이스에 적고 응답에서 뗀다. */
  viewerName?: string;
  /** 사람에게 한 줄씩 말할 것 (ISSUE-1270) — 상한을 넘어 들이지 않은 Loop 파일 · 글자를 찾지 못한 쪽이 있는 PDF(ISSUE-2004). 없으면 싣지 않는다. */
  notices?: string[];
}

export interface OneDriveKnown {
  files: Record<string, number>;
}

const MAX_WALK_DEPTH = 20;

export async function pullOneDriveChanges(
  client: OneDriveIngestClient,
  anchor: string,
  known: OneDriveKnown,
): Promise<OneDrivePull> {
  const root = parseOneDriveAnchor(anchor);
  if (root === null) throw new OneDriveError(["가져올 폴더의 꼴이 어긋난다 — 다시 연결해 주세요"]);
  const files: OneDrivePulledFile[] = [];
  const notices: string[] = [];
  const emptyPages: PdfEmptyPages[] = [];
  let skippedBinaries = 0;
  let viewerName: string | null = null;
  const me = await viewerIdOf(client);
  const stack: { id: string; depth: number }[] = [{ id: root.itemId, depth: 0 }];
  while (stack.length > 0) {
    const folder = stack.pop() as { id: string; depth: number };
    for (const entry of await client.listChildren(root.driveId, folder.id)) {
      const kind = oneDriveEntryKind(entry);
      if (kind === "folder") {
        if (folder.depth + 1 <= MAX_WALK_DEPTH) stack.push({ id: entry.id, depth: folder.depth + 1 });
        continue;
      }
      if (
        kind === "skip" ||
        (kind === "document" && client.downloadDocument === undefined) ||
        (kind === "loop" && client.downloadLoop === undefined)
      ) {
        skippedBinaries += 1;
        continue;
      }
      const mtime = Date.parse(entry.modifiedTime ?? "");
      if (Number.isNaN(mtime)) throw new OneDriveError([`파일 수정 시각이 날짜가 아니다: ${entry.id}`]);
      const before = (known.files ?? {})[entry.id];
      let md: string | null = null;
      if (before !== mtime) {
        let body: string;
        if (kind === "loop") {
          // 상한은 호출 전에 거른다 (AC3) — 변환 호출 0 · 그 파일만 건너뛰고 한 줄을 남긴다. 들어와 있던 노트는
          // 목록에서 빠져 지워진다: 지금 원본을 읽을 수 없으니 옛 본문을 정본인 척 남기지 않는다.
          if (typeof entry.size === "number" && entry.size > ONEDRIVE_LOOP_MAX_BYTES) {
            skippedBinaries += 1;
            notices.push(loopTooLargeNotice(oneDriveTitle(entry.name)));
            continue;
          }
          const got = await (client.downloadLoop as NonNullable<OneDriveIngestClient["downloadLoop"]>)({
            driveId: root.driveId,
            id: entry.id,
          });
          if (got === "retry") {
            // 일시 오류 (AC5) — 들어와 있던 것은 옛 스탯으로 남겨 대조가 무변으로 보게 한다(지우지 않음 · 본문
            // 재독 0). 처음 보는 파일은 이번엔 없다 — 다음 가져오기가 다시 묻는다(목록 재대조라 커서가 없다).
            if (before !== undefined) files.push({ id: entry.id, title: oneDriveTitle(entry.name), mtime: before, md: null });
            continue;
          }
          if (got === null || got.md.trim().length === 0) {
            skippedBinaries += 1;
            continue;
          }
          body = got.md;
        } else if (kind === "document") {
          // 글자를 못 얻으면 목록에서 빼고 건너뛴 수에 더한다 — 빈 노트를 그래프에 넣지 않는다.
          const text = await (client.downloadDocument as NonNullable<OneDriveIngestClient["downloadDocument"]>)(
            { driveId: root.driveId, id: entry.id, name: entry.name, mimeType: entry.mimeType ?? "" },
            (pages) => emptyPages.push({ title: oneDriveTitle(entry.name), pages }),
          );
          if (text === null) {
            skippedBinaries += 1;
            continue;
          }
          body = text;
        } else {
          const text = await client.downloadText(root.driveId, entry.id);
          if (text === null) {
            skippedBinaries += 1;
            continue;
          }
          body = text;
        }
        md = sourceIssueMd({ author: entry.owner, body }, []);
      }
      // 참여 꼴 (ISSUE-1189) — 만든 사람 = 강. 댓글을 읽지 않는 소스라 그 밖은 「없음」으로 확정한다.
      const participation = participationOf(me, [entry.createdById], []);
      if (participation === "strong") viewerName ??= entry.owner ?? null;
      files.push({
        id: entry.id,
        title: oneDriveTitle(entry.name),
        mtime,
        md,
        ...(participation === undefined ? {} : { participation }),
      });
    }
  }
  if (emptyPages.length > 0) notices.push(pdfEmptyPagesNotice(emptyPages));
  return {
    unchanged: false,
    files,
    skippedBinaries,
    viewerKnown: me !== null,
    ...(viewerName === null ? {} : { viewerName }),
    ...(notices.length === 0 ? {} : { notices }),
  };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다. */
export function oneDriveKnownOf(state: CollectState, sourceId: string): OneDriveKnown {
  return { files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다. */
export function oneDrivePulledReader(pull: OneDrivePull): SourceReader {
  const byPath = new Map(pull.files.map((f) => [oneDriveFilePath({ id: f.id, name: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      return [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new OneDriveError([`본문이 실려 오지 않은 파일이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}

const LOOP_HEAD = "Loop 파일 「";
const LOOP_TAIL = "」은 2 MB를 넘어 들이지 않았습니다. 내용을 나누면 다음 가져오기에서 들어옵니다.";

/** 상한을 넘어 들이지 않은 Loop 파일의 안내 줄 (ISSUE-1270). */
export function loopTooLargeNotice(title: string): string {
  return LOOP_HEAD + title + LOOP_TAIL;
}

/** 위 줄의 역 (ISSUE-1797) — 파일 이름. 그 줄이 아니면 null. */
export function loopTooLargeTitle(notice: string): string | null {
  return notice.startsWith(LOOP_HEAD) && notice.endsWith(LOOP_TAIL) ? notice.slice(LOOP_HEAD.length, -LOOP_TAIL.length) : null;
}
