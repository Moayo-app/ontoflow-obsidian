// 제품 표면 카피 **문체** 가드 (#687) — 어휘 가드(`vocabulary.ts` BANNED_WORDS)가 「어떤 낱말을
// 쓰는가」를 재는 반면, 이 파일은 「어떻게 쓰는가」를 잰다. 원칙의 정본은 `docs/launch-copy.md`
// 「제품 표면 카피 원칙」 절이고, 이 파일은 그 **집행 목록**이다. 발단: 내부 문서 문체
// (CLAUDE.md·이슈·코드 주석의 수사)가 제품 화면으로 샜다는 Henry 지적(2026-11-22).
//
// ⛔ **일괄 금지 금물** (#619 가 BANNED_WORDS 에서 배운 교훈과 같은 자리): 뜻이 갈리는 낱말을
// 기계가 잡으면 거짓 양성을 낳는다 — 「자리」는 랜딩의 「물어볼 사람은 자리를 옮겼고」(직장을
// 옮겼다)처럼 멀쩡한 한국어이고, 「길」·「문맥」도 그렇다. 그래서 기계가 잡는 것은 **문맥 구분이
// 쉬운 넷**뿐이다:
//   ① 내부 비유(「섭니다/선다」·「먹이다」 · en stands/standing) ② 내부 이름 「허브」(en hub)
//   ③ 문단당 대시 수 ④ 문장 길이 ⑤ 한 덩이의 문장 수(화면 카드 몫).
// 나머지는 **사람이 스윕에서 걷는다** — 목록을 늘리려면 그 낱말이 대외 표면에서 뜻이 하나임을
// 먼저 보인다.
//
// ⚠️ 가드는 **면마다 따로 켠다**(`rules` 로 고른다): 스윕이 끝난 면이 가드를 걸고, 그 PR 이
// 가드를 함께 켠다. 적용면 표와 스윕 순서는 `docs/launch-copy.md` 가 든다.

import { stripAllowed } from "./vocabulary.js";

/** 어떤 선을 넘었는가 — 가드 메시지가 이 이름으로 말한다. */
export type VoiceRule =
  | "metaphor"
  | "internal-name"
  | "dash"
  | "sentence-length"
  | "sentence-count";

/** 낱말 규칙 둘 — 뜻이 하나라 어느 면에서나 기계가 진다(랜딩 포함). */
export const WORD_RULES: readonly VoiceRule[] = ["metaphor", "internal-name"];

/**
 * 설명 카피의 척도까지 — 가이드·트러스트처럼 **읽는 글**의 면. 랜딩에는 걸지 않는다: 긴 문장과
 * 대시 쌍이 CMO·PD 가 다듬은 **의도된 브랜드 카피**이자 결의 자구다(차별 문장의 대시 쌍).
 */
export const PROSE_RULES: readonly VoiceRule[] = [
  "metaphor",
  "internal-name",
  "dash",
  "sentence-length",
];

/**
 * **화면 카드 본문**의 면 — 콘솔·플러그인의 카드. 설명 네 규칙에 **문장 수**가 더해진다: 카드
 * 본문은 읽는 글이 아니라 **한눈에 보는 글**이라, 셋째 문장부터는 읽히지 않고 쌓이기만 한다
 * (원칙 ③).
 *
 * ⛔ 같은 면 안에서도 **카드가 아닌 자리**에는 걸지 않는다 — ⓘ 툴팁(화면에서 덜어 낸 상세가
 * 가는 자리라 문장 수 상한이 그 설계를 되돌린다) · 확인창(지우는 행동의 결과를 다 말해야
 * 한다) · 알림·토스트 · 법정 고지. 분모를 가르는 것은 **면의 몫**이다(키 이름이 그 면의
 * 규약이라 코어가 알 수 없다) — `packages/hub/test/copy-voice.test.ts` 가 그 꼴이다.
 * 가이드·트러스트에도 걸지 않는다: 거기서는 한 문단이 셋 넷 문장으로 설명하는 것이 제 일이다.
 */
export const CARD_RULES: readonly VoiceRule[] = [...PROSE_RULES, "sentence-count"];

export interface VoiceFinding {
  rule: VoiceRule;
  /** 걸린 토큰(낱말 규칙) 또는 문장·문단(길이·대시 규칙). */
  hit: string;
  /** 어디서 걸렸는지 — 카탈로그 평탄화 경로. */
  path: string;
}

/**
 * 내부 비유 — 뜻이 하나인 활용형만. 「서다」는 제품 표면에서 「만들어집니다 · 보입니다 ·
 * 생깁니다 · 올라옵니다」 자리의 내부 비유로만 쓰여 왔다(#687 실측). ⛔ 「세우다」는 들지
 * 않는다 — 브랜드 결의 자구 「그 지식까지 포함해서 그래프로 **세워**」가 의도된 카피다.
 */
export const VOICE_METAPHORS: readonly RegExp[] = [
  /섭니다/,
  /섰습니다/,
  /섰다/,
  /선다/,
  /먹이[지는]/, // 「문장으로 꾸며 AI 에 먹이지 않으므로」 — 보내다·넣다
  /\bstands?\b/i, // en 직역 (understand·standard 는 낱말 경계가 걸러 낸다)
  /\bstanding\b/i,
  /\bstood\b/i,
];

/**
 * 내부 이름 — 사용자는 우리 아키텍처 이름을 모른다. 대체는 「OntoFlow 서버」·「OntoFlow
 * 콘솔」(GLOSSARY 등재 — #619 「등재 먼저」) 또는 주어 교체(「아무것도 저장하지 않습니다」).
 * 코드·설정값(`packages/hub`·`HUB_*`)의 「허브」는 내부어로 계속 산다 — 걷는 것은 화면뿐이다.
 */
export const VOICE_INTERNAL_NAMES: readonly RegExp[] = [/허브/, /\bhubs?\b/i];

/** 대시(—)는 한 문단에 하나까지 — 부연은 마침표로 끊는다. */
export const MAX_DASHES_PER_PARAGRAPH = 1;

/**
 * 한 문장 한 뜻 — 절을 셋 넷 이어 붙이면 이 선을 넘는다. 상한이 **글말마다 둘**인 이유: 같은
 * 뜻을 담은 한국어 문장과 영어 문장의 글자 수가 1.7~1.9배 차이가 난다(콘솔 카탈로그 실측
 * 2026-11-22 — 중위 19 ↔ 33, 90분위 52 ↔ 99). 한 상한으로 재면 한국어에 느슨하거나 영어에
 * 가혹하다. 그래서 한글이 섞인 문장은 ko 상한으로, 나머지는 en 상한으로 잰다.
 */
export const MAX_SENTENCE_CHARS = { ko: 80, en: 140 } as const;

/**
 * 한 덩이가 몇 문장까지인가 (원칙 ③ — 카드 본문 두 문장). ⭐ 제목·버튼·라벨은 **분모에서
 * 저절로 빠진다**: 한 문장도 아니라서 이 선을 넘을 수 없다. 그래서 따로 가르는 목록이 없다 —
 * 목록이 없으면 틀릴 일도 없다.
 */
export const MAX_SENTENCES_PER_BODY = 2;

/** 한글이 섞인 문장인가 — 언어 판별이 아니라 **글자 수 척도의 선택**이다. */
const HANGUL = /[가-힣]/;

/** 재는 것은 사람이 읽는 글자다 — 마크업·강조 표식·링크 주소는 글자 수에서 뺀다. */
function readable(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .trim();
}

/**
 * 약어의 마침표 — 문장 경계가 아니다. `(e.g. http://…)` 를 두 문장으로 세면 가드가 **없는
 * 문장을 세어** 멀쩡한 한 줄을 고치라고 한다(#687 플러그인 스윕 실측).
 */
const ABBREVIATIONS = /(?:\b(?:e\.g|i\.e|etc|vs|cf|approx|Mr|Ms|Dr|No|Fig|Ch)|\s[A-Z])\.$/;

/**
 * 마침표·물음표·느낌표 **뒤** 공백에서 쪼갠다 — 구두점은 앞 조각에 남는다.
 * ⛔ 정규식 lookbehind 를 쓰지 않는다: 이 파일은 옵시디언 공개 미러에 실리고(플러그인 시험이
 * 문다 — #878), 포털 자동 심사가 「iOS 16.4 이전은 lookbehind 미지원」을 **Error** 로 세운다
 * (1.1.0 심사 Failed 실측). 쪼개는 자리는 옛 「구두점 뒤 lookbehind + 공백」 분할과 같다
 * (무작위 20만 건 + 경계 9건 동치 대조). 미러 조립이 lookbehind 를 비0 으로 막는다.
 */
function splitAfterTerminal(text: string): string[] {
  const parts: string[] = [];
  const boundary = /[.!?]\s+/g;
  let start = 0;
  for (let m = boundary.exec(text); m !== null; m = boundary.exec(text)) {
    parts.push(text.slice(start, m.index + 1));
    start = m.index + m[0].length;
  }
  parts.push(text.slice(start));
  return parts;
}

/** 문장 쪼개기 — ko·en 모두 마침표·물음표·느낌표 뒤 공백이 경계다(약어의 마침표는 빼고). */
function sentencesOf(paragraph: string): string[] {
  const out: string[] = [];
  for (const piece of splitAfterTerminal(paragraph)) {
    const prev = out[out.length - 1];
    if (prev !== undefined && ABBREVIATIONS.test(prev)) out[out.length - 1] = `${prev} ${piece}`;
    else out.push(piece);
  }
  return out.map((x) => x.trim()).filter((x) => x.length > 0);
}

export interface VoiceOptions {
  path?: string;
  /** 어느 규칙을 걸까 — 생략하면 넷 다. 랜딩은 `WORD_RULES` 만 건다. */
  rules?: readonly VoiceRule[];
  /**
   * 그 면이 자구를 합법으로 품는 자리(결의 자구·법령 용어)를 **구절로** 걷어낸다. 구절이
   * 바뀌면 걷히지 않아 가드가 서고, 그때 예외를 다시 판정한다(`vocabulary.ts` 선례).
   */
  allowed?: readonly string[];
}

/** 한 문자열의 문체를 잰다 — 대시·길이는 문단 단위라 문자열을 쪼개 재고, 낱말은 전체에서 찾는다. */
export function checkCopyVoice(text: string, options: VoiceOptions = {}): VoiceFinding[] {
  const path = options.path ?? "";
  const rules = options.rules ?? CARD_RULES;
  const body = stripAllowed(text, options.allowed ?? []);
  const findings: VoiceFinding[] = [];

  // 낱말도 **사람이 읽는 글자**에서 찾는다 — 링크 주소는 읽는 말이 아니다: 화면에 「OntoFlow
  // 콘솔」이라 적고 `https://hub.ontoflow.app/console` 로 거는 자리가 걸리면 안 된다(#687).
  const words = readable(body);
  if (rules.includes("metaphor")) {
    for (const pattern of VOICE_METAPHORS) {
      const hit = words.match(pattern);
      if (hit) findings.push({ rule: "metaphor", hit: hit[0], path });
    }
  }
  if (rules.includes("internal-name")) {
    for (const pattern of VOICE_INTERNAL_NAMES) {
      const hit = words.match(pattern);
      if (hit) findings.push({ rule: "internal-name", hit: hit[0], path });
    }
  }

  const wantsDash = rules.includes("dash");
  const wantsLength = rules.includes("sentence-length");
  if (wantsDash || wantsLength) {
    for (const paragraph of body.split(/\n+/)) {
      const prose = readable(paragraph);
      if (wantsDash && (prose.match(/—/g) ?? []).length > MAX_DASHES_PER_PARAGRAPH) {
        findings.push({ rule: "dash", hit: prose, path });
      }
      if (!wantsLength) continue;
      for (const sentence of sentencesOf(prose)) {
        const cap = HANGUL.test(sentence) ? MAX_SENTENCE_CHARS.ko : MAX_SENTENCE_CHARS.en;
        if (sentence.length > cap) findings.push({ rule: "sentence-length", hit: sentence, path });
      }
    }
  }

  // 문장 수는 **문자열 하나 전체**로 센다 — 카드 하나가 한 덩이이기 때문이다(문단이 아니라).
  if (rules.includes("sentence-count")) {
    const prose = readable(body).replace(/\s+/g, " ");
    const count = sentencesOf(prose).length;
    if (count > MAX_SENTENCES_PER_BODY) {
      findings.push({ rule: "sentence-count", hit: `${count}문장 · ${prose}`, path });
    }
  }

  return findings;
}

/**
 * 마크다운(가이드 장·README)에서 **사람이 읽는 산문**만 남긴다 — 코드는 문체의 분모가 아니다.
 *
 * ⚠️ 이것이 없으면 가드가 **주소를 낱말로 읽는다**: `https://hub.ontoflow.app/v1/mcp` 의
 * `hub` 는 내부 이름이 아니라 사용자가 그대로 입력하는 호스트명이다(#687 가이드 스윕 실측).
 * 같은 이유로 명령·JSON 블록의 길이와 대시도 재지 않는다 — 고쳐 쓸 수 있는 글이 아니다.
 * **표의 행**도 같은 자리다: 행은 산문이 아니라 자료라, 식별자를 늘어놓은 길이를 문장 길이로
 * 재면 표를 문장으로 풀라는 요구가 된다(그게 #687 이 걷어 내려는 바로 그 꼴이다).
 * **치환 자리표**(`{{…}}`)도 걷는다: 빌드가 다른 정본(수치·다른 면의 결의 문단)에서 채우는
 * 자리라, 토큰 이름의 길이는 독자가 읽는 길이가 아니다. 그 문단의 문체는 **그 정본이 사는
 * 면**의 가드가 진다.
 * 걷는 것: frontmatter · 울타리 코드 블록 · 인라인 코드 · 표의 행 · 치환 자리표 · 제목·목록 표식.
 */
export function proseOfMarkdown(md: string): string {
  return md
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^```[\s\S]*?^```$/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/^\s*\|.*$/gm, "")
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[ \t]{2,}/g, " ");
}

/**
 * 카탈로그를 사람이 읽는 문자열 목록으로 편다 — 표면 가드가 **문자열 하나씩** 재게 한다
 * (대시·길이는 문단 단위라 JSON 한 덩이로는 잴 수 없다).
 */
export function flattenCopy(value: unknown, path = ""): { path: string; text: string }[] {
  if (typeof value === "string") return [{ path, text: value }];
  if (Array.isArray(value)) return value.flatMap((item, i) => flattenCopy(item, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) =>
      flattenCopy(item, path ? `${path}.${key}` : key),
    );
  }
  return [];
}

/** 표면 전수 검사 — 평탄화한 카탈로그를 한 번에 잰다. */
export function checkCopyVoiceAll(value: unknown, options: VoiceOptions = {}): VoiceFinding[] {
  return flattenCopy(value).flatMap(({ path, text }) =>
    checkCopyVoice(text, { ...options, path: options.path ? `${options.path}.${path}` : path }),
  );
}

/** 가드 실패 메시지 — 무엇을 어디서 고쳐야 하는지가 한 줄에 서야 한다. */
export function describeVoiceFindings(findings: readonly VoiceFinding[]): string {
  const how: Record<VoiceRule, string> = {
    metaphor: "내부 비유 — 평범한 서술로",
    "internal-name": "내부 이름 — 「OntoFlow 서버」 또는 주어 교체로",
    dash: `대시가 문단에 ${MAX_DASHES_PER_PARAGRAPH}개를 넘었다 — 마침표로 끊는다`,
    "sentence-length": `문장이 상한(ko ${MAX_SENTENCE_CHARS.ko}자 · en ${MAX_SENTENCE_CHARS.en}자)을 넘었다 — 한 문장 한 뜻으로`,
    "sentence-count": `한 덩이가 ${MAX_SENTENCES_PER_BODY}문장을 넘었다 — 덜어 내거나 ⓘ 로 옮긴다`,
  };
  return findings
    .map((f) => `[${f.rule}] ${f.path}: ${how[f.rule]}\n    「${f.hit.slice(0, 120)}」`)
    .join("\n");
}
