// 코어의 값 → 화면 언어의 문장 (ISSUE-1793). 코어가 만드는 요약 · 등록부의 관계 이름 · 오류 문장은
// 한국어 한 벌이고 그래프와 큐에 그렇게 저장된다. 저장값은 그대로 두고, 그리는 순간 여기서 고른다 —
// 그래서 이미 저장된 항목도, 옵시디언 언어를 바꾼 사람도 같은 길을 탄다.
import {
  SEED_REGISTRY,
  SERVER_PROBLEMS_EN,
  findingParts,
  type FirstIndexHighlight,
  type ProblemCode,
  type ProblemKey,
  type Registry,
  type ResurfaceFinding,
  type ResurfaceReportCopy,
  type Superclass,
  type Verb,
} from "./core.js";
import { HubClientError } from "./hub-client.js";
import type { PluginProblemCode } from "./plugin-error.js";
import { PLUGIN_STRINGS, fmt, type PluginLocale, type PluginStrings } from "./strings.js";

// ---- 관계 이름 · 큰 갈래 ----

const SEED_VERB_KEYS: Readonly<Record<string, keyof PluginStrings>> = {
  "is-a": "verbIsA",
  "instance-of": "verbInstanceOf",
  "part-of": "verbPartOf",
  causes: "verbCauses",
  supports: "verbSupports",
  refutes: "verbRefutes",
  precedes: "verbPrecedes",
  "related-to": "verbRelatedTo",
};

/** 기본 관계 이름은 화면 언어로 — 사용자가 등록부에서 고친 이름과 직접 만든 이름은 그대로 둔다. */
export function verbName(locale: PluginLocale, verb: Pick<Verb, "id" | "label">): string {
  const key = SEED_VERB_KEYS[verb.id];
  const seed = SEED_REGISTRY.verbs.find((v) => v.id === verb.id);
  return key !== undefined && seed?.label === verb.label ? PLUGIN_STRINGS[locale][key] : verb.label;
}

/** 고르는 칸의 한 줄 — 이름과 id 가 같으면(영어 causes) 한 번만 적는다. */
export function verbOption(locale: PluginLocale, verb: Pick<Verb, "id" | "label">): string {
  const name = verbName(locale, verb);
  return name === verb.id ? name : `${name} (${verb.id})`;
}

const SUPERCLASS_KEYS: Readonly<Record<Superclass, keyof PluginStrings>> = {
  분류: "groupKind",
  구성: "groupPart",
  인과: "groupCause",
  순차: "groupOrder",
  연관: "groupAssociation",
};

export function superclassName(locale: PluginLocale, superclass: Superclass): string {
  return PLUGIN_STRINGS[locale][SUPERCLASS_KEYS[superclass]];
}

// ---- 인사이트 · 하이라이트 · 주간 리포트 ----

export function findingText(locale: PluginLocale, registry: Registry, f: Pick<ResurfaceFinding, "fingerprint" | "summary" | "edges">): string {
  const P = PLUGIN_STRINGS[locale];
  const nameOf = (id: string): string => {
    const verb = registry.verbs.find((v) => v.id === id);
    return verb === undefined ? id : verbName(locale, verb);
  };
  const parts = findingParts(f);
  switch (parts?.form) {
    case "reverse":
      return fmt(P.findingReverse, { a: parts.a, b: parts.b, verb: nameOf(parts.verb) });
    case "opposing":
      return fmt(P.findingOpposing, { s: parts.s, o: parts.o, first: nameOf(parts.verbs[0]), second: nameOf(parts.verbs[1]) });
    case "cycle":
      return fmt(P.findingCycle, { path: parts.path.join(" → ") });
    case "thin":
      return fmt(P.findingThin, { name: parts.name, degree: parts.degree, notes: parts.srcNotes });
    case "island":
      return fmt(P.findingIsland, { names: parts.names });
    default:
      return f.summary; // 모르는 꼴 — 비우느니 저장된 문장을 보인다
  }
}

export function highlightText(locale: PluginLocale, registry: Registry, h: FirstIndexHighlight): string {
  if (h.finding !== undefined) return findingText(locale, registry, h.finding);
  if (h.name !== undefined) return fmt(PLUGIN_STRINGS[locale].findingConnection, { name: h.name, n: h.notes.length });
  return h.summary;
}

export function reportCopy(locale: PluginLocale, registry: Registry): ResurfaceReportCopy {
  const P = PLUGIN_STRINGS[locale];
  return {
    title: P.reportTitle,
    period: (from, to) => fmt(P.reportPeriod, { from: from ?? P.reportPeriodStart, to }),
    grownHeading: P.reportGrownHeading,
    grown: (nodes, edges) => fmt(P.reportGrown, { nodes, edges }),
    grownTop: (names) => fmt(P.reportGrownTop, { names }),
    contradictionsHeading: (n) => fmt(P.reportConflictsHeading, { n }),
    gapsHeading: (n) => fmt(P.reportGapsHeading, { n }),
    more: (n) => fmt(P.reportMore, { n }),
    queued: (n) => (n > 0 ? fmt(P.reportQueued, { n }) : P.reportNothingQueued),
    finding: (f) => findingText(locale, registry, f),
  };
}

// ---- 오류 ----

const ERROR_KEYS: Readonly<Record<PluginProblemCode, keyof PluginStrings>> = {
  stateFileBroken: "errStateFileBroken",
  registryBroken: "errRegistryBroken",
  registryMissing: "errRegistryMissing",
  homeEmpty: "errHomeEmpty",
  homeVaultRoot: "errHomeVaultRoot",
  homeOutsideVault: "errHomeOutsideVault",
  homeLeftovers: "errHomeLeftovers",
  homeLost: "errHomeLost",
  sourceIdShape: "errSourceIdShape",
  sourceIdTaken: "errSourceIdTaken",
  sourcePathEmpty: "errSourcePathEmpty",
  shareNotInGraph: "errShareNotInGraph",
  shareTracker: "errShareTracker",
  shareDocument: "errShareDocument",
  shareSlack: "errShareSlack",
  shareNotMarked: "errShareNotMarked",
  verbIdShape: "errVerbIdShape",
  verbIdTaken: "errVerbIdTaken",
  verbRawTaken: "errVerbRawTaken",
  alreadyDecided: "errAlreadyDecided",
  aliasTaken: "errAliasTaken",
  synthesisNoGraph: "errSynthesisNoGraph",
  synthesisTooLong: "errSynthesisTooLong",
  synthesisNoteOwned: "errSynthesisNoteOwned",
  synthesisDirInvalid: "errSynthesisDirInvalid",
  noteMissing: "errNoteMissing",
  noteKeyOwned: "errNoteKeyOwned",
  consentMissing: "errConsentMissing",
  serverAddressMissing: "errServerAddressMissing",
  apiKeyMissing: "errApiKeyMissing",
  workspaceMissing: "errWorkspaceMissing",
  serverRefused: "errServerRefused",
  desktopOnly: "errDesktopOnly",
  bearMacOnly: "errBearMacOnly",
};

const codesText = (P: PluginStrings, codes: readonly ProblemCode<PluginProblemCode>[]): string =>
  [...new Set(codes.map((c) => fmt(P[ERROR_KEYS[c.code]], c.values ?? {})))].join(" ");

/**
 * 서버의 안정 키 → 영어 문장 (ISSUE-1797) — 문장은 콘솔과 같은 목록에서 고른다. 모르는 키나 값이 빠진 키가
 * 하나라도 있으면 null 이다: 이유 일부만 말하면 나머지가 없는 것처럼 읽힌다.
 */
function serverKeyText(keys: readonly ProblemKey[]): string | null {
  const lines: string[] = [];
  for (const key of keys) {
    const { code, values } = typeof key === "string" ? { code: key, values: undefined } : key;
    const tpl = SERVER_PROBLEMS_EN[code];
    if (tpl === undefined || (tpl.match(/\{\w+\}/g) ?? []).some((m) => values?.[m.slice(1, -1)] === undefined)) return null;
    lines.push(tpl.replace(/\{(\w+)\}/g, (_m, k: string) => values?.[k] ?? ""));
  }
  return lines.length === 0 ? null : [...new Set(lines)].join(" ");
}

/**
 * 서버가 거절한 이유를 상태로 말한다 — 키가 없는 사유는 한국어 한 벌이라 영어 화면이 그대로 못 쓴다.
 * ⚠️ 한 상태가 여러 뜻을 진다: 409 는 연결 만료 · 대상 밖 · 조건이 깨진 연결이고(저장 겹침은 sync.ts 가
 * 먼저 처리한다), 403 은 권한 말고도 동의 전 · 이메일 인증 전이다. 그래서 하나로 단정하지 않고 볼 곳을 말한다.
 */
function statusText(P: PluginStrings, e: HubClientError): string {
  if (e.status === 401) return P.errServerAuth;
  if (e.status === 402) return e.detail.hold === true ? P.errServerCredits : P.errServerPayment;
  if (e.status === 403) return P.errServerForbidden;
  if (e.status === 404) return P.errServerNotFound;
  if (e.status === 409 || e.status === 422) return P.errServerConnection;
  if (e.status === 428) return P.errServerNoDatabase;
  if (e.status === 429) return P.errServerBusy;
  if (e.status === 507) return P.errServerStorageFull;
  if (e.status >= 500) return P.errServerDown;
  return fmt(P.errServerRefused, { status: e.status });
}

/**
 * 오류 → 알림에 실을 문장. 안정 키가 있으면 카탈로그의 문장이고, 없으면 한국어 화면은 오류의 사유를,
 * 영어 화면은 오류 종류만 싣는다(내부 문장은 한국어 한 벌이다). 운영체제 · 옵시디언의 오류는 우리 문장이
 * 아니라 그대로 보낸다.
 */
export function errorText(locale: PluginLocale, e: unknown): string {
  const P = PLUGIN_STRINGS[locale];
  if (e instanceof HubClientError) {
    const codes = e.detail.codes ?? [];
    if (codes.length > 0 && codes[0]?.code !== "serverRefused") return codesText(P, codes);
    if (locale === "ko") return codes.length === 0 && e.problems.length > 0 ? e.problems.join(" · ") : statusText(P, e);
    return serverKeyText(e.detail.serverKeys ?? []) ?? statusText(P, e);
  }
  if (!(e instanceof Error)) return String(e);
  const { codes: keys, problems } = e as { codes?: readonly ProblemKey[]; problems?: readonly string[] };
  // 정본을 읽고 쓰는 오류는 서버와 같은 키를 든다 (ISSUE-1797) — 이 기기의 문구 목록에 없는 키다.
  const own = (k: ProblemKey): k is ProblemCode<PluginProblemCode> => typeof k !== "string" && k.code in ERROR_KEYS;
  const codes = keys?.every(own) === true ? keys.filter(own) : undefined;
  if (locale !== "ko" && keys !== undefined && codes === undefined) {
    const said = serverKeyText(keys);
    if (said !== null) return said;
  }
  if (codes !== undefined && codes.length > 0) {
    const text = codesText(P, codes);
    // 사용자가 손으로 고치는 파일이다 — 어느 줄이 틀렸는지가 곧 할 일이라 한국어 화면은 사유를 덧붙인다.
    const broken = codes.some((c) => c.code === "registryBroken" || c.code === "stateFileBroken");
    return locale === "ko" && broken && problems !== undefined ? `${text} (${problems.join(" · ")})` : text;
  }
  if (codes === undefined && problems === undefined) return e.message;
  if (locale !== "ko") return fmt(P.errUnexpected, { name: e.name });
  return problems === undefined ? e.message : problems.join(" · ");
}
