// Notion 읽기 수집 경계 (ISSUE-240) — 기존 투영 표면의 역방향 추가라 외부 상시 표면 +0 이다
// (#227 결의 · moayo-hq#279 관행). 수집 경계의 꼴은 #55 가 정했다: 이 모듈은 Notion 을 그
// 경계(SourceReader — 읽기 연산뿐)에 꽂는 변환·판정만 들고, HTTP 는 허브 어댑터 몫이다.
//
// 구조 (AC4): 수집 클라이언트(읽기 연산뿐)는 투영 클라이언트(notion.ts — 쓰기 전용)와 물리적
// 으로 분리돼 서로 import 가 없다 (#55 AC2 규율 그대로) — 자격증명도 별개 kind(`notion-ingest`)
// 라 교차 사용이 꼴부터 막힌다. 투영의 되읽기 0 증명(스펙 AC27)과 쌍대로, 수집 쪽에는 쓰기
// 연산 자체가 없다.
import { PENDING_STAT, type CollectState, type VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";

export class NotionIngestError extends Error {
  constructor(readonly problems: string[]) {
    super(`Notion 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "NotionIngestError";
  }
}

// ---- API 버전 핀 · 레이트리밋 — 투영(notion.ts)과 같은 값이지만 import 하지 않는다:
// 수집·투영의 물리 분리(#55 AC2)가 상수 공유보다 비싸다. 버전 업은 두 모듈을 함께 올린다 ----

export const NOTION_INGEST_API_VERSION = "2022-06-28";
/** 평균 3 rps 준수 — 어댑터는 호출 간격을 이 아래로 좁히지 않는다 (투영과 같은 핀). */
export const NOTION_INGEST_MIN_INTERVAL_MS = 334;

// 전송 오류 — 어댑터가 상태 코드와 Retry-After 를 실어 던진다 (전송 단절은 status 0).
export class NotionIngestApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "NotionIngestApiError";
  }
}

// ---- 기계 자리의 표지 (AC3) — 투영이 만든 페이지는 본문 마커가 없다: 유일한 구조 표지는
// 부모 DB 의 제목이다 (허브 notion-http.ts 의 NODES_DB_TITLE·EDGES_DB_TITLE — 드리프트는
// 허브 테스트가 동일성 검사로 막는다). 그 DB 아래 페이지는 **통째 제외**다 — 사용자가
// 투영 행 페이지를 편집해도 재수집 0 (에코 차단) ----

export const NOTION_MACHINE_DB_TITLES = ["OntoFlow Nodes", "OntoFlow Edges"] as const;

export function isMachineDbTitle(title: string): boolean {
  return (NOTION_MACHINE_DB_TITLES as readonly string[]).includes(title);
}

// ---- 클라이언트 경계 — 읽기 연산 셋뿐이다 (AC4 의 구조 증명: 쓰기 연산이 없다) ----

export interface NotionPageStat {
  id: string;
  title: string;
  /** last_edited_time — 증분 선별(AC2)의 유일한 기준이다. */
  lastEdited: string;
  /** 부모 — DB 행 페이지면 그 DB 가 기계 자리인지 판별(AC3)의 입력이다. */
  parent: { kind: "database"; databaseId: string } | { kind: "other" };
  /** 작성자 표시 이름 (ISSUE-540) — user id 해석은 어댑터 몫(세션 캐시). 구 클라이언트는 부재. */
  createdBy?: string | null;
  /** 작성자의 사용자 id (ISSUE-1189) — 참여 대조의 재료다. 표시 이름으로 대조하지 않는다. */
  createdById?: string | null;
  /** 사람 속성(people)에 걸린 사용자 id (ISSUE-1189) — 목록 응답 동승분: 추가 호출 0. */
  peopleIds?: string[];
}

/** 페이지 코멘트 한 건 (ISSUE-540) — rich_text 는 어댑터가 평문으로 눕혀 싣는다. */
export interface NotionIngestComment {
  author: string | null;
  authorId?: string | null;
  createdAt: string;
  bodyMd: string;
}

/** 본문 블록의 수집 꼴 — 어댑터가 rich_text 를 평문으로 눕혀 싣는다 (주석·색은 버린다). */
export interface NotionIngestBlock {
  type: string;
  text: string;
  /** to_do 블록만. */
  checked?: boolean;
  /** code 블록만. */
  language?: string;
  /** 이 블록에서 멘션된 사용자 id (ISSUE-1189) — rich_text 의 user 멘션. 본문에는 평문 이름만 간다. */
  mentionedUserIds?: string[];
  /** table_row 블록만 — 칸마다 평문. */
  cells?: string[];
  /** table 블록만 — 첫 행이 머리글인가. */
  headerRow?: boolean;
  /** 안쪽 블록 — 토글 · 표의 행 · 다단 · 들여쓴 글. 하위 페이지와 데이터베이스는 목록이 따로 주므로 싣지 않는다. */
  children?: NotionIngestBlock[];
}

// 읽기 연산 셋뿐이다 — 통합에 공유된 페이지 목록(search 는 공유분만 돌려준다 — AC1 의
// 구조 근거) · 페이지 본문 블록 · DB 제목(기계 자리 판별).
export interface NotionIngestClient {
  listPages(): Promise<NotionPageStat[]>;
  getPageBlocks(pageId: string): Promise<NotionIngestBlock[]>;
  databaseTitle(databaseId: string): Promise<string>;
  /** 페이지 코멘트 (ISSUE-540) — **변경 페이지에만** 불린다. 선택 구현 — 없으면 코멘트 절 없이 간다. */
  listComments?(pageId: string): Promise<NotionIngestComment[]>;
  /**
   * 이 연결의 나 (ISSUE-1189) — 로그인 연결이면 연결한 사람의 사용자 id. 워크스페이스 소유 토큰(붙여 넣은
   * 내부 연결)은 「사람」이 아니라 null 이다 — 그 연결로는 참여를 가릴 수 없다(닫힌 기본).
   */
  viewerId?(): Promise<string | null>;
}

// ---- 블록 → md 정규화 (AC5 입력 꼴) — 추출 입력으로 충분한 평문 md 를 얻는 보수 변환이다 ----

const HEADING_DEPTH: Record<string, number> = { heading_1: 1, heading_2: 2, heading_3: 3 };

const LIST_TYPES: ReadonlySet<string> = new Set(["bulleted_list_item", "numbered_list_item", "to_do"]);

const tableRowMd = (cells: readonly string[]): string => `| ${cells.map((c) => c.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`;

/** 안쪽 블록의 줄 — 목록 아래는 들여 쓰고, 인용 아래는 인용으로, 나머지(토글 · 다단 · 동기화 블록)는 같은 깊이로 편다. */
function childLines(block: NotionIngestBlock): string[] {
  const children = block.children ?? [];
  if (children.length === 0) return [];
  const lines = blockLines(children).flatMap((l) => l.split("\n"));
  if (LIST_TYPES.has(block.type)) return lines.map((l) => `  ${l}`);
  if (block.type === "quote" || block.type === "callout") return lines.map((l) => `> ${l}`);
  if (block.type === "table" && block.headerRow === true) {
    lines.splice(1, 0, `|${" --- |".repeat(children[0]?.cells?.length ?? 1)}`);
  }
  return lines;
}

function blockLines(blocks: readonly NotionIngestBlock[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    const depth = HEADING_DEPTH[block.type];
    if (depth !== undefined) {
      lines.push(`${"#".repeat(depth)} ${block.text}`);
    } else if (block.type === "bulleted_list_item") {
      lines.push(`- ${block.text}`);
    } else if (block.type === "numbered_list_item") {
      lines.push(`1. ${block.text}`);
    } else if (block.type === "to_do") {
      lines.push(`- [${block.checked === true ? "x" : " "}] ${block.text}`);
    } else if (block.type === "quote" || block.type === "callout") {
      lines.push(`> ${block.text}`);
    } else if (block.type === "code") {
      lines.push(`\`\`\`${block.language ?? ""}\n${block.text}\n\`\`\``);
    } else if (block.type === "divider") {
      lines.push("---");
    } else if (block.type === "table_row") {
      lines.push(tableRowMd(block.cells ?? []));
    } else {
      // paragraph 포함 나머지 — 평문 그대로. 모르는 블록도 텍스트가 실렸으면 버리지 않는다.
      lines.push(block.text);
    }
    lines.push(...childLines(block));
  }
  return lines;
}

export function notionBlocksToMd(blocks: readonly NotionIngestBlock[]): string {
  const text = blockLines(blocks)
    .join("\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text === "" ? "" : `${text}\n`;
}

/** 안쪽 블록까지 — 멘션된 사용자 id 전부. */
const mentionedIn = (blocks: readonly NotionIngestBlock[]): string[] =>
  blocks.flatMap((b) => [...(b.mentionedUserIds ?? []), ...mentionedIn(b.children ?? [])]);

// ---- 증분 수집 (AC2) — 변경 페이지만 본문을 읽고, 기계 DB 페이지는 통째 뺀다 (AC3) ----

/** 노트 경로의 꼴 — API 소스 공통 (sources.ts sourceEntryPath): `<페이지id>/<제목>.md`. */
export function notionPagePath(page: { id: string; title: string }): string {
  return sourceEntryPath(page);
}

export interface NotionPulledPage {
  id: string;
  title: string;
  /** last_edited_time 의 epoch ms — #55 수집 상태의 mtime 자리. */
  mtime: number;
  /** 변경분만 md 가 실린다 — 무변 페이지는 본문 호출 0 (AC2). */
  md: string | null;
  /** 호출자의 참여 꼴 (ISSUE-1189) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface NotionPull {
  pages: NotionPulledPage[];
  /** 이 연결의 나를 알았는가 (ISSUE-1189). */
  viewerKnown?: boolean;
  /** 원본에서 확인한 이 연결의 내 이름 (ISSUE-2080) — 허브가 개인 데이터베이스에 적고 응답에서 뗀다. */
  viewerName?: string;
  /**
   * 목록에서 빠진 기지 페이지를 지운다 (ISSUE-1209) — 허브가 **워크스페이스 문맥의 당김**에만 싣는다.
   * 부재(개인 문맥 · 구 허브)는 종전대로 남긴다. 판정은 허브 한 곳이고 읽는 쪽은 이 표지만 따른다.
   */
  dropUnlisted?: boolean;
  /** 안쪽 블록까지 읽은 묶음이다. 부재 = 옛 허브(첫 단계만) — 받는 쪽이 「읽었다」고 적지 않는다. */
  nested?: true;
}

/**
 * 허브 면의 증분 판정 (AC2) — 목록 1회 + 변경 페이지 수만큼 본문 호출. known 은 플러그인이
 * #55 수집 상태에서 만든 {페이지id → mtime} 이다. 기계 DB(투영 산출 자리) 아래 페이지는
 * 목록 단계에서 **통째 제외**된다 (AC3) — DB 제목 조회는 DB 당 1회 캐시다. 산출은 응답에만
 * 실린다 — 버퍼 밖 저장 0.
 */
export async function pullNotionPages(
  client: NotionIngestClient,
  known: Record<string, number>,
): Promise<NotionPull> {
  const stats = await client.listPages();
  const me = await viewerIdOf(client);
  const machineDb = new Map<string, boolean>();
  const pages: NotionPulledPage[] = [];
  for (const stat of stats) {
    if (stat.parent.kind === "database") {
      const dbId = stat.parent.databaseId;
      if (!machineDb.has(dbId)) machineDb.set(dbId, isMachineDbTitle(await client.databaseTitle(dbId)));
      if (machineDb.get(dbId) === true) continue; // 에코 차단 (AC3) — 본문 호출조차 없다
    }
    const mtime = Date.parse(stat.lastEdited);
    if (Number.isNaN(mtime)) throw new NotionIngestError([`페이지 수정 시각이 날짜가 아니다: ${stat.id}`]);
    const changed = known[stat.id] !== mtime;
    // 작성·코멘트 합성 (ISSUE-540) — #529 트래커 꼴 승계: 변경 페이지만, 구 클라이언트는 본문 그대로.
    let md: string | null = null;
    // 참여 꼴 (ISSUE-1189) — 강 = 작성자 · 사람 속성 · 본문 멘션, 약 = 댓글만. 멘션과 댓글은 본문을 읽은
    // 페이지에서만 안다: 무변 페이지는 작성자 · 사람 속성으로 강이 아니면 적어 둔 값을 그대로 둔다.
    const strong: (string | null | undefined)[] = [stat.createdById, ...(stat.peopleIds ?? [])];
    let commenters: (string | null | undefined)[] | null = null;
    if (changed) {
      const comments = client.listComments === undefined ? [] : await client.listComments(stat.id);
      const blocks = await client.getPageBlocks(stat.id);
      md = sourceIssueMd({ author: stat.createdBy, body: notionBlocksToMd(blocks) }, comments);
      strong.push(...mentionedIn(blocks));
      commenters = comments.map((c) => c.authorId);
    }
    const participation = participationOf(me, strong, commenters);
    pages.push({
      id: stat.id,
      title: stat.title,
      mtime,
      md,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  const mine = me === null ? undefined : stats.find((s) => s.createdById === me && s.createdBy != null)?.createdBy;
  return { pages, viewerKnown: me !== null, ...(mine == null ? {} : { viewerName: mine }), nested: true };
}

/** 다시 읽은 페이지의 노트 — 추출이 무료다. 보류되거나 끊겨 다음 가져오기로 넘어가도, 사용자가 고치기 전까지는 그대로 무료다. */
export function notionRereadNotes(state: CollectState): string[] {
  return Object.keys(state.files).filter((note) => state.nestedReread?.[note.split(":/")[1]?.split("/")[0] ?? ""] !== undefined);
}

/**
 * 한 번에 다시 읽는 옛 페이지 수 — 첫 단계만 읽은 페이지는 수정되지 않아도 한 번 다시 읽는다. 호출이 초당 3회라 나눠 읽는다.
 */
export const NOTION_REREAD_PER_PULL = 100;

/**
 * 다시 읽기를 켠 known 맵 — 첫 단계만 읽은 페이지를 최근 것부터 정한 수만큼 뺀다(= 다시 읽는다).
 * ⚠️ 허브 가져오기만 쓴다: 다시 읽은 페이지의 추출이 무료인 길이 거기뿐이다(`notionRereadNotes`). 플러그인은 수정된 페이지만 읽는다.
 */
export function notionKnownStatsOf(state: CollectState, sourceId: string): Record<string, number> {
  const known = sourceKnownStats(state, sourceId);
  const shallow = Object.entries(known)
    .filter(([id, mtime]) => mtime >= 0 && state.nestedRead?.[id] !== mtime)
    .sort((a, b) => b[1] - a[1])
    .slice(0, NOTION_REREAD_PER_PULL);
  for (const [id] of shallow) delete known[id];
  return known;
}

/**
 * 끌어온 묶음을 #55 경계(SourceReader)로 편다 — collectSource 가 그대로 돌아 디프·메아리
 * 차단·상태 갱신 전부 파일 소스와 같은 꼴이다. 단 하나가 다르다 (AC6): reconcile 은 「목록에서
 * 사라짐 = 삭제」인데, Notion 에서 사라짐은 **공유 해제**다(삭제와 API 로 구별 불가 — 둘 다
 * search 에서 빠진다). 그래서 목록에 없는 기지(旣知) 페이지를 수집 상태의 옛 스탯 **그대로**
 * 유령 항목으로 세운다 — reconcile 에는 무변으로 보여 갱신도 삭제도 없다: 신규 갱신 중단 +
 * 기수집 그래프 잔존. 기계 DB 로 옮겨진 페이지(AC3 제외)도 같은 길로 남는다.
 *
 * ⭕ **워크스페이스 문맥은 반대다** (ISSUE-1209 — Henry 판정 2026-12-05 · #240 AC6 을 그 문맥에 한해 개정):
 * 묶음이 `dropUnlisted` 를 싣고 오면 유령을 세우지 않는다 — 목록 부재 = 삭제로 reconcile 이 그 페이지
 * 유래를 걷는다. 권한을 잃은 문서가 그래프에 남지 않아야 하는 자리라서다(#1187 AC1). 삭제와 공유 해제를
 * 가릴 수 없다는 사정은 같고, 그 문맥에서는 둘 다 「지운다」가 답이다. 기계 DB 로 옮겨진 페이지도 함께
 * 걷힌다(목록에 없다는 점에서 구별되지 않는다 — 우리 투영 산출이라 원본으로 남길 까닭도 없다).
 * 목록 호출이 실패(401 · 5xx · 429)하면 묶음 자체가 없어 여기 오지 않는다 — 삭제 0.
 */
export function notionPulledReader(pull: NotionPull, state: CollectState, sourceId: string): SourceReader {
  const byPath = new Map(pull.pages.map((p) => [notionPagePath(p), p]));
  const pulledIds = new Set(pull.pages.map((p) => p.id));
  const prefix = `${sourceId}:/`;
  const ghosts: VaultFileStat[] = [];
  for (const [path, f] of Object.entries(state.files)) {
    if (pull.dropUnlisted === true) break; // 워크스페이스 문맥 — 유령 0 (ISSUE-1209)
    if (!path.startsWith(prefix)) continue;
    const rel = path.slice(prefix.length);
    const id = rel.split("/")[0];
    if (id === undefined || id === "" || pulledIds.has(id)) continue;
    ghosts.push({ path: rel, mtime: f.mtime, size: f.size });
  }
  if (pull.nested === true) {
    // 수정 시각이 그대로인데 본문이 온 페이지(다시 읽기)는 대기 표지로 바꿔 대조가 읽게 한다. 차이는 옛 본문과 낸다.
    const reread = pull.pages.filter((p) => state.nestedReread?.[p.id] === p.mtime).map((p) => [p.id, p.mtime] as const);
    for (const [rel, page] of byPath) {
      const f = state.files[`${prefix}${rel}`];
      if (page.md !== null && f !== undefined && f.mtime === page.mtime) {
        state.files[`${prefix}${rel}`] = { mtime: PENDING_STAT, size: PENDING_STAT, body: f.body };
        reread.push([page.id, page.mtime]);
      }
    }
    state.nestedReread = Object.fromEntries(reread);
    const kept = Object.entries(state.nestedRead ?? {}).filter(([id]) => pulledIds.has(id));
    const read = pull.pages.filter((p) => p.md !== null).map((p) => [p.id, p.mtime] as const);
    // 목록에 없는 페이지는 다시 읽을 길이 없다 — 읽은 것으로 적어 다시 읽기의 자리를 차지하지 않게 한다.
    const unlisted = ghosts.map((g) => [String(g.path.split("/")[0]), g.mtime] as const);
    state.nestedRead = Object.fromEntries([...kept, ...read, ...unlisted]);
  }
  return {
    async list(): Promise<VaultFileStat[]> {
      // size 는 상수 0 — search 목록에 본문 크기가 없어 증분 선별은 mtime 만으로 선다.
      const live = [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
      return [...live, ...ghosts];
    },
    async read(path: string): Promise<string> {
      const page = byPath.get(path);
      if (!page || page.md === null) {
        throw new NotionIngestError([`본문이 실려 오지 않은 페이지다 — known 맵과 수집 상태가 어긋난다: ${path}`]);
      }
      return page.md;
    },
  };
}
