// OAuth 허용 스코프 — 잎 모듈 (ISSUE-326 미러 폐쇄 판정의 집행, 2026-11-14)
//
// ⭐ **왜 잎인가**: 수집 어댑터(gdrive·dropbox·gitlab·github·atlassian)가 이 상수만 쓰는데
//    vault.ts 에 살면 **금고 전체가 플러그인 번들 전이 폐쇄에 끌려 들어간다** — 공개 미러에
//    자격증명 금고 소스가 실릴 뻔한 자리다(p0 세션 발견). passkey 레코드 잎 이사(#326)와
//    같은 결: 타입·상수는 잎으로, 검증·보관 로직은 서버 전용 모듈에 남는다.
// ⚠️ 여기는 **상수뿐**이다 — 검증(declaredScopeCheck·validateScope)은 vault.ts 몫 그대로.

/** Drive 수집의 허용 스코프 — restricted scope 하나뿐 (CASA 심사 대상 그 자체). */
export const GDRIVE_ALLOWED_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"] as const;
/**
 * Google Calendar 수집(ISSUE-1281)의 허용 스코프 — 일정 읽기 하나(민감 · restricted 아님 → CASA 0). Drive 와 같은
 * Google 클라이언트지만 **다른 동의 · 다른 금고 레코드**다. 캘린더 전체(`calendar`) · 쓰기(`calendar.events`)는 요청 밖.
 * ⚠️ 캘린더 목록(`calendarList`)은 이 스코프로 읽히지 않는다 — 고르기는 `primary` + 직접 입력이다.
 */
export const GCAL_ALLOWED_SCOPES = ["https://www.googleapis.com/auth/calendar.events.readonly"] as const;
/**
 * 캘린더를 연결할 때 계정 이메일을 확인하는 권한 (ISSUE-2071) — 도메인 규칙의 재료다. 민감하지 않은 범위이고 금고 선언에는
 * 싣지 않는다(일정 읽기만 선언이다).
 */
export const GOOGLE_EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";
/**
 * Outlook 캘린더 수집(ISSUE-2071)의 허용 스코프 — 일정 읽기 하나 + 내 계정(도메인 규칙 · 참여 판정) + refresh 재료.
 * 설명까지 읽어야 해서 `Calendars.ReadBasic` 이 아니다. 공유받은 캘린더(`Calendars.Read.Shared`) · 쓰기는 요청 밖이다.
 */
export const MSCAL_ALLOWED_SCOPES = ["offline_access", "Calendars.Read", "User.Read"] as const;
/**
 * OneDrive·SharePoint 수집(ISSUE-1127)의 허용 스코프 — 읽기 둘 + refresh 재료. `Files.Read.All` 은 사용자가
 * 열 수 있는 파일(SharePoint 라이브러리 포함)의 읽기, `Sites.Read.All` 은 고를 사이트 목록의 읽기다.
 * 둘 다 위임 권한이라 **그 사용자가 이미 볼 수 있는 것**을 넘지 않는다. 쓰기 급(ReadWrite)은 요청 밖이다.
 */
export const ONEDRIVE_ALLOWED_SCOPES = ["offline_access", "Files.Read.All", "Sites.Read.All"] as const;
/** Dropbox 수집의 허용 스코프 — 읽기 둘뿐. */
export const DROPBOX_ALLOWED_SCOPES = ["files.metadata.read", "files.content.read"] as const;
/** Linear 수집(ISSUE-1129)의 허용 스코프 — `read` 하나: write·admin·issues:create 류는 요청 밖이라 즉시 거부다. */
export const LINEAR_ALLOWED_SCOPES = ["read"] as const;
/**
 * Asana 수집(ISSUE-1128)의 허용 스코프 — 읽기 넷: 작업 · 프로젝트(목록 고르기) · 댓글 · 사용자(만든 사람 이름).
 * write·delete 급은 요청 밖이라 즉시 거부다. 앱 등록 때 고른 스코프만 인가된다.
 */
export const ASANA_ALLOWED_SCOPES = ["tasks:read", "projects:read", "stories:read", "users:read"] as const;
/** Trello 수집(ISSUE-1385)의 허용 스코프 — 보드 읽기 하나 + refresh 재료. 쓰기 급은 요청 밖이라 즉시 거부다. */
export const TRELLO_ALLOWED_SCOPES = ["read:board:trello", "offline_access"] as const;
/**
 * Microsoft Teams 채널 수집(ISSUE-1404)의 허용 스코프 — 채널 글 · 팀과 채널의 이름 · 채널 멤버 명단(회사 밖 사람의 글을
 * 거른다 · 저장 0) · 나(참여 판정) + refresh 재료.
 * 전부 위임 권한이라 그 사용자가 볼 수 있는 채널을 넘지 않는다. `ChannelMessage.Read.All` 과 `ChannelMember.Read.All` 은 고객사 관리자 승인이 필요하다.
 */
export const TEAMS_ALLOWED_SCOPES = ["offline_access", "ChannelMessage.Read.All", "ChannelMember.Read.All", "Team.ReadBasic.All", "Channel.ReadBasic.All", "User.Read"] as const;
/** 회사 메일(ISSUE-2091) — 위임 권한이라 로그인한 사람의 메일만 읽는다. 보내기 · 고치기 권한은 요청하지 않는다. */
export const MSMAIL_ALLOWED_SCOPES = ["offline_access", "Mail.Read", "User.Read"] as const;
/** GitLab 수집(ISSUE-312)의 허용 스코프 — read_api 하나: 쓰기 급(api)은 요청 밖이라 즉시 거부다. */
export const GITLAB_ALLOWED_SCOPES = ["read_api"] as const;

/** GitHub 수집(ISSUE-313)의 허용 스코프 — 읽기 둘: classic `repo` 급은 쓰기 포함이라 즉시 거부다. */
export const GITHUB_ALLOWED_SCOPES = ["issues:read", "metadata:read"] as const;

/** Atlassian 수집(ISSUE-314)의 허용 스코프 — 읽기 넷 + offline_access(refresh 재료) 뿐이다.
 * read:me 는 `/me`(연결 사용자 account id — personal 공간 1비트 대조의 재료) 가 요구한다:
 * 앱 등록 실집행(2026-11-11)에서 핀 목록의 누락으로 드러나 +1 됐다. */
export const ATLASSIAN_ALLOWED_SCOPES = [
  "read:jira-work",
  "read:page:confluence",
  "read:space:confluence",
  "read:me",
  "offline_access",
] as const;
/**
 * 혼자 쓰는 도구 길의 Atlassian 추가 권한 (ISSUE-1692 · Henry 2026-12-15 「같은 앱에 더하기」) — 사람을 세는 데만 쓴다:
 * Jira 사이트의 사용자 목록 · Confluence 그룹 구성원 · 공간 권한. 그 길로 연결할 때만 요청한다 — 워크스페이스 연결은
 * 위 목록 그대로다(최소 권한). 개발자 콘솔의 앱에 이 셋을 먼저 더해야 한다(사람 손).
 */
export const ATLASSIAN_SOLO_EXTRA_SCOPES = ["read:jira-user", "read:confluence-groups", "read:space.permission:confluence"] as const;
/** Evernote MCP(#98) — 수집은 read 하나, 합성 출고는 create 하나: 분리가 스코프다. */
export const EVERNOTE_INGEST_ALLOWED_SCOPES = ["read"] as const;
export const EVERNOTE_SYNTHESIS_ALLOWED_SCOPES = ["create"] as const;

/** Confluence 합성 출고(#617) — 쓰기 하나 + 공간 해석(read:space) + offline_access(refresh
 * 재료). 수집(atlassian — 읽기 전용)과 자격증명·스코프로 분리다: OneNote·Evernote 선례의
 * Atlassian 판(표면 +0 꼴 — moayo-hq#279 재론 기록). read:page 는 요청 밖 — 쓰기 자격으로
 * 읽지 않는다. */
/** Google Docs 동기화(ISSUE-1282) — `drive.file` 하나: 이 앱이 만든 파일만 보고 고친다(사용자가 직접 만든
 * 문서는 읽지도 고치지도 못한다 — AC3 의 집행이 스코프다). 수집(gdrive · drive.readonly)과 자격증명·스코프로
 * 분리다. 비민감 스코프라 보안 심사가 없다. */
export const GDOCS_SYNTHESIS_ALLOWED_SCOPES = ["https://www.googleapis.com/auth/drive.file"] as const;

export const CONFLUENCE_SYNTHESIS_ALLOWED_SCOPES = [
  "write:page:confluence",
  "read:space:confluence",
  "offline_access",
] as const;
