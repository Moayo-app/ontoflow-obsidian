// 오류의 안정 키 (ISSUE-1793) — 코어 오류의 문장은 한국어 한 벌이고 로그 · 시험이 그것을 읽는다.
// 화면이 제 언어로 말하려면 문장이 아니라 「무엇이 잘못됐나」가 필요하다: 사용자가 고칠 수 있는
// 오류에만 키와 값을 얹고, 문장은 화면의 문구 카탈로그가 고른다. 키가 없는 오류는 내부 오류다.

export type ProblemCodeName =
  | "stateFileBroken"
  | "registryBroken"
  | "homeEmpty"
  | "homeVaultRoot"
  | "homeOutsideVault"
  | "homeLeftovers"
  | "homeLost"
  | "sourceIdShape"
  | "sourceIdTaken"
  | "sourcePathEmpty"
  | "shareNotInGraph"
  | "shareTracker"
  | "shareDocument"
  | "shareSlack"
  | "shareNotMarked"
  | "verbIdShape"
  | "verbIdTaken"
  | "verbRawTaken"
  | "alreadyDecided"
  | "aliasTaken"
  | "synthesisNoGraph"
  | "synthesisTooLong"
  | "synthesisNoteOwned"
  | "synthesisDirInvalid"
  | "noteMissing"
  | "noteKeyOwned"
  | "consentMissing";

export interface ProblemCode<Name extends string = ProblemCodeName> {
  code: Name;
  values?: Readonly<Record<string, string>>;
}
