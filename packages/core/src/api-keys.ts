// 허브 API 키 (ISSUE-363) — 장수 기계 자격: 플러그인과 원격 MCP 가 수명 ~1시간의 사람 세션
// (Firebase ID 토큰) 없이 허브를 지나는 유일한 길이다. 규율은 SCIM 토큰과 같다 — 평문은 발급
// 응답 한 번뿐, 보관은 해시만, 로그·오류 비노출(금고와 같은 결).
//
// ⭐ **키는 처리면의 자격이지 계정 자격이 아니다** — 유출된 키가 새 키·패스키 발급(자격 증식),
// 금고 쓰기, 워크스페이스 관리, 과금으로 오르는 길을 끊는다: 허용 경로는 닫힌 기본의
// 명시 목록(`apiKeyAllowedPath`)이고, 목록 밖은 전부 사람 세션만 지난다.

/** 키 평문 접두 — JWT(점 3부)와 한 글자에서 갈려 인증 미들웨어가 모양으로 분기한다. */
export const API_KEY_PREFIX = "ofk_";

/** 계정당 키 상한 — 기계 수만큼이면 된다: 무한 발급은 분실 키 관리를 불가능하게 만든다. */
export const API_KEY_LIMIT = 10;

/** 마지막 사용 도장의 해상도 — 요청마다 쓰면 파일 DB 에 쓰기 증폭이라 시간 단위로만 찍는다. */
export const API_KEY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export interface HubApiKey {
  id: string;
  /** 사용자가 붙인 이름 — 어느 기계의 키인지 가리는 라벨일 뿐, 판정에 쓰지 않는다. */
  label: string;
  /** SHA-256 hex — 평문은 서버 어디에도 살지 않는다. */
  hash: string;
  createdAt: string;
  /** 마지막 사용(시간 단위 도장) — 「안 쓰는 키를 회수하라」의 재료다. null = 사용 전. */
  lastUsedAt: string | null;
  /**
   * 발급한 로그인 (ISSUE-1114) — 키를 만든 세션의 로그인 공급자와 SSO 테넌트. 키로 들어온 요청은 이 신원을
   * 물려받아, 「회사 SSO 로만」 워크스페이스는 **그 회사 SSO 세션에서 발급한 키만** 받는다. 이 칸 전에 만든 키는
   * 없다 = 비SSO 로 친다(닫힌 기본 — 출처를 모르는 키를 SSO 로 추정하지 않는다).
   */
  issuedVia?: { provider: string; tenant: string | null };
}

/**
 * Slack 연결 — `hash` 는 Slack 워크스페이스 id 와 사용자 id 의 해시다(원래 id 는 남기지 않는다). 키와 같은 색인 ·
 * 같은 워크스페이스 문(「회사 SSO 로만」 · 전원 로그아웃)을 탄다. Bearer 로는 쓸 수 없다(`ofk_` 꼴이 아니다).
 */
export interface SlackLink extends HubApiKey {
  /** null = 개인 데이터베이스. */
  orgId: string | null;
  locale: "ko" | "en";
}

/** AI 연결 키가 여는 것 (ISSUE-1311) — 판정은 `mcp-keys.ts` 에 산다. */
export interface McpKeyAccess {
  /** null = 개인 데이터베이스. */
  orgId: string | null;
  /**
   * 읽을 수 있는 자리. null = 전부. 꼴은 셋이다.
   * `repo:<owner/name>` GitHub 저장소 · `src:<소스 id>` 소스 하나 · `dir:<폴더>` 노트 폴더(빈 폴더 = 노트 전체).
   */
  places: readonly string[] | null;
  capture: boolean;
  /** 대화에서 정한 판단을 그래프에 쓰기. */
  verdict: boolean;
}

export interface McpKey extends HubApiKey {
  access: McpKeyAccess;
  /** 개인 데이터베이스의 키 — 무엇이 AI 회사로 가는지 확인한 때와 그 문장의 판 (변호사 답 2026-12-29). 그 전에 만든 키에는 없다. */
  confirmed?: { at: string; terms: string };
}

/**
 * AI 의 로그인 연결 (ISSUE-2079) — 멤버가 회사의 AI 에서 로그인해 만든 연결. `hash` 는 갱신 토큰의 해시이고 `label` 은
 * AI 의 이름이다. 판정은 `org-ai.ts` 에 산다. Bearer 로 오는 것은 갱신 토큰이 아니라 한 시간짜리 접속 토큰이다.
 */
export interface AiLogin extends HubApiKey {
  orgId: string;
  /** 관리자가 고를 때 선 연결 아이디 — 그 AI 를 빼면 이 연결도 닫힌다. */
  clientId: string;
  /** 멤버가 회사 계정이라고 확인한 때와 그 문장의 판. */
  confirmedAt: string;
  terms: string;
}

/** 콘솔이 보는 꼴 — 해시는 내부값이라 응답에 싣지 않는다 (패스키 뷰와 같은 규율). */
export interface HubApiKeyView {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  /**
   * 회사 SSO 세션에서 발급했는가 (ISSUE-1119) — 「회사 SSO 로만」 워크스페이스에 들어가는 키는 이것뿐이다(#1114).
   * 어느 회사인지(테넌트)는 싣지 않는다 — 콘솔이 알릴 것은 「이 키가 SSO 문을 지나는가」 하나다.
   */
  ssoIssued: boolean;
}

export function isApiKeyShaped(bearer: string): boolean {
  return bearer.startsWith(API_KEY_PREFIX);
}

/** 평문 생성 — 엔트로피는 UUID 둘(256비트 꼴·hex 64자리), 해시는 호출자(허브)가 뜬다. */
export function mintApiKeyPlain(): string {
  return `${API_KEY_PREFIX}${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
}

export function apiKeyView(key: HubApiKey): HubApiKeyView {
  return {
    id: key.id,
    label: key.label,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    ssoIssued: (key.issuedVia?.tenant ?? null) !== null,
  };
}

/**
 * 처리면 허용 목록 (닫힌 기본) — API 키가 지나는 경로의 전부다. 새 라우트는 여기 더하기
 * 전까지 키에 닫혀 있다: 잊어서 열리는 쪽이 아니라 잊어서 닫혀 있는 쪽으로 틀린다.
 *   · 추출·합성·정본·수집·투영·그래프(주간 리포트)·원격 MCP — 기계의 일
 *   · GET /v1/account — 플러그인 연결 확인(읽기뿐)
 *   · GET /v1/orgs — 워크스페이스 전환기 재료(이름·역할뿐 — 관리 정보 없음)
 * 계정·워크스페이스 관리(/v1/orgs/:id·webauthn·apikeys·consent·탈퇴)와 금고(/v1/credentials)·
 * 과금(/v1/billing)은 목록 밖 = 사람 세션만.
 * ⛔ 업무 데이터베이스 커넥터 경로(`/v1/business-db/` — ISSUE-922)도 목록 밖이다: 그 셋은
 *    커넥터 키만 지난다(`connectorKeyAllowedPath`). 두 목록은 서로소다 — 테스트가 묶는다.
 */
export function apiKeyAllowedPath(method: string, path: string): boolean {
  if (method === "GET") {
    return path === "/v1/account" || path === "/v1/orgs" || path.startsWith("/v1/ingest/");
  }
  if (method !== "POST") return false;
  if (path === "/v1/mcp" || path.startsWith("/v1/mcp/")) return true;
  return (
    path.startsWith("/v1/extract/") ||
    path === "/v1/synthesize" ||
    path.startsWith("/v1/synthesize/") ||
    path.startsWith("/v1/canonical/pg/") ||
    path.startsWith("/v1/ingest/") ||
    path.startsWith("/v1/project/") ||
    path.startsWith("/v1/graph/")
  );
}

// ---- 올리기 키 (ISSUE-2016) — 자동화 도구에 넣는 키 ----
//
// 노트 올리기 한 경로만 연다. 일반 키와 **다른 목록 · 다른 접두**다(AI 연결 키와 같은 이유): `apiKeys` 에 권한 칸을
// 더하면, 그 칸을 모르는 옛 허브로 되돌렸을 때 이 키가 전체 권한이 된다. 목록이 갈려 있으면 401 이다.
export const UPLOAD_KEY_PREFIX = `${API_KEY_PREFIX}up_`;

export const mintUploadKeyPlain = (): string => `${UPLOAD_KEY_PREFIX}${mintApiKeyPlain().slice(API_KEY_PREFIX.length)}`;

export function uploadKeyAllowedPath(method: string, path: string): boolean {
  return method === "POST" && path === "/v1/ingest/upload";
}

/** 회수 — 없는 키면 null: 호출자가 404 로 세운다. */
export function revokeApiKey<T extends { apiKeys?: readonly HubApiKey[] }>(account: T, keyId: string): T | null {
  const keys = account.apiKeys ?? [];
  if (!keys.some((k) => k.id === keyId)) return null;
  return { ...account, apiKeys: keys.filter((k) => k.id !== keyId) };
}

/** 사용 도장 — 시간 단위 해상도: 간격 안이면 null(쓰기 생략)이다. */
export function touchApiKey<T extends { apiKeys?: readonly HubApiKey[] }>(
  account: T,
  keyId: string,
  now: string,
): T | null {
  const keys = account.apiKeys ?? [];
  const key = keys.find((k) => k.id === keyId);
  if (key === undefined) return null;
  if (key.lastUsedAt !== null && Date.parse(now) - Date.parse(key.lastUsedAt) < API_KEY_TOUCH_INTERVAL_MS) {
    return null;
  }
  return { ...account, apiKeys: keys.map((k) => (k.id === keyId ? { ...k, lastUsedAt: now } : k)) };
}

// ---- 커넥터 키 (ISSUE-922 · 스펙 #919 「커넥터 키와 게이트」) — 위 체계 위의 새 종류 ----
//
// 업무 데이터베이스는 허브가 접속하지 않는다(#905 판정) — 고객 환경의 커넥터가 판별·집계·가드를
// 끝내고 이 키로 허브의 세 경로만 부른다. 규율은 위 키 그대로다(평문은 발급 응답 한 번 · 보관은
// 해시만 · 로그·오류 비노출). 다른 점 셋: ⑴ 주인이 계정이 아니라 **워크스페이스**다(하나 · 회전
// 가능 — 레코드는 `connector-key.ts`) ⑵ 허용 경로가 처리면이 아니라 **커넥터 경로 셋뿐**이다
// ⑶ 접두가 한 마디 길다 — 인증 미들웨어가 모양으로 두 종류를 가른다.

/**
 * 커넥터 키 평문 접두 — `ofk_` 위의 한 마디. 일반 키의 꼬리는 hex 라 `_` 가 없으므로 일반 키가
 * 이 접두를 가질 수 없다(모양 분기가 거짓 양성을 내지 않는다).
 */
export const CONNECTOR_KEY_PREFIX = `${API_KEY_PREFIX}conn_`;

export function isConnectorKeyShaped(bearer: string): boolean {
  return bearer.startsWith(CONNECTOR_KEY_PREFIX);
}

/** 평문 생성 — 엔트로피는 일반 키와 같다(UUID 둘 · hex 64). 해시는 호출자(허브)가 뜬다. */
export function mintConnectorKeyPlain(): string {
  return `${CONNECTOR_KEY_PREFIX}${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * 커넥터 경로 셋 — 쓰기 문 · 상태 보고 · 멤버 이메일 해시 내려받기(#919). 이 티켓은 **자리만**
 * 세웠다(키 인증 · 요금제 · 기능 플래그 검사 뒤 본체): 쓰기 문과 상태 보고의 본체는 #926, 해시
 * 경로는 #928 이 채웠다.
 */
export const CONNECTOR_PATHS = {
  snapshot: "/v1/business-db/snapshot",
  status: "/v1/business-db/status",
  memberEmailHashes: "/v1/business-db/member-email-hashes",
  // VOC 입구 (ISSUE-929) — 커넥터가 DB 안에서 가린 VOC 텍스트 묶음. 허브가 업무 DB 유래 텍스트를 받는 유일한 자리다.
  voc: "/v1/business-db/voc",
} as const;

/**
 * 커넥터 키 허용 목록 (닫힌 기본 — AC5) — 메서드까지 정확히 셋이다. 접두 일치가 아니라 **전체
 * 일치**인 이유: 본체가 붙는 뒤 티켓이 하위 경로(예: 이전 스냅숏 조회)를 더해도 키에 저절로
 * 열리지 않게 한다(#919 AC10 「이력 조회 경로 0」).
 */
export function connectorKeyAllowedPath(method: string, path: string): boolean {
  if (method === "POST" && path === CONNECTOR_PATHS.voc) return true; // VOC 입구 (ISSUE-929)
  if (method === "POST") return path === CONNECTOR_PATHS.snapshot || path === CONNECTOR_PATHS.status;
  if (method === "GET") return path === CONNECTOR_PATHS.memberEmailHashes;
  return false;
}
