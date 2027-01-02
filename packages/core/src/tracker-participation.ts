// 트래커 지식의 참여 꼴 (ISSUE-1177 — #1167 판정, Henry 2026-12-05 「댓글도 센다 하지만 가중치로
// 담당자나 보고자 등과의 차이는 둔다」)
//
// ⭐ 프로젝트를 통째로 받는 트래커 소스에서 「그 티켓이 내 데이터베이스에 있다」는 「내가 안다」가
//    아니다. 트래커 티켓에서 온 지식은 보유가 아니라 **참여**로 센다:
//    강 = 담당자 · 작성자(Jira 는 보고자) · 협업자(Asana followers · Linear subscribers)
//    약 = 댓글만 단 사람
//    참여하지 않은 사람은 그 티켓으로는 지자가 아니다.
// ⭐ 사람 대조는 표시 이름이 아니라 **소스 사용자 ID** 다 — 당김이 「이 연결의 나」를 원본에 묻고
//    항목마다 호출자의 참여 꼴을 싣는다. 나를 알 수 없으면 아무것도 싣지 않는다(닫힌 기본 — AC9).
// ⚠️ 대상은 **티켓**이다. 같은 연결로 오는 문서(GitLab 위키 · Confluence 페이지)는 문서류라 이 규칙
//    밖이다(이슈 비범위 「문서류 소스 증거의 가중치」) — `isTicketNotePath` 가 그 경계다.
// ⚠️ 이 파일은 **임포트가 0** 이다 — 수집 모듈들이 물어 플러그인 공개 미러의 빌드 폐쇄에 든다.

export type Participation = "strong" | "weak" | "none";

type Id = string | number | null | undefined;
const same = (a: Id, me: string): boolean => a !== null && a !== undefined && String(a) === me;

/**
 * 호출자의 참여 꼴.
 * - `me` 가 null(나를 알 수 없다) → undefined: 싣지 않는다.
 * - 강한 칸에 내가 있으면 "strong".
 * - 댓글을 읽지 않은 항목(`commentAuthorIds` null — 무변 항목)은 강이 아니면 undefined: 전에 적어 둔
 *   값을 그대로 둔다(댓글 유무를 모르는 채 「없음」으로 덮지 않는다).
 * - 댓글 작성자에 내가 있으면 "weak", 없으면 "none".
 */
export function participationOf(
  me: string | null,
  strongIds: readonly Id[],
  commentAuthorIds: readonly Id[] | null,
): Participation | undefined {
  if (me === null) return undefined;
  if (strongIds.some((id) => same(id, me))) return "strong";
  if (commentAuthorIds === null) return undefined;
  return commentAuthorIds.some((id) => same(id, me)) ? "weak" : "none";
}

/**
 * 「이 연결의 나」 — 실패는 전부 null 로 접는다: 나를 못 읽는 것(권한 밖 · 구 조립)이 수집을 세울
 * 일은 아니다. 토큰이 죽었다면 바로 다음 호출이 같은 오류를 제 꼴로 낸다.
 */
export async function viewerIdOf(client: { viewerId?(): Promise<string | null> }): Promise<string | null> {
  if (client.viewerId === undefined) return null;
  try {
    const id = await client.viewerId();
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

const TICKET_SOURCE_IDS: readonly string[] = ["github", "linear", "asana", "jira", "trello", "dooray", "clickup", "teams"];

/**
 * 노트 경로(`<소스id>:/<항목id>/….md`)가 트래커 **티켓**의 것이면 참여 장부의 열쇠
 * (`<소스id>:/<항목id>`)를, 아니면 null 을 돌려준다.
 * GitLab 은 이슈(`i-…`)만이다 — 위키(`w-…`)는 문서다. Confluence 는 여기 없다.
 */
export function ticketKeyOfNote(note: string): string | null {
  const sep = note.indexOf(":/");
  if (sep <= 0) return null;
  const source = note.slice(0, sep);
  const item = note.slice(sep + 2).split("/")[0] ?? "";
  if (item === "") return null;
  const ticket =
    TICKET_SOURCE_IDS.includes(source) || source.startsWith("github--") || (source === "gitlab" && item.startsWith("i-"));
  return ticket ? `${source}:/${item}` : null;
}

/**
 * 문서류 소스 (ISSUE-1189 — #1182 판정 「글의 작성자, 코멘트나 본문에 연결된 사용자」). 문서류에서 온
 * 지식도 보유가 아니라 참여로 센다: 강 = 작성자(소유자) · 본문에 연결된 사용자(멘션 · 사람 속성),
 * 약 = 댓글만 단 사람. ⚠️ 강약의 칸 배정은 이슈의 제안이다(Henry 판정 전).
 * 사람 칸을 주지 않는 소스(Dropbox · OneNote · Evernote)는 장부가 서지 않는다 — 그 문서는 누구의
 * 지자 판정에도 쓰이지 않는다(AC4). Confluence · GitLab 위키는 이 목록 밖이다(종전대로 보유).
 */
// Google Calendar (ISSUE-1281) — 일정도 참여로 센다: 주최자 · 참석자 = 강 · 그 밖 = 없음.
const DOCUMENT_SOURCE_IDS: readonly string[] = ["notion", "gdrive", "onedrive", "dropbox", "onenote", "evernote", "gcal", "mscal"];

/** 노트 경로가 문서류 소스의 것이면 참여 장부의 열쇠를, 아니면 null 을 돌려준다. */
export function documentKeyOfNote(note: string): string | null {
  const sep = note.indexOf(":/");
  if (sep <= 0) return null;
  const source = note.slice(0, sep);
  const item = note.slice(sep + 2).split("/")[0] ?? "";
  if (item === "" || !DOCUMENT_SOURCE_IDS.includes(source)) return null;
  return `${source}:/${item}`;
}

/** 참여로 세는 노트(트래커 티켓 · 문서류)의 장부 열쇠 — 그 밖(vault · 업로드)은 null. */
export const participationKeyOfNote = (note: string): string | null => ticketKeyOfNote(note) ?? documentKeyOfNote(note);

/**
 * 「내가 했는가」 불리언만 주는 소스(Drive 의 `me`)를 `participationOf` 의 ID 대조에 얹는 표지.
 * 원본이 사용자 ID 를 주지 않아도(Drive 댓글 작성자) 표시 이름으로 대조하지 않는다.
 */
export const VIEWER_SELF = "me";
export const selfIf = (mine: boolean | undefined): string | null => (mine === true ? VIEWER_SELF : null);

/** 참여 장부의 열쇠 — `ticketKeyOfNote` 와 같은 꼴을 쓰는 쪽(당김)에서 만든다. */
export const participationKey = (sourceId: string, itemId: string): string => `${sourceId}:/${itemId}`;

/** 당김 묶음이 실어 보내는 참여 꼴 — 수집 라우트가 멤버 스키마에 적고 응답에서는 뗀다. */
export interface PulledParticipation {
  /** false 면 나를 알 수 없었다 — 그 소스의 장부를 비운다(닫힌 기본). */
  viewerKnown?: boolean;
  items: readonly { id: string; participation?: Participation }[];
}
