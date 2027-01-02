// 트래커 유래 노트의 판별 (ISSUE-1174 · ISSUE-1176 — #1167 범위 규칙)
//
// ⭐ 트래커 소스는 원본이 **그 사람에게** 보여 준 것만 그 사람의 데이터베이스에 선다. 그래서
//    트래커에서 온 노트는 조직 공유로 나가지 않는다 — 공유는 원본 권한 밖의 멤버에게 닿는 유일한
//    경로다(store.ts markShared · org-graph.ts sharedProjection 이 이 판별을 쓴다).
// ⭐ 문서류 소스(Notion · Drive · OneDrive · Dropbox · OneNote · Evernote)도 같다 (ISSUE-1188 — #1182
//    판정 「셋 다 같게」): 본인 연결로 좁힌 범위가 공유 한 번에 풀리지 않게, 문서류 유래 노트도 공유로
//    나가지 않는다. 파일 기반 소스(일반 폴더 · Logseq · 동기화 폴더 · Bear)와 vault 노트는 그대로다.
// ⚠️ 이 파일은 **임포트가 0** 이다 — store.ts 가 물기 때문에 플러그인 공개 미러의 빌드 폐쇄에
//    든다(scripts/sync-obsidian-mirror.mjs). 타입 임포트 하나도 폐쇄 밖을 물면 미러 타입 검사가 선다.

// Google Calendar (ISSUE-1281) 도 여기 선다 — 캘린더는 사람마다의 것이라 조직 금고 길이 없고, 공유 표시도 거부한다
// (캘린더 권한을 우리가 다시 구현하지 않는다).
const TRACKER_SOURCE_IDS: readonly string[] = ["gitlab", "github", "linear", "asana", "jira", "confluence", "gcal", "mscal", "trello", "dooray", "clickup", "teams", "msmail"];

/**
 * 수집 상태의 소스 id 가 워크스페이스 문맥에서 본인 금고로 당기는 소스의 것인가 (ISSUE-1174).
 * GitHub 은 저장소별 id(`github--<슬러그>`)까지다 — api-sources.ts githubSourceInstances.
 */
export function isWorkspaceOwnVaultSourceId(sourceId: string): boolean {
  return TRACKER_SOURCE_IDS.includes(sourceId) || sourceId.startsWith("github--");
}

/** 문서류 소스의 수집 상태 id — api-sources.ts API_SOURCE_KINDS 의 문서류 여섯. */
const DOCUMENT_SOURCE_IDS: readonly string[] = ["notion", "gdrive", "onedrive", "dropbox", "onenote", "evernote"];

const sourceIdOfNote = (note: string): string | null => {
  const sep = note.indexOf(":/");
  return sep > 0 ? note.slice(0, sep) : null;
};

/**
 * 노트 경로가 문서류 소스의 것인가 — `<소스id>:/…` 의 소스 id 로 가른다 (ISSUE-1188).
 * ⚠️ 닫힌 쪽으로 넓다: 파일 소스에 같은 id(예: `notion`)를 손으로 붙였다면 그 노트도 여기 걸린다.
 */
export function isDocumentNotePath(note: string): boolean {
  const id = sourceIdOfNote(note);
  return id !== null && DOCUMENT_SOURCE_IDS.includes(id);
}

/**
 * Google Drive 유래 노트인가 (ISSUE-1370) — 그 노트의 평결 · 자동 제안은 건수로도 개선 신호에 들지 않는다:
 * Google 의 Limited Use 는 집계 · 파생 데이터까지 덮고, 모델 개선에 쓰는 것을 금지한다.
 */
export const isDriveNotePath = (note: string): boolean => sourceIdOfNote(note) === "gdrive";

/**
 * 회사 메일의 첨부 문서에서 만든 노트인가 (ISSUE-2091) — 항목 id 의 앞글자로 가른다(company-mail.ts). 계약 문서가 아니어도 외부 AI 로
 * 나가지 않는다.
 */
export const isMailAttachmentNote = (note: string): boolean => /^msmail:\/[mb]a-/.test(note);

/** 노트 id 에서 메일의 열쇠 — 본인이 보이게 받은 메일의 본문만. 첨부와 숨은 참조 사본은 null 이다. */
export const mailNoteKey = (note: string): string | null => /(?:^|:\/)m-([0-9a-f]{24})(?![0-9a-f])/.exec(note)?.[1] ?? null;

/** 공유로 나가지 않는 노트 경로 — 트래커 유래와 문서류 유래 (ISSUE-1176 · ISSUE-1188). */
export function isUnshareableNotePath(note: string): boolean {
  // 남긴 Slack 스레드도 나가지 않는다 — 그 채널을 볼 수 없는 멤버에게 닿는다.
  return isTrackerNotePath(note) || isDocumentNotePath(note) || sourceIdOfNote(note) === "slack";
}

/**
 * 노트 경로가 트래커 소스의 것인가 — `<소스id>:/…` 의 소스 id 로 가른다 (ISSUE-1176).
 * ⚠️ 닫힌 쪽으로 넓다: 파일 소스에 같은 id(예: `gitlab`)를 손으로 붙였다면 그 노트도 여기 걸린다.
 */
export function isTrackerNotePath(note: string): boolean {
  const sep = note.indexOf(":/");
  return sep > 0 && isWorkspaceOwnVaultSourceId(note.slice(0, sep));
}

/**
 * 출처 노트의 소스 kind — `<sourceId>:/<경로>` 접두(source-links sourceLinkOf 와 같은 꼴)에서
 * 결정론으로 유도한다. 복수 닻 소스 id(`github--<slug>`)는 `--` 앞이 kind 다. 접두가 없으면
 * null — 플러그인 vault 노트(노트류)다.
 */
export function sourceKindOfNote(note: string): string | null {
  const sep = note.indexOf(":/");
  if (sep <= 0) return null;
  const sourceId = note.slice(0, sep);
  const dash = sourceId.indexOf("--");
  return dash < 0 ? sourceId : sourceId.slice(0, dash);
}
