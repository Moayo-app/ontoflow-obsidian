// 계약 문서 판정을 저장하고 읽는 데 드는 둘 (ISSUE-2086) — 저장소(pg-store.ts)가 함께 쓴다. 판별 규칙과 지시문은
// 서버에만 산다: pg-store 는 플러그인 번들에 들어 공개 미러로 나가므로, 그 파일들을 물면 함께 공개된다.

/** 규칙(contract-notes.ts)의 판 — 규칙을 고치면 올린다. 저장된 판정이 옛 판이면 다시 판정한다. */
export const CONTRACT_RULES = "c2";

/** 규칙과 모델을 합친 판정. `said` 는 모델이 읽은 답이고, 읽지 않았으면 null 이다. */
export const contractVerdict = (rule: boolean, said: boolean | null): boolean => rule || said === true;
