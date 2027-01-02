// 노트의 정한 날 (ISSUE-1655) — 「노트에서 정한 것」(ISSUE-1443)의 날짜 규칙 가운데 노트 단위의 두 단계.
// 의존 0 인 따로 된 파일이다: 로컬 MCP 가 관계마다 출처 노트의 날을 실을 때 이 규칙만 들이고 추출 엔진 쪽은 들이지 않는다.
//
// 본문에 흩어진 날짜는 보지 않는다(마감일 · 다음 회의일일 수 있다). 고친 날 · 가져온 날도 보지 않는다 —
// 옛 노트의 오타를 고치면 옛 결정이 최신이 된다.

const DATE = /(?:^|\D)(20\d{2})(?:\s*[-./]\s*|년\s*)(\d{1,2})(?:\s*[-./]\s*|월\s*)(\d{1,2})(?!\d)/;

/** 글 한 줄에서 첫 날짜를 `YYYY-MM-DD` 로 — 달력에 없는 날(2월 30일)은 null. */
export function dateIn(text: string): string | null {
  const m = DATE.exec(text);
  if (m === null) return null;
  const day = `${m[1]!}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day) ? day : null;
}

const DATE_LABEL = /^\s*(?:[-*]\s+)?\**(?:날짜|일시|회의\s?일시|회의일|작성일|date|created|created[-_ ]at)\**\s*[:：]/i;
/** 회사 메일의 노트가 스스로 적는 머리 줄 (company-mail.ts). */
const MAIL_SENT = /^보낸 날: /;
const HEAD_LINES = 15;

/** 노트의 정한 날 — 글머리(첫 15줄)의 날짜 칸 → 파일 이름의 날짜. 없으면 null(모른다). */
export function noteDecidedOn(note: string, body: string): string | null {
  const mail = note.startsWith("msmail:/");
  for (const line of body.split("\n").slice(0, HEAD_LINES)) {
    const day = DATE_LABEL.test(line) || (mail && MAIL_SENT.test(line)) ? dateIn(line) : null;
    if (day !== null) return day;
  }
  return dateIn(note.split("/").at(-1) ?? "");
}
