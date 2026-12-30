// 개인 요금제의 개인 저장소 길 (ISSUE-1548) — 업무 도구는 워크스페이스에서만 가져온다(#1459)의 예외 하나다.
// 변호사 답(2026-12-08)이 GitHub · GitLab 에 연 조건 셋: 개인 소유 · 본인 단독 작업 · 본인이 쓴 글만.
// 여기는 앞의 둘을 판정한다(셋째는 수집기가 작성자로 거른다). 판정은 연결할 때와 가져올 때마다 돈다.
// 확인하지 못하면 읽지 않는다 — 모르는 것은 통과가 아니라 거절이다.

/** 저장소 하나에 대해 서비스가 알려 준 사실. 모르는 칸은 null 이다. */
export interface PersonalRepoFacts {
  /** 이 연결의 나 — 사용자 id. */
  viewerId: string | null;
  /** 소유자가 사람 계정인가 조직(그룹)인가. */
  ownerKind: "user" | "org" | null;
  ownerId: string | null;
  fork: boolean | null;
  /** 저장소에 들어올 수 있는 사람 수 — 본인 포함. */
  collaborators: number | null;
  /** public | private | internal. */
  visibility: string | null;
}

export type PersonalRepoRefusal = "unverified" | "not-owner" | "fork" | "shared" | "public";

/** 연결을 받을 수 없는 이유 — 받을 수 있으면 null. 순서가 답이다: 모르면 그것부터 말한다. */
export function personalRepoRefusal(facts: PersonalRepoFacts): PersonalRepoRefusal | null {
  const { viewerId, ownerKind, ownerId, fork, collaborators, visibility } = facts;
  if (viewerId === null || ownerKind === null || ownerId === null || fork === null || collaborators === null || visibility === null) {
    return "unverified";
  }
  if (ownerKind !== "user" || ownerId !== viewerId) return "not-owner";
  if (fork) return "fork";
  if (collaborators !== 1) return "shared";
  // 공개 저장소는 변호사 확인 전까지 받지 않는다 (ISSUE-1548 「정해야 하는 것」).
  if (visibility !== "private") return "public";
  return null;
}

export const PERSONAL_REPO_PROBLEMS: Record<PersonalRepoRefusal, string> = {
  unverified: "저장소의 소유자와 협업자를 확인하지 못했습니다. 확인되기 전에는 읽지 않습니다.",
  "not-owner": "내 계정이 소유한 저장소만 연결할 수 있습니다. 조직이나 다른 사람의 저장소는 워크스페이스에서 연결합니다.",
  fork: "포크한 저장소는 연결할 수 없습니다.",
  shared: "혼자 작업하는 저장소만 연결할 수 있습니다. 협업자가 있는 저장소는 워크스페이스에서 연결합니다.",
  public: "비공개 저장소만 연결할 수 있습니다.",
};

/** 「이 저장소는 저 혼자 작업합니다」 확인이 없는 요청의 답 (AC4). */
export const PERSONAL_REPO_ATTEST_REQUIRED = "혼자 작업하는 저장소라는 확인이 필요합니다.";

/** 가져오기가 멈춘 저장소 — 이유를 든다. 수집 체인이 저장소 하나의 실패로 격리한다(그래프는 남는다). */
export class PersonalRepoStopped extends Error {
  constructor(
    readonly anchor: string,
    readonly refusal: PersonalRepoRefusal,
  ) {
    super(`개인 저장소 가져오기를 멈췄습니다 (${anchor}): ${PERSONAL_REPO_PROBLEMS[refusal]}`);
    this.name = "PersonalRepoStopped";
  }
}

/** 조건 확인을 기다리는 한도 (AC8) — 넘으면 「확인하지 못했다」다. */
export const PERSONAL_REPO_CHECK_TIMEOUT_MS = 10_000;

/**
 * 정한 시간 안에 답하지 않으면 이름이 `timeout` 인 오류로 던진다. `setTimeout` 을 부르지 않는 까닭: 서버에서 도는 코드지만
 * 플러그인 번들에도 실려, 포털 심사가 `window.setTimeout` 을 요구한다 — 서버에는 `window` 가 없다.
 */
export function withinTime<T>(work: Promise<T>, ms: number): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  const late = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(Object.assign(new Error("timeout"), { name: "timeout" })), { once: true });
  });
  return Promise.race([work, late]);
}

/** 사실을 물어 거절 이유를 낸다 — 손이 없거나 · 던지거나 · 늦으면 「확인하지 못했다」다. 연결과 가져오기가 같은 판정을 쓴다. */
export async function personalRepoCheck(
  factsOf: PersonalRepoFactsOf | undefined,
  anchor: string,
): Promise<{ refusal: PersonalRepoRefusal | null; viewerId: string | null }> {
  if (factsOf === undefined) return { refusal: "unverified", viewerId: null };
  try {
    const facts = await withinTime(factsOf(anchor), PERSONAL_REPO_CHECK_TIMEOUT_MS);
    return { refusal: personalRepoRefusal(facts), viewerId: facts.viewerId };
  } catch {
    return { refusal: "unverified", viewerId: null };
  }
}

/** 사실을 묻는 손 — 수집 클라이언트의 선택 구현이다. 없거나 던지면 「확인하지 못했다」다 (AC8). */
export type PersonalRepoFactsOf = (anchor: string) => Promise<PersonalRepoFacts>;

/** 가져오기의 첫 문 — 통과하면 나의 id 를 준다. 본문 요청보다 먼저 돈다 (AC7 · AC8). */
export async function assertPersonalRepo(factsOf: PersonalRepoFactsOf | undefined, anchor: string): Promise<string> {
  const { refusal, viewerId } = await personalRepoCheck(factsOf, anchor);
  if (refusal !== null || viewerId === null) throw new PersonalRepoStopped(anchor, refusal ?? "unverified");
  return viewerId;
}

/** 멈춘 저장소의 이유 줄 머리 — 콘솔이 이 머리로 「멈춤」 표시를 세운다. */
export const PERSONAL_REPO_STOPPED_PREFIX = "가져오기를 멈췄습니다.";

/**
 * 조건이 깨져 멈춘 저장소 뒤에 덧붙이는 말 (ISSUE-1605 · 이용약관 추가 문구(안) 2항) — 그 저장소를 연결에서 빼고
 * 사본을 지운다. 남은 저장소가 없으면 연결이 끊긴다.
 */
export const PERSONAL_REPO_FORGOTTEN = "이 저장소를 연결에서 빼고 가져온 원본 사본을 지웠습니다. 이미 만든 그래프는 남습니다.";

/** 건너뛴 글의 수를 결과 줄로 (AC6). */
export function othersSkippedNotice(count: number): string {
  return `다른 사람이 쓴 글 ${count}건은 건너뜀`;
}

/** 위 줄의 역 (ISSUE-1797) — 화면이 제 언어로 말할 건수. 그 줄이 아니면 null. */
export function othersSkippedCount(notice: string): number | null {
  const m = /^다른 사람이 쓴 글 (\d+)건은 건너뜀$/.exec(notice);
  return m === null ? null : Number(m[1]);
}
