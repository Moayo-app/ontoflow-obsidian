// 업무 보드 수집 — Trello(ISSUE-1385) · 두레이(ISSUE-1386) · ClickUp(ISSUE-1387) · Microsoft Teams 채널(ISSUE-1404). 판정 #1384.
//
// 넷은 증분의 꼴이 같아 수집기가 하나다: 목록을 통째로 걷고(항목마다 수정 시각이 온다) 지난 수집과 시각이
// 다른 항목만 본문과 댓글을 읽는다. 커서가 없어 목록 부재 = 삭제가 매번 선다.
// 서비스마다 다른 것은 읽기 클라이언트(허브 board-http.ts)뿐이고, 그 경계에는 읽기 연산밖에 없다.
//
// ⚠️ 댓글만 달려도 수정 시각이 움직이는지 — Trello 는 `dateLastActivity` 라 움직인다. 두레이 `updatedAt` 과
//    ClickUp `date_updated` 는 문서에 없다: 켜기 전에 실호출로 확인한다(아니면 댓글만 달린 항목을 놓친다).
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, viewerIdOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceIssueComment, type SourceReader } from "./sources.js";
import { assertPersonalSolo, type PersonalSoloFacts } from "./personal-solo.js";

/** `msmail`(회사 메일 · ISSUE-2091)은 당김 묶음의 꼴만 같다 — 모으는 규칙은 company-mail.ts 에 있다. */
export const BOARD_KINDS = ["trello", "dooray", "clickup", "teams", "msmail"] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

export function isBoardKind(v: string): v is BoardKind {
  return (BOARD_KINDS as readonly string[]).includes(v);
}

export class BoardError extends Error {
  constructor(readonly problems: string[]) {
    super(`업무 보드 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "BoardError";
  }
}

export class BoardApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "BoardApiError";
  }
}

/** 닻의 꼴 — 보드(16진 24자) · 프로젝트(숫자) · 목록(숫자) · 채널(`<팀 id>:<채널 id>`). 꼴 검사는 URL 경로 주입을 막는 문이기도 하다. */
const ANCHOR_SHAPE: Readonly<Record<BoardKind, RegExp>> = {
  trello: /^[0-9a-f]{24}$/,
  dooray: /^\d{1,32}$/,
  clickup: /^\d{1,32}$/,
  teams: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:19:[\w-]{1,128}@thread\.(?:tacv2|skype)$/,
  msmail: /^mailbox$/, // 메일함 전체 — 뺄 곳은 자격증명이 든다(mail-skips.ts)
};

export function parseBoardAnchor(kind: BoardKind, raw: string): string | null {
  const trimmed = raw.trim();
  return ANCHOR_SHAPE[kind].test(trimmed) ? trimmed : null;
}

export interface BoardItem {
  id: string;
  title: string;
  /** 수정 시각(ms) — 지난 수집과 같으면 본문을 다시 읽지 않는다. */
  mtime: number;
  /** 강한 참여(만든 사람 · 담당자 · 지켜보는 사람)의 사용자 id — 이름이 아니다 (ISSUE-1177). */
  strongIds: string[];
  /** 만든 사람의 사용자 id — 목록이 알려 주는 도구만(ClickUp) 싣는다. 없으면 혼자 쓰는 도구 길이 `authorOf` 로 묻는다 (ISSUE-1692). */
  authorId?: string | null;
}

export interface BoardItemBody {
  /** 표시 이름 — Trello 는 언제나 비운다(이름을 14일 넘게 저장하면 주기 조회 · 삭제 의무가 생긴다). Teams 도 비운다(#1404 — 채널 참여자의 이름을 개념으로 뽑지 않는다). */
  author: string | null;
  assignees: string[];
  body: string;
  comments: (SourceIssueComment & { authorId: string | null })[];
}

export interface BoardClient<T extends BoardItem = BoardItem> {
  /** 닻 하나의 항목 전부 — 쪽 소비는 어댑터 몫. `known` 은 지난 수집에 들인 항목이다(Teams 가 퇴사자의 글을 지키는 데 쓴다). */
  list(anchor: string, known?: Readonly<Record<string, number>>): Promise<T[]>;
  /** 본문과 댓글 — 새 항목과 바뀐 항목에만 불린다. */
  read(anchor: string, item: T): Promise<BoardItemBody>;
  viewerId?(): Promise<string | null>;
  /** 닻이 이 계정의 목록에서 사라졌는가 — 토큰이 살아 있을 때만 답하고, 아니면 던진다 (Teams). */
  closed?(anchor: string): Promise<boolean>;
  /** 혼자 쓰는 도구 길의 조건 사실 (ISSUE-1692) — 선택 구현: 없거나 던지면 「확인하지 못했다」다. */
  personalFacts?(anchor: string): Promise<PersonalSoloFacts>;
  /** 만든 사람 — 목록에 없는 도구(Trello)만. 모르면 null 이고, 모르는 항목은 본인 글로 치지 않는다. */
  authorOf?(anchor: string, item: T): Promise<string | null>;
}

export interface BoardPullOptions {
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 조건을 먼저 확인하고 본인이 쓴 글만 읽는다. */
  personal?: boolean;
  /** 회사나 기관 이메일 계정의 처분 권한 확인을 받은 연결. */
  ownerAttested?: boolean;
}

export interface BoardPulledItem {
  id: string;
  title: string;
  mtime: number;
  /** 변경분만 실린다. */
  md: string | null;
  participation?: Participation;
}

export interface BoardPull {
  /** 커서가 없어 언제나 거짓 — 당김 묶음의 공통 칸이다. */
  unchanged: false;
  items: BoardPulledItem[];
  viewerKnown: boolean;
  /** 접근권 상실 (ISSUE-1175) — 항목 0 과 함께 선다: 대조가 그 채널 유래를 전부 걷는다. Teams 만. */
  accessLost?: true;
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 본인이 쓰지 않아 건너뛴 항목과 댓글의 수. */
  othersSkipped?: number;
  /** 읽지 않고 그대로 두는 항목 — 전에 가져온 것은 지우지 않는다. */
  kept?: string[];
  /** 회사 메일만 — 답장과 그 답장이 가리키는 메일 (ISSUE-2097). */
  replies?: Record<string, string>;
}

export interface BoardKnown {
  files: Record<string, number>;
  /** Teams 만 — 마지막으로 확인한 날(UTC `YYYY-MM-DD`). */
  cursor?: string | null;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228). */
  accessLost?: boolean;
}

/** 작성자 이름이 하나도 없는 댓글(Trello · Teams)은 시각만 머리글로 둔다 — 「알 수 없음」이 개념으로 뽑히지 않게. */
function bodyMd(kind: BoardKind, b: BoardItemBody): string {
  if (kind !== "trello" && kind !== "teams") return sourceIssueMd(b, b.comments);
  if (b.comments.length === 0) return b.body;
  return [b.body, "", "## 코멘트", ...b.comments.flatMap((c) => ["", `### ${c.createdAt}`, "", c.bodyMd])].join("\n");
}

export async function pullBoardChanges(
  kind: BoardKind,
  client: BoardClient,
  rawAnchor: string,
  known: BoardKnown,
  options: BoardPullOptions = {},
): Promise<BoardPull> {
  const anchor = parseBoardAnchor(kind, rawAnchor);
  if (anchor === null) throw new BoardError(["가져올 대상의 꼴이 어긋난다 — 다시 연결해 주세요"]);
  // 혼자 쓰는 도구 길 (ISSUE-1692) — 조건 확인이 첫 문이다: 깨졌거나 확인하지 못하면 여기서 멈추고 목록 · 본문 요청은 0 이다.
  const mine = options.personal === true ? await assertPersonalSolo(client.personalFacts?.bind(client), anchor, options.ownerAttested === true) : null;
  const before = known.files ?? {};
  const listed = await client.list(anchor, before);
  const me = await viewerIdOf(client);
  const items: BoardPulledItem[] = [];
  let othersSkipped = 0;
  const kept: string[] = [];
  for (const item of listed) {
    if (!Number.isFinite(item.mtime)) throw new BoardError([`수정 시각이 날짜가 아니다: ${item.id}`]);
    const changed = before[item.id] !== item.mtime;
    // 본인이 만들지 않은 항목은 본문도 댓글도 읽지 않는다. 바뀌지 않은 항목은 전에 본인 글이라 들인 것이라 묻지 않는다.
    // 전에 가져온 것은 그대로 둔다(이미 만든 그래프는 남는다 — #1459). 만든 사람을 모르면 본인 글로 치지 않는다.
    if (mine !== null && changed) {
      const author = item.authorId !== undefined ? item.authorId : client.authorOf === undefined ? null : await client.authorOf(anchor, item);
      if (author !== mine) {
        othersSkipped += 1;
        if (before[item.id] !== undefined) kept.push(item.id);
        continue;
      }
    }
    const all = changed ? await client.read(anchor, item) : null;
    const read = all === null || mine === null ? all : { ...all, comments: all.comments.filter((c) => c.authorId === mine) };
    if (all !== null && read !== null) othersSkipped += all.comments.length - read.comments.length;
    const participation = participationOf(me, item.strongIds, read === null ? null : read.comments.map((c) => c.authorId));
    items.push({
      id: item.id,
      title: item.title,
      mtime: item.mtime,
      md: read === null ? null : bodyMd(kind, read),
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { unchanged: false, items, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

export type TeamsPull = (BoardPull | { unchanged: true; items: BoardPulledItem[] }) & { cursor: string | null };

/** Teams — Microsoft 는 변경 확인을 자원당 하루 한 번만 허용한다. 오늘 이미 확인한 채널은 부르지 않는다. */
export async function pullTeamsChanges(client: BoardClient, anchor: string, known: BoardKnown, now: string): Promise<TeamsPull> {
  const cursor = now.slice(0, 10);
  if (known.cursor === cursor) return { unchanged: true, items: [], cursor };
  try {
    return { ...(await pullBoardChanges("teams", client, anchor, known)), cursor };
  } catch (e) {
    // 403 · 404 하나로 지우지 않는다 — 이 계정의 팀과 채널 목록에서 사라졌을 때만 접근권 상실이다.
    if (!(e instanceof BoardApiError) || (e.status !== 403 && e.status !== 404)) throw e;
    if (client.closed === undefined || !(await client.closed(anchor))) throw e;
    // 처음부터 못 읽은 채널은 실패로 드러나야 한다 (#1173 AC4).
    if (Object.keys(known.files ?? {}).length === 0 && known.accessLost !== true) throw e;
    return { unchanged: false, items: [], viewerKnown: true, accessLost: true, cursor: null };
  }
}

export function boardKnownOf(state: CollectState, sourceId: string): BoardKnown {
  return { files: sourceKnownStats(state, sourceId), cursor: typeof state.cursor === "string" ? state.cursor : null };
}

export function boardPulledReader(pull: BoardPull, state?: CollectState, sourceId = "board"): SourceReader {
  // 꼴이 어긋난 응답을 빈 목록으로 읽으면 전체 삭제가 된다 — 명시 거부.
  if (!Array.isArray(pull.items)) throw new BoardError(["당김 응답의 꼴이 어긋난다"]);
  const byPath = new Map(pull.items.map((f) => [sourceEntryPath({ id: f.id, title: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      const listed = [...byPath].map(([path, f]) => ({ path, mtime: f.mtime, size: 0 }));
      // 혼자 쓰는 도구 길이 건너뛴 항목(ISSUE-1692) — 전에 가져온 것은 지우지 않는다.
      const keep = state === undefined ? [] : keptEntryStats(state, sourceId, pull.kept).filter((k) => !byPath.has(k.path));
      return [...listed, ...keep];
    },
    async read(path: string): Promise<string> {
      const md = byPath.get(path)?.md ?? null;
      if (md === null) throw new BoardError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      return md;
    },
  };
}
