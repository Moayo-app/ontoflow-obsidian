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

// ---- 서버 거절의 안정 키 (ISSUE-1797) — 응답은 한국어 `problems` 를 그대로 싣고, 그 옆에 키와 값을 더한다. ----

/** 거절 한 줄의 키 — 값이 없으면 낱말 하나, 있으면 문장에 끼울 값(이름 · 개수)을 함께 든다. 빈 문자열은 「키 없음」이다. */
export type ProblemKey = string | ProblemCode<string>;

/** 응답에 싣는 꼴 — `codes` 와 `values` 는 `problems` 와 같은 길이다. `values` 는 끼울 값이 하나라도 있을 때만 선다. */
export interface ProblemFields {
  codes?: string[];
  values?: (Readonly<Record<string, string>> | null)[];
}

export function problemFields(keys: unknown): ProblemFields {
  if (!Array.isArray(keys) || keys.length === 0) return {};
  const list = keys as ProblemKey[];
  const codes = list.map((k) => (typeof k === "string" ? k : k.code));
  if (codes.every((c) => c === "")) return {};
  const values = list.map((k) => (typeof k === "string" ? null : (k.values ?? null)));
  return { codes, ...(values.some((v) => v !== null) ? { values } : {}) };
}

/** 응답의 `codes` · `values` 를 키로 되읽는다 — 되돌이 호출이 키를 잃지 않게. 길이가 어긋나면 키가 없는 것으로 본다. */
export function problemKeysOf(doc: { problems?: unknown; codes?: unknown; values?: unknown }): ProblemKey[] {
  const { problems, codes, values } = doc;
  if (!Array.isArray(problems) || !Array.isArray(codes) || codes.length !== problems.length) return [];
  return codes.map((code, i) => {
    const v: unknown = Array.isArray(values) ? values[i] : null;
    const name = typeof code === "string" ? code : "";
    return typeof v === "object" && v !== null ? { code: name, values: v as Record<string, string> } : name;
  });
}

/** 여러 문제를 모아 한 번에 던지는 자리의 나란한 두 배열. */
export class ProblemList {
  readonly problems: string[] = [];
  readonly codes: ProblemKey[] = [];

  add(text: string, key: ProblemKey = ""): void {
    this.problems.push(text);
    this.codes.push(key);
  }
}
