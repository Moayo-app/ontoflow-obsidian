// Google Drive 수집 어댑터 경계 (ISSUE-61) — 서버 API 직결 수집 (#53 2차). #56·#57 과 같은
// 꼴로 #55 수집 경계(SourceReader)에 꽂힌다 — 이 모듈은 변환·판정만 들고, HTTP 는 허브
// 어댑터(gdrive-http.ts), 자격증명·스코프 규율은 #60 금고가 이미 진다.
//
// 쓰기 일절 비범위 — 합성 출고 비대상(파일 쪽 합성은 동기화 폴더가 커버): 이 경계에는
// 쓰기 연산 자체가 없다 (AC2 의 구조면). drive.readonly 는 Google restricted scope —
// CASA 연례 심사가 영구 돌봄 비용이다 (moayo-hq#279 기록).
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, selfIf, VIEWER_SELF, type Participation } from "./tracker-participation.js";
import { sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { GDRIVE_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다
import { isSourceText, sourceFormatOfEntry, stripSourceExt } from "./formats.js"; // 형식 판정은 한 자리다 (ISSUE-672)
import { TABLE_MAX_ROWS } from "./table-graph.js";
import { foldGdocsMarker, isGdocsMachineExport } from "./gdocs.js"; // 잎 — Docs 동기화의 메아리 판정만 (ISSUE-1282)
import {
  defaultTableOptions,
  isTabularBlock,
  mappedBlockOf,
  planTable,
  stripTableExt,
  type TableDoc,
  type TableOrientation,
  type TablePlanNode,
} from "./table-source.js";

export class GDriveError extends Error {
  constructor(readonly problems: string[]) {
    super(`Drive 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "GDriveError";
  }
}

// ---- 스코프 핀 · 레이트리밋 · 후퇴 ----

/** 요청 스코프의 전부 — drive.readonly 하나: 쓰기 스코프 0 이 AC2 다 (#60 허용목록과 같은 값). */
export const GDRIVE_INGEST_SCOPES = GDRIVE_ALLOWED_SCOPES;

/** 호출 간격 바닥 — Drive 쿼터는 넉넉하나 규율은 같다 (어댑터 집행). */
export const GDRIVE_MIN_INTERVAL_MS = 200;
/** 429/403(rate) 지수 후퇴 — 바닥 1s, 2배씩, 최대 3회 뒤 재시도성 오류로 던진다 (AC5). */
export const GDRIVE_BACKOFF_BASE_MS = 1000;
export const GDRIVE_BACKOFF_MAX_RETRIES = 3;

// 전송 오류 — reason 은 Google 오류 reason (rate 꼴만 후퇴 대상, 권한 403 은 즉시 실패).
export class GDriveApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GDriveApiError";
  }
}

/** 후퇴 대상 판정 (AC5) — 429 전부 + 403 중 rate 꼴 reason 만. 권한 403 은 재시도 무의미. */
export function isBackoffTarget(e: unknown): boolean {
  if (!(e instanceof GDriveApiError)) return false;
  if (e.status === 429) return true;
  return e.status === 403 && /rate|quota/i.test(e.reason ?? "");
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface DriveEntry {
  id: string;
  name: string;
  mimeType: string;
  /** RFC3339 — 파일만 든다 (폴더는 선별에 안 쓴다). */
  modifiedTime?: string;
  /** 소유자 표시 이름 (ISSUE-540) — owners[0].displayName: 목록 fields 동승분. 구 클라이언트는 부재. */
  owner?: string | null;
  /** 호출자가 소유자인가 (ISSUE-1189) — `owners[].me`. 사용자 ID 없이 「나」를 가린다. 구 클라이언트는 부재. */
  ownedByMe?: boolean;
}

/** 파일 코멘트 한 건 (ISSUE-540) — Docs 문서 코멘트가 지식 재료다 (drive.readonly 안). */
export interface DriveComment {
  author: string | null;
  createdAt: string;
  bodyMd: string;
  /** 호출자가 쓴 댓글인가 (ISSUE-1189) — `author.me`. Drive 는 댓글 작성자의 ID 를 주지 않는다. */
  byMe?: boolean;
}

export interface DriveChangesPage {
  /** 이번 페이지의 변경 수 — 내용은 나르지 않는다: 유무 판정이면 족하다 (AC4). */
  changeCount: number;
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface GDriveIngestClient {
  /** 폴더 직속 항목 목록 — 하위 폴더는 코어가 걷는다. */
  listChildren(folderId: string): Promise<DriveEntry[]>;
  /** Google Docs 본문 export — markdown 경유. */
  exportDoc(fileId: string): Promise<string>;
  /** md·txt 파일 직수 (alt=media). */
  /** `null` = 원본이 상한을 넘었다 — 건너뛴 수로 간다. */
  downloadText(fileId: string): Promise<string | null>;
  /** changes API 커서 발급 — 최초 수집의 기준점. */
  getStartPageToken(): Promise<string>;
  /** 커서 이후 변경 페이지 — 계정 단위 유무 판정에 쓴다. */
  listChanges(pageToken: string): Promise<DriveChangesPage>;
  /** 파일 코멘트 (ISSUE-540) — **변경 파일에만** 불린다. 선택 구현 — 없으면 코멘트 절 없이 간다. */
  listComments?(fileId: string): Promise<DriveComment[]>;
  /**
   * 변환 가능한 문서(docx·pptx·hwpx·텍스트 레이어 PDF) → 텍스트 (ISSUE-672 ⓑ).
   *
   * ⭐ **변환 자리가 허브인 유일한 소스 갈래**다 — Drive 파일은 허브가 API 로 받아오므로
   *    브라우저도 플러그인도 그 바이너리에 닿지 않는다(폴더 업로드·플러그인 폴더와 다른 점).
   *    바이트를 받아 변환하는 것은 어댑터 몫이고(허브 `gdrive-http.ts` — 상한·저장하지 않음
   *    스코프를 거기서 진다), 코어는 **결과만** 본다.
   * ⚠️ `null` = 읽지 못했다(상한 초과 · 글자 0 · 깨짐) → 건너뛴 수로 센다. 이름·이유는
   *    나르지 않는다. 선택 구현 — **없으면 그 형식은 통째로 건너뛴다**(닫힌 기본).
   */
  downloadDocument?(file: { id: string; name: string; mimeType: string }): Promise<string | null>;
  /**
   * 네이티브 구글 프레젠테이션 → 텍스트 (ISSUE-1268) — Drive `files.export` 의 `text/plain`(지금 스코프
   * `drive.readonly` 그대로). pptx 가 아니라 텍스트로 받는 것은 export 상한(10 MB)에 이미지가 걸리지 않게다.
   * ⚠️ `null` = 읽지 못했다(export 상한 초과 · 글자 0) → 건너뛴 수. 선택 구현 — 없으면 건너뛴다(닫힌 기본).
   */
  exportSlidesText?(fileId: string): Promise<string | null>;
  /**
   * 표(업로드한 xlsx · csv · tsv · 네이티브 구글 스프레드시트) → 시트들 (ISSUE-1272). 바이트를 받아 `readTable` 로
   * 읽는 것은 어댑터 몫이다(네이티브는 `files.export` xlsx · 스코프 `drive.readonly` 그대로). 받은 바이트는 그
   * 호출 안에서만 산다. ⚠️ `null` = 읽지 못했다(export 10 MB · 원본 상한 초과 · 깨짐) → 건너뛴 수.
   * 선택 구현 — 없으면 표는 지금처럼 건너뛴다(닫힌 기본).
   */
  downloadTable?(file: { id: string; name: string; mimeType: string }): Promise<TableDoc | null>;
}

// ---- 꼴 판별 — 문서만 들어온다 (AC3) ----

const DOC_MIME = "application/vnd.google-apps.document";
const SLIDES_MIME = "application/vnd.google-apps.presentation";
const SHEETS_MIME = "application/vnd.google-apps.spreadsheet";
const FOLDER_MIME = "application/vnd.google-apps.folder";
// MIME 은 Drive 만의 길이다(이름 없는 파일·확장자 없는 업로드) — 확장자 판정은 코어 한 자리
// (`formats.ts`)가 진다 (ISSUE-672: 같은 정규식이 네 군데 사본으로 살다 플러그인에서 갈렸다).
const TEXT_MIMES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);

type EntryKind = "doc" | "slides" | "table" | "text" | "document" | "folder" | "skip";

export function driveEntryKind(entry: Pick<DriveEntry, "name" | "mimeType">): EntryKind {
  if (entry.mimeType === FOLDER_MIME) return "folder";
  if (entry.mimeType === DOC_MIME) return "doc";
  if (entry.mimeType === SLIDES_MIME) return "slides"; // ISSUE-1268
  // 표 (ISSUE-1272) — 노트가 아니라 #679 의 노드 + 속성 길이다(추출 0 · 크레딧 0). 네이티브 스프레드시트와 업로드 표 둘 다.
  if (entry.mimeType === SHEETS_MIME) return "table";
  if (TEXT_MIMES.has(entry.mimeType) || isSourceText(entry.name)) return "text";
  // 변환해 들이는 형식 (ISSUE-672 ⓑ) — 이름이 먼저, 모르면 MIME 이 받는다(Drive 는 확장자
  // 없는 업로드가 있다). 받아오는 것은 어댑터가 `downloadDocument` 로 하고, 없으면 skip 이다.
  const format = sourceFormatOfEntry(entry.name, entry.mimeType);
  if (format === "docx" || format === "pptx" || format === "hwpx" || format === "pdf") return "document";
  if (format === "sheet") return "table";
  return "skip"; // 이미지·바이너리·숏컷 — 산출 0, 건수만 (AC3)
}

/** 노트 경로의 꼴 — API 소스 공통: `<파일id>/<이름(확장자 제거)>.md`. */
export function gdriveFilePath(file: { id: string; name: string }): string {
  return sourceEntryPath({ id: file.id, title: stripSourceExt(file.name) });
}

// ---- 증분 수집 (AC4) — 커서(changes 페이지 토큰)가 무변 판정의 싼 문이다 ----

export interface GDrivePulledFile {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 파일은 본문 호출 0. */
  md: string | null;
  /** 호출자의 참여 꼴 (ISSUE-1189) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

/** 표 한 장의 한 시트가 세울 것 (ISSUE-1272) — 이름과 키-값뿐이다(`planTable` 의 산출 그대로). */
export interface GDrivePulledSheet {
  name: string;
  nodes: TablePlanNode[];
  /** 데이터 행 수 · 들인 행 수 · 상한 초과 — 넘친 수는 호출자가 문제 줄로 알린다. */
  rowsTotal: number;
  rowsUsed: number;
  overCap: boolean;
  /** 이 시트를 읽은 선택 (ISSUE-1272 AC3) — 사람이 고른 것이 있으면 그것, 없으면 기본값이다. */
  choice: GDriveTableChoice;
  /** 사람이 고른 선택인가 — false 면 기본값이다(콘솔이 「기본」으로 보인다). */
  chosen: boolean;
  /**
   * 미리보기 재료 (ISSUE-1272 AC3) — 읽는 덩이의 앞 `TABLE_SAMPLE_ROWS` 줄(칸 · 글자 상한). 허브가 사용자 데이터베이스에
   * 두고 콘솔이 그 위에서 같은 `planTable` 로 미리 본다. 표 전체는 어디에도 남지 않는다.
   */
  sample: string[][];
}

/** 표 한 시트의 선택 (ISSUE-1272 AC3) — 콘솔 「표로 가져오기」의 고르개 셋과 같다. 행 상한은 고르지 않는다. */
export interface GDriveTableChoice {
  orientation: TableOrientation;
  header: boolean;
  entityColumn: number;
}

/** 미리보기 재료의 상한 — 줄 · 칸 · 칸 글자. 고르개(이름 열 · 방향)를 판단할 만큼이면 된다. */
export const TABLE_SAMPLE_ROWS = 20;
export const TABLE_SAMPLE_COLUMNS = 50;
export const TABLE_SAMPLE_CELL_CHARS = 200;

/** 고른 선택의 꼴 검사 — 허브 저장 문과 수집이 같은 판정을 쓴다. 맞지 않으면 null(기본값으로 읽는다). */
export function parseTableChoice(raw: unknown): GDriveTableChoice | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.orientation !== "rows" && r.orientation !== "columns" && r.orientation !== "matrix") return null;
  if (typeof r.header !== "boolean") return null;
  if (typeof r.entityColumn !== "number" || !Number.isInteger(r.entityColumn) || r.entityColumn < 0) return null;
  if (r.entityColumn >= TABLE_SAMPLE_COLUMNS) return null;
  return { orientation: r.orientation, header: r.header, entityColumn: r.entityColumn };
}

/** 바뀐 표 한 파일 (ISSUE-1272) — 표로 읽히는 시트만 실린다. 노트로는 가지 않는다(#679 경계). */
export interface GDrivePulledTable {
  id: string;
  title: string;
  mtime: number;
  sheets: GDrivePulledSheet[];
}

export interface GDrivePull {
  /** 다음 known.cursor — changes API 의 start page token. */
  cursor: string;
  /** true 면 커서 이후 계정 변경 0 — 목록·본문 호출 없이 끝났다 (AC4). */
  unchanged: boolean;
  files: GDrivePulledFile[];
  /** 비문서(이미지·바이너리 등) 건수 — 이름·내용은 나르지 않는다 (AC3 · zero-retention 지표 규율). */
  skippedBinaries: number;
  /** 「내가 소유자인가」 칸이 왔는가 (ISSUE-1189) — 무변 묶음에는 없다. false 면 그 소스의 장부를 비운다. */
  viewerKnown?: boolean;
  /** 원본에서 확인한 이 연결의 내 이름 (ISSUE-2080) — 허브가 개인 데이터베이스에 적고 응답에서 뗀다. */
  viewerName?: string;
  /** 바뀐 표 (ISSUE-1272) — known 에 `tables` 를 실은 호출자에게만 온다. */
  tables?: GDrivePulledTable[];
  /** 이번 목록의 표 스탯 전부(파일 id → 수정 시각) — 다음 known.tables 다. 읽지 못한 표는 없다(다음에 다시 본다). */
  tableStats?: Record<string, number>;
}

export interface GDriveKnown {
  cursor: string | null;
  files: Record<string, number>;
  /**
   * 들인 표의 스탯 (ISSUE-1272) — **있으면 호출자가 표를 받는다**(허브 가져오기). 없는 호출자(플러그인)에게는
   * 표가 지금처럼 건너뛴 수로 간다: 받지 않을 표를 내려받지 않는다.
   */
  tables?: Record<string, number>;
  /**
   * 사람이 고른 선택 (ISSUE-1272 AC3) — 파일 id → 시트 이름 → 선택. 있는 시트는 기본값 대신 이것으로 읽는다(다음
   * 가져오기가 기본값으로 되돌리지 않는다). 다시 읽게 하는 것은 호출자 몫이다(스탯을 빼고 커서를 버린다 — api-sources).
   */
  tableChoices?: Record<string, Record<string, GDriveTableChoice>>;
}

const MAX_WALK_DEPTH = 20;

/**
 * 허브 면의 증분 판정 — ① 커서가 있으면 changes 유무만 묻는다: 변경 0 이면 그대로 끝 (AC4).
 * ② 변경이 있거나 첫 수집이면 폴더 트리를 걷고(닻 폴더 아래만), 스탯(modifiedTime)이 known 과
 * 다른 문서만 본문을 읽는다 — 폴더 소속 판정 비용 때문에 변경 유무는 계정 단위로 묻고,
 * 무엇이 변했는지는 목록 재대조가 가린다(본문 호출은 변경분만이라 폭은 같다).
 */
export async function pullGDriveChanges(
  client: GDriveIngestClient,
  folderId: string,
  known: GDriveKnown,
): Promise<GDrivePull> {
  let cursor: string | null = null;
  if (known.cursor !== null) {
    try {
      let changeCount = 0;
      let token: string | undefined = known.cursor;
      let newStart: string | undefined;
      while (token !== undefined) {
        const page: DriveChangesPage = await client.listChanges(token);
        changeCount += page.changeCount;
        newStart = page.newStartPageToken ?? newStart;
        token = page.nextPageToken;
      }
      cursor = newStart ?? known.cursor;
      if (changeCount === 0) return { cursor, unchanged: true, files: [], skippedBinaries: 0 };
    } catch (e) {
      // 커서 만료 (#441) — changes 페이지 토큰은 영원하지 않다: Google 이 410 으로 버린 커서는
      // 영원히 실패라, 그대로 던지면 이 소스의 증분이 영구 불능이다. 첫 수집 꼴로 접는다 —
      // 새 기준점을 받고 전체를 걷되, 본문 호출은 known.files 스탯 대조가 변경분으로 좁힌다.
      if (!(e instanceof GDriveApiError) || e.status !== 410) throw e;
    }
  }
  if (cursor === null) {
    cursor = await client.getStartPageToken(); // 목록보다 먼저 — 걷는 동안의 변경은 다음 수집이 줍는다
  }

  const files: GDrivePulledFile[] = [];
  const tables: GDrivePulledTable[] = [];
  const tableStats: Record<string, number> = {};
  const takesTables = known.tables !== undefined && client.downloadTable !== undefined;
  let skippedBinaries = 0;
  let viewerName: string | null = null;
  let viewerKnown = false; // 「내가 소유자인가」 칸이 한 번이라도 왔는가 — 구 클라이언트는 영영 false 다
  const stack: { id: string; depth: number }[] = [{ id: folderId, depth: 0 }];
  while (stack.length > 0) {
    const folder = stack.pop() as { id: string; depth: number };
    for (const entry of await client.listChildren(folder.id)) {
      const kind = driveEntryKind(entry);
      if (kind === "folder") {
        if (folder.depth + 1 <= MAX_WALK_DEPTH) stack.push({ id: entry.id, depth: folder.depth + 1 });
        continue;
      }
      // 변환 경로가 없는 클라이언트(구판·플러그인 직결)에서는 문서도 건너뛴다 — 닫힌 기본.
      if (
        kind === "skip" ||
        (kind === "document" && client.downloadDocument === undefined) ||
        (kind === "slides" && client.exportSlidesText === undefined) ||
        (kind === "table" && !takesTables)
      ) {
        skippedBinaries += 1;
        continue;
      }
      const mtime = Date.parse(entry.modifiedTime ?? "");
      if (Number.isNaN(mtime)) throw new GDriveError([`파일 수정 시각이 날짜가 아니다: ${entry.id}`]);
      if (kind === "table") {
        // 표 (ISSUE-1272) — 노트 목록(files)에 들지 않는다: 대조 · 추출을 타지 않는다(AC6).
        const outcome = await pullTable(
          client,
          entry,
          mtime,
          (known.tables as Record<string, number>)[entry.id],
          known.tableChoices?.[entry.id] ?? {},
        );
        if (outcome === "skip") skippedBinaries += 1;
        else {
          tableStats[entry.id] = mtime;
          if (outcome === "empty") skippedBinaries += 1;
          else if (outcome !== "unchanged") tables.push(outcome);
        }
        continue;
      }
      const changed = known.files[entry.id] !== mtime;
      // 작성·코멘트 합성 (ISSUE-540) — #529 트래커 꼴 승계: 변경 파일만, 구 클라이언트는 본문 그대로.
      let md: string | null = null;
      let commenters: (string | null)[] | null = null;
      if (changed) {
        let body: string;
        if (kind === "document") {
          // 글자를 못 얻으면(상한 초과·스캔본·깨짐) **목록에서 빼고** 건너뛴 수에 더한다 —
          // 빈 노트를 그래프에 넣지 않는다 (폴더 업로드·플러그인 폴더와 같은 규율).
          const text = await (client.downloadDocument as NonNullable<GDriveIngestClient["downloadDocument"]>)({
            id: entry.id,
            name: entry.name,
            mimeType: entry.mimeType,
          });
          if (text === null) {
            skippedBinaries += 1;
            continue;
          }
          body = text;
        } else if (kind === "slides") {
          const text = await (client.exportSlidesText as NonNullable<GDriveIngestClient["exportSlidesText"]>)(entry.id);
          if (text === null || text.trim().length === 0) {
            skippedBinaries += 1; // 빈 노트를 그래프에 넣지 않는다 — 문서 변환과 같은 규율
            continue;
          }
          body = text;
        } else {
          const text = kind === "doc" ? await client.exportDoc(entry.id) : await client.downloadText(entry.id);
          if (text === null) {
            skippedBinaries += 1;
            continue;
          }
          body = text;
        }
        if (kind === "doc" && isGdocsMachineExport(body)) {
          // 우리가 쓴 동기화 문서 (ISSUE-1282 AC4) — 머리 문단 마커를 frontmatter 마커로 접어 작성·댓글 합성 없이
          // 싣는다: 수집의 isMachineAuthored 가 걸러 노트 0 이고, mtime 은 남아 다음 가져오기가 다시 받지 않는다.
          md = foldGdocsMarker(body);
        } else {
          const comments = client.listComments === undefined ? [] : await client.listComments(entry.id);
          md = sourceIssueMd({ author: entry.owner, body }, comments);
          if (client.listComments !== undefined) commenters = comments.map((c) => selfIf(c.byMe));
        }
      }
      // 참여 꼴 (ISSUE-1189) — 소유자 = 강 · 댓글만 = 약. 「나」는 원본의 `me` 불리언이다(ID · 이름 대조 0).
      if (entry.ownedByMe !== undefined) viewerKnown = true;
      if (entry.ownedByMe === true) viewerName ??= entry.owner ?? null;
      const participation =
        entry.ownedByMe === undefined ? undefined : participationOf(VIEWER_SELF, [selfIf(entry.ownedByMe)], commenters);
      files.push({
        id: entry.id,
        title: stripSourceExt(entry.name),
        mtime,
        md,
        ...(participation === undefined ? {} : { participation }),
      });
    }
  }
  return { cursor, unchanged: false, files, skippedBinaries, viewerKnown, ...(viewerName === null ? {} : { viewerName }), ...(takesTables ? { tables, tableStats } : {}) };
}

/**
 * 표 한 파일 (ISSUE-1272).
 *   - `unchanged` — 스탯이 같다: 받지도 읽지도 않는다(AC4)
 *   - `skip` — 읽지 못했다(상한 · 깨짐): 스탯을 남기지 않아 다음 가져오기가 다시 본다
 *   - `empty` — 읽었는데 표로 읽히는 시트가 없다: 스탯은 남긴다(다시 받아도 같다 — 결정적)
 * 선택은 사람이 고른 것이 있으면 그것(AC3), 없으면 기본값이다(`defaultTableOptions` — 콘솔 첫 제안과 같은 셈).
 * 상한을 넘는 행은 들이지 않고 세어 둔다(AC5).
 * ⚠️ 노드가 0 인 시트도 싣는다 — 잘못 고른 선택(빈 이름 열)으로 노드가 0 이 되어도 시트가 목록에서 사라지면 사람이
 *    고쳐 볼 자리가 없다. 표로 읽히는 시트가 하나도 없을 때만 `empty` 다.
 */
async function pullTable(
  client: GDriveIngestClient,
  entry: DriveEntry,
  mtime: number,
  before: number | undefined,
  choices: Record<string, GDriveTableChoice>,
): Promise<GDrivePulledTable | "unchanged" | "skip" | "empty"> {
  if (before === mtime) return "unchanged";
  let doc: TableDoc | null;
  try {
    doc = await (client.downloadTable as NonNullable<GDriveIngestClient["downloadTable"]>)({
      id: entry.id,
      name: entry.name,
      mimeType: entry.mimeType,
    });
  } catch (e) {
    if (e instanceof GDriveApiError) throw e; // 자격 · 한도 · 단절은 소스의 실패다 — 표 하나의 문제로 접지 않는다
    return "skip"; // 표 읽기의 거절(깨진 xlsx) — 그 파일만 (AC7)
  }
  if (doc === null) return "skip";
  const sheets: GDrivePulledSheet[] = [];
  for (const sheet of doc.sheets) {
    if (!isTabularBlock(mappedBlockOf(sheet))) continue; // 표로 읽히는 시트만 (AC2)
    const picked = parseTableChoice(choices[sheet.name]);
    const choice: GDriveTableChoice = picked ?? (({ orientation, header, entityColumn }) => ({ orientation, header, entityColumn }))(
      defaultTableOptions(sheet, TABLE_MAX_ROWS),
    );
    const plan = planTable(sheet, { ...choice, rowCap: TABLE_MAX_ROWS });
    sheets.push({
      name: sheet.name,
      nodes: plan.nodes,
      rowsTotal: plan.rowsTotal,
      rowsUsed: plan.rowsUsed,
      overCap: plan.overCap,
      choice,
      chosen: picked !== null,
      sample: mappedBlockOf(sheet)
        .slice(0, TABLE_SAMPLE_ROWS)
        .map((row) => row.slice(0, TABLE_SAMPLE_COLUMNS).map((cell) => cell.slice(0, TABLE_SAMPLE_CELL_CHARS))),
    });
  }
  if (sheets.length === 0) return "empty";
  return { id: entry.id, title: stripTableExt(stripSourceExt(entry.name)), mtime, sheets };
}

/** 플러그인 면 — #55 수집 상태에서 known 을 만든다 (커서는 CollectState.cursor 자리). */
export function gdriveKnownOf(state: CollectState, sourceId: string): GDriveKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

/** 끌어온 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function gdrivePulledReader(pull: GDrivePull): SourceReader {
  if (pull.unchanged) {
    throw new GDriveError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  const byPath = new Map(pull.files.map((f) => [gdriveFilePath({ id: f.id, name: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      return [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new GDriveError([`본문이 실려 오지 않은 파일이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}
