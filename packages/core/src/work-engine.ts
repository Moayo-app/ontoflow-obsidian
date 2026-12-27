// 업무 글용 엔진의 이름과 대상 (ISSUE-1917 · #1904)
//
// 추출 엔진은 병합판 둘이다 — 개인 노트는 `ENGINE_MODEL`(조정판 r2), 업무 글은 아래 이름. GPU 한 장에 함께 들지 않아
// 번갈아 뜨고, **이름이 다르다**: 떠 있지 않은 엔진의 이름으로 보낸 요청은 서빙이 거절하므로 틀린 엔진으로 추출되지 않는다.
// 이 파일은 이름과 대상만 정한다. 엔진을 바꿔 띄우는 것은 허브와 상자의 일이다(#1918 · #1919).
import { sourceKindOfNote } from "./tracker-paths.js";

/** 업무 글용 조정판의 서빙 이름 — 상자의 `--served-model-name` 과 같은 문자열이다. */
export const WORK_ENGINE_MODEL = "gemma4:26b-a4b-work";

/**
 * 업무 글용 엔진으로 가는 소스 — 측정한 꼴만 든다(#1904: 이슈 트래커 · 문서 85편).
 * 새 소스는 아래 둘 중 한쪽에 적어야 한다 — 가드 테스트가 수집 소스 전체와 대조한다.
 */
export const WORK_ENGINE_SOURCE_KINDS: readonly string[] = [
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
 * 개인 노트 엔진에 남는 수집 소스. 노트 보관함(Notion · OneNote · Evernote · Drive · OneDrive · Dropbox)은 개인 노트 꼴이고,
 * 채널 대화(Teams)와 일정(캘린더)은 업무 글용 엔진으로 재 본 적이 없다 — 재기 전에는 옮기지 않는다.
 */
export const PERSONAL_ENGINE_SOURCE_KINDS: readonly string[] = [
  "onenote",
  "notion",
  "evernote",
  "gdrive",
  "onedrive",
  "dropbox",
  "gcal",
  "teams",
];

/** 이 노트의 추출이 업무 글용 엔진의 일이면 그 이름, 아니면 null(vault 노트 · 파일 · 캡처 · 클립 · 남긴 스레드 포함). */
export function workEngineModelFor(note: string): string | null {
  const kind = sourceKindOfNote(note);
  return kind !== null && WORK_ENGINE_SOURCE_KINDS.includes(kind) ? WORK_ENGINE_MODEL : null;
}
