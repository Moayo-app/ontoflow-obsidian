// 회원·과금·무료 층 (F11 · API5 · S3·S4) — 유일한 지불 실물(호스티드 처리 서비스)의 자리
// (이슈 #16 · moayo-hq#269). MoR 구도는 소진된 결정이다: Polar 외부 체크아웃만 — 카드
// 정보가 우리 표면을 지나는 경로 자체를 만들지 않는다 (AC1 · moayo-hq#272 결의 6).
// 허브 쪽 모듈 — 회원·구독·집계는 금고와 함께 허브가 드는 영속 상태지만, 사용자 콘텐츠가
// 아니라 계정·상태·건수뿐이다 (보관 0 과 양립). 영속 어댑터는 경계 밖, 여기는 판정만 산다.
// 잎 타입 모듈에서 직접 문다 (#326) — 금고·검증 모듈을 타입으로 물면 공개 미러의 전이
// 폐쇄가 서버 모듈을 끌고 온다.
import type { ProblemKey } from "./problem-code.js";
import type { Destination } from "./destination.js";
import type { HubApiKey, McpKey, AiLogin, SlackLink } from "./api-keys.js";
import type { Passkey } from "./passkey.js";
import {
  CREDIT_PACK,
  FREE_MONTHLY_CREDITS as FREE_CREDITS,
  FREE_PLAN,
  assertSubscribable,
  priceIsSet,
  creditsForChars,
  planOf,
  PLANS_COHORT,
  quotaOf,
  rankOf,
  teamPoolOf,
  priceUsdOf,
  type BillingInterval,
  type Plan,
  type PlanId,
} from "./plans.js";

// `Subscription.plan` · `ConsoleView.plan` 이 이 타입을 싣는다 — 이 모듈의 공개 표면에
// 올라오므로 여기서 함께 수출한다 (호출자가 `plans.js` 를 따로 알 필요가 없다).
export type { BillingInterval, Plan, PlanId } from "./plans.js";
export { CREDIT_PACK, CREDIT_CHARS } from "./plans.js"; // 팩·크레딧 상수 — 콘솔·허브가 billing 표면 하나로 읽는다

export class BillingError extends Error {
  constructor(
    readonly status: number,
    readonly problems: string[],
    /** 안정 키 (ISSUE-1797) — `problems` 와 같은 길이. */
    readonly codes?: readonly ProblemKey[],
  ) {
    super(`과금 거부 (${status}):\n- ${problems.join("\n- ")}`);
    this.name = "BillingError";
  }
}

// ---- 계정 — 조직 확장형 스키마 (조직 기능 자체는 비범위 — moayo-hq#272 기록 항목) ----

/**
 * 로그인 수단 하나 (#110) — Firebase 공급자 id 와 그 공급자가 준 안정 식별자.
 *
 * `subject` 는 Firebase uid 다. **계정 키가 아니다** — 계정 키는 우리 uuid 이고, 이 값은
 * 「그 계정에 붙은 문 하나」의 이름일 뿐이다. 문이 닫혀도(구글 계정 삭제·Workspace 계정
 * 삭제·정지) 계정은 남고 다른 문으로 들어온다.
 */
export interface AuthProvider {
  /** `google.com` · `password` 등 — Firebase 의 `firebase.sign_in_provider` 값. */
  provider: string;
  /** 그 공급자가 준 안정 식별자 (Firebase uid). */
  subject: string;
  /**
   * 회사 SSO(GCIP) 테넌트 — 그 사용자는 이 테넌트로 물어야만 조회되고 지워진다. 일반 로그인 수단에는 칸이 없다.
   * 수단의 정체(`provider` + `subject`)에는 들지 않는다.
   */
  tenant?: string;
}

/** 웹훅의 상태 (ISSUE-2026) — 어디로 보내는지는 호스트 이름만 둔다. */
export interface AccountWebhook {
  /** 서명 비밀값의 재료 — 주소를 새로 저장하면 바뀐다. */
  id: string;
  host: string;
  createdAt: string;
  /** 이어서 실패한 횟수 — 성공하면 0. */
  failures: number;
  lastAt?: string;
  lastOk?: boolean;
  /** 받는 쪽이 그만 보내라고 했거나(410) 계속 실패해 멈췄다. */
  stopped?: true;
}

export interface Account {
  /**
   * 우리 것 — uuid. 공급자가 바뀌어도 이 값은 안 바뀐다 (#110).
   *
   * ⚠️ **한때 Firebase uid 였다.** 그러면 공급자 상실이 곧 계정 상실이고(구독은 도는데
   * 해지 1클릭을 행사할 수 없다), `CLAUDE.md` §1 이 열어 둔 「Firebase 전환 조건은 결의」가
   * 코드에서 선택지가 아니게 된다. 사용자 0명 시점에 바꿨다 — 그 뒤엔 전 계정 재키잉이다.
   */
  id: string;
  /** v1 은 1인 조직 — 자기 조직 하나. 스키마만 확장형으로 둔다. */
  orgId: string;
  /**
   * 계정의 축이자 복구의 끈 (#110) — 처리방침 §1 이 수집을 적어 둔 그 값이다.
   * 같은 사람의 두 번째 공급자를 같은 계정에 붙이는 판정이 이 값으로 선다.
   */
  email: string;
  /** 같은 계정에 붙은 로그인 수단들 — 하나가 사라져도 나머지로 들어온다 (#110). */
  authProviders: readonly AuthProvider[];
  /**
   * 등록된 패스키 (#112). **`authProviders` 와 따로 산다** — #111 이 세운 완성 게이트는
   * 비밀번호 자격 보유이고 패스키가 그것을 갈음하면 안 된다(이 티켓의 「패스키 하나로 바꾸면
   * 고아가 옮겨간다」). 구조적으로도 패스키만 가진 계정은 생길 수 없다: 등록이 **로그인
   * 상태에서만** 되기 때문이다.
   * ⭐ 담기는 것은 **공개 키와 식별자뿐**이다 — 비밀이 아니다.
   * 옛 레코드에는 이 칸이 없을 수 있다(사용자 0명 시점 추가라 마이그레이션 0).
   */
  passkeys?: readonly Passkey[];
  /**
   * 허브 API 키 (ISSUE-363) — 장수 기계 자격: 평문은 발급 응답 한 번뿐이고 여기는 해시만
   * 산다. 처리면 허용 목록만 지난다(`api-keys.ts`) — 계정 자격을 갈음하지 않는다.
   * 옛 레코드에는 이 칸이 없을 수 있다(사용자 0명 시점 추가라 마이그레이션 0).
   */
  apiKeys?: readonly HubApiKey[];
  /** AI 연결 키 (ISSUE-1311) — 원격 MCP 만 연다. `apiKeys` 와 섞지 않는다(`mcp-keys.ts`). */
  mcpKeys?: readonly McpKey[];
  /** AI 의 로그인 연결 (ISSUE-2079) — 묶인 워크스페이스의 원격 MCP 만 연다(`org-ai.ts`). */
  aiLogins?: readonly AiLogin[];
  /** 내 AI 의 원문 찾기를 켠 때 (ISSUE-2006) — 판정은 note-text-consent.ts. */
  noteText?: { version: string; allowedAt: string };
  /** 웹훅 (ISSUE-2026) — 계정당 하나. 주소는 금고(`webhook`)에 산다. */
  webhook?: AccountWebhook;
  /** 올리기 키 (ISSUE-2016) — 노트 올리기만 연다. `apiKeys` 와 섞지 않는다(`api-keys.ts`). */
  uploadKeys?: readonly HubApiKey[];
  /** Slack 연결 — 계정당 하나. 토큰은 금고(`slack`)에 산다. */
  slackLink?: SlackLink;
  createdAt: string;
  /** `§23` 민감정보 별도 동의 — 가입과 분리된 단계(S4)다. null = 미동의 = 처리 0 (AC4).
   * version 없음 = 구 문안(v1 — 외부 소스 수집 미포함, #60 재동의 게이트의 분모). */
  sensitiveConsent: { grantedAt: string; version?: number } | null;
  /**
   * 마케팅 수신동의 (ISSUE-242 AC6 · C3) — **기본 미동의**다: 칸 부재·null = 동의 없음이고,
   * 명시 opt-in 만 시각·방법과 함께 기록된다(§50① 증빙). 거래 고지(80/100% 임계 등)는 이
   * 동의와 무관하다 — C2 근거는 MARKETING_TRANSACTIONAL_BASIS.
   */
  marketingConsent?: { grantedAt: string; method: string } | null;
  /**
   * 약관·처리방침 동의 증적 (ISSUE-245 결함 수정 — 가입 의식에 동의 체크가 없었다).
   * 가입 의식의 필수 체크 둘(이용약관 동의 · 처리방침 확인)이 지나간 시각이다 — §23 민감정보
   * 동의(sensitiveConsent)와는 **다른 축**이라 섞지 않는다. 칸 부재 = 구 가입(기록 전) 또는
   * 미완성이고, 기록은 더하기만 한다(철회 함수 없음 — 약관 동의 철회는 탈퇴다).
   * `regionConfirmed` — 제공하는 국가에 산다고 확인했다 (ISSUE-2032). 고른 국가는 적지 않는다. 칸 부재 = 묻지 않았다.
   * `companyOnly` — 회사 워크스페이스에 참여하려고 가입했다: 거주 국가를 묻지 않았고 개인 요금제는 닫혀 있다. 거주 국가를 확인하면 걷힌다.
   */
  termsConsent?: { grantedAt: string; regionConfirmed?: true; companyOnly?: true } | null;
  /**
   * 자리 제공 표식 (ISSUE-305 · moayo-hq#302 판정) — 모아요가 제공한 개인 DB 자리를 쓰는
   * 계정. 칸 부재 = 자리 없음(자기 PG 또는 로컬 — 닫힌 기본). 소유 기준으로 **사용자
   * 자리**다: 반출·삭제권이 사용자에게 있고, 전환·탈퇴는 자리 소멸을 동반한다(조직
   * `hosted` 와 같은 결 — ISSUE-242 AC7). 표식의 생애는 `seat.ts` 가 든다.
   */
  hostedSeat?: { provisionedAt: string } | null;
  /**
   * 탈퇴 대기 (ISSUE-1749 · Henry 판정 2026-12-18 「탈퇴도 구독 취소와 동일하게 해당 기간까지는 쓸 수 있고」) —
   * 결제한 기간이 남은 구독이 있으면 탈퇴는 바로 지우지 않고 기간 끝까지 이 표식으로 선다. 그동안 계정은 그대로
   * 쓰이고, 로그인해 취소할 수 있다(`DELETE` 표식). 기간이 끝나면 허브 정소가 탈퇴를 집행한다(`withdrawalDue`).
   * `scheduledCancel` — 구독의 기간 말 해지를 **탈퇴가 걸었는가**. 참이면 탈퇴 취소가 그 해지도 되돌린다
   * (먼저 스스로 해지해 둔 구독은 되살리지 않는다).
   */
  withdrawalPending?: { requestedAt: string; scheduledCancel: boolean } | null;
  /**
   * 이메일 축이 처음 인증된 시각 (ISSUE-358) — 칸 부재·null = 한 번도 인증된 적 없음.
   * 인증된 세션이 처음 닿을 때 한 번 찍히고 불변이다. 도장 없는 계정에 인증된 토큰이
   * 이메일 병합으로 닿으면 축의 주인이 그 토큰으로 확정되어 낯선 uid 의 문·패스키가
   * 걷힌다(심어 둔 계정 차단 — `auth.ts` 2단계). 옛 레코드의 칸 부재는 주인의 첫 인증
   * 세션에서 자연 보정된다(마이그레이션 0).
   */
  emailVerifiedAt?: string | null;
  /**
   * 자동 가져오기 끔 표식 (ISSUE-516 — 판정 「기본 켬 · 일 1회」) — 기본이 켬이라 **끈
   * 사실만** 기록한다: 칸 부재·false = 켬. 마케팅 동의(기본 미동의·opt-in 기록)와 거울상이다 —
   * 어느 쪽이든 「기본값과 다른 선택」이 기록되는 쪽이고, 그래야 마이그레이션이 0 이다.
   */
  autoPullOff?: boolean;
  /** 자동 가져오기가 마지막으로 **시작**된 시각 (ISSUE-516) — 일 1회 판정의 기준점. 완료가
   * 아니라 시작에 찍는다: 실패해도 다음 날이다(재시도 폭주 없음 — 수동 당김이 늘 출구다). */
  autoPullAt?: string;
  /** 가져온 글의 원문을 마지막으로 새로 받기 시작한 시각 (ISSUE-2008) — `autoPullAt` 처럼 시작에 찍는다. */
  noteRefreshAt?: string;
  /**
   * 주간 리포트 메일 끔 표식 (ISSUE-944 — #936 판정 ④) — 기본이 켬이라 **끈 사실만** 기록한다:
   * 칸 부재·false = 켬. 자동 가져오기 끔(`autoPullOff`)과 같은 결 — 마이그레이션 0.
   */
  weeklyMailOff?: boolean;
  /** 주간 리포트 메일 판정이 마지막으로 **시작**된 시각 (ISSUE-944) — 주 1회의 기준점. 자동
   * 가져오기 도장과 같은 선 도장이다: 보냈든 건너뛰었든(변화 0 · 플러그인) 다음 기회는 다음 주다. */
  weeklyMailAt?: string;
  /**
   * 플러그인 처리면 호출의 마지막 시각 (ISSUE-944 AC6 — 시간 단위 해상도). 플러그인만 HTTP 로
   * 부르는 경로(`/v1/extract/*` · `/v1/canonical/pg/*`)를 API 키가 지날 때 찍힌다. 이 값이 지난
   * 7일 안이면 그 사람의 주간 리포트는 vault 노트로 가므로 메일을 보내지 않는다(한 사람에 한
   * 자리). ⛔ 시각 하나뿐 — 기기·vault 식별자는 싣지 않는다.
   */
  pluginSeenAt?: string;
  /**
   * 인사이트를 마지막으로 연 시각 — 문맥별 (ISSUE-944 내비 미열람 점). 키는 `"personal"` 또는
   * 워크스페이스 id. ⛔ 시각뿐이다 — 무엇을 봤는지(노드·건수)는 적지 않는다: 「그 뒤에 새로 생긴
   * 것」은 id 가 ulid 라 그 시각 자체가 경계가 된다(`weeklyDelta` 와 같은 수법).
   */
  insightsSeenAt?: Readonly<Record<string, string>>;
  /**
   * ClickUp 연결을 해제해도 그래프를 남긴다는 동의의 시각 (ISSUE-1387 — ClickUp 개발자 약관 §6). 해제해도 지우지
   * 않는다: 보관의 근거가 이 기록이다.
   */
  clickupKeepConsentAt?: string;
  /** 회사 메일 연결의 멤버 확인 (ISSUE-2091) — 메일함 전체를 읽는 것, 민감한 글을 가려내려고 잠시 읽는 것, 함께 보이는 범위. 판이 바뀌면 다시 받는다. */
  mailConsent?: { version: string; acceptedAt: string };
  /** 개인 연결을 닫은 뒤 워크스페이스 대상으로 연결한 업무 도구 (ISSUE-1459) — 개인 데이터베이스로는 가져오지 않는다. */
  workspaceOnlySources?: readonly string[];
  /**
   * 로컬 정본 표식 (ISSUE-940 — #936 D3a) — 옵시디언 플러그인이 「정본 = vault 안 SQLite」를
   * 신고한 계정. 이 계정의 개인 문맥은 허브가 당기지 않는다: 당기면 제공 자리가 생겨 같은 소스로
   * 둘째 그래프·둘째 장부가 쌓이고, 플러그인도 자기 장부로 당기니 같은 페이지에 GPU 가 두 번
   * 돈다. 반영은 `withCanonicalReport` 한 곳이다(가장 최근 신고가 이긴다 — pg 신고는 칸째 지운다).
   * 칸 부재 = 신고 없음 또는 pg — 둘 다 지금과 같다(마이그레이션 0).
   * ⛔ **정본 위치 비트 하나뿐이다** — 어느 기기·어느 vault 인지는 싣지 않는다(AC5).
   */
  localCanonical?: true;
  /**
   * 유입 설문을 아직 안 물었다 (ISSUE-896 — #750 ⑧). **가입 순간에만** 선다 — 이 기능 전에
   * 선 계정은 칸이 없어 묻지 않는다(마이그레이션 0 · 운영자·시험 계정이 분모를 흐리지 않는다).
   * 답하거나 건너뛰면 칸째 지운다.
   * ⛔ **무엇을 골랐는지는 여기 적지 않는다** — 그 값은 선택지별 수(`HeardFromCounts`)로만
   *    산다(#750 「건수만」). 계정에 남는 것은 「물었나」 한 비트뿐이다.
   */
  heardFromPending?: true;
  /** 콘솔의 회사 워크스페이스 참여 안내에서 「나중에」를 누른 워크스페이스 (ISSUE-2071) — 그 워크스페이스의 안내만 접는다. */
  joinNoticeLater?: string;
  /**
   * 「새로운 소식」을 마지막으로 확인한 판과 시각 (ISSUE-960) — 콘솔 모달의 「확인」이 적는다.
   * 사람 단위 한 칸이다(워크스페이스 문맥과 무관). **가입 순간**에는 그때의 제품 버전으로
   * 찍힌다 — 지난 판을 겪은 적이 없는 사람에게 지난 판을 알리지 않는다.
   * 칸 부재 = 이 기능 전에 선 계정 = 바닥 판(`changelog.ts` `WHATS_NEW_BASELINE`)까지 겪은
   * 계정(마이그레이션 0). 판은 낮아지지 않는다 — 기록은 더 높은 판으로만 바뀐다.
   */
  whatsNewSeen?: { version: string; at: string };
  /**
   * 콘솔에서 마지막으로 보던 워크스페이스 (ISSUE-1810) — 다음 로그인이 여기로 들어온다. 칸 부재 = 개인.
   * 지금 값 하나뿐이다: 언제 · 몇 번 바꿨는지는 남기지 않는다.
   */
  lastWorkspace?: string;
}

/**
 * 유입 설문의 선택지 (ISSUE-896) — **닫힌 집합**이다: 밖의 값은 서지 않고(422), 「기타」에도
 * 자유 기입이 없다(자유 문자열은 내용이다). 구글 검색과 AI 비서를 가른다(Henry 2026-11-28) —
 * 사이트 GA4 가 리퍼러로 가를 수 없는 유입(AI 답변에서 듣고 직접 친 주소 · 지인 · 마켓 내부
 * 검색)이 이 설문의 몫이다. 「앱스토어 검색」의 자리는 제1 퍼널인 옵시디언 플러그인 검색이고,
 * 네이버 검색은 사이트가 서치어드바이저에 등록돼 있어 따로 선다.
 * ⚠️ 순서가 화면 순서다. 집합을 바꾸면 그 전후의 수는 같은 분모가 아니다 — 바꾼 날을 적는다.
 */
export const HEARD_FROM_SOURCES = [
  "google-search",
  "naver-search",
  "ai-assistant",
  "obsidian-plugins",
  "youtube",
  "tiktok",
  "x",
  "linkedin",
  "facebook",
  "reddit",
  "blog",
  "referral",
  "other",
] as const;
export type HeardFromSource = (typeof HEARD_FROM_SOURCES)[number];
/** 건너뜀도 센다 — 응답률의 분모다. */
export type HeardFromAnswer = HeardFromSource | "skip";
/** 선택지별 수 — 누가·언제가 들어올 칸이 없다(퍼널 계측 `FunnelCounts` 와 같은 결). */
export type HeardFromCounts = Partial<Record<HeardFromAnswer, number>>;

export function isHeardFromAnswer(value: unknown): value is HeardFromAnswer {
  return value === "skip" || (HEARD_FROM_SOURCES as readonly unknown[]).includes(value);
}

/** 수 하나를 더한다 — 원본을 건드리지 않는다. */
export function addHeardFromCount(counts: HeardFromCounts, answer: HeardFromAnswer): HeardFromCounts {
  return { ...counts, [answer]: (counts[answer] ?? 0) + 1 };
}

/**
 * 이메일 축의 정규화 (#110) — 대소문자는 같은 계정이다. 그 밖(점 무시·플러스 태그)은
 * **건드리지 않는다**: 공급자마다 의미가 달라 우리가 판정할 값이 아니고, 잘못 접으면
 * 서로 다른 사람이 한 계정에 들어온다.
 */
export function normalizeEmail(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  return trimmed.length === 0 ? null : trimmed;
}

// 생성 입력에 동의가 없다 — 가입과 동의가 한 단계로 뭉칠 수 없는 구조 증명 (S4 단계 분리).
// 반대로 **로그인 수단 없는 계정은 서지 않는다** (#110): 들어올 문이 0인 계정을 만드는
// 경로가 있으면 그것이 곧 고아 계정의 공장이다.
export function createAccount(
  id: string,
  email: string,
  providers: readonly AuthProvider[],
  now: string,
): Account {
  const accountId = id.trim();
  if (accountId.length === 0) throw new BillingError(422, ["계정 id 가 비어 있습니다"]);
  const normalized = normalizeEmail(email);
  if (normalized === null) throw new BillingError(422, ["계정 이메일이 비어 있습니다 — 계정의 축입니다"]);
  if (providers.length === 0) throw new BillingError(422, ["로그인 수단이 없는 계정은 만들 수 없습니다"]);
  return {
    id: accountId,
    orgId: `org:${accountId}`,
    email: normalized,
    authProviders: dedupeProviders(providers),
    createdAt: now,
    sensitiveConsent: null,
  };
}

/** 공급자 중복 제거 — `auth.ts` 의 공급자 동기화도 같은 꼴을 써야 순서가 갈리지 않는다. */
export function dedupeProviders(providers: readonly AuthProvider[]): readonly AuthProvider[] {
  const kept = new Map<string, AuthProvider>();
  for (const p of providers) {
    const key = `${p.provider}\u0000${p.subject}`;
    const tenant = kept.get(key)?.tenant ?? p.tenant; // 테넌트 칸이 없던 옛 수단은 다음 로그인이 채운다
    kept.set(key, { provider: p.provider, subject: p.subject, ...(tenant === undefined ? {} : { tenant }) });
  }
  return [...kept.values()];
}

/**
 * 두 번째 문을 같은 계정에 붙인다 (#110 AC3) — 이미 있는 수단이면 그대로 돌려준다(멱등).
 * 계정 id·동의·생성 시각은 건드리지 않는다: 수단이 늘어도 계정의 정체는 그대로다.
 */
export function linkAuthProvider(account: Account, ...providers: readonly AuthProvider[]): Account {
  const merged = dedupeProviders([...account.authProviders, ...providers]);
  if (
    merged.length === account.authProviders.length &&
    merged.every((p, i) => p.tenant === account.authProviders[i]?.tenant)
  ) {
    return account;
  }
  return { ...account, authProviders: merged };
}

/** 그 공급자의 문이 이 계정에 있는가. */
export function hasAuthProvider(account: Account, provider: string): boolean {
  return account.authProviders.some((p) => p.provider === provider);
}

/**
 * 문을 뗀다 (#111) — ⛔ **마지막 문은 떼지 않는다.**
 *
 * 문이 0개인 계정은 들어올 길이 없는데 구독은 돌고 금고는 남는 상태, 즉 #110 이 고친 그
 * 고아 계정이다. `createAccount` 가 「로그인 수단이 없는 계정은 서지 않는다」로 세운 규율의
 * **런타임 짝**이고, 둘이 함께 있어야 「생성 경로로도 삭제 경로로도 문 0개를 만들 수 없다」가
 * 성립한다.
 *
 * ⚠️ 호출 순서가 계약이다 — **이 판정이 Firebase 쪽 unlink 보다 먼저**다. 공급자에서 먼저 떼고
 *    물으면, 거절될 때 사용자는 이미 유일한 문을 잃은 상태다 (`server.ts` 의 라우트 주석).
 */
export function unlinkAuthProvider(account: Account, provider: string): Account {
  const kept = account.authProviders.filter((p) => p.provider !== provider);
  if (kept.length === account.authProviders.length) {
    throw new BillingError(404, [`${provider} 는 이 계정에 붙어 있지 않습니다`], ["signin-method-missing"]);
  }
  if (kept.length === 0) {
    throw new BillingError(409, [
      "마지막 로그인 수단은 뗄 수 없습니다 — 떼면 들어올 문이 0 이 됩니다. 다른 수단을 먼저 붙여 주세요",
    ], ["signin-last-method"]);
  }
  return { ...account, authProviders: kept };
}

/** 동의 문안 버전 — v2(#60): 외부 소스 수집 명시. 재동의는 같은 grant 경로다. */
export const CONSENT_VERSION = 2;

export function grantSensitiveConsent(account: Account, grantedAt: string): Account {
  return { ...account, sensitiveConsent: { grantedAt, version: CONSENT_VERSION } };
}

/**
 * 외부 소스 수집의 동의 게이트 (#60 AC3) — 구 문안(v1) 동의는 vault 추출만 덮는다:
 * 수집 시작은 확대 문안(v2) 재동의가 선행 조건이다. 동의 범위 밖 처리 0.
 */
/**
 * C2 자구 (ISSUE-242 AC6 — #221 답변 · 조문 정정 ISSUE-974) — 무료 워크스페이스 거래 관계의 근거:
 * 정보통신망법 제50조 ① 단서 제1호 + 시행령 제61조 ①(거래가 종료된 날부터 6개월 — 법제처 원문 대조 2027-01-02). ②는 수신거부 뒤 전송 금지다.
 * 워크스페이스 이용약관 제6조 ④와 같은 문장을 쓴다(`b2b.spec.ts` 가 대조). 광고성 정보의 축은 별개(opt-in)다.
 */
export const MARKETING_TRANSACTIONAL_BASIS =
  "무료 워크스페이스를 포함한 서비스 이용은 거래 관계이며, 거래 고지(사용량 임계·결제·보안 알림)는 정보통신망법 제50조 제1항 제1호(거래가 끝난 날부터 6개월 이내)에 따라 수신동의 없이 발송될 수 있습니다. 광고성 정보는 별도 수신동의 없이는 보내지 않습니다.";

/** 마케팅 수신동의 — opt-in 의 유일한 길: 방법 기록 없는 동의는 서지 않는다 (C3 증빙). */
export function grantMarketingConsent(account: Account, method: string, now: string): Account {
  if (method.trim().length === 0) {
    throw new BillingError(422, ["동의 방법 기록이 비어 있습니다 — 시각·방법이 증빙입니다"]);
  }
  return { ...account, marketingConsent: { grantedAt: now, method: method.trim() } };
}

/**
 * 약관·처리방침 동의 기록 (ISSUE-245) — 가입 의식의 체크 둘이 지나간 뒤 호출된다. 멱등:
 * 이미 기록이 있으면 **처음 시각을 지킨다**(재호출이 증적을 덮어쓰지 않는다).
 */
export function grantTermsConsent(account: Account, now: string, country?: "residence" | "company"): Account {
  if (account.termsConsent != null) return account;
  return {
    ...account,
    termsConsent: {
      grantedAt: now,
      ...(country === "residence" ? { regionConfirmed: true as const } : {}),
      ...(country === "company" ? { companyOnly: true as const } : {}),
    },
  };
}

/** 철회 — 즉시 미동의로 돌아간다. 거래 고지는 영향 없다 (MARKETING_TRANSACTIONAL_BASIS). */
export function revokeMarketingConsent(account: Account): Account {
  return { ...account, marketingConsent: null };
}

export function consentCoversSources(account: Account): boolean {
  return account.sensitiveConsent !== null && (account.sensitiveConsent.version ?? 1) >= CONSENT_VERSION;
}

// `§23` 별도 동의 문안 (v2 — #60 확대: 외부 소스 수집 명시) — S4·콘솔이 이 문안을 그대로
// 그린다. 처리방침 편입 문안은 docs/policy/privacy-clauses.md (이 이슈의 문서 영향 산출물).
export const SENSITIVE_CONSENT_TEXT =
  "노트에 담긴 민감정보(건강·신념 등)가 AI 추출 처리에 포함될 수 있습니다. 이 처리에 별도로 동의합니다. " +
  "회원님이 직접 연결한 외부 소스(OneNote·Evernote·Google Drive·Dropbox 등)의 노트 내용 수집·처리도 " +
  "이 동의의 범위에 포함됩니다. 동의 전에는 어떤 추출 처리도 시작되지 않으며, 동의는 언제든 철회할 수 있습니다.";

/**
 * 참고 번역 (ISSUE-484) — ko 가 법적 정본이고 en 은 **병기**다(콘솔 ISSUE-438 ② 와 같은 규율):
 * 문자열 자체가 그 사실을 먼저 말한다. en UI 도 ko 문안을 그대로 그리고 이 줄을 밑에 단다 —
 * en 이 단독으로 법적 고지로 서는 꼴이 없어 CONSENT_VERSION 도, 처리방침 편입 문안도 무변이다.
 * 렌더 자리 둘(콘솔 consentTextEn · 플러그인 온보딩)이 이 한 벌을 쓴다 — 번역이 갈리면 안 된다.
 */
export const SENSITIVE_CONSENT_TEXT_EN =
  "Reference translation — the Korean text above is the binding original: Sensitive information contained in your notes (health, beliefs, etc.) may be included in AI extraction processing, and you consent to that processing separately. Collection and processing of note content from external sources you connect yourself (OneNote, Evernote, Google Drive, Dropbox, etc.) is also covered by this consent. No extraction starts before you consent, and you can withdraw consent at any time.";

// ---- 소유 경계 (AC9 · 스펙 AC33) — 남의 계정은 403, 처리 0. 모든 입구가 먼저 지난다 ----

export interface BillingAuth {
  /** 인증이 확인한 호출자. */
  authAccountId: string;
  /** 경로의 자원 소유자. */
  accountId: string;
}

function assertAccountOwner({ authAccountId, accountId }: BillingAuth): void {
  if (authAccountId !== accountId) {
    throw new BillingError(403, ["다른 사람의 계정입니다 — 구독·처리·연결 정보는 소유자만 쓸 수 있습니다"], ["account-not-yours"]);
  }
}

// ---- Polar MoR 외부 체크아웃 (AC1 · 스펙 AC37) ----

/** 가격 앵커 — 앵커일 뿐이다: 확정은 공개 직전 별건 (비범위). */
export const PRICE_ANCHOR_USD = { min: 14, max: 20 } as const;

// 카드 필드가 없다 — 결제 입력은 Polar 호스티드 페이지의 몫이고 우리는 URL 만 넘긴다.
export interface CheckoutSession {
  accountId: string;
  url: string;
}

// 어댑터(Polar SDK)가 만든 체크아웃 URL 을 검문한다 — Polar 호스티드 https 밖은 전부 거부:
// 카드 정보가 우리 표면을 지나는 경로를 여기서 막는다.
export function externalCheckout(auth: BillingAuth, polarUrl: string): CheckoutSession {
  assertAccountOwner(auth);
  let url: URL;
  try {
    url = new URL(polarUrl);
  } catch {
    throw new BillingError(422, [`체크아웃 URL 이 아닙니다: ${polarUrl}`]);
  }
  const polarHosted =
    url.protocol === "https:" && (url.hostname === "polar.sh" || url.hostname.endsWith(".polar.sh"));
  if (!polarHosted) {
    throw new BillingError(422, [
      "외부 체크아웃은 Polar 호스티드(https)뿐입니다 — 카드 정보는 OntoFlow 에 전달되지 않습니다",
    ]);
  }
  return { accountId: auth.accountId, url: polarUrl };
}

// ---- 구독 상태 — Polar 웹훅이 유일한 입력이다 (AC8·AC10) ----

export type SubscriptionStatus = "active" | "past_due" | "canceled";

export interface Subscription {
  accountId: string;
  /** Polar 쪽 구독 id — 상태 출처의 추적 자리. */
  polarId: string;
  status: SubscriptionStatus;
  updatedAt: string;
  /**
   * 어느 요금제인가 (#130). ⚠️ **선택 필드인 것이 과거 때문이 아니다** — 웹훅이 상품 id 를
   * 요금제로 역매핑하지 못하면(상품 맵 미설정·모르는 상품) 여기가 비고, 그때 쿼터는 **무료
   * 층으로 닫힌다**(`planOfSubscription`). 유료 혜택을 추측해서 주지 않는다는 뜻이다.
   *
   * ⭐ 그래서 이 칸이 비어 있으면 **설정 오류의 신호**다: 돈은 받고 혜택은 무료인 상태이므로
   * 운영자가 알아야 한다. 웹훅 쪽은 모르는 상품을 **시끄럽게** 거부해 그 상태를 만들지 않는다.
   */
  plan?: PlanId;
  /**
   * 다음 주기에 적용될 요금제 (#130) — 다운그레이드가 여기 앉는다. Polar 의 `pending_update`
   * 와 같은 자리이고, 화면이 「다음 결제일부터 X」를 그리는 근거다. 지금 혜택은 `plan` 이 든다.
   */
  pendingPlan?: PlanId;
  /**
   * 결제 주기 (#132). 없으면 월로 읽는다 — 연 결제가 생기기 전의 레코드가 그 꼴이다.
   * ⚠️ **혜택에는 영향이 없다**: 쿼터·원격 MCP 는 요금제가 들고 주기는 청구 간격일 뿐이다.
   * 화면이 「연 결제 중」을 그리고 변경 판정이 주기를 건너는 경우를 가리는 데 쓴다.
   */
  interval?: BillingInterval;
  /** 다음 주기부터 바뀔 결제 주기 (#132) — 연 → 월 예약이 여기 앉는다. */
  pendingInterval?: BillingInterval;
  /**
   * 기간 말 해지 접수 (ISSUE-432) — 해지는 즉시가 아니라 **지불한 기간의 끝**에 선다: Polar
   * 에 보내는 것이 `cancel_at_period_end` 이므로 로컬도 같은 말을 한다. 상태를 canceled 로
   * 닫는 것은 기간 말의 해지 웹훅이고, 그때까지 혜택·유료 수(`paidTriggerEvent`)는 유료다.
   */
  cancelAtPeriodEnd?: boolean;
  /**
   * 지불한 기간의 끝 (ISSUE-843) — 「다음 결제 {날짜}」·「{날짜}까지 유지」의 근거다.
   * 구독 웹훅이 말하면 그 말이 정본이고, 말하지 않는 이벤트(주문 등)는 보존한다.
   * 없으면 화면은 날짜 토막을 **아예 그리지 않는다** — 추측한 날짜를 내지 않는다.
   */
  currentPeriodEnd?: string;
  /**
   * 가격판 코호트 (ISSUE-242 AC9 — 제8조⑦) — 구독 **생성** 시의 plans.ts 판이 찍히고, 갱신·
   * 좌석 변경·상태 전이가 바꾸지 않는다: 출시 가격이 그 코호트에 영구라는 약속의 기록이다
   * (워크스페이스 멤버 단가 동일 적용 — #211 Q6). 칸 부재 = 출시 코호트(cohortOf).
   */
  cohort?: string;
  /**
   * 기간 중에 올린 기록 (ISSUE-1924 · Henry 2026-12-21 「남은 기간만큼만」) — 같은 결제 기간 안에서 월 크레딧이 더 많은
   * 요금제로 바로 바꾼 순간이다. 이번 달 한도는 올린 날부터 기간 끝(또는 달 끝)까지만 높은 요금제로 센다
   * (`creditAllowance`). 기간 끝 직전에 올렸다가 내림을 예약해 적은 돈으로 높은 한도를 쓰는 틈을 닫는다.
   * 새 기간이 시작되면(갱신 · 주기가 바뀌는 올림) 기록을 버린다 — 그 기간은 새 요금제로 전부 낸 것이다.
   * 내림 예약과 예약 취소는 기록을 건드리지 않는다(지금 요금제는 여전히 높은 쪽이다).
   */
  raise?: PlanRaise;
  /**
   * 갱신 안내 메일을 보낸 기간의 끝 (ISSUE-1933) — 같은 기간에 두 번 보내지 않는다. 같은 구독의 웹훅은 옮기고,
   * 안내 뒤에 요금제를 바꾸거나 예약을 거두면 지운다: 안내한 금액이 달라져 고친 안내가 한 번 더 가야 한다.
   */
  renewalNoticeFor?: string;
}

/**
 * 기간 중 올린 기록의 꼴 (ISSUE-1924). `from` 은 그 기간에 처음 올리기 전의 요금제이고, `steps` 는 올린 순서다 — 같은
 * 기간에 두 번 올리면(Starter → Standard → Pro) 걸음마다 그날부터의 몫만 더한다.
 */
export interface PlanRaise {
  from: PlanId;
  steps: { to: PlanId; at: string }[];
  /** 올릴 때의 기간 끝 — 모르면 null(그때는 달 끝까지로 센다). */
  periodEnd: string | null;
}

/**
 * 새 구독 기록에 올린 기록을 접는다 (ISSUE-1924) — 웹훅 · 동기화 · 바로 바꾸기가 모두 이 함수를 지난다. 같은 구독이고
 * 기간이 그대로인데 월 크레딧이 늘었으면 올린 것이다. 새 구독(재구독)이거나 새 기간이면 기록을 버린다.
 */
export function withPlanRaise(previous: Subscription | null, next: Subscription, at: string): Subscription {
  const { raise: _drop, ...bare } = next;
  if (previous === null || previous.polarId !== next.polarId || next.status === "canceled") return bare;
  const newPeriod =
    (previous.interval ?? "month") !== (next.interval ?? "month") ||
    // 시각으로 비교한다 — 바로 바꾸기는 Polar 응답의 값을, 뒤따르는 웹훅은 본문의 값을 적어 표기(소수 초)가 다를 수 있다.
    (previous.currentPeriodEnd !== undefined &&
      next.currentPeriodEnd !== undefined &&
      Date.parse(previous.currentPeriodEnd) !== Date.parse(next.currentPeriodEnd));
  if (newPeriod) return bare;
  const kept = previous.raise;
  const credits = (id: PlanId | undefined): number | null => (id === undefined ? null : planOf(id).monthlyCredits);
  const [before, after] = [credits(previous.plan), credits(next.plan)];
  if (previous.plan !== undefined && next.plan !== undefined && before !== null && after !== null && after > before) {
    const continues = kept !== undefined && kept.steps[kept.steps.length - 1]?.to === previous.plan;
    return {
      ...bare,
      raise: {
        from: continues ? kept.from : previous.plan,
        steps: [...(continues ? kept.steps : []), { to: next.plan, at }],
        periodEnd: next.currentPeriodEnd ?? previous.currentPeriodEnd ?? null,
      },
    };
  }
  return kept === undefined ? bare : { ...bare, raise: kept };
}

/** KST 달의 시작과 끝(다음 달 시작) — ms. */
function kstMonthBounds(now: string): [number, number] {
  const [y, m] = monthOf(now).split("-").map(Number) as [number, number];
  return [Date.UTC(y, m - 1, 1) - KST_OFFSET_MS, Date.UTC(y, m, 1) - KST_OFFSET_MS];
}

/**
 * 이번 달 크레딧 한도 (ISSUE-1924) — 기간 중에 올렸으면 올리기 전 요금제의 한도에, 걸음마다 「더 늘어난 몫 × 올린 날부터
 * 기간 끝(또는 달 끝)까지 ÷ 그 달」을 더한다. 소수점은 버린다. 올린 기록이 없거나, 지금 요금제가 올린 요금제가 아니거나,
 * 기간이 끝났으면 지금 요금제의 한도 그대로다. `seats` 를 주면 워크스페이스 풀(멤버당 × 멤버 수)로 센다.
 * 예: 31일 달의 3일 남은 날 Standard → Pro(개인) = 2,000 + 4,000 × 3/31 = 2,387.
 */
export function creditAllowance(plan: Plan, subscription: Subscription | null, now: string, seats?: number): number | null {
  const full = seats === undefined ? quotaOf(plan) : teamPoolOf(plan, seats);
  const raise = subscription?.raise;
  const last = raise?.steps[raise.steps.length - 1];
  if (raise === undefined || last === undefined || full === null || last.to !== plan.id) return full;
  const nowMs = Date.parse(now);
  if (raise.periodEnd !== null && nowMs >= Date.parse(raise.periodEnd)) return full;
  const per = (id: PlanId): number | null => planOf(id).monthlyCredits;
  const unit = seats ?? 1;
  const base = per(raise.from);
  if (base === null) return full;
  const [start, end] = kstMonthBounds(now);
  const stop = Math.min(raise.periodEnd === null ? end : Date.parse(raise.periodEnd), end);
  let total = base * unit;
  let prev = base;
  for (const step of raise.steps) {
    const credits = per(step.to);
    if (credits === null) return full;
    const from = Math.max(Date.parse(step.at), start);
    const share = stop > from ? (stop - from) / (end - start) : 0;
    total += (credits - prev) * unit * share;
    prev = credits;
  }
  return Math.min(full, Math.floor(total));
}

/** 코호트 읽기 — 옛 레코드(칸 부재)는 출시 코호트다: 추측이 아니라 「그때 판이 지금 판」인 시기의 기록이다. */
export function cohortOf(subscription: Subscription): string {
  return subscription.cohort ?? PLANS_COHORT;
}

/**
 * 이 구독이 지금 주는 요금제 (#130) — ⚠️ **닫힌 기본**이다.
 *
 * 활성이 아니면 무료 층이고(해지·연체는 유료 혜택을 주지 않는다), 활성인데 요금제를 모르면
 * **그래도 무료 층**이다: 역매핑이 실패한 구독에 상위 혜택을 추측해 주면, 설정 오류가
 * 「공짜로 프로」로 굳는다. 반대 방향의 틀림(돈 받고 무료 혜택)은 운영자가 보면 고칠 수 있다.
 */
/** 요금제 · 주기 · 예약이 같은가 (ISSUE-1933) — 다르면 이미 보낸 갱신 안내의 금액이 틀린 것이 된다. */
export function sameTerms(a: Subscription, b: Subscription): boolean {
  return (
    a.plan === b.plan &&
    intervalOfSubscription(a) === intervalOfSubscription(b) &&
    a.pendingPlan === b.pendingPlan &&
    a.pendingInterval === b.pendingInterval
  );
}

/** 이 구독의 결제 주기 — 없으면 월이다 (#132: 연 결제 이전 레코드). */
export function intervalOfSubscription(subscription: Subscription | null): BillingInterval {
  return subscription?.interval ?? "month";
}

export function planOfSubscription(subscription: Subscription | null, now?: string): Plan {
  if (subscription === null) return FREE_PLAN;
  // 체납 유예 (ISSUE-242 AC8 · #211 Q3) — 유예 7일은 **서비스 유지**다: now 를 아는 호출자
  // (추출 판정)만 이 길을 지난다. now 없는 호출은 기존 닫힌 기본(비활성 = 무료) 그대로다.
  const graced =
    subscription.status === "active" ||
    (now !== undefined && dunningStageOf(subscription, now) === "grace");
  if (!graced) return FREE_PLAN;
  if (subscription.plan === undefined) return FREE_PLAN;
  return planOf(subscription.plan);
}

// ---- 체납 플로우 (ISSUE-242 AC8 · #211 Q3) — 7일 유예 → 읽기 전용 14일 → 정지 ----
//
// 어느 단계도 **삭제가 없다** — 체납은 처리의 문을 닫을 뿐이고, 데이터·내보내기는 선다.
// 단계의 시계는 past_due 전이 시각(updatedAt — 웹훅 상태 매핑이 찍는다)이다.

export const DUNNING_GRACE_DAYS = 7;
export const DUNNING_READ_ONLY_DAYS = 14;

export type DunningStage = "grace" | "read-only" | "suspended";

export function dunningStageOf(subscription: Subscription | null, now: string): DunningStage | null {
  if (subscription === null || subscription.status !== "past_due") return null;
  const days = (Date.parse(now) - Date.parse(subscription.updatedAt)) / (24 * 60 * 60 * 1000);
  if (days < DUNNING_GRACE_DAYS) return "grace";
  if (days < DUNNING_GRACE_DAYS + DUNNING_READ_ONLY_DAYS) return "read-only";
  return "suspended";
}

/** 단계 고지 (AC8 — 거래 고지라 §50 수신동의와 무관 · #197 경계) — 화면·오류가 같은 자구를 쓴다. */
export const DUNNING_NOTICES: Record<DunningStage, string> = {
  grace:
    "결제가 밀렸습니다 — 7일 안에 결제되면 서비스가 그대로 유지됩니다. 기다리는 동안 삭제되는 것은 없습니다.",
  "read-only":
    "결제 유예(7일)가 지났습니다 — 새 AI 처리·가져오기가 멈추고 읽기와 내보내기만 동작합니다. 결제되면 바로 다시 시작됩니다.",
  suspended:
    "구독이 정지됐습니다 — 처리가 멈춥니다. 데이터는 삭제되지 않으며 내보내기는 계속 동작합니다. 결제되면 바로 다시 시작됩니다.",
};

/** 같은 고지의 안정 키 (ISSUE-1797) — 화면이 제 언어의 문장을 고른다. */
export const DUNNING_CODES: Record<DunningStage, string> = {
  grace: "billing-grace",
  "read-only": "billing-read-only",
  suspended: "billing-suspended",
};

/** 처리(추출·수집 — 쓰기성)의 문 — 읽기 전용·정지 단계는 402 로 선다. 내보내기는 부르지 않는다. */
export function assertDunningAllowsProcessing(subscription: Subscription | null, now: string): void {
  const stage = dunningStageOf(subscription, now);
  if (stage === "read-only" || stage === "suspended") {
    throw new BillingError(402, [DUNNING_NOTICES[stage]], [DUNNING_CODES[stage]]);
  }
}

// 서명 검증 — Polar 는 Standard Webhooks 를 따른다: base64(HMAC-SHA256(secret,
// `${id}.${timestamp}.${payload}`)), 헤더 서명은 "v1,<base64>" 공백 구분 목록.
// 허용 오차 밖 시각도 위조로 친다 — 재전송 공격 차단.
export const WEBHOOK_TOLERANCE_SEC = 300;

export interface WebhookHeaders {
  id: string; // webhook-id
  timestamp: string; // webhook-timestamp (unix 초)
  signature: string; // webhook-signature
}

// base64 왕복은 손으로 — Buffer 는 Node 전용이라 플러그인 번들(브라우저·모바일)에 없다.
// 이 모듈이 미러 폐쇄에 실리므로(플러그인이 요금제 타입을 문다) 전부 이식 가능해야 한다.
function base64Decode(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// 반환은 ArrayBuffer 기반으로 좁힌다 — BufferSource(WebCrypto 입력)가 그걸 요구해서다: 단언 대신 타입.
function webhookSecretBytes(secret: string): Uint8Array<ArrayBuffer> {
  return secret.startsWith("whsec_")
    ? base64Decode(secret.slice("whsec_".length))
    : new TextEncoder().encode(secret);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWebhookSignature(
  secret: string,
  headers: WebhookHeaders,
  payload: string,
  now: string,
): Promise<boolean> {
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor(Date.parse(now) / 1000);
  if (Math.abs(nowSec - ts) > WEBHOOK_TOLERANCE_SEC) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    webhookSecretBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${headers.id}.${headers.timestamp}.${payload}`),
  );
  const expected = base64Encode(new Uint8Array(mac));
  return headers.signature.split(" ").some((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && sig !== undefined && timingSafeEqual(sig, expected);
  });
}

// 닫힌 상태 매핑 — 구독 생성·갱신(결제 실패 = past_due 갱신)·해지만 상태에 닿는다.
// 매핑 밖 상태·유형(주문·혜택 등)은 무연산이다 — 모르는 것을 임의로 해석하지 않는다.
const SUBSCRIPTION_STATUS: Record<string, SubscriptionStatus> = {
  active: "active",
  past_due: "past_due",
  canceled: "canceled",
};

export interface PolarEvent {
  type: string;
  /** accountId 는 체크아웃 metadata 로 실어 보내고 웹훅이 되돌려 받는 계약이다. */
  data: {
    id: string;
    /** ⭐ Polar 가 체크아웃 metadata 를 되돌려 주는 자리 — 실물 확인 (아래 `accountIdOf`). */
    metadata?: Record<string, unknown>;
    status?: string;
    /** 결제 주기 (#132) — `"month"` · `"year"`. 실물 확인 2026-11-03. */
    recurring_interval?: string;
    /** 요금제 역매핑의 입력 (#130) — 평평한 쪽과 중첩된 쪽을 둘 다 받는다. */
    product_id?: string;
    /** ⭐ `metadata` 가 **우리 상품인가**의 표식이다 — 아래 `isOurProduct` 주석 참조. */
    product?: { id?: string; metadata?: Record<string, unknown> };
    /** 실전이 시각 (ISSUE-432) — 순서 가드와 `updatedAt` 의 근거. 없으면 전달 시각으로 읽는다. */
    modified_at?: string | null;
    created_at?: string;
    /** 기간 말 해지 표식 (ISSUE-432) — 우리 해지 PATCH 의 에코가 참으로 실어 온다. */
    cancel_at_period_end?: boolean;
    /**
     * 지불한 기간의 끝 (ISSUE-843) — 화면의 「다음 결제 {날짜}」 근거. Polar OpenAPI
     * `Subscription.current_period_end`(nullable) — 구독 이벤트에만 실리고 주문(Order)엔
     * 없다: 없으면 기존 값을 보존한다(`cancel_at_period_end` 의 그 규율).
     */
    current_period_end?: string | null;
    /** 다음 결제일에 적용할 변경 (ISSUE-1907) — 없으면 null 이다. `product_id` 가 null 이면 멤버 수만 바뀐다. */
    pending_update?: { product_id?: string | null } | null;
    /**
     * 주문이 **결제됐는가** (보안 리뷰 P8a ①) — Polar `Order` 의 **필수 필드**다
     * (실측: OpenAPI `Order.required` 에 `status`·`paid` 가 둘 다 있다).
     * 그래서 **없는 것과 거짓인 것이 다르다**: 없으면 꼴을 모르는 것이고, 거짓이면 안 낸 것이다.
     */
    paid?: boolean;
    /** 할인 뒤·세금 전 실결제액(센트) — 환불이 돌려줄 금액의 축. */
    net_amount?: number;
    /** 단가 기반 가격의 수량 — 워크스페이스 구독은 멤버 수(ISSUE-1434), 고정가인 팩은 null 로 온다(아래 주석). */
    units?: number | null;
    currency?: string;
  };
}

/**
 * 이벤트가 말하는 실전이 시각 (ISSUE-432) — `updatedAt` 에 **전달 시각(now)이 아니라 이
 * 시각**을 찍는다: 장부 TTL 밖의 중복 전달이 레코드를 다시 스탬프하면 체납 유예의
 * 시계가 밀린다. 시각이 안 실린 이벤트만 전달 시각으로 폴백한다(과거 동작 그대로).
 */
function eventTimeOf(data: PolarEvent["data"], now: string): string {
  const at = data.modified_at ?? data.created_at;
  return typeof at === "string" && at.length > 0 ? at : now;
}

/**
 * 계정 id 는 **`data.metadata`** 에서 읽는다 — ⭐ **실물로 확정했다 (2026-11-03).**
 *
 * 어댑터는 체크아웃에 `metadata: { accountId }` 로 실어 보내고(`hub/polar.ts`), Polar 는 그
 * metadata 를 구독에 전파해 웹훅 `data.metadata` 로 되돌려 준다.
 *
 * ⚠️ 이 모듈은 처음에 `data.accountId` **평평한 자리**를 읽고 있었다 — 그건 **선재 버그였고,
 * 실결제 첫 건에서야 드러났을 것**이다. 한동안 둘 다 읽어 두었는데(「당길 조건: 실제 경로를
 * 확인하면 좁힌다」), 그 조건이 실물로 충족됐다:
 *
 *   같은 조직의 다른 제품이 받은 **구독 이벤트 38건 전수 조사**
 *     · `data.accountId`(평평)  …… **0건**   ← 그 경로는 존재한 적이 없다
 *     · `data.metadata`         …… 38건 (그 제품의 체크아웃 키 `uid` 가 실려 있었다)
 *
 * ⇒ 평평한 읽기를 걷는다. 남겨 두면 **없는 경로를 지키는 코드**가 되고, 다음 사람이
 *   「두 꼴이 다 있나 보다」로 읽는다.
 */
function accountIdOf(data: PolarEvent["data"]): string | null {
  const id = data.metadata?.accountId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * 결제 주기를 **웹훅이 되찾는다** (#132) — `data.recurring_interval` 에 실린다(실물 확인:
 * 38건 전부 `"year"`).
 *
 * ⚠️ **이걸 읽지 않으면 연 결제 회원이 월 결제로 보인다** — `intervalOfSubscription` 이
 * 없을 때 월로 떨어지기 때문이다. 혜택은 요금제가 들어 영향이 없지만, 화면이 틀린 말을 하고
 * 「다음 결제일」 계산의 전제가 어긋난다.
 */
function intervalOf(data: PolarEvent["data"]): BillingInterval | undefined {
  return data.recurring_interval === "year" ? "year" : data.recurring_interval === "month" ? "month" : undefined;
}

/** 상품 id 도 두 자리를 본다 — 평평한 `product_id` 와 중첩된 `product.id`. */
function productIdOf(data: PolarEvent["data"]): string | null {
  if (typeof data.product_id === "string" && data.product_id.length > 0) return data.product_id;
  const nested = data.product?.id;
  return typeof nested === "string" && nested.length > 0 ? nested : null;
}

/**
 * Polar 상품 id → 우리 요금제 (#130). 어댑터 설정의 역방향 맵이다.
 *
 * ⛔ **모르는 상품은 시끄럽게 거부한다.** 조용히 넘기면 두 길로 틀린다: 요금제 없이 활성으로
 * 저장하면(돈 받고 무료 혜택) 사용자가 손해를 보고, 아무 층으로 추측하면 공짜로 상위 혜택이
 * 간다. 거부하면 Polar 가 재시도하고 운영자가 맵을 고칠 창이 생긴다 — 「반쯤 된 상태를
 * 조용히 성공으로 포장하지 않는다」(`withdrawAccount`·`firebase-admin.ts` 와 같은 규율).
 */
/**
 * ⭐ **우리 상품인가** — 상품 자신이 든 표식으로 판정한다 (#130, Henry 2026-11-03).
 *
 * 카탈로그 생성이 상품 `metadata` 에 `{ plan }` 을 박는다(`hub/polar-catalog.ts`). 남의
 * 제품 상품에는 그 키가 없다 — **실측으로 확인했다**: 같은 조직의 다른 제품 상품은
 * `metadata` 가 `{}` 였다(구독 이벤트 38건 전부 `data.product.metadata` 를 싣는다).
 *
 * ⚠️ 이것은 **보안 경계가 아니라 소유 표식**이다. 대시보드에서 손으로 바뀔 수 있으므로
 * 권한 판정에 쓰지 않는다 — 진위는 웹훅 서명이 이미 지고, 요금제의 정본은 env 상품 맵이다.
 * 여기서 하는 일은 「이 이벤트를 우리가 처리할 대상인가」라는 **라우팅**뿐이다.
 */
/** 우리 제품의 표식값 — 카탈로그 생성이 상품 metadata 에 박는다 (`hub/polar-catalog.ts`). */
export const PRODUCT_APP_MARKER = "ontoflow";

function isOurProduct(data: PolarEvent["data"]): boolean {
  const meta = data.product?.metadata;
  // ⭐ **선언을 먼저 본다.** `app` 은 「이 상품은 누구 것인가」를 상품이 **직접 말하는** 값이라,
  //    형제 제품도 같은 키로 자기를 선언하면 세 핸들러가 대칭이 된다(추론 0).
  if (meta?.app === PRODUCT_APP_MARKER) return true;
  // ⚠️ 폴백 — `app` 이 생기기 전(또는 대시보드에서 지워진) 상품을 위해 `plan` 의 존재도 받는다.
  //    남의 제품이 우연히 `plan` 키를 쓸 수 있으므로 **선언이 있으면 그쪽이 이긴다**:
  //    `app` 이 **다른 값**이면 남의 것이라고 단정한다.
  if (typeof meta?.app === "string" && meta.app.length > 0) return false;
  return typeof meta?.plan === "string" && meta.plan.length > 0;
}

/**
 * 이벤트의 소속 — 셋갈래다. ⭐ **둘이 아니라 셋인 것이 요점**이다: 「맵에 없다」를 전부
 * 남의 것으로 접으면 **우리 상품인데 env 가 미배선인 경우**(진짜 설정 오류)가 조용해진다.
 *
 *   · `ours`    상품 id 가 우리 맵에 있다 → 정상 처리
 *   · `unwired` 맵엔 없는데 **상품이 우리 표식을 들고 있다** → 설정 오류, 시끄럽게 (`planOfProduct`)
 *   · `foreign` 둘 다 아니다 → 남의 제품, 조용히
 *
 * ⚠️ 맵이 비어 있으면(단일 상품 시절·테스트) 판정할 근거가 없으므로 `ours` 로 둔다 —
 *    그 세계에는 섞일 남의 이벤트가 애초에 없다.
 */
function classify(
  data: PolarEvent["data"],
  products: Readonly<Record<string, PlanId>>,
): "ours" | "unwired" | "foreign" {
  if (Object.keys(products).length === 0) return "ours";
  const productId = productIdOf(data);
  if (productId !== null && products[productId] !== undefined) return "ours";
  return isOurProduct(data) ? "unwired" : "foreign";
}

export function planOfProduct(products: Readonly<Record<string, PlanId>>, productId: string | null): PlanId | null {
  if (productId === null) return null; // 상품을 말하지 않는 이벤트(해지 등) — 요금제를 묻지 않는다
  const plan = products[productId];
  if (plan === undefined) {
    throw new BillingError(422, [
      `모르는 Polar 상품입니다: ${productId} — 요금제 상품 맵(HUB_POLAR_PRODUCT_*)을 확인해 주세요`,
    ]);
  }
  return plan;
}

/**
 * 웹훅 처리 결과. `foreign` 은 **우리 조직의 다른 제품** 이벤트라는 뜻이다 (#130) —
 * 실패가 아니라 「우리 것이 아니다」이므로 호출자는 200 으로 받고 로그만 남긴다.
 */
export interface WebhookOutcome {
  applied: boolean;
  subscription: Subscription | null;
  foreign?: boolean;
  /** 적용 전의 기존 레코드 (ISSUE-432) — 서버의 전이 판정(퍼널 유료 분자)이 재조회 없이 쓴다. */
  previous?: Subscription | null;
}

export function applySubscriptionEvent(
  current: Subscription | null,
  event: PolarEvent,
  now: string,
  /** 요금제 역매핑 (#130) — 미설정(빈 맵)이면 요금제를 묻지 않는다: 단일 상품 시절과 같다. */
  products: Readonly<Record<string, PlanId>> = {},
  /** 상품 → 결제 주기 (ISSUE-1907) — 예약된 변경은 상품 번호만 말해서 주기를 여기서 되찾는다. */
  intervals: Readonly<Record<string, BillingInterval>> = {},
): WebhookOutcome {
  if (!event.type.startsWith("subscription.")) return { applied: false, subscription: current };
  // 타입은 data 필수지만 파서(parsePolarEvent)는 type 만 검증한다 — 런타임 부재의 방어가 이
  // 폴백이고, 빈 id 는 아래 가드(길이 0)가 같은 422 로 거른다. 단언이 아니라 주석된 선언이다.
  const data: PolarEvent["data"] = event.data ?? { id: "" };
  const id = data.id;
  const accountId = accountIdOf(data);

  // ---- ⭐ 「우리 것인가」를 **먼저** 묻는다 (#130, 2026-11-03 보강) ----
  //
  // ⚠️ Polar 웹훅은 **조직 단위**로 퍼진다 — 끝점이 거르는 축은 이벤트 **종류**뿐이고
  // 상품별 필터가 없다(실측: 끝점 스키마에 product 필드가 없고, 한 조직의 다른 끝점이 남의
  // 상품 이벤트 110건을 실제로 받고 있었다). 조직을 공유하면 **남의 구독 이벤트가 들어온다.**
  //
  // 가르는 축은 **상품**이다 — 「우리 체크아웃인가」가 아니라 「우리가 파는 물건인가」가
  // 진짜 질문이기 때문이다(`isOurProduct`). 그 셋갈래가 아래 `classify` 다.
  const belongs = classify(data, products);
  if (belongs === "foreign") {
    // 남의 제품 — 던지면 Polar 가 남의 이벤트에 무한 재시도를 건다.
    return { applied: false, subscription: current, foreign: true };
  }
  if (typeof id !== "string" || id.length === 0 || accountId === null) {
    throw new BillingError(422, [
      "웹훅 데이터에 구독 id·계정 id 가 없습니다 — 체크아웃 metadata 왕복이 계약입니다",
    ]);
  }
  // ---- 순서·동일성 가드 (ISSUE-432) — 웹훅은 순서를 약속하지 않는다 ----
  //
  // 해지 후 재구독에서 구 구독의 canceled 가 새 구독 active **뒤에** 도착하면, 가드 없는
  // 덮어쓰기는 결제 중인 사용자를 무료로 떨어뜨리고 `paidTriggerEvent` 가 유료 0 을 오보한다
  // (서빙 복귀 시계 오발). 축은 둘이다 — ⑴ **동일성**: 다른 `polarId` 의 이벤트는 이 레코드의
  // 과거가 아니라 남이다 ⑵ **시각**: 같은 구독의 과거 이벤트(재전달 포함)는 레코드를 되돌리지
  // 않는다. 같은 시각(같은 이벤트의 재전달)은 적용돼도 동일 레코드라 멱등이다.
  const evAt = eventTimeOf(data, now);
  const sameSub = current !== null && current.polarId === id;
  if (sameSub && Date.parse(evAt) < Date.parse(current.updatedAt)) {
    return { applied: false, subscription: current };
  }
  // ⚠️ `subscription.canceled` 는 기간 말 해지를 **예약한 순간**에도 온다 — 그때 상태는 아직 active · past_due 이고 혜택은
  //    기간 끝까지다(Polar: 「Customers might still have access until the end of the current period」). 살아 있는 상태가
  //    실려 오면 닫지 않고 아래 갱신 길로 보낸다: 예약 표식만 선다. 닫는 것은 기간 끝의 canceled · revoked 다.
  const live = data.status === "active" || data.status === "past_due";
  if (event.type === "subscription.revoked" || (event.type === "subscription.canceled" && !live)) {
    if (current !== null && !sameSub) {
      // 다른 구독의 해지 — 재구독 역순 전달의 전형이다: 죽은 구독이 산 레코드를 밀어내지 못한다.
      return { applied: false, subscription: current };
    }
    // 해지는 요금제를 묻지 않는다 — 혜택이 무료 층으로 떨어지는 것이 상태가 말하는 전부다.
    // 요금제·주기·코호트는 보존한다: 「무엇을 해지했나」가 기록으로 남는다 (보류·해지 표식은 닫힌 일이라 걷는다).
    const kept = !sameSub
      ? {}
      : {
          ...(current.plan === undefined ? {} : { plan: current.plan }),
          ...(current.interval === undefined ? {} : { interval: current.interval }),
          ...(current.cohort === undefined ? {} : { cohort: current.cohort }),
        };
    return { applied: true, subscription: { accountId, polarId: id, status: "canceled", updatedAt: evAt, ...kept } };
  }
  const status = SUBSCRIPTION_STATUS[data.status ?? ""];
  if (status === undefined) return { applied: false, subscription: current };
  if (current !== null && !sameSub) {
    // 다른 polarId 가 레코드를 차지하는 길은 **더 새로운 활성**뿐이다 (재구독의 새 구독).
    // 구 구독 이벤트의 재전달은 — 활성이었더라도 — 지금 레코드보다 과거라 여기서 걸러진다.
    if (status !== "active" || Date.parse(evAt) <= Date.parse(current.updatedAt)) {
      return { applied: false, subscription: current };
    }
  }
  // 상속은 **같은 구독**에만 선다 (ISSUE-432) — 상품 정보 없는 갱신 이벤트가 요금제·주기를
  // 잃지 않되, 재구독(새 polarId)이 옛 구독의 판을 물려받지는 않는다: 새 구독은 지금 카탈로그로
  // 산 것이다 (제8조⑦ 의 코호트 약속은 「그 구독」에 선다).
  const inherited = sameSub ? current : null;
  // 맵이 비어 있으면 요금제 칸을 비운다 — `planOfSubscription` 이 그것을 무료 층으로 닫는다.
  const plan =
    Object.keys(products).length === 0 ? undefined : (planOfProduct(products, productIdOf(data)) ?? inherited?.plan);
  const interval = intervalOf(data) ?? inherited?.interval;
  // ⭐ 보류(pendingPlan/Interval)는 **예약의 기록**이다 (ISSUE-432) — 치우는 것은 요금제·주기가
  //    **실제로 바뀐** 이벤트뿐이다: Polar 가 `next_period` 변경을 적용하면 새 값이 실려 오고,
  //    그때 「다음 주기」가 「지금」이 된 것이다. 그 밖의 웹훅(갱신·상태 전이)은 예약을 보존한다.
  //    ⭐ 본문이 예약을 말하면(`pending_update`) 그 말이 정본이다 (ISSUE-1907) — 우리 요청이 시간 초과였거나, 고객이
  //    Polar 화면에서 예약을 거뒀거나, Polar 가 스스로 버린 경우를 여기서 맞춘다. 모르는 상품이면 기록을 건드리지 않는다.
  //    한계: 예약 직전의 웹훅이 뒤늦게 같은 수정 시각으로 오면 예약 표시가 잠시 틀릴 수 있다. 화면 표시에만 쓰이고
  //    요금제 · 청구는 Polar 가 정하며, 다음 웹훅이 맞춘다.
  const told = data.pending_update;
  const toldProduct = told?.product_id ?? null;
  const pendingKept: Pick<Subscription, "pendingPlan" | "pendingInterval"> =
    told !== undefined && toldProduct === null
      ? {}
      : toldProduct !== null && products[toldProduct] !== undefined
        ? {
            pendingPlan: products[toldProduct],
            ...(intervals[toldProduct] === undefined ? {} : { pendingInterval: intervals[toldProduct] }),
          }
        : inherited !== null &&
            (plan ?? null) === (inherited.plan ?? null) &&
            (interval ?? "month") === (inherited.interval ?? "month")
          ? {
              ...(inherited.pendingPlan === undefined ? {} : { pendingPlan: inherited.pendingPlan }),
              ...(inherited.pendingInterval === undefined ? {} : { pendingInterval: inherited.pendingInterval }),
            }
          : {};
  // 기간 말 해지 표식 — 에코가 명시하면 그 말이 정본이고(참·거짓 모두), 말하지 않으면 보존한다.
  const cancelAtPeriodEnd =
    data.cancel_at_period_end ?? (inherited?.cancelAtPeriodEnd === true ? true : undefined);
  // 기간 끝 (ISSUE-843) — 같은 규율: 말하면 정본(빈 값·null 은 「없음」), 말하지 않으면 보존.
  const currentPeriodEnd =
    data.current_period_end === undefined
      ? inherited?.currentPeriodEnd
      : typeof data.current_period_end === "string" && data.current_period_end !== ""
        ? data.current_period_end
        : undefined;
  // 기간 중 올림 (ISSUE-1924) — 웹훅이 기록을 칸마다 다시 지으므로 여기서 잇거나 새로 적는다.
  const next = withPlanRaise(inherited, {
    accountId,
    polarId: id,
    status,
    updatedAt: evAt,
    // 코호트 (ISSUE-242 AC9 — 제8조⑦): 생성 시의 가격판이 찍히고 같은 구독의 갱신이 보존한다
    // — 상태·요금제가 바뀌어도 「언제 산 구독인가」는 바뀌지 않는다. ⚠️ ISSUE-432 전엔 이
    // 보존이 죽은 코드였다(웹훅이 current=null 로 불렀다): 가격 개정 뒤 갱신 한 번에 코호트가
    // 새 판으로 덮이는 제8조⑦ 위반 경로였다.
    cohort: inherited?.cohort ?? PLANS_COHORT,
    ...(plan === undefined ? {} : { plan }),
    ...(interval === undefined ? {} : { interval }),
    ...pendingKept,
    ...(cancelAtPeriodEnd === true ? { cancelAtPeriodEnd: true } : {}),
    ...(currentPeriodEnd === undefined ? {} : { currentPeriodEnd }),
  }, evAt);
  // 갱신 안내의 표식 (ISSUE-1933) — 안내한 조건이 그대로일 때만 잇는다.
  if (inherited?.renewalNoticeFor !== undefined && sameTerms(inherited, next)) next.renewalNoticeFor = inherited.renewalNoticeFor;
  return { applied: true, subscription: next };
}

// API5 웹훅 입구 — 서명이 맞지 않으면 상태 변경 0 으로 선다 (AC10). 검증을 지나야만
// 본문이 해석된다: 위조 본문이 상태에 닿는 경로가 없다.
async function verifiedWebhookEvent(
  secret: string,
  headers: WebhookHeaders,
  payload: string,
  now: string,
): Promise<PolarEvent> {
  if (!(await verifyWebhookSignature(secret, headers, payload, now))) {
    throw new BillingError(401, ["웹훅 서명이 맞지 않습니다 — 위조로 보고 상태 변경 0"]);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(payload);
  } catch (e) {
    throw new BillingError(422, [`웹훅 본문이 JSON 이 아닙니다: ${(e as Error).message}`]);
  }
  if (typeof doc !== "object" || doc === null || typeof (doc as { type?: unknown }).type !== "string") {
    throw new BillingError(422, ["웹훅 본문에 type 이 없습니다"]);
  }
  return doc as unknown as PolarEvent;
}

export async function handlePolarWebhook(
  secret: string,
  headers: WebhookHeaders,
  payload: string,
  /**
   * 기존 구독 조회 (ISSUE-432) — 호출자가 저장소 읽기를 잇는다. ⚠️ **null 상수가 아니라
   * 조회를 받는 것이 이 자리의 계약이다**: 웹훅이 current=null 로 부르던 동안
   * `applySubscriptionEvent` 의 보존(코호트·요금제 폴백·보류)과 가드가 전부 죽은 코드였다.
   */
  lookup: (accountId: string) => Promise<Subscription | null>,
  now: string,
  /** 요금제 역매핑 (#130) — 상품 맵. 빈 맵이면 요금제를 묻지 않는다. */
  products: Readonly<Record<string, PlanId>> = {},
  intervals: Readonly<Record<string, BillingInterval>> = {},
): Promise<WebhookOutcome> {
  const event = await verifiedWebhookEvent(secret, headers, payload, now);
  // 조회는 구독 축에만 — 서명을 지난 본문의 accountId 로만 저장소에 닿는다 (위조 조회 0).
  const accountId = event.type.startsWith("subscription.")
    ? accountIdOf(event.data ?? { id: "" })
    : null;
  const current = accountId === null ? null : await lookup(accountId);
  return { ...applySubscriptionEvent(current, event, now, products, intervals), previous: current };
}

// ---- 팩 구매·환불의 Polar 왕복 (#193 B4 · ISSUE-233 AC7·AC8) ----
//
// 팩은 **구독이 아니라 일회성 주문**이다(제8조⑦ 코호트 밖) — Polar 축으로는 `order.*` 이벤트.
// 체크아웃 metadata 의 accountId 왕복 계약은 구독과 같고, 「우리 팩인가」는 상품 metadata 의
// `{ app, pack }` 표식으로 가린다(카탈로그 CLI 가 박는다 — 구독 상품의 `{ app, plan }` 과 같은 결).

/** 팩 상품의 표식값 — 카탈로그 생성이 상품 metadata `pack` 에 박는다. */
export const PACK_PRODUCT_MARKER = "credit-pack";

export interface PackWebhookOutcome {
  applied: boolean;
  ownerId?: string;
  /** `order.created` — 결제가 선 주문이 팩 하나로 적재된다 (id = Polar 주문 id). */
  pack?: CreditPack;
  /** `order.refunded` — 환불된 주문의 팩을 회수한다. */
  refundedPackId?: string;
  /** 결제가 서지 않아 적립하지 않았다 — 호출처가 **로그로 남긴다**(조용한 무시 0). */
  skipped?: "unpaid";
  /** 결제 사실을 읽을 수 없는 꼴이라 **옛 동작으로** 적립했다 — 역시 로그에 선다. */
  settlementUnknown?: boolean;
}

export function applyPackOrderEvent(event: PolarEvent, now: string): PackWebhookOutcome {
  if (!event.type.startsWith("order.")) return { applied: false };
  const data: PolarEvent["data"] = event.data ?? { id: "" }; // 런타임 부재 방어 — 빈 id 는 아래 422 가드 몫

  const meta = data.product?.metadata;
  // ⚠️ 구독 상품의 주문 이벤트도 여기로 온다(Polar 는 구독 청구도 order 를 낸다) — 팩 표식이
  //    없으면 전부 무시한다: 구독 축은 subscription.* 핸들러가 들고, 남의 제품도 여기서 걸러진다.
  if (meta?.app !== PRODUCT_APP_MARKER || meta.pack !== PACK_PRODUCT_MARKER) return { applied: false };
  const id = data.id;
  const ownerId = accountIdOf(data);
  if (typeof id !== "string" || id.length === 0 || ownerId === null) {
    throw new BillingError(422, ["팩 주문 웹훅에 주문 id·계정 id 가 없습니다 — 체크아웃 metadata 왕복이 계약입니다"]);
  }
  if (event.type === "order.refunded") return { applied: true, ownerId, refundedPackId: id };

  // ⛔ **적립의 방아쇠가 틀렸었다** (보안 리뷰 P8a ①): `order.created` 는 Polar 문서 그대로
  //    「새 주문이 **생겼다**」이고, 결제됐다는 뜻이 아니다. 결제된 주문에는 `order.paid` 가
  //    따로 있다(실측: OpenAPI 의 `WebhookOrderCreatedPayload` = "Sent when a new order is
  //    created" · `WebhookOrderPaidPayload` = "Sent when an order is paid").
  //    즉 **결제가 서지 않은 주문도 1,000크레딧을 받았다.**
  // ⇒ 둘 다 받되 **결제 사실을 본다**. 같은 주문 id 는 허브가 한 번만 적재하므로(멱등) 두
  //   이벤트가 다 와도 적립은 한 번이다.
  if (event.type === "order.paid" || event.type === "order.created") {
    const settled = orderSettled(data);
    // ⚠️ **없는 것과 거짓인 것을 가른다.** 서명을 지난 본문만 여기 오므로(위조 0), 필드가
    //    아예 없는 것은 「공격」이 아니라 「꼴을 모른다」다 — 그때 막으면 **돈을 낸 고객이
    //    빈손이 된다**. 모르면 옛 동작(적립)을 유지하되, 호출처가 그것을 로그로 드러낸다.
    if (settled === false) return { applied: true, ownerId, skipped: "unpaid" };
    return {
      applied: true,
      ownerId,
      pack: newCreditPack(id, now, paidAmountOf(data)),
      ...(settled === null ? { settlementUnknown: true } : {}),
    };
  }
  return { applied: false }; // order.updated 등 — 적재·회수 둘 다 아니다
}

/** 결제가 섰는가 — `true`/`false`/**`null`(꼴을 모른다)** 셋이다. */
function orderSettled(data: PolarEvent["data"]): boolean | null {
  if (typeof data.paid === "boolean") return data.paid;
  if (typeof data.status === "string") {
    // 일부 환불이 난 주문도 **결제는 섰다** — 회수는 order.refunded 축이 따로 진다.
    return data.status === "paid" || data.status === "partially_refunded";
  }
  return null;
}

/** 실결제액 — 금액과 통화가 **둘 다** 있을 때만 믿는다(한쪽만 있으면 환불 금액을 못 만든다). */
function paidAmountOf(data: PolarEvent["data"]): { netAmount: number; currency: string } | undefined {
  const amount = data.net_amount;
  const currency = data.currency;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return undefined;
  if (typeof currency !== "string" || currency.length === 0) return undefined;
  return { netAmount: Math.trunc(amount), currency };
}

export async function handlePolarPackWebhook(
  secret: string,
  headers: WebhookHeaders,
  payload: string,
  now: string,
): Promise<PackWebhookOutcome> {
  return applyPackOrderEvent(await verifiedWebhookEvent(secret, headers, payload, now), now);
}

/**
 * 환불 판정 (AC7·AC8) — 7일 안 · 미사용 전액뿐이다. 거부는 이유가 다른 두 문장으로 선다:
 * UI 는 `ConsoleView.packs[].refundable` 로 진입점 자체를 가리고, 이 판정은 그 뒤의 집행이다.
 * 실제 환불은 Polar 가 지고(어댑터), 이 판정의 통과가 그 호출의 전제다 — 순서는 판정 → Polar → 저장.
 */
export function requestPackRefund(
  auth: BillingAuth,
  packs: readonly CreditPack[],
  packId: string,
  now: string,
): CreditPack {
  assertAccountOwner(auth);
  const pack = packs.find((p) => p.id === packId);
  if (pack === undefined) throw new BillingError(404, ["그 팩이 없습니다"], ["pack-missing"]);
  if (!packRefundable(pack, now)) {
    throw new BillingError(422, [
      pack.remaining < pack.credits
        ? "이미 사용한 팩은 환불할 수 없습니다 — 환불은 미사용 전액뿐입니다"
        : `환불 창(구매 후 ${CREDIT_PACK.refundDays}일)이 지났습니다`,
    ], [pack.remaining < pack.credits ? "pack-used" : { code: "pack-refund-late", values: { n: String(CREDIT_PACK.refundDays) } }]);
  }
  return pack;
}

// ---- 해지 같은 도구 (AC2 · 공정위 고시 2025-8호) — 가입한 콘솔(S3) 안의 한 호출로
// 완결된다: 입력에 이메일·전화 같은 추가 채널이 아예 없다. Polar 쪽 해지 API 는 어댑터가
// 잇고, 이 판정의 반환이 곧 해지 접수 완결이다 ----

export function cancelSubscription(
  auth: BillingAuth,
  subscription: Subscription | null,
  now: string,
): Subscription {
  assertAccountOwner(auth);
  if (subscription === null) throw new BillingError(404, ["해지할 구독이 없습니다"], ["subscription-none-cancel"]);
  // 기간 말 해지 (ISSUE-432) — Polar 엔 `cancel_at_period_end` 를 보내면서 로컬만 즉시
  // canceled 로 꺾으면 셋이 틀린다: 지불한 잔여 기간의 유료 혜택 상실 ·
  // Polar 의 updated(active) 에코와 상태 왕복 · paid-zero 서빙 신호 조기 발화.
  // 상태를 canceled 로 닫는 것은 **기간 말의 해지 웹훅**이고, 여기는 접수 표식만 선다.
  if (subscription.cancelAtPeriodEnd === true) return subscription; // 재접수 — 시계 재스탬프 0
  return { ...subscription, cancelAtPeriodEnd: true, updatedAt: now };
}

/**
 * 탈퇴 대기가 집행될 때인가 (ISSUE-1749) — 결제한 기간이 끝났으면 참이다.
 *
 * - 구독 기록이 없거나 이미 끝났으면(canceled) 지금이다.
 * - 기간 말 해지가 걸린 구독은 기간 끝(`currentPeriodEnd`)이 지났을 때다. 끝을 모르면 기간 말 웹훅이
 *   canceled 로 닫을 때까지 기다린다(추측하지 않는다).
 * - ⛔ 해지가 걸리지 않은 활성 구독은 **집행하지 않는다** — 그대로 지우면 계정 없는 사람에게 갱신 청구가 이어진다.
 *   탈퇴는 해지를 건 뒤에만 대기로 서므로, 이 꼴은 누가 그 사이 해지를 걷은 것이다(사람이 볼 일).
 */
export function withdrawalDue(account: Account, subscription: Subscription | null, now: string): boolean {
  if (account.withdrawalPending == null) return false;
  if (subscription === null || subscription.status === "canceled") return true;
  if (subscription.cancelAtPeriodEnd !== true) return false;
  return subscription.currentPeriodEnd !== undefined && Date.parse(subscription.currentPeriodEnd) <= Date.parse(now);
}

/**
 * 탈퇴한 계정의 구독 기록을 지울 때 (ISSUE-1749 · Henry 판정 2026-12-18 「전상법 5년 보존이니까 UUID 와 이어지는 기록으로」) —
 * 전자상거래법 시행령 제6조 ①의 「대금결제 및 재화등의 공급에 관한 기록」 5년. 기록은 계정 UUID 를 키로 남고
 * 이메일 · 로그인 수단은 계정 행과 함께 사라진다. 시계는 그 기록이 마지막으로 닫힌 시각(`updatedAt`)이다.
 */
export const PAYMENT_RECORD_RETENTION_YEARS = 5;

export function paymentRecordExpired(subscription: Subscription, now: string): boolean {
  return subscription.status === "canceled" && retentionOver(subscription.updatedAt, now);
}

function retentionOver(closedAt: string, now: string): boolean {
  const until = new Date(closedAt);
  until.setUTCFullYear(until.getUTCFullYear() + PAYMENT_RECORD_RETENTION_YEARS);
  return until.getTime() <= Date.parse(now);
}

/**
 * 구독이 끝난 결제 담당자 이메일 (ISSUE-2054 · Henry 2026-12-29 「5년 후 삭제」) — 워크스페이스 문서에서 떼어 따로 보관한다
 * (개인정보 보호법 제21조 ③). 화면에도 발송에도 쓰지 않고, 5년이 지나면 지운다. 워크스페이스가 먼저 삭제돼도 기한까지 남는다.
 */
export interface BillingContactRecord {
  orgId: string;
  polarId: string;
  email: string;
  endedAt: string;
}

export const billingContactRecordExpired = (record: BillingContactRecord, now: string): boolean => retentionOver(record.endedAt, now);

/** 떼어 낼 때가 됐는가 — 구독이 끝났고 그 전에 적은 주소다. 끝난 뒤에 적은 주소는 다음 결제를 위한 것이라 그대로 둔다. */
export function billingContactEnded(contact: { setAt: string } | undefined, subscription: Subscription | null): boolean {
  if (contact === undefined || subscription?.status !== "canceled") return false;
  return Date.parse(contact.setAt) <= Date.parse(subscription.updatedAt);
}

// ---- 증액·무료→유료 전환 (AC3 · `§13`⑥) — 30일 전 동의 없이 시행되지 않는다 ----

export const PLAN_CHANGE_NOTICE_DAYS = 30;

export interface PlanChange {
  kind: "increase" | "free-to-paid";
  effectiveAt: string;
  /** 사전 동의 — null 이면 시행 자체가 없다. */
  consent: { grantedAt: string } | null;
}

export function assertPlanChangeEnforceable(change: PlanChange, now: string): void {
  const problems: string[] = [];
  if (change.consent === null) {
    problems.push("사전 동의가 없습니다 — 30일 전 동의 없이 시행되지 않습니다 (`§13`⑥)");
  } else {
    const noticeMs = PLAN_CHANGE_NOTICE_DAYS * 24 * 60 * 60 * 1000;
    if (Date.parse(change.effectiveAt) - Date.parse(change.consent.grantedAt) < noticeMs) {
      problems.push(`동의가 시행일 ${PLAN_CHANGE_NOTICE_DAYS}일 전을 지나 받혔습니다 — 시행일을 미룹니다`);
    }
  }
  if (Date.parse(now) < Date.parse(change.effectiveAt)) {
    problems.push("아직 시행일 전입니다");
  }
  if (problems.length > 0) throw new BillingError(403, problems);
}

// ---- 크레딧 지갑 (#193·#197 · ISSUE-233) — 월 지급분 + 팩, 소비처는 추출뿐 ----

// ⭐ 값은 `plans.ts` 의 무료 칸에서 온다 — 가격·크레딧의 단일 소스다.
export const FREE_MONTHLY_CREDITS = FREE_CREDITS;

// 집계 — 소비 수·시점·노트 식별자(경로)만 남는다 (AC6 · 스펙 AC42): 노트 내용·제목이 들어올
// 필드 자체가 없다. ⚠️ chargedNotes 의 키는 vault 상대 경로다(워크스페이스 풀은 멤버 계정 id
// 접두가 붙는다 — decideOrgExtraction, #441) — 「같은 달 같은 노트 재추출
// 무소비」(#193 최신 유지권)의 장부라 경로가 필요하고, 월이 바뀌면 통째로 비워진다.
export interface UsageRecord {
  accountId: string;
  /** 월 지갑의 달 — "YYYY-MM". 달이 바뀌면 지급분·장부가 0 에서 다시 선다 (팩은 보존). */
  period: string;
  /** 이 달에 월 지급분에서 소비한 크레딧. */
  credits: number;
  /**
   * 이 달에 과금된 노트 → 크레딧 — 같은 달 재추출은 여기 있으면 0 이다.
   *
   * ⛔ **키는 노트 경로였다**(보안 리뷰 P2 ①). 옵시디언 vault 의 경로는 곧 **제목**이라, 보관 0
   *    을 내건 허브의 DB 에 「이 사람이 이 달에 무엇을 썼나」가 평문으로 쌓였다 — 내용은 안
   *    남기면서 목차를 남긴 꼴이다.
   * ⇒ 키는 이제 `usageNoteKey(noteKeySalt, 경로)` 의 HMAC 이다. 유지권 판정은 **같은 입력이
   *   같은 키를 낸다**는 성질만 쓰므로 그대로 서고, 평문 제목은 사라진다.
   */
  chargedNotes: Record<string, number>;
  /**
   * 유지권 키의 솔트 — 이 지갑의 것이다 (P2 ①).
   *
   * ⭐ **지갑에 두는 것이 설계다**: 지키려는 데이터(`chargedNotes`) 옆에 살아서, 탈퇴로 지갑이
   *    지워지면 키를 되맞출 재료도 함께 사라진다(`removeUsage`). 서버 전역 비밀이 아니므로
   *    배포 설정이 늘지 않고, 한 지갑의 유출이 다른 지갑을 풀지 못한다.
   * ⚠️ 달이 바뀌어도 **보존된다** — 주기 리셋이 `{ ...usage }` 를 펼치기 때문이다. 유지권이
   *    달 안에서만 의미를 가지므로 보존 여부가 판정을 바꾸지는 않는다.
   */
  noteKeySalt?: string;
  lastAt: string | null;
  /** 최초 전체 색인 완주 시각 — 사용자 데이터베이스당 영구 1회 (AC7 · 소비 0). */
  initialIndexAt: string | null;
  /** 워크스페이스 지갑 전용 — 멤버별 최초 색인 (사람×워크스페이스 영구 1회, #193). */
  initialIndexBy?: Record<string, string>;
  /**
   * 첫 색인에서 일시 보류된 노트의 키 (ISSUE-1411, Henry 2026-12-07 「무료로 하자」) — 다음 처리 1회가 소비 0 이다.
   * 첫 색인의 몫이라 달이 바뀌어도 남고, 처리되면 걷힌다. 키는 `chargedNotes` 와 같은 해시다.
   */
  initialHeld?: string[];
  /**
   * 열린 첫 색인 주행 (ISSUE-1511) — 첫 묶음이 열고 마지막 묶음이 닫는다. 닫히면 이 칸이 사라지고
   * `initialIndexAt` 이 찍힌다. 달이 바뀌어도 남는다(첫 색인의 몫이다).
   */
  initialRun?: InitialIndexRun;
  /** 워크스페이스 지갑 전용 — 멤버별 열린 첫 색인 주행 (ISSUE-1511). */
  initialRunBy?: Record<string, InitialIndexRun>;
  /**
   * 사용량 고지 장부 (AC12 — 80% 알림 · 100% 거래 고지) — 보낸 시각. ⭐ **주기 귀속**이다:
   * 달이 바뀌면 지갑과 함께 비워져 「같은 주기에 중복 발송되지 않는다」가 이 한 자리로 선다.
   */
  notices?: Partial<Record<UsageNoticeKind, string>>;
}

/**
 * 월 경계의 시간대 — **KST** 다 (#441 ③). 약관·가격이 말하는 「월」은 고객(판매 지역 한국)의
 * 달력이고, UTC 경계면 지갑·무소비 장부가 매월 1일 **오전 9시**에 리셋돼 약속과 어긋난다.
 * 지갑 리셋(`decideCreditSpend` 의 period 전환)과 소진 예측(`depletionForecastAt`)이 같은
 * 경계를 봐야 하므로 상수 하나에서 파생한다.
 */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export const monthOf = (now: string): string => {
  const ms = Date.parse(now);
  // ISO 가 아니면 옛 동작(UTC 머리 7자)으로 — 여기서 새 실패 꼴을 만들지 않는다.
  return Number.isNaN(ms) ? now.slice(0, 7) : new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 7);
};

export function emptyUsage(accountId: string, now: string): UsageRecord {
  return { accountId, period: monthOf(now), credits: 0, chargedNotes: {}, lastAt: null, initialIndexAt: null };
}

// ---- 크레딧 팩 — 일회성 구매 (제8조⑦ 코호트 밖 · 5년 유효 · 7일 미사용 전액 환불) ----

export interface CreditPack {
  id: string;
  purchasedAt: string;
  credits: number;
  remaining: number;
  expiresAt: string;
  /**
   * **실제로 결제된 금액**(센트) — 환불이 이것을 돌려준다 (보안 리뷰 P8a ②).
   *
   * ⛔ 전에는 환불이 `CREDIT_PACK.usd * 100` 상수를 보냈다. 할인·쿠폰·다른 통화로 그보다 적게
   *    받은 주문도 **$15 를 돌려주는** 꼴이라, 차액이 그대로 손실이었다.
   * Polar `Order.net_amount` 다 — 「할인 뒤·세금 전」이고, 환불 API 가 받는 금액의 축과 같다
   *    (실측: OpenAPI `RefundCreate.amount` = 「Amount to refund in cents」 ·
   *    `Order.refundable_amount` = 「net, before taxes」).
   * ⚠️ 선택 필드다 — 이 변경 **전에 산 팩에는 없다**. 그때는 상수 폴백이고, 그 폴백이 바로
   *    위의 결함이므로 로그로 드러낸다(조용한 상수 복귀가 가장 나쁘다).
   */
  netAmount?: number;
  /** 결제 통화 — 금액과 짝이다. 둘 중 하나만 있으면 금액을 믿지 않는다. */
  currency?: string;
}

export function newCreditPack(id: string, now: string, paid?: { netAmount: number; currency: string }): CreditPack {
  const expires = new Date(Date.parse(now));
  expires.setUTCFullYear(expires.getUTCFullYear() + CREDIT_PACK.validYears);
  return {
    id,
    purchasedAt: now,
    credits: CREDIT_PACK.credits,
    remaining: CREDIT_PACK.credits,
    expiresAt: expires.toISOString(),
    ...(paid === undefined ? {} : { netAmount: paid.netAmount, currency: paid.currency }),
  };
}

export const packLive = (pack: CreditPack, now: string): boolean =>
  pack.remaining > 0 && Date.parse(now) < Date.parse(pack.expiresAt);

export function packsBalance(packs: readonly CreditPack[], now: string): number {
  return packs.filter((p) => packLive(p, now)).reduce((sum, p) => sum + p.remaining, 0);
}

/** 환불 가능 — 7일 안 + 미사용 전액뿐이다 (#193 B4). 부분 사용은 어떤 창에서도 불가다. */
export function packRefundable(pack: CreditPack, now: string): boolean {
  const ageDays = (Date.parse(now) - Date.parse(pack.purchasedAt)) / (24 * 60 * 60 * 1000);
  return ageDays <= CREDIT_PACK.refundDays && pack.remaining === pack.credits;
}

/** 콘솔 팩 목록 한 줄의 꼴 (ISSUE-436 ③) — `refundable` 이 환불 진입점의 스위치다. */
export interface PackView {
  id: string;
  purchasedAt: string;
  expiresAt: string;
  credits: number;
  remaining: number;
  refundable: boolean;
}

/** 팩 목록 화면 판정 (ISSUE-436 ③) — 개인·워크스페이스가 같은 꼴을 그린다. 소진·만료분은 빠진다. */
export function packListView(packs: readonly CreditPack[], now: string): PackView[] {
  return packs
    .filter((p) => packLive(p, now))
    .map((p) => ({
      id: p.id,
      purchasedAt: p.purchasedAt,
      expiresAt: p.expiresAt,
      credits: p.credits,
      remaining: p.remaining,
      refundable: packRefundable(p, now),
    }));
}

/**
 * 소진 예측 (ISSUE-436 ① — #193 「잔량·소진 예측·80/100% 거래 고지」의 가운데 조각) —
 * 당월 소비 속도(일할)로 남은 크레딧(쿼터 잔량 + 팩)의 소진 시점을 외삽한다.
 * null = 비표시: 소비 0 · 쿼터 무한 · 이미 소진(100% 고지가 그 자리를 진다) · 집계가 당월이
 * 아니다 · 이 속도면 월이 먼저 바뀐다(쿼터가 리셋되므로 **당월 한정** 예측이다).
 */
export function depletionForecastAt(
  pool: { monthlyCredits: number; used: number } | null,
  packsLeft: number,
  period: string,
  now: string,
): string | null {
  if (pool === null || pool.used <= 0 || period !== monthOf(now)) return null;
  const remaining = pool.monthlyCredits - pool.used + packsLeft;
  if (remaining <= 0) return null;
  const start = Date.parse(`${period}-01T00:00:00+09:00`); // 월 경계는 KST 다 (monthOf 주석)
  const nowMs = Date.parse(now);
  if (!Number.isFinite(start) || !Number.isFinite(nowMs) || nowMs <= start) return null;
  const rate = pool.used / ((nowMs - start) / 86_400_000); // 크레딧/일
  const atMs = nowMs + (remaining / rate) * 86_400_000;
  const [y, m] = period.split("-");
  // Date.UTC 의 월은 0-기반이라, 1-기반 m 을 그대로 넣으면 **다음 달 1일**(UTC)이다 — 의도다.
  // KST 경계로 옮기려 오프셋을 뺀다 (12월도 연도 넘김이 Date.UTC 오버플로우로 선다).
  if (atMs >= Date.UTC(Number(y), Number(m), 1) - KST_OFFSET_MS) return null;
  return new Date(atMs).toISOString();
}

/** 소비 — 월 지급분 먼저, 팩은 오래된 것부터. 호출 전에 잔량 검사를 끝낸 자리다. */
function consumePacks(packs: readonly CreditPack[], amount: number, now: string): CreditPack[] {
  let left = amount;
  return [...packs]
    .sort((a, b) => a.purchasedAt.localeCompare(b.purchasedAt))
    .map((p) => {
      if (left === 0 || !packLive(p, now)) return p;
      const take = Math.min(p.remaining, left);
      left -= take;
      return { ...p, remaining: p.remaining - take };
    });
}

/**
 * 소비처 셋 (#193·#197 · 약관 제8조③ — 「소비처 = 증분 추출 + 노트 합성」, 최초 색인은 무소비
 * 1회): `synthesis` 는 ISSUE-361 로 합류했다 — 판정 규칙은 incremental 과 동일하게
 * decideCreditSpend 하나를 지난다(같은 달 같은 식별자 무소비·hold·팩·고지 전부 공유).
 */
export type ExtractionKind = "initial-index" | "incremental" | "synthesis";

export interface ExtractionRequest {
  kind: ExtractionKind;
  /**
   * 첫 색인 주행의 전체 노트 키 (ISSUE-1511) — **주행을 여는 호출에서만 읽는다.** 없으면 `notes` 가 전체다.
   * 열린 주행이 있으면 무시한다: 호출마다 다른 목록을 보내도 첫 묶음이 정한 분모가 바뀌지 않는다.
   */
  manifest?: string[];
  /** 영구 보류된 노트의 키 (ISSUE-1511) — 주행 목록에서 빼기만 한다. 차감도 무료도 없다. */
  dropped?: string[];
  /**
   * 처리할 노트 — 식별자(경로)와 처리량(자 수)뿐이다: 내용은 이 판정에 닿지 않는다.
   * 합성의 식별자는 `synthesis:<소스id>` 다 — vault·소스 노트 경로(`<id>:/…`)와 꼴이 달라
   * 충돌이 없고, 「그 달 그 소스 재합성 무소비」가 추출의 유지권과 같은 기구로 선다.
   */
  notes: BilledNote[];
}

export interface BilledNote {
  /** 유지권 장부의 키 — **해시다**(`usageNoteKey`). 평문 경로는 여기 오지 않는다 (P2 ①). */
  id: string;
  chars: number;
  /**
   * 옛 평문 키 — **읽기 전용 이행 창**이다.
   *
   * ⚠️ 이 변경 전 그 달에 이미 과금된 노트는 장부에 **경로 그대로** 들어 있다. 해시 키로만
   *    찾으면 안 맞아서, 이미 낸 그 달의 노트를 **다시 과금**한다. 그래서 조회만 둘을 다 본다.
   * ⛔ 쓰기에는 쓰지 않는다 — 새로 적히는 키는 언제나 해시뿐이다. 달이 바뀌면 주기 리셋이
   *    장부를 비워 평문이 자연히 사라지므로, 이 칸은 그때 지워도 되는 **한 달짜리**다.
   */
  legacyId?: string;
  /** 우리 쪽 사정으로 다시 처리하는 노트 — 차감 0 (ISSUE-2002). 허브가 붙인다: 요청 본문의 값은 읽지 않는다. */
  free?: true;
}

/** 유지권 조회 — 해시 키 우선, 없으면 옛 평문 키(이행 창). 쓰기는 언제나 해시다. */
function chargedFor(charged: Record<string, number>, note: BilledNote): number {
  const byHash = charged[note.id];
  if (typeof byHash === "number") return byHash;
  return (note.legacyId === undefined ? undefined : charged[note.legacyId]) ?? 0;
}

// ---- 첫 색인 주행 (ISSUE-1511 · #1507 판정 2, Henry 2026-12-11) ----
//
// 「최초 색인 무료」를 호출이 아니라 **주행**으로 센다. 첫 묶음이 주행을 열며 전체 노트의 키를 적고,
// 그 목록에 남아 있는 노트는 몇 번째 묶음이든 · 달이 바뀌었든 · 끊겼다 이어졌든 차감 0 이다.
// 목록이 비면 주행이 닫히고 그때 `initialIndexAt` 이 찍힌다 — 사용자 데이터베이스당 영구 1회 그대로다.
// ⛔ 목록 밖의 노트는 무료가 아니다. 분모는 여는 호출이 한 번 정하고, 그 뒤의 `manifest` 는 읽지 않는다.

/** 열린 첫 색인 주행. 키는 `chargedNotes` 와 같은 해시다 — 평문 경로는 여기 오지 않는다. */
export interface InitialIndexRun {
  openedAt: string;
  /** 마지막으로 목록이 줄어든 시각 — 진전이 없는 주행을 닫는 기준이다. */
  progressAt: string;
  /** 여는 호출이 정한 전체 노트 수. */
  total: number;
  /** 아직 처리되지 않은 노트의 키. */
  pending: string[];
}

/** 진전 없이 이만큼 지난 주행은 닫는다 — 무료 창이 영원히 열려 있지 않게. */
export const INITIAL_RUN_IDLE_DAYS = 30;

interface InitialSlot {
  at: string | null;
  run: InitialIndexRun | undefined;
}

/** 첫 색인 장부의 자리 — 개인 지갑은 지갑 자체, 워크스페이스 지갑은 멤버별이다. */
function initialSlotOf(usage: UsageRecord, memberId: string | undefined): InitialSlot {
  if (memberId === undefined) return { at: usage.initialIndexAt, run: usage.initialRun };
  return { at: usage.initialIndexBy?.[memberId] ?? null, run: usage.initialRunBy?.[memberId] };
}

function withInitialSlot(usage: UsageRecord, slot: InitialSlot, memberId: string | undefined): UsageRecord {
  if (memberId === undefined) {
    const { initialRun: _run, ...rest } = usage;
    return { ...rest, initialIndexAt: slot.at, ...(slot.run === undefined ? {} : { initialRun: slot.run }) };
  }
  const { initialRunBy, ...rest } = usage;
  const runs = { ...(initialRunBy ?? {}) };
  if (slot.run === undefined) delete runs[memberId];
  else runs[memberId] = slot.run;
  const by = { ...(usage.initialIndexBy ?? {}) };
  if (slot.at !== null) by[memberId] = slot.at;
  return {
    ...rest,
    ...(Object.keys(by).length === 0 ? {} : { initialIndexBy: by }),
    ...(Object.keys(runs).length === 0 ? {} : { initialRunBy: runs }),
  };
}

const runIdleMs = (run: InitialIndexRun, now: string): number => Date.parse(now) - Date.parse(run.progressAt);

/** 진전 없이 30일이 지난 주행을 닫는다 — 닫히면 첫 색인을 쓴 것이다 (AC6). */
function expireInitialSlot(slot: InitialSlot, now: string): InitialSlot {
  if (slot.run === undefined || !(runIdleMs(slot.run, now) > INITIAL_RUN_IDLE_DAYS * 86_400_000)) return slot;
  return { at: slot.at ?? now, run: undefined };
}

/** 주행을 연다 — 첫 색인을 아직 쓰지 않았고 열린 주행이 없을 때만. 분모는 여기서 한 번 정해진다 (AC8). */
function openInitialSlot(slot: InitialSlot, request: ExtractionRequest, now: string): InitialSlot {
  if (request.kind !== "initial-index" || slot.at !== null || slot.run !== undefined) return slot;
  const pending = [...new Set(request.manifest ?? request.notes.map((n) => n.id))];
  return { at: null, run: { openedAt: now, progressAt: now, total: pending.length, pending } };
}

/** 처리됐거나 영구 보류된 노트를 목록에서 뺀다. 목록이 비면 닫고 그때 완주 시각을 찍는다. */
function settleInitialSlot(slot: InitialSlot, done: readonly string[], now: string): InitialSlot {
  if (slot.run === undefined) return slot;
  const gone = new Set(done);
  const pending = slot.run.pending.filter((k) => !gone.has(k));
  if (pending.length === 0) return { at: slot.at ?? now, run: undefined };
  if (pending.length === slot.run.pending.length) return slot;
  return { at: slot.at, run: { ...slot.run, pending, progressAt: now } };
}

/**
 * 한 노트도 처리되지 않은 호출의 장부 (ISSUE-1511) — 주행을 열고(분모 고정) 영구 보류분만 뺀다.
 * 차감 · 유지권 스탬프는 없다. 바뀐 것이 없으면 null 이다.
 */
export function holdInitialRun(usage: UsageRecord, request: ExtractionRequest, now: string, memberId?: string): UsageRecord | null {
  const before = initialSlotOf(usage, memberId);
  const after = settleInitialSlot(openInitialSlot(expireInitialSlot(before, now), request, now), request.dropped ?? [], now);
  return after === before ? null : withInitialSlot(usage, after, memberId);
}

/** 화면이 그리는 첫 색인의 상태 (ISSUE-1511) — 수와 기한뿐이다. */
export interface InitialIndexProgress {
  done: number;
  total: number;
  /** 이 시각까지 진전이 없으면 주행이 닫힌다. */
  closesAt: string;
}

export function initialIndexProgressOf(usage: UsageRecord, now: string, memberId?: string): InitialIndexProgress | null {
  const { run } = expireInitialSlot(initialSlotOf(usage, memberId), now);
  if (run === undefined) return null;
  return {
    done: run.total - run.pending.length,
    total: run.total,
    closesAt: new Date(Date.parse(run.progressAt) + INITIAL_RUN_IDLE_DAYS * 86_400_000).toISOString(),
  };
}

/** 첫 색인을 썼는가 — 닫힌 주행(또는 30일 지난 주행)만 「썼다」다. 열린 주행은 아직 쓰는 중이다. */
export function initialIndexUsedOf(usage: UsageRecord, now: string, memberId?: string): boolean {
  return expireInitialSlot(initialSlotOf(usage, memberId), now).at !== null;
}

/** 첫 색인 보류분을 적는다 — 영구 보류는 부르는 쪽이 뺀다(고쳐 쓴 새 글이 무료가 되지 않게). */
export function grantInitialHeld(usage: UsageRecord, keys: readonly string[]): UsageRecord {
  return { ...usage, initialHeld: [...new Set([...(usage.initialHeld ?? []), ...keys])] };
}

/** 처리된 노트의 무료 1회를 걷는다. */
export function settleInitialHeld(usage: UsageRecord, notes: readonly BilledNote[]): UsageRecord {
  if (usage.initialHeld === undefined) return usage;
  const done = new Set(notes.map((n) => n.id));
  const { initialHeld, ...rest } = usage;
  const left = initialHeld.filter((k) => !done.has(k));
  return left.length === 0 ? rest : { ...rest, initialHeld: left };
}

/**
 * 유지권 장부의 키 (보안 리뷰 P2 ①) — 지갑 솔트로 HMAC 한다.
 *
 * ⭐ 판정이 쓰는 성질은 **「같은 입력이 같은 키를 낸다」 하나뿐**이라, 해시로 바꿔도 유지권은
 *    한 글자도 달라지지 않는다. 사라지는 것은 허브 DB 에 쌓이던 **평문 제목**이다.
 * ⚠️ 길이를 줄이지 않는다 — vault 하나의 노트 수가 만 단위라 충돌이 곧 **공짜 과금 면제**다.
 */
export async function usageNoteKey(salt: string, notePath: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(salt) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(notePath));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 새 지갑 솔트 — 지갑이 처음 유지권을 적을 때 선다. */
export function newNoteKeySalt(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- 사용량 고지 (#193 AC12 — 동반 출고 조건의 알림 축) ----
//
// v1 의 발송 채널은 **API 응답과 콘솔**이다 — 이메일 인프라가 없고(1인 운영 표면), 플러그인이
// 응답의 notices 를 받아 사용자에게 세운다. 「발송 1회」는 채널이 아니라 **장부**(UsageRecord.
// notices — 주기 귀속)가 보장한다: 임계를 처음 지난 그 판정에만 실리고, 같은 주기엔 다시 없다.

export const USAGE_NOTICE_KINDS = ["usage-80", "usage-100"] as const;
export type UsageNoticeKind = (typeof USAGE_NOTICE_KINDS)[number];

/**
 * 임계 스탬프. ⚠️ `usage-100`(거래 고지)의 축은 비율만이 아니다 — **「지갑이 처리를 더 받지
 * 못한 첫 순간」**이다: 정확히 소진(비율 1.0)과 hold(잔량이 요청보다 작음) 중 먼저 오는 쪽.
 * 비율만 재면 29/30 에서 영원히 hold 만 나고 거래 고지가 안 나가는 구멍이 생긴다.
 */
function stampUsageNotices(
  quota: number | null,
  usage: UsageRecord,
  now: string,
  exhausted: boolean,
): { usage: UsageRecord; fired: UsageNoticeKind[] } {
  if (quota === null || quota <= 0) return { usage, fired: [] }; // 무제한 지갑엔 임계가 없다
  const sent = usage.notices ?? {};
  const ratio = usage.credits / quota;
  const fired: UsageNoticeKind[] = [];
  if (ratio >= 0.8 && sent["usage-80"] === undefined) fired.push("usage-80");
  if ((ratio >= 1 || exhausted) && sent["usage-100"] === undefined) fired.push("usage-100");
  if (fired.length === 0) return { usage, fired };
  const notices = { ...sent };
  for (const kind of fired) notices[kind] = now;
  return { usage: { ...usage, notices }, fired };
}

export type ExtractionDecision =
  | { allowed: true; usage: UsageRecord; packs: CreditPack[]; creditsSpent: number; notices: UsageNoticeKind[] }
  /**
   * 거부 — `hold` 가 참이면 실패가 아니라 **대기**다 (#193 AC5): 노트는 보류함에 쌓이고
   * 충전·주기 갱신 뒤 처리된다. 유실이 아니므로 호출자는 재시도 경로(`held`)로 돌린다.
   * ⚠️ hold 에도 `usage` 가 실릴 수 있다 — 고지 장부 스탬프(AC12)다: 호출자는 받은 usage 를
   * **박아야** 같은 주기 중복 발송이 막힌다(소비 수는 변하지 않는다).
   */
  | {
      allowed: false;
      status: number;
      reason: string;
      /** 안정 키 (ISSUE-1797) — `reason` 은 한국어 한 벌이라 화면이 이 키로 제 언어의 문장을 고른다. */
      code: ProblemKey;
      upgrade: boolean;
      hold?: boolean;
      usage?: UsageRecord;
      notices?: UsageNoticeKind[];
    };

// ---- 공유 판정 엔진 — 개인 지갑과 워크스페이스 풀이 같은 규칙으로 돈다 (지갑 2층 분리:
// 교차 차감은 구조적으로 불가 — 각 경로가 자기 usage·packs 만 받는다) ----

export function decideCreditSpend(
  plan: Plan,
  quota: number | null,
  usage: UsageRecord,
  packs: readonly CreditPack[],
  request: ExtractionRequest,
  now: string,
  /** 워크스페이스 지갑이면 그 멤버 — 첫 색인은 사람×워크스페이스다 (#193). */
  memberId?: string,
): ExtractionDecision {
  if (!Array.isArray(request.notes) || request.notes.length === 0) {
    throw new BillingError(422, ["처리할 노트가 없습니다"]);
  }
  for (const note of request.notes) {
    if (typeof note.id !== "string" || note.id.trim().length === 0) {
      throw new BillingError(422, ["노트 식별자가 비어 있습니다"]);
    }
  }
  const period = monthOf(now);
  const rolled: UsageRecord =
    usage.period === period ? usage : { ...usage, period, credits: 0, chargedNotes: {}, notices: {} };
  // 첫 색인 주행 (ISSUE-1511) — 닫을 것은 닫고(AC6), 열 것은 연다(AC8). 열린 주행의 목록에 남은 노트가 무료다.
  const slot = openInitialSlot(expireInitialSlot(initialSlotOf(rolled, memberId), now), request, now);
  const current = withInitialSlot(rolled, slot, memberId);
  // 전체 재색인(유료 요금제)은 종전대로 소비 0 이다 — 목록과 무관하게 그 호출의 노트 전부.
  // ⛔ 무료 층의 재실행은 거절하지 않고 증분 가격으로 센다 (ISSUE-564): 유지권(chargedNotes)이 같은 달
  //    재추출을 0 으로 만들고 새 · 변경 노트만 소비된다. 장부를 되돌려 주지 않으므로 「소진 → 소멸 →
  //    재탄생」으로 월 상한을 우회할 수 없다.
  const freeAll = request.kind === "initial-index" && plan.reindex;

  const charged = current.chargedNotes ?? {};
  let cost = 0;
  // 첫 색인의 몫 — 열린 주행에 남은 노트(ISSUE-1511)와, 옛 장부의 보류분(ISSUE-1411).
  const firstIndexFree = new Set([...(slot.run?.pending ?? []), ...(current.initialHeld ?? [])]);
  const seen = new Set<string>(); // 한 요청 안 같은 id 도 한 번만 — 장부(nextCharged)와 같은 규칙 (#441)
  for (const note of request.notes) {
    // 같은 달 같은 노트는 무소비 — 「그 달 그 노트의 최신 유지권」 (#193).
    if (freeAll || note.free === true || seen.has(note.id) || firstIndexFree.has(note.id) || chargedFor(charged, note) > 0) continue;
    seen.add(note.id);
    cost += creditsForChars(note.chars);
  }
  const monthlyLeft = quota === null ? Number.POSITIVE_INFINITY : Math.max(0, quota - current.credits);
  const packLeft = packsBalance(packs, now);
  if (cost > monthlyLeft + packLeft) {
    // 지갑이 처리를 더 받지 못한 순간 — 거래 고지(usage-100)가 설 자리다 (AC12).
    const stamped = stampUsageNotices(quota, current, now, true);
    return {
      allowed: false,
      status: 402,
      reason:
        quota === null
          ? "크레딧이 부족합니다 — 처리는 대기로 쌓입니다(유실 0), 팩을 충전해 주세요"
          : `${plan.name} 월 ${quota}크레딧 지갑 소진 — 처리는 대기로 쌓이고(유실 0), 팩 충전·업그레이드·주기 갱신 뒤 처리됩니다`,
      code: quota === null ? "credits-out" : { code: "credits-out-plan", values: { plan: plan.name, n: String(quota) } },
      upgrade: rankOf(plan.id) < rankOf(plan.seatBased ? "team-pro" : "pro"),
      hold: true, // #193 AC5 — 실패가 아니라 대기다
      usage: stamped.usage,
      notices: stamped.fired,
    };
  }
  const fromMonthly = Math.min(cost, quota === null ? cost : monthlyLeft);
  const fromPacks = cost - fromMonthly;
  // 유지권 스탬프 — 소비 0 경로도 「그 달 처리된 노트」다 (Henry 승인 2026-11-18): 첫 색인 직후의
  // 소멸 → 재건이 같은 달이면 0 으로 선다. **쓰기는 해시 키뿐** (P2 ①).
  const nextCharged = { ...charged };
  for (const note of request.notes) {
    if (chargedFor(nextCharged, note) > 0) continue;
    nextCharged[note.id] = creditsForChars(note.chars);
  }
  const settledSlot = settleInitialSlot(slot, [...request.notes.map((n) => n.id), ...(request.dropped ?? [])], now);
  const spent: UsageRecord = {
    ...withInitialSlot(settleInitialHeld(current, request.notes), settledSlot, memberId),
    credits: current.credits + fromMonthly,
    chargedNotes: nextCharged,
    lastAt: now,
  };
  const stamped = stampUsageNotices(quota, spent, now, false);
  return {
    allowed: true,
    usage: stamped.usage,
    packs: consumePacks(packs, fromPacks, now),
    creditsSpent: cost,
    notices: stamped.fired,
  };
}

// 처리 허가 판정 — 동의(AC4) → 지갑 순. 거부는 예외가 아니라 값이다. 반환된 usage·packs 는
// 처리 완료 후에 박는다 — 처리가 실패하면 버려서 지갑이 새지 않는다.
export function decideExtraction(
  auth: BillingAuth,
  account: Account,
  subscription: Subscription | null,
  usage: UsageRecord,
  packs: readonly CreditPack[],
  request: ExtractionRequest,
  now: string,
): ExtractionDecision {
  assertAccountOwner(auth);
  if (account.id !== auth.accountId || usage.accountId !== account.id) {
    throw new BillingError(403, ["계정·집계가 호출자와 어긋납니다 — 처리 0"]);
  }
  if (account.sensitiveConsent === null) {
    return {
      allowed: false,
      status: 403,
      reason: "`§23` 민감정보 별도 동의 전입니다 — 동의가 처리의 선행 조건입니다",
      code: "consent-needed",
      upgrade: false,
    };
  }
  // 체납 단계 (ISSUE-242 AC8) — 읽기 전용·정지는 처리의 문이 닫힌다(402 + 단계 고지).
  assertDunningAllowsProcessing(subscription, now);
  // ⭐ 「어느 요금제냐」가 축이다 (#130→#193). 개인 지갑 — 워크스페이스 풀은 org.ts 경로다.
  // now 동반 — 체납 유예 7일은 혜택이 유지된다 (AC8 「유예」의 뜻).
  const plan = planOfSubscription(subscription, now);
  return decideCreditSpend(plan, creditAllowance(plan, subscription, now), usage, packs, request, now);
}

// ---- 요금제 변경 (#130) — ⚠️ `assertPlanChangeEnforceable` 과 **다른 경로**다 ----
//
// 위쪽 `assertPlanChangeEnforceable` 은 **회사가 올리는** 증액·무료→유료 전환에 붙는 판정이고
// 30일 전 동의를 요구한다(약관 제8조 ⑦ · 제3조 ③). 아래는 **사용자가 스스로 고르는** 변경이다.
// ⭐ 둘을 갈라 둔 이유가 양방향이다: 사용자 변경에 30일 게이트를 걸면 **업그레이드가 영원히
//    불가능**해지고, 회사 인상에서 그 게이트를 빼면 ⑦ 위반이다. 이름이 섞이면 둘 다 일어난다.

/** 변경의 방향과 시점. 다운그레이드는 기간 말이다 — 아래 주석이 그 이유를 든다. */
export interface PlanSwitch {
  from: PlanId;
  to: PlanId;
  /** 결제 주기도 함께 바뀔 수 있다 (#132) — 같은 티어에서 주기만 바꾸는 것도 변경이다. */
  fromInterval: BillingInterval;
  toInterval: BillingInterval;
  direction: "upgrade" | "downgrade";
  /**
   * `immediate` = 지금 바뀐다(차액 즉시 청구) · `next-period` = 다음 주기부터.
   *
   * ⚠️ **다운그레이드를 즉시 적용하지 않는 이유 둘**: ⑴ 이미 지불한 기간의 상위 혜택을 깎는
   * 것은 지불한 것을 빼앗는 것이다 ⑵ 상위 층에서 하위 쿼터를 이미 넘겨 쓴 상태라면 즉시
   * 적용은 그 달을 **곧바로 소진 상태**로 만든다 — 사용자가 산 적 없는 결과다.
   */
  timing: "immediate" | "next-period";
}

/**
 * 사용자가 고른 요금제 변경을 판정한다 (#130) — 순수 함수다. Polar 호출은 어댑터가 든다.
 *
 * 거부가 다섯이고 **전부 이유가 다르다**: 구독 없음(체크아웃으로) · 무료로 내려감(해지로) ·
 * 좌석 축(조직으로) · 같은 요금제(헛호출) · 활성 아님(연체·해지 상태에서 바꾸지 않는다).
 */
/**
 * 두 (요금제, 주기)의 **연 환산 지출**로 방향을 가린다 (#132).
 *
 * ⭐ 티어 등급만 보면 「프로 월 → 스탠다드 연」 같은 조합을 못 가린다. 사용자가 실제로 더
 * 내는가 덜 내는가가 업/다운의 뜻이므로, 연간 총액을 축으로 쓴다 — 그러면 티어 변경과
 * 주기 변경이 **한 자에서** 비교된다.
 * ⚠️ 가격이 없으면(`tbd`) 등급으로 떨어진다 — 그 경우는 `assertSubscribable` 이 이미 막는다.
 */
function annualSpendOf(planId: PlanId, interval: BillingInterval): number {
  const plan = planOf(planId);
  const price = priceUsdOf(plan, interval);
  if (price === null) return rankOf(planId); // 값이 없으면 등급으로 — 어차피 팔리지 않는다
  return interval === "month" ? price * 12 : price;
}

export function decidePlanSwitch(
  auth: BillingAuth,
  subscription: Subscription | null,
  to: string,
  _now: string,
  /** 바꿀 결제 주기 (#132). 생략하면 **지금 주기를 유지**한다 — 티어만 바꾸는 흔한 경우다. */
  toInterval?: BillingInterval,
): PlanSwitch {
  assertAccountOwner(auth);
  if (subscription === null) {
    throw new BillingError(404, ["구독이 없습니다 — 먼저 구독해 주세요(체크아웃)"], ["subscription-none"]);
  }
  if (subscription.accountId !== auth.accountId) {
    throw new BillingError(403, ["남의 구독입니다 — 변경 0"]);
  }
  const target = planOf(to);
  if (target.id === "free") {
    // ⭐ 「무료로 내려가기」는 변경이 아니라 **해지**다. 한 호출로 완결되는 해지 도구가
    //    이미 있으므로(AC2 · 공정위 고시) 거기로 돌려세운다 — 두 경로가 같은 일을 하면
    //    「해지는 했는데 구독이 남은」 상태가 생긴다.
    throw new BillingError(422, ["무료 요금제로 내려가는 것은 해지입니다 — 해지를 눌러 주세요 (약관 제8조 ②)"], ["plan-free-is-cancel"]);
  }
  // 워크스페이스의 구독은 팀 요금제 안에서만 움직인다 (ISSUE-1910) — 개인 요금제와 섞지 않고, Team Starter 로 가는 것은 해지다.
  if (subscription.plan !== undefined && planOf(subscription.plan).seatBased) {
    if (target.id === "team-starter") {
      throw new BillingError(422, ["무료 요금제로 내려가는 것은 해지입니다 — 해지를 눌러 주세요 (약관 제8조 ②)"], ["plan-free-is-cancel"]);
    }
    if (!target.seatBased || !priceIsSet(target)) {
      throw new BillingError(422, ["워크스페이스는 Team Standard 와 Team Pro 로만 바꿀 수 있습니다"], ["plan-team-only"]);
    }
  } else {
    assertSubscribable(target); // 좌석 축 · 가격 미확정을 여기서 함께 거른다
  }
  if (subscription.status !== "active") {
    throw new BillingError(409, [
      subscription.status === "past_due"
        ? "결제가 밀린 구독입니다 — 결제가 선 뒤에 바꿔 주세요 (밀린 채 올리면 미수금이 늡니다)"
        : "해지된 구독입니다 — 다시 구독해 주세요",
    ], [subscription.status === "past_due" ? "subscription-past-due" : "subscription-ended"]);
  }
  // 기간 말 해지 접수분 (ISSUE-432) — Polar 쪽이 이미 기간 말 해지로 가는 구독이라 변경
  // PATCH 가 그 접수와 충돌한다. 혜택은 기간 말까지 유지되고, 그 뒤 새 구독으로 고르면 된다.
  if (subscription.cancelAtPeriodEnd === true) {
    throw new BillingError(409, ["해지가 접수된 구독입니다 — 남은 기간이 끝나면 닫힙니다. 그 뒤 다시 구독해 주세요."], ["subscription-cancelling"]);
  }
  const from = planOfSubscription(subscription).id;
  const fromInterval = intervalOfSubscription(subscription);
  const nextInterval = toInterval ?? fromInterval;
  if (from === target.id && fromInterval === nextInterval) {
    throw new BillingError(422, [`이미 ${target.name}${fromInterval === "year" ? " 연 결제" : ""}입니다`], [{ code: "plan-same", values: { plan: target.name } }]);
  }
  // ⭐ 방향은 **연 환산 지출**로 가린다 — 티어와 주기가 한 자에서 비교된다 (#132).
  const direction =
    annualSpendOf(target.id, nextInterval) > annualSpendOf(from, fromInterval) ? "upgrade" : "downgrade";
  return {
    from,
    to: target.id,
    fromInterval,
    toInterval: nextInterval,
    direction,
    // ⛔ 연 → 월은 금액과 무관하게 다음 결제일이다 (ISSUE-1907) — 지금 바꾸면 남은 연 결제 금액이 현금이 아니라 Polar
    //    고객 잔액으로 묶이고, 월 구독이 되어 연 결제 중도해지 환급(약관 제9조)도 받지 못한다.
    timing: direction === "upgrade" && !(fromInterval === "year" && nextInterval === "month") ? "immediate" : "next-period",
  };
}

/** 요금제를 바꾸기 전에 Polar 에서 읽은 지금 구독 (ISSUE-1910) — 금액은 통화의 최소 단위다. */
export interface PlanSwitchBasis {
  currency: string;
  /** 한 기간에 내는 금액(할인 뒤). */
  amount: number;
  discounted: boolean;
  /** 청구 수량 — 개인은 1. */
  units: number;
  periodStart: string;
  periodEnd: string;
}

/**
 * 바로 바꿀 때 지금 결제할 금액의 어림 (ISSUE-1910) — 세전 · 센트. Polar 의 계산과 같은 꼴이다: 지금 요금제의 남은 몫을
 * 빼고 새 요금제의 남은 몫을 더한다. 주기가 바뀌면 새 기간이 지금 시작하므로 새 금액은 전액이다.
 * 할인 중이거나 지금 내는 금액이 우리 가격표와 다르면 `null` 이다 — 틀린 금액을 보이지 않는다.
 */
export function planSwitchCharge(basis: PlanSwitchBasis, switched: PlanSwitch, now: string): number | null {
  if (switched.timing === "next-period") return 0;
  const before = priceUsdOf(planOf(switched.from), switched.fromInterval);
  const after = priceUsdOf(planOf(switched.to), switched.toInterval);
  if (before === null || after === null) return null;
  const [old, next] = [before * 100 * basis.units, after * 100 * basis.units];
  const start = Date.parse(basis.periodStart);
  const end = Date.parse(basis.periodEnd);
  if (basis.discounted || basis.currency !== "usd" || basis.amount !== old || !(end > start)) return null;
  const left = Math.min(1, Math.max(0, (end - Date.parse(now)) / (end - start)));
  return Math.round(next * (switched.fromInterval === switched.toInterval ? left : 1)) - Math.round(old * left);
}

/** 예약한 요금제 변경을 거둔 기록 (ISSUE-1910) — 예약처럼 시각을 찍지 않는다. */
export function withoutPendingSwitch(subscription: Subscription): Subscription {
  return { ...subscription, pendingPlan: undefined, pendingInterval: undefined, renewalNoticeFor: undefined };
}

/** 예약한 해지를 되돌릴 수 있는가 (ISSUE-1910) — 끝나지 않은 구독에 해지가 걸려 있을 때만. */
export function resumable(subscription: Subscription | null): boolean {
  return subscription !== null && subscription.status !== "canceled" && subscription.cancelAtPeriodEnd === true;
}

/**
 * 판정을 구독 레코드에 접는다 — 즉시면 `plan`, 다음 주기면 `pendingPlan` 이 바뀐다.
 *
 * 즉시 변경으로 주기가 바뀌면 기간도 지금부터 새로 시작하므로 Polar 가 답한 기간 끝을 함께 적는다 (ISSUE-1907 — 옛 월
 * 기간 끝이 남으면 탈퇴 대기가 그날 집행된다). 예약은 시각을 찍지 않는다: Polar 는 예약만으로 구독의 수정 시각을
 * 올리지 않을 수 있어, 여기서 올리면 예약 · 예약 취소의 웹훅이 옛것으로 버려진다.
 */
export function applyPlanSwitch(subscription: Subscription, switched: PlanSwitch, now: string, periodEnd: string | null = null): Subscription {
  return switched.timing === "immediate"
    ? withPlanRaise(subscription, {
        ...subscription,
        plan: switched.to,
        interval: switched.toInterval,
        pendingPlan: undefined,
        pendingInterval: undefined,
        renewalNoticeFor: undefined,
        ...(periodEnd === null ? {} : { currentPeriodEnd: periodEnd }),
        updatedAt: Date.parse(subscription.updatedAt) > Date.parse(now) ? subscription.updatedAt : now, // 먼저 온 웹훅의 시각을 되돌리지 않는다
      }, now)
    : {
        ...subscription,
        pendingPlan: switched.to,
        pendingInterval: switched.toInterval,
        renewalNoticeFor: undefined,
      };
}

// ---- 허브 콘솔 S3 (AC2·AC8) — 구독 · 목적지 연결 · 위탁 목록 · 해지, 한 화면 ----

// 위탁 목록 — 처리방침 `§26`② 공개 문안의 화면 정본 (S3 가 그대로 그린다).
// 콘텐츠 처리 리전 = AWS 서울(`§28-8` 비발화) · 인증 계정 정보만 Google 국외 처리
// (#37 — 고지 한정 발화). 확장 조건은 docs/policy/privacy-clauses.md 에 적혀 있다.
// 외부 소스 제공자(Microsoft·Evernote·Google Drive·Dropbox)는 이 목록에 없다 — 수탁자가
// 아니라는 판정(#60): 사용자가 자기 계정의 데이터를 읽어오도록 지시하는 상대방이지, 우리가
// 처리를 위탁하는 곳이 아니다. 고지는 `§23` 확대 문안(수집 명시)이 진다 — privacy-clauses.md.
export const PROCESSORS = [
  { name: "Polar", role: "결제 (Merchant of Record)" },
  { name: "AWS", role: "AI 처리 인프라, 이메일 발송", region: "서울 (ap-northeast-2)" },
  { name: "Google", role: "회원 인증 (Firebase Authentication)", scope: "인증 계정 정보 한정 — 국외 처리" },
] as const;

export interface ConsoleView {
  accountId: string;
  subscription: {
    status: SubscriptionStatus | "free";
    updatedAt: string | null;
    /** 기간 말 해지 접수 (ISSUE-432) — 활성인데 참이면 화면은 「해지 예정」을 그린다. */
    cancelAtPeriodEnd: boolean;
    /** 지불한 기간의 끝 (ISSUE-843) — 「다음 결제 {날짜}」의 근거. null = 비표시(추측 0). */
    currentPeriodEnd: string | null;
  };
  /** 금고의 목적지 연결 — 연결 사실만 든다: 비밀값은 콘솔에 오지 않는다. */
  destinations: Destination[];
  processors: typeof PROCESSORS;
  /** 해지가 가입한 같은 도구 안에 선다 (AC2) — 추가 채널 요구 0. */
  actions: ("구독" | "해지" | "요금제 변경")[];
  /** 지금 주는 요금제의 식별자 (#130) — 이름·가격은 `GET /v1/plans` 카탈로그가 든다. */
  plan: PlanId;
  /** 다음 주기에 적용될 요금제 (#130) — 다운그레이드 예약. 없으면 null. */
  pendingPlan: PlanId | null;
  /** 결제 주기 (#132) — 화면이 「연 결제 중」을 그린다. */
  interval: BillingInterval;
  /** 다음 주기부터 바뀔 결제 주기 (#132). 없으면 null. */
  pendingInterval: BillingInterval | null;
  /**
   * 쿼터 현황 — ⚠️ 이름이 `freeTier` 인 것은 **과거다**(#130 전에는 무료 층에만 쿼터가
   * 있었다). 지금 기준은 「쿼터가 유한한가」이므로 하위 유료 층도 이 칸을 받는다. 무제한
   * 요금제면 null 이고 화면이 막대를 그리지 않는다.
   */
  freeTier: { monthlyCredits: number; used: number; initialIndexUsed: boolean; initialIndex: InitialIndexProgress | null } | null;
  /**
   * 사용량 — 쿼터와 별개 축이다: 쿼터는 유한한 요금제에만 있고(freeTier), 사용량은 전 층이
   * 본다. 실린 것은 집계 레코드 그대로 건수·시점뿐이다 — 노트 제목·경로가 들어올 필드가
   * 없다 (스펙 AC42).
   */
  usage: { period: string; credits: number; lastAt: string | null };
  /**
   * 팩 잔량 (#193 — 사용량 대시보드의 둘째 칸). 월 지갑과 **별도 축**이다: 주기 리셋 밖에서
   * 보존되고(위로만 쌓기), 만료·소진분은 집계에서 이미 빠져 있다.
   */
  packsBalance: number;
  /**
   * 살아 있는 팩의 목록 (AC7·AC8) — `refundable` 이 환불 진입점의 스위치다: 조건 미충족이면
   * 화면이 그 버튼을 **그리지 않는다**(비노출). 소진·만료분은 목록에서 빠진다.
   */
  packs: PackView[];
  /**
   * 체납 단계 고지 (ISSUE-242 AC8) — past_due 일 때만 실린다: 단계와 그 단계의 거래 고지
   * 자구(화면이 자구를 지어내지 않는다). null = 체납 아님.
   */
  dunning: { stage: DunningStage; notice: string } | null;
  /** 소진 예측 (ISSUE-436 ① — 동반 출고 조건의 가운데 조각) — null = 비표시(함수 머리주석). */
  forecastDepletionAt: string | null;
}

export function consoleView(
  auth: BillingAuth,
  subscription: Subscription | null,
  destinations: Destination[],
  usage: UsageRecord,
  /** 팩 집계 입력 — 영속(Polar 웹훅)이 서기 전엔 빈 배열이다 (ISSUE-233 조각 3). */
  packs: readonly CreditPack[] = [],
  now: string = usage.lastAt ?? new Date().toISOString(),
): ConsoleView {
  assertAccountOwner(auth);
  const live = subscription !== null && subscription.status !== "canceled";
  const plan = planOfSubscription(subscription);
  const quota = creditAllowance(plan, subscription, now);
  const dunningStage = dunningStageOf(subscription, now);
  return {
    accountId: auth.accountId,
    subscription: {
      status: live ? subscription.status : "free",
      updatedAt: subscription?.updatedAt ?? null,
      cancelAtPeriodEnd: live && subscription.cancelAtPeriodEnd === true,
      // 기간 끝 (ISSUE-843) — 살아 있는 구독에만: 화면의 「다음 결제 {날짜}」 근거.
      currentPeriodEnd: live ? (subscription.currentPeriodEnd ?? null) : null,
    },
    // 체납 단계 고지 (ISSUE-242 AC8) — 각 단계 고지가 콘솔에 선다.
    dunning: dunningStage === null ? null : { stage: dunningStage, notice: DUNNING_NOTICES[dunningStage] },
    // 요금제 축 (#130) — 지금 무엇이고, 다음 주기에 무엇이 되는가. 카탈로그 자체는
    // `GET /v1/plans` 가 내므로 여기엔 **식별자만** 싣는다(값이 두 자리에 서지 않게).
    plan: plan.id,
    pendingPlan: subscription?.pendingPlan ?? null,
    interval: intervalOfSubscription(subscription),
    pendingInterval: subscription?.pendingInterval ?? null,
    destinations,
    processors: PROCESSORS,
    // ⭐ 「구독」/「해지」에 「요금제 변경」이 더해진다 — 활성 구독에서만 선다.
    // 기간 말 해지 접수분 (ISSUE-432) — 행동이 비어 선다: 해지는 이미 접수됐고(재해지 0),
    // 변경은 코어 판정이 409 로 막으며, 새 구독은 기간 말 canceled 가 닫은 뒤에 선다.
    actions:
      live && subscription.cancelAtPeriodEnd === true
        ? []
        : live
          ? subscription.status === "active"
            ? ["해지", "요금제 변경"]
            : ["해지"]
          : ["구독"],
    // ⚠️ 쿼터 칸은 「무료냐」가 아니라 **「쿼터가 유한한가」**로 선다: 하위 유료 층도 쿼터가
    //    있으므로, 유료를 무조건 null 로 두면 스탠다드 회원이 자기 잔량을 못 본다.
    freeTier:
      quota === null
        ? null
        : { monthlyCredits: quota, used: usage.credits, initialIndexUsed: initialIndexUsedOf(usage, now), initialIndex: initialIndexProgressOf(usage, now) },
    usage: { period: usage.period, credits: usage.credits, lastAt: usage.lastAt },
    packsBalance: packsBalance(packs, now),
    packs: packListView(packs, now),
    forecastDepletionAt: depletionForecastAt(
      quota === null ? null : { monthlyCredits: quota, used: usage.credits },
      packsBalance(packs, now),
      usage.period,
      now,
    ),
  };
}
