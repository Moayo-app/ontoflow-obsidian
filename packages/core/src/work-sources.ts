// 업무 소스 (ISSUE-1952) — 이슈 트래커와 문서 도구에서 온 노트를 가른다.
//
// 이 갈래가 정하는 것은 하나다: 업무 글에만 나온 새 이름은 AI 에 합칠지 묻지 않고 따로 둔다(pipeline.ts).
// 예전에는 이 갈래가 업무 글용 엔진으로 보낼 노트도 정했다(ISSUE-1917). 그 엔진은 한 모델로 바꾸며 지웠다(ISSUE-2023 · 2027-01-02).
import { sourceKindOfNote } from "./tracker-paths.js";

/**
 * 업무 소스 — 측정한 꼴만 든다(#1904 · #1947: 이슈 트래커 · 문서 85편).
 * 새 소스는 아래 둘 중 한쪽에 적어야 한다 — 가드 테스트가 수집 소스 전체와 대조한다.
 */
export const WORK_SOURCE_KINDS: readonly string[] = [
  "github",
  "gitlab",
  "linear",
  "asana",
  "jira",
  "trello",
  "dooray",
  "clickup",
  "confluence",
];

/**
 * 업무 소스가 아닌 수집 소스. 노트 보관함(Notion · OneNote · Evernote · Drive · OneDrive · Dropbox)은 개인 노트 꼴이고,
 * 채널 대화(Teams) · 일정(캘린더) · 회사 메일은 업무 글로 재 본 적이 없다 — 재기 전에는 옮기지 않는다.
 */
export const NOTE_SOURCE_KINDS: readonly string[] = [
  "onenote",
  "notion",
  "evernote",
  "gdrive",
  "onedrive",
  "dropbox",
  "gcal",
  "mscal",
  "teams",
  "msmail",
];

/** 이 노트가 업무 소스에서 왔는가(vault 노트 · 파일 · 캡처 · 클립 · 남긴 스레드는 아니다). */
export function isWorkSourceNote(note: string): boolean {
  const kind = sourceKindOfNote(note);
  return kind !== null && WORK_SOURCE_KINDS.includes(kind);
}
