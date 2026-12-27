// 개인 요금제에서 혼자 쓰는 업무 도구 (ISSUE-1605) — 업무 도구는 워크스페이스에서만 가져온다(#1459)의 둘째 예외다.
// 개인 저장소 길(#1548)과 같은 조건 셋을 저장소가 아닌 도구에 옮긴다: 본인 한 명만 쓰는 곳 · 비공개 · 본인이 쓴 글만.
// 여기는 앞의 둘을 판정한다(셋째는 수집기가 작성자로 거른다). 판정은 연결할 때와 가져올 때마다 돈다.
// 확인하지 못하면 읽지 않는다 — 모르는 것은 통과가 아니라 거절이다.
import { PERSONAL_REPO_CHECK_TIMEOUT_MS } from "./personal-repos.js";

/** 대상 하나(Linear 팀 · Jira 프로젝트 …)에 대해 도구가 알려 준 사실. 모르는 칸은 null 이다. */
export interface PersonalSoloFacts {
  /** 이 연결의 나 — 사용자 id. */
  viewerId: string | null;
  /** 그 대상에 들어올 수 있는 사람 수 — 본인과 손님을 포함하고, 자동 연동 계정은 빼고 센다. */
  people: number | null;
  /** 로그인 없이 볼 수 있는가. */
  open: boolean | null;
  /**
   * 회사나 기관이 관리하는 계정인가 (변호사 답 2026-12-14 질문 3) — 그 도구 계정의 이메일이 공개 메일이 아니면 참이다.
   * 회사 도메인의 계정은 사람이 한 명이어도 회사의 것으로 추정된다. 이메일을 읽지 못하면 null 이다.
   */
  managed: boolean | null;
  /**
   * 회사가 관리하는 요금제(Trello Enterprise · ClickUp Enterprise 등)의 곳인가 (변호사 답 2026-12-14 질문 3 — 관리형 계정 차단).
   * 처분 권한 확인으로도 풀리지 않는다. 도구가 알려 주지 않으면 칸이 없다(Linear — 판별할 자리가 없다). 모르면 null 이다.
   */
  enterprise?: boolean | null;
}

export type PersonalSoloRefusal = "unverified" | "shared" | "public" | "enterprise" | "managed";

/**
 * 연결을 받을 수 없는 이유 — 받을 수 있으면 null. 모르면 그것부터 말한다.
 * 회사나 기관 이메일의 계정은 「처분 권한 확인」을 받은 연결만 통과한다 (Henry 2026-12-14 「문구로 허용」 —
 * 변호사 답 질문 3의 차선책: 자기 도메인을 쓰는 1인 사업자를 막지 않는다).
 */
export function personalSoloRefusal(facts: PersonalSoloFacts, ownerAttested = false): PersonalSoloRefusal | null {
  const { viewerId, people, open, managed, enterprise } = facts;
  if (viewerId === null || people === null || open === null || managed === null || enterprise === null) return "unverified";
  if (people !== 1) return "shared";
  if (open) return "public";
  if (enterprise === true) return "enterprise";
  if (managed && !ownerAttested) return "managed";
  return null;
}

export const PERSONAL_SOLO_PROBLEMS: Record<PersonalSoloRefusal, string> = {
  unverified: "이 도구를 쓰는 사람 수를 확인하지 못했습니다. 확인되기 전에는 읽지 않습니다.",
  shared: "혼자 쓰는 도구만 연결할 수 있습니다. 여러 사람이 쓰는 곳은 그 안의 비공개 자리도 워크스페이스에서 연결합니다.",
  public: "비공개로 둔 곳만 연결할 수 있습니다.",
  enterprise: "회사가 관리하는 요금제의 곳은 개인 요금제에서 연결할 수 없습니다. 워크스페이스에서 연결해 주세요.",
  managed: "회사나 기관 이메일로 만든 계정은 확인이 하나 더 필요합니다. 다시 연결하면서 확인해 주세요.",
};

/** 조건이 깨져 멈춘 뒤에 덧붙이는 말 — 그 자리에서 연결을 끊고 사본을 지운다 (이용약관 추가 문구(안) 2항). */
export const PERSONAL_SOLO_FORGOTTEN = "연결을 끊고 가져온 원본 사본을 지웠습니다. 이미 만든 그래프는 남습니다.";

/** 「이 도구는 저 혼자 씁니다」 확인이 없는 요청의 답. */
export const PERSONAL_SOLO_ATTEST_REQUIRED = "혼자 쓰는 도구라는 확인이 필요합니다.";

/** 가져오기가 멈춘 대상 — 이유를 든다. 이미 만든 그래프는 남는다. */
export class PersonalSoloStopped extends Error {
  constructor(
    readonly anchor: string,
    readonly refusal: PersonalSoloRefusal,
    /** 확인하지 못한 까닭 — 오류 이름과 상태뿐이다(로그의 `errorName`). */
    readonly why: string | null = null,
  ) {
    super(`혼자 쓰는 도구 가져오기를 멈췄습니다 (${anchor}): ${PERSONAL_SOLO_PROBLEMS[refusal]}`);
    this.name = "PersonalSoloStopped";
  }
}

/** 사실을 묻는 손 — 수집 클라이언트의 선택 구현이다. 없거나 던지면 「확인하지 못했다」다. */
export type PersonalSoloFactsOf = (anchor: string) => Promise<PersonalSoloFacts>;

/** 오류의 이름과 HTTP 상태만 뽑는다 — 문장은 싣지 않는다(이름 · 글이 섞일 수 있다). */
export function soloFailureName(e: unknown): string {
  const name = e instanceof Error && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(e.name) ? e.name : "Error";
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isInteger(status) ? `${name}.${String(status)}` : name;
}

/** 사실을 물어 거절 이유를 낸다 — 손이 없거나 · 던지거나 · 늦으면 「확인하지 못했다」다. 연결과 가져오기가 같은 판정을 쓴다. */
export async function personalSoloCheck(
  factsOf: PersonalSoloFactsOf | undefined,
  anchor: string,
  ownerAttested = false,
): Promise<{ refusal: PersonalSoloRefusal | null; viewerId: string | null; cause: string | null }> {
  if (factsOf === undefined) return { refusal: "unverified", viewerId: null, cause: "no-check" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const facts = await Promise.race([
      factsOf(anchor),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "timeout" })), PERSONAL_REPO_CHECK_TIMEOUT_MS);
      }),
    ]);
    const refusal = personalSoloRefusal(facts, ownerAttested);
    return { refusal, viewerId: facts.viewerId, cause: refusal === "unverified" ? "facts-incomplete" : null };
  } catch (e) {
    return { refusal: "unverified", viewerId: null, cause: soloFailureName(e) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 가져오기의 첫 문 — 통과하면 나의 id 를 준다. 본문 요청보다 먼저 돈다. */
export async function assertPersonalSolo(factsOf: PersonalSoloFactsOf | undefined, anchor: string, ownerAttested = false): Promise<string> {
  const { refusal, viewerId, cause } = await personalSoloCheck(factsOf, anchor, ownerAttested);
  if (refusal !== null || viewerId === null) throw new PersonalSoloStopped(anchor, refusal ?? "unverified", cause);
  return viewerId;
}
