// 노트에서 정한 것 (ISSUE-1443) — 노트가 「무엇을 무엇으로 정했다」고 적은 것을 근거 문장과 함께 뽑는다.
// 사람이 그래프에 내린 판단의 기록(`canonical_decisions` — 판단 기록)과 다른 것이다.
//
// 추출과 따로 부른다: 추출 지시문 · 품질 기록 · 크레딧은 그대로다. 지시문과 꼴은 봉인 시험을 넘은 것 그대로다
// (fixtures/decision-gate — 정밀도 99.2% · 재현율 97.5%). 고치면 그 시험을 다시 넘어야 하고 NOTE_DECISION_VERSION 을 올린다.
//
// 정한 이유 (ISSUE-2077) — 정한 것이 나온 글에만 한 번 더 묻는다. 엔진에는 문장이 아니라 **번호**를 받아 문장을 지어낼 수 없다.
// 같은 답에서 한 사람의 사적인 사정을 가린다(변호사 답 2026-12-29 — 워크스페이스): 이유가 그러면 이유만, 정한 내용이나
// 근거 문장이 그러면 기록을 통째로 저장하지 않는다. ⚠️ 이 지시문은 아직 재지 않았다 — 켜기 전에 봉인 시험을 넘어야 한다.
import { DEFAULT_CONTEXT_BUDGET, ENGINE_MODEL, isContactShaped, mapNotePool, splitBody, type Engine } from "./hub.js";
import { fitThread, mailTitle, threadText, type ThreadMail } from "./mail-thread.js";
import { ENGINE_FAILURE_FUSE } from "./normalize.js";
import { dateIn, noteDecidedOn } from "./note-dates.js";
import { hasUniqueId } from "./unique-ids.js";

/** d2 — 정한 이유를 더했다(ISSUE-2077). 정한 것을 찾는 지시문은 d1 그대로다. */
export const NOTE_DECISION_VERSION = "d2";

export interface NoteDecision {
  topic: string;
  value: string;
  /** 본문에 그대로 있는 문장. */
  quote: string;
  /** 정한 날 `YYYY-MM-DD`. 글에 날짜가 없으면 null 이다. */
  on: string | null;
  /** 이름을 가리기 전 문장의 지문(`quotePrint`) — 멤버마다 가린 이름이 달라도 같은 문장이다. 화면과 AI 에는 내지 않는다. */
  print?: string;
  /** 그렇게 정한 이유가 적힌 문장 — 노트에 그대로 있다. 노트에서 찾지 못했거나 저장하지 않기로 한 것이면 칸이 없다. */
  why?: string;
  /** 이유 문장의 지문 — `print` 와 같은 꼴이다. */
  whyPrint?: string;
  /** 문장을 따온 앞선 메일의 노트 (ISSUE-2097) — 그 메일이 없어지거나 외부 AI 에서 가려지면 이 기록도 함께다. 화면과 AI 에는 내지 않는다. */
  from?: string[];
  /** 답장이 받아들인 제안 문장만의 지문 — 이 문장이 지워졌으면 짝지은 근거도 저장하지 않는다. */
  offerPrint?: string;
}

/** 답장으로 정한 것의 근거 문장은 「제안 → 답」 두 문장이다. */
const REPLY_JOIN = " → ";
/** 근거 문장 가운데 앞선 메일에서 온 제안 — 답장으로 정한 것이 아니면 null 이다. */
export const offerOf = (d: Pick<NoteDecision, "quote">): string | null => {
  const at = d.quote.indexOf(REPLY_JOIN);
  return at < 0 ? null : d.quote.slice(0, at);
};

/** 노트 한 장의 결과. 정한 것이 없어도 행이 선다 — 같은 본문을 다시 묻지 않는다. */
export interface NoteDecisionRow {
  note: string;
  hash: string;
  /** 노트에서 읽은 것 그대로 — 보일 것은 `shownDecisions` 가 고른다. */
  items: NoteDecision[];
  /** 사용자가 콘솔에서 지운 것. 노트를 다시 읽어도 되살아나지 않는다. */
  removed?: NoteDecision[];
  /** 완전히 지운 문장의 지문(`quotePrint`) — 문장은 남기지 않고, 같은 문장을 다시 읽어도 저장하지 않는다. `why:` 가 붙은 것은 이유로만 막는다. */
  purged?: string[];
}

const KINDS = ["정함", "제안", "보류", "한 일", "할 일", "사실", "요청", "남의 결정", "지난 결정"];
const DECIDED = KINDS[0];

export const NOTE_DECISION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decisions"],
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["quote", "kind", "topic", "value"],
        properties: {
          quote: { type: "string" },
          kind: { type: "string", enum: KINDS },
          topic: { type: "string" },
          value: { type: "string" },
        },
      },
    },
  },
};

export const noteDecisionPrompt = (body: string): string => `노트에서 무엇을 무엇으로 정했는지 찾는다. **대부분의 노트에는 정한 것이 없다.**

규칙:
1. 「정함」은 글쓴이나 글쓴이가 속한 모임이 **앞으로 따를 것을 하나로 정했거나 바꿨다고** 글이 단정한 것뿐이다.
2. 헷갈리는 문장은 kind 에 실제 종류를 적는다: ${KINDS.join(" · ")}.
3. quote 는 value 가 든 본문 한 문장을 글자 그대로 옮긴 것이다. topic 과 value 는 본문 표기 그대로의 짧은 명사구다.
4. 글 안에서 값이 바뀌면 마지막 값만 낸다. 같은 결정은 한 번만 낸다. 낼 것이 없으면 빈 목록이다.

예 (한 문장씩):
「창고 열쇠는 앞으로 민재가 맡기로 했다.」 → 정함 · topic 「창고 열쇠」 · value 「민재」
「간판 색은 초록으로 갔다가, 끝에 남색으로 바꿨다.」 → 정함 · topic 「간판 색」 · value 「남색」 (초록은 내지 않는다)
「We're going with Thursdays for the stock count.」 → 정함 · topic 「stock count」 · value 「Thursdays」
「창고를 2층으로 옮기면 좋겠다.」 → 제안
「간판 업체는 다음 주에 다시 이야기한다.」 → 보류
「간판 글자의 오타를 고쳤다.」 → 한 일
「계산대는 재고 장부에 의존한다.」 「지연의 원인은 폭우다.」 → 사실
「단골 손님이 야간 영업을 요청했다.」 → 요청
「건물주가 주차비를 올리기로 했다.」 → 남의 결정
「작년에 정한 휴무일은 월요일이었다.」 → 지난 결정

노트:
${body}`;

// ---- 답장으로 정한 것 (ISSUE-2097) — 제안은 앞선 메일에, 받아들인다는 말은 이 메일에 있다.
// 위의 지시문은 메일 한 통만 보므로 「네, 그렇게 하시죠」에서 아무것도 내지 않는다. 앞선 메일이 있는 답장에만 한 번 더 묻는다.
// ⚠️ 이 지시문은 아직 재지 않았다 — 회사 메일을 켜기 전에 fixtures/mail-thread 의 기준을 넘어야 한다.

const REPLIES = ["받아들임", "조건을 바꿔 되물음", "거절", "보류", "인사나 확인", "다른 이야기"] as const;

export const REPLY_DECISION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["replies"],
  properties: {
    replies: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["reply", "kind", "offer", "topic", "value"],
        properties: {
          reply: { type: "integer" },
          kind: { type: "string", enum: REPLIES },
          offer: { type: "integer" },
          topic: { type: "string" },
          value: { type: "string" },
        },
      },
    },
  },
};

export const replyDecisionPrompt = (thread: string, reply: string): string => `메일 대화에서 **마지막 메일이 앞선 메일의 제안을 받아들여 무엇을 정했는지** 찾는다. **대부분의 답장은 아무것도 정하지 않는다.**

규칙:
1. 「받아들임」은 마지막 메일이 앞선 메일에 적힌 제안이나 조건을 그대로 하기로 분명히 답한 것뿐이다.
2. 헷갈리면 kind 에 실제 종류를 적는다: ${REPLIES.join(" · ")}.
3. reply 는 그렇게 답한 **마지막 메일**의 문장 번호, offer 는 받아들인 제안이 적힌 **앞선 메일**의 문장 번호다.
4. topic 과 value 는 짧은 명사구다. value 는 offer 문장에 적힌 그대로 옮긴다.
5. 대화에서 값이 바뀌었으면 마지막에 제안된 값의 문장을 고른다. 앞선 메일에서 이미 받아들인 것은 내지 않는다.
6. 받아들인 것이 여럿이면 하나씩 낸다. 낼 것이 없으면 빈 목록이다.

예 (앞선 메일 / 마지막 메일):
「간판 시안은 남색으로 가면 어떨까요?」 / 「네, 그렇게 진행해 주세요.」 → 받아들임 · topic 「간판 시안」 · value 「남색」
「Could we move the stock count to Thursday?」 / 「Works for us.」 → 받아들임 · topic 「stock count」 · value 「Thursday」
「창고 임대료는 월 90만 원입니다.」 / 「80만 원이면 계약하겠습니다.」 → 조건을 바꿔 되물음
「배송은 화요일로 바꾸려고 합니다.」 / 「내부에서 논의하고 알려 드리겠습니다.」 → 보류
「견적서를 보내 드립니다.」 / 「네, 잘 받았습니다. 감사합니다.」 → 인사나 확인

앞선 메일:
${thread}

마지막 메일:
${reply}`;

/** 번호를 붙인 문장 — `note` 가 null 이면 답장의 것이다. */
interface Line {
  text: string;
  note: string | null;
}

/** 대화의 문장과 엔진에 보일 두 글. 메일의 머리(보낸 사람 · 보낸 날)는 번호 없이 보인다. */
function conversation(note: string, body: string, thread: readonly ThreadMail[]): { lines: Line[]; before: string; reply: string } {
  const lines: Line[] = [];
  const shown = (mail: ThreadMail, own: boolean): string => {
    const at = mail.body.indexOf("\n\n");
    const [head, text] = at < 0 ? ["", mail.body] : [mail.body.slice(0, at), mail.body.slice(at + 2)];
    return [`제목: ${mail.title}`, head, ...noteSentences(text).map((s) => `[${String(lines.push({ text: s, note: own ? null : mail.note }))}] ${s}`)].filter((l) => l !== "").join("\n");
  };
  const before = thread.map((m) => shown(m, false)).join("\n\n");
  return { lines, before, reply: shown({ note, title: mailTitle(note), body }, true) };
}

/** 엔진의 답 → 받아들일 것. 제안은 앞선 메일의 문장이고 답은 이 메일의 문장이며, 값이 제안 안에 있는 것만 남는다. */
export function parseReplyDecisions(text: string, lines: readonly Line[], on: string | null): NoteDecision[] {
  const raw = (JSON.parse(text) as { replies?: unknown }).replies;
  if (!Array.isArray(raw)) throw new Error("replies 가 목록이 아니다");
  const out = new Map<string, NoteDecision>();
  for (const item of raw as Record<string, unknown>[]) {
    const [topic, value] = [item.topic, item.value].map((v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""));
    const [offer, reply] = [item.offer, item.reply].map((n) => (typeof n === "number" ? lines[n - 1] : undefined));
    if (item.kind !== REPLIES[0] || !topic || !value || flat(value) === "" || offer === undefined || reply === undefined) continue;
    if (offer.note === null || reply.note !== null || !flat(offer.text).includes(flat(value))) continue;
    if ([offer.text, reply.text].some((s) => s.includes(REPLY_JOIN))) continue;
    const quote = `${offer.text}${REPLY_JOIN}${reply.text}`;
    if (quote.length > QUOTE_MAX || topic.length > NAME_MAX || value.length > NAME_MAX) continue;
    if ([topic, value, offer.text, reply.text].some((t) => isContactShaped(t) || hasUniqueId(t))) continue;
    out.set(JSON.stringify([flat(topic), flat(value)]), { topic, value, quote, on, from: [offer.note] });
  }
  return [...out.values()];
}

const flat = (s: string): string => s.replace(/[*_`#>|「」'"‘’“”]/g, "").replace(/\s+/g, " ").trim();
// 문장 하나가 아니라 글 한 덩어리를 옮겨 오면 받지 않는다 — 시험에서 가장 긴 것은 근거 문장 89자 · 이름 34자였다.
const QUOTE_MAX = 300;
const NAME_MAX = 100;

/** 엔진의 답 → 받아들일 것. 「정함」이고, 근거 문장이 본문에 그대로 있고, 값이 그 문장 안에 있고, 연락처가 없는 것만 남는다. */
export function parseNoteDecisions(text: string, note: string, body: string): NoteDecision[] {
  const raw = (JSON.parse(text) as { decisions?: unknown }).decisions;
  if (!Array.isArray(raw)) throw new Error("decisions 가 목록이 아니다");
  const page = flat(body);
  const out = new Map<string, NoteDecision>();
  for (const item of raw as Record<string, unknown>[]) {
    const [topic, value, quote] = [item.topic, item.value, item.quote].map((v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""));
    if (item.kind !== DECIDED || !topic || !value || !quote || flat(value) === "") continue;
    if (quote.length > QUOTE_MAX || topic.length > NAME_MAX || value.length > NAME_MAX) continue;
    if (!page.includes(flat(quote)) || !flat(quote).includes(flat(value))) continue;
    if ([topic, value, quote].some((t) => isContactShaped(t) || hasUniqueId(t))) continue;
    out.set(JSON.stringify([flat(topic), flat(value)]), { topic, value, quote, on: decidedOn(note, body, quote) });
  }
  return [...out.values()];
}

// ---- 정한 이유 (ISSUE-2077)

/** 이유로 고를 수 있는 문장 — 줄마다 문장 부호 뒤에서 자르고 목록 · 제목 · 인용 표시를 뗀다(시험 자료와 같은 자르기). */
export function noteSentences(body: string): string[] {
  return body.split("\n").flatMap((line) => {
    const text = line.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)]|>)\s+/, "").trim();
    return (text.match(/.*?[.!?。…][*_"'”’)]*(?=\s|$)|.+$/g) ?? []).map((x) => x.trim()).filter((x) => /[\p{L}\p{N}]/u.test(x));
  });
}

const WHY_AROUND = 40; // 정한 문장의 앞뒤로 보일 문장 수

/** 엔진에 보일 문장 — 정한 문장의 둘레만. 긴 글도 입력 한도 안에 든다. */
function sentencesAround(chunk: string, found: readonly NoteDecision[]): string[] {
  const all = noteSentences(chunk);
  const near = new Set<number>();
  for (const d of found) {
    const at = all.findIndex((s) => flat(d.quote).includes(flat(s)) || flat(s).includes(flat(d.quote)));
    if (at < 0) return all.slice(0, WHY_AROUND * 2);
    for (let i = Math.max(0, at - WHY_AROUND); i <= at + WHY_AROUND; i++) near.add(i);
  }
  return all.filter((_, i) => near.has(i));
}

const PRIVATE_IN = ["없음", "이유", "정한 것"] as const;

export const NOTE_WHY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answers"],
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["decision", "why", "private"],
        properties: { decision: { type: "integer" }, why: { type: "integer" }, private: { type: "string", enum: PRIVATE_IN } },
      },
    },
  },
};

export const noteWhyPrompt = (found: readonly NoteDecision[], sentences: readonly string[]): string => `글에서 결정마다 **그렇게 정한 이유가 적힌 문장**의 번호를 고른다. **이유를 적지 않은 결정이 많다.** 없으면 0 이다.

이유 (why):
1. 이유는 글이 그 결정의 까닭으로 말한 문장이다: 그렇게 정하게 만든 문제나 사실, 그렇게 해서 얻거나 막으려는 것, 다른 안을 버린 까닭.
2. 결정 문장 안에 까닭이 함께 적혀 있으면 그 문장의 번호다. 까닭이 여러 문장이면 가장 직접 말한 하나만 고른다.
3. 이유가 아닌 것: 결정과 이어 주지 않은 옆 이야기, 결정의 자세한 내용이나 시작 날짜, 정한 뒤에 할 일, 「의논해서」처럼 과정만 적은 말.
4. 글에 없는 이유를 짐작하지 않는다. 헷갈리면 0 이다.

사적인 이야기 (private):
한 사람(글쓴이 포함)의 건강 · 임신과 출산 · 가족 사정 · 휴직 · 인사 평가나 능력 평가 · 징계 · 급여 · 퇴사 · 정치적 견해 · 종교 · 노동조합 가입 · 범죄 경력을 말하는가. 이름이 없고 「막내」 「담당자」처럼 불러도 같다.
- 정한 내용이나 근거 문장이 그런 이야기면 「정한 것」이다. 예: 휴직을 시작하는 날을 정했다.
- 고른 이유 문장만 그런 이야기면 「이유」다. 예: 당번을 바꿨는데 그 까닭이 한 사람의 임신이다.
- 둘 다 아니면 「없음」이다. 낱말만 비슷한 업무 이야기도 「없음」이다: 서버 장애, 가족 요금제, 제품 평가 점수, 인건비 예산, 사람이 모자람.

결정마다 하나씩 answers 에 낸다.

결정:
${found.map((d, i) => `${String(i + 1)}. ${d.topic} → ${d.value} (근거 문장: ${d.quote})`).join("\n")}

글 (문장마다 번호가 있다):
${sentences.map((s, i) => `[${String(i + 1)}] ${s}`).join("\n")}`;

/**
 * 엔진의 답을 결정에 붙인다. 번호가 목록에 없으면 이유가 없는 것이다. 사적인지 답하지 않은 결정은 저장하지 않는다(닫힌 기본).
 * 근거 문장과 이유는 더해 300자 이하이고, 연락처나 고유식별번호가 든 이유는 비운다.
 */
export function withReasons(text: string, found: readonly NoteDecision[], sentences: readonly string[]): NoteDecision[] {
  const raw = (JSON.parse(text) as { answers?: unknown }).answers;
  if (!Array.isArray(raw)) throw new Error("answers 가 목록이 아니다");
  const answers = raw as Record<string, unknown>[];
  return found.flatMap((d, i) => {
    const mine = answers.filter((a) => a.decision === i + 1);
    if (mine.length === 0 || mine.some((a) => a.private !== PRIVATE_IN[0] && a.private !== PRIVATE_IN[1])) return [];
    const at = mine[0]!.why;
    const why = typeof at === "number" ? sentences[at - 1] : undefined;
    if (why === undefined || mine.some((a) => a.private !== PRIVATE_IN[0])) return [d];
    if (isContactShaped(why) || hasUniqueId(why) || (flat(why) !== flat(d.quote) && why.length + d.quote.length > QUOTE_MAX)) return [d];
    // 이유가 근거의 두 문장 가운데 하나면 근거 문장이 곧 이유다.
    return [{ ...d, why: d.from !== undefined && d.quote.split(REPLY_JOIN).includes(why) ? d.quote : why }];
  });
}

/** 이유를 뺀 기록. */
export const withoutWhy = ({ why: _why, whyPrint: _whyPrint, ...d }: NoteDecision): NoteDecision => d;

/** 문장을 따온 앞선 메일이 더는 없는 기록을 뺀다 (ISSUE-2097). 뺀 것이 있으면 다음에 그 노트를 다시 읽는다. */
export function withoutGoneMails(row: NoteDecisionRow, live: ReadonlySet<string>): NoteDecisionRow | null {
  const items = row.items.filter((d) => (d.from ?? []).every((n) => live.has(n)));
  return items.length === row.items.length ? null : { ...row, hash: "", items };
}

/** 이유로만 막는 지문 — 같은 문장이 다른 기록의 근거 문장이면 그것은 그대로 둔다. */
export const whyOnlyPrint = (print: string): string => `why:${print}`;

/** 완전히 지운 문장을 뺀다 — 근거 문장이 그것이면 기록을, 이유가 그것이면 이유만. */
export function withoutPurged(items: readonly NoteDecision[], prints: ReadonlySet<string>): NoteDecision[] {
  return items
    .filter((d) => ![d.print, d.offerPrint].some((p) => p !== undefined && prints.has(p)))
    .map((d) => (d.whyPrint !== undefined && (prints.has(d.whyPrint) || prints.has(whyOnlyPrint(d.whyPrint))) ? withoutWhy(d) : d));
}

/** 같은 기록인가 — 다시 읽을 때 주제나 근거 문장 하나는 달라질 수 있다. 값이 다르면 다른 기록이다. */
export const sameDecision = (a: NoteDecision, b: NoteDecision): boolean =>
  flat(a.value) === flat(b.value) && (flat(a.topic) === flat(b.topic) || flat(a.quote) === flat(b.quote));

const isRemovedDecision = (row: NoteDecisionRow, d: NoteDecision): boolean => (row.removed ?? []).some((r) => sameDecision(r, d));

/** 지운 것을 뺀 나머지 — AI 와 반출이 보는 것. */
export const shownDecisions = (row: NoteDecisionRow): NoteDecision[] => row.items.filter((d) => !isRemovedDecision(row, d));

/** 노트에서 그 문장이 없어졌고 다시 읽은 결과에도 없는 지움 표시 — 더 막을 것이 없고, 없앤 문장을 쥐고 있지도 않는다. */
export function spentRemovals(removed: readonly NoteDecision[], items: readonly NoteDecision[], body: string): NoteDecision[] {
  const page = flat(body);
  const there = (quote: string): boolean => quote.split(REPLY_JOIN).flatMap((q) => q.split(MASK)).every((part) => page.includes(flat(part)));
  return removed.filter((r) => !there(r.quote) && !items.some((d) => sameDecision(r, d)));
}

// ---- 남의 글과 이름 (변호사 답 2026-12-08) — 댓글은 읽지 않고, 값이 아닌 사람 이름은 가린다.

/** 가져온 글에서 엔진에 보일 부분 — 댓글 절을 뺀다. 소스는 댓글 쓴 사람이 회사 밖 사람인지 알려 주지 않는다. */
export function withoutComments(body: string): string {
  const lines = body.split("\n");
  // 첫 자리에서 자른다 — 댓글 안에 같은 제목이 있어도 앞의 댓글이 남지 않는다.
  const at = lines.findIndex((l) => l.trim() === "## 코멘트");
  return at < 0 ? body : lines.slice(0, at).join("\n");
}

const MASK = "○○";
const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 근거 문장과 주제에서 아는 사람 이름(소스의 작성자 · 담당자 · 댓글 쓴 사람)과 `@이름` 을 가린다. 값은 그대로 둔다 —
 * 「담당은 누구」로 정한 기록은 이름이 답이다. 본문에만 나오는 이름은 알 길이 없어 남을 수 있다.
 */
export function maskPeople(people: Iterable<string>): (d: NoteDecision) => NoteDecision {
  const names = [...new Set([...people].map((p) => p.trim()).filter((p) => p.length >= 2))].sort((a, b) => b.length - a.length);
  // 영문 · 숫자는 낱말로, 한글은 앞이 한글이 아닐 때만 — 뒤에는 조사가 붙는다.
  // 앞 글자는 뒤돌아보기 없이 묶음으로 잡아 그대로 되돌려 놓는다(옛 iOS 는 뒤돌아보기를 모른다 — 이 파일은 플러그인 번들에 든다).
  const known = names.map((n) => `${escaped(n)}${/[a-z0-9]$/i.test(n) ? "(?![a-z0-9])" : ""}`);
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])(?:${[...known, "@[\\p{L}\\p{N}_][\\p{L}\\p{N}_.-]*"].join("|")})`, "gu");
  const hide = (text: string): string => text.replace(pattern, `$1${MASK}`);
  return (d) => {
    const at = d.quote.indexOf(d.value);
    const quote = at < 0 ? hide(d.quote) : hide(d.quote.slice(0, at)) + d.value + hide(d.quote.slice(at + d.value.length));
    return { ...d, topic: hide(d.topic), quote, ...(d.why === undefined ? {} : { why: d.why === d.quote ? quote : hide(d.why) }) };
  };
}

/**
 * 근거 문장의 지문 — 완전히 지운 문장을 글 없이 기억한다. 워크스페이스의 비밀 키로 만들어, 문장을 아는 사람도 대 볼 수 없고
 * 관리자가 끄면 키와 함께 뜻을 잃는다(변호사 답 2026-12-08).
 */
export async function quotePrint(secret: string, quote: string): Promise<string> {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, text.encode(flat(quote)));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const COMMENT_HEAD = /^### .* — 20\d{2}-\d{2}-\d{2}T/; // 이슈 · 카드의 댓글 머리 (sources.ts)

/**
 * 정한 날 — 근거 문장을 품은 제목(댓글 머리 포함)의 날짜 → 글머리의 날짜 칸 → 파일 이름의 날짜.
 * 본문에 흩어진 날짜는 보지 않는다(마감일 · 다음 회의일 수 있다). 고친 날도 보지 않는다 — 옛 노트의 오타를 고치면 옛 결정이 최신이 된다.
 */
export function decidedOn(note: string, body: string, quote: string): string | null {
  const lines = body.split("\n");
  const want = flat(quote);
  let at = lines.findIndex((l) => flat(l).includes(want));
  if (at < 0) at = lines.findIndex((l) => flat(l) !== "" && want.startsWith(flat(l))); // 여러 줄에 걸친 문장
  let level = 7;
  for (let i = at; i >= 0; i--) {
    const line = lines[i]!;
    const depth = /^(#{1,6})\s/.exec(line)?.[1]?.length;
    if (depth === undefined) continue;
    if (depth >= level && !COMMENT_HEAD.test(line)) continue;
    level = Math.min(level, depth);
    const day = dateIn(line);
    if (day !== null) return day;
  }
  return noteDecidedOn(note, body);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 앞선 메일이 있으면 그 글까지 — 앞선 메일이 지워지거나 뒤늦게 들어오면 답장을 다시 읽는다. */
export const noteDecisionHash = (body: string, thread: readonly ThreadMail[] = []): Promise<string> =>
  sha256(`${NOTE_DECISION_VERSION}\n${body}${thread.length === 0 ? "" : `\n\n${threadText(thread)}`}`);

/** 앞선 메일의 제안을 이 답장이 받아들인 것. 엔진이 한 번에 읽는 양의 절반까지만 앞선 메일로 채운다. */
async function repliesOf(engine: Engine, note: string, body: string, thread: readonly ThreadMail[]): Promise<NoteDecision[]> {
  const fitted = fitThread(thread, DEFAULT_CONTEXT_BUDGET / 2);
  let own: string;
  try {
    own = splitBody(body, DEFAULT_CONTEXT_BUDGET / 2)[0] ?? "";
  } catch {
    return [];
  }
  const { lines, before, reply } = conversation(note, own, fitted);
  if (!lines.some((l) => l.note === null) || !lines.some((l) => l.note !== null)) return [];
  const text = await engine.complete({ model: ENGINE_MODEL, think: false, temperature: 0, prompt: replyDecisionPrompt(before, reply), schema: REPLY_DECISION_SCHEMA });
  const found = parseReplyDecisions(text, lines, noteDecidedOn(note, body));
  if (found.length === 0) return [];
  const sentences = lines.map((l) => l.text);
  const reasons = await engine.complete({ model: ENGINE_MODEL, think: false, temperature: 0, prompt: noteWhyPrompt(found, sentences), schema: NOTE_WHY_SCHEMA });
  return withReasons(reasons, found, sentences).map((d) => {
    const source = d.why === undefined || d.why === d.quote ? null : (lines.find((l) => l.text === d.why)?.note ?? null);
    return source === null ? d : { ...d, from: [...new Set([...(d.from ?? []), source])] };
  });
}

export async function decisionsOf(engine: Engine, note: string, body: string, thread: readonly ThreadMail[] = []): Promise<NoteDecision[]> {
  let chunks: string[];
  try {
    chunks = splitBody(body, DEFAULT_CONTEXT_BUDGET);
  } catch {
    return []; // 나눌 수 없는 노트 — 추출도 들이지 못한다. 본문이 바뀌면 다시 본다.
  }
  const out = new Map<string, NoteDecision>();
  for (const chunk of chunks) {
    const text = await engine.complete({ model: ENGINE_MODEL, think: false, temperature: 0, prompt: noteDecisionPrompt(chunk), schema: NOTE_DECISION_SCHEMA });
    const found = parseNoteDecisions(text, note, body);
    if (found.length === 0) continue; // 정한 것이 없는 글에는 이유를 묻지 않는다
    const sentences = sentencesAround(chunk, found);
    const reasons = await engine.complete({ model: ENGINE_MODEL, think: false, temperature: 0, prompt: noteWhyPrompt(found, sentences), schema: NOTE_WHY_SCHEMA });
    for (const d of withReasons(reasons, found, sentences)) out.set(JSON.stringify([flat(d.topic), flat(d.value)]), d);
  }
  if (thread.length === 0) return [...out.values()];
  // 답장이 스스로 값을 되풀이해 적었으면 그 문장이 근거다 — 같은 값을 두 번 남기지 않는다.
  const own = new Set([...out.values()].map((d) => flat(d.value)));
  return [...out.values(), ...(await repliesOf(engine, note, body, thread)).filter((d) => !own.has(flat(d.value)))];
}

/**
 * 본문이 바뀐 노트만 다시 읽어 한 장씩 저장한다. 실패한 노트는 적지 않아 다음에 다시 본다.
 * 엔진이 이어서 실패하면 멈춘다 — 꺼진 엔진에 노트 수만큼 묻지 않는다.
 */
export async function refreshNoteDecisions(
  engine: Engine,
  notes: readonly { note: string; body: string; thread?: readonly ThreadMail[] }[],
  known: ReadonlyMap<string, string>,
  save: (row: NoteDecisionRow, body: string) => Promise<void>,
  concurrency: number,
): Promise<{ read: number; found: number; failed: number }> {
  const counts = { read: 0, found: 0, failed: 0 };
  let streak = 0;
  await mapNotePool(notes, concurrency, async ({ note, body, thread = [] }) => {
    if (streak >= ENGINE_FAILURE_FUSE) return;
    const hash = await noteDecisionHash(body, thread);
    if (known.get(note) === hash) return;
    let items: NoteDecision[];
    try {
      items = await decisionsOf(engine, note, body, thread);
    } catch {
      streak += 1;
      counts.failed += 1;
      return;
    }
    streak = 0;
    await save({ note, hash, items }, thread.length === 0 ? body : `${threadText(thread)}\n\n${body}`);
    counts.read += 1;
    counts.found += items.length;
  });
  return counts;
}

export interface FoundDecision extends NoteDecision {
  note: string;
}

export interface DecisionSearch {
  /** 날짜순 — 최근에 정한 것부터(ISSUE-1655 — 첫 줄이 지금 값이다). */
  dated: FoundDecision[];
  /** 정한 날을 모르는 것 — 순서를 말할 수 없다. */
  undated: FoundDecision[];
  /** 위에 없는 것의 주제 — 같은 것을 다른 말로 불렀을 때 다시 찾는 재료. */
  otherTopics: string[];
  total: number;
}

/** 화면과 AI 에 낼 꼴 — 지문은 싣지 않는다. */
const bare = ({ print: _print, whyPrint: _whyPrint, offerPrint: _offerPrint, from: _from, ...d }: NoteDecision): NoteDecision => d;
const foundIn = (rows: readonly NoteDecisionRow[]): FoundDecision[] => rows.flatMap((r) => shownDecisions(r).map((d) => ({ ...bare(d), note: r.note })));
const latest = (a: FoundDecision, b: FoundDecision): number => (b.on ?? "").localeCompare(a.on ?? "") || a.note.localeCompare(b.note);

export const DECISIONS_ABOUT_MAX = 5;

/**
 * 개념에 대해 정한 것 (ISSUE-2077) — 이름이나 별칭이 주제 · 값 · 근거 문장에 그대로 나오는 기록, 최근에 정한 것부터.
 * 읽을 때 찾고 저장하지 않는다. 한 글자 이름은 아무 글에나 걸려 보지 않는다.
 */
export function decisionsAbout(rows: readonly NoteDecisionRow[], names: readonly string[]): FoundDecision[] {
  const wanted = [...new Set(names.map((n) => flat(n).normalize("NFC").toLowerCase()))].filter((n) => n.length >= 2);
  // 영문 · 숫자 이름은 낱말로 본다 — 「API」가 「rapid」에 걸리지 않는다. 한글은 뒤에 조사가 붙는다.
  const patterns = wanted.map((n) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped(n)}${/[a-z0-9]$/.test(n) ? "(?![a-z0-9])" : ""}`, "u"));
  const says = (d: NoteDecision): boolean => {
    const text = flat(`${d.topic} \n ${d.value} \n ${d.quote}`).normalize("NFC").toLowerCase();
    return patterns.some((p) => p.test(text));
  };
  return foundIn(rows).filter(says).sort(latest).slice(0, DECISIONS_ABOUT_MAX);
}

export const DECISION_HITS_MAX = 40;
export const DECISION_TOPICS_MAX = 200;

/** 찾는 말의 조각 — 조사와 띄어쓰기가 달라도 닿게 한글은 두 글자씩, 나머지는 낱말로 자른다. */
function pieces(query: string): string[] {
  const words = query.normalize("NFC").toLowerCase().match(/[가-힣]+|[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.flatMap((w) => (/^[가-힣]{3,}$/.test(w) ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w])))];
}

export function searchDecisions(rows: readonly NoteDecisionRow[], query: string): DecisionSearch {
  const all = foundIn(rows);
  const wanted = pieces(query);
  const hits = all
    .map((d) => {
      const has = (text: string): number => wanted.filter((p) => text.normalize("NFC").toLowerCase().includes(p)).length;
      // 주제에 닿은 것이 근거 문장에만 닿은 것보다 앞선다.
      return { d, score: wanted.length === 0 ? 1 : 2 * has(d.topic) + has(`${d.value} ${d.quote} ${d.why ?? ""}`) };
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || latest(a.d, b.d))
    .slice(0, DECISION_HITS_MAX)
    .map((h) => h.d);
  const shown = new Set(hits);
  const named = new Set(hits.map((d) => d.topic));
  const others = all.filter((d) => !shown.has(d) && !named.has(d.topic)).sort(latest);
  return {
    dated: hits.filter((d) => d.on !== null).sort((a, b) => b.on!.localeCompare(a.on!) || a.note.localeCompare(b.note)),
    undated: hits.filter((d) => d.on === null),
    otherTopics: [...new Set(others.map((d) => d.topic))].slice(0, DECISION_TOPICS_MAX),
    total: all.length,
  };
}

export interface ListedDecision extends FoundDecision {
  removed: boolean;
}

/** 찾는 낱말이 모두 든 기록인가 — 목록과 「완전히 지우기」가 같은 판정을 쓴다. */
export function decisionMatcher(query: string): (d: NoteDecision, note: string) => boolean {
  const words = query.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
  return (d, note) => {
    const text = `${d.topic} ${d.value} ${d.quote} ${d.why ?? ""} ${note} ${d.on ?? ""}`.normalize("NFC").toLowerCase();
    return words.every((w) => text.includes(w));
  };
}

/** 콘솔의 목록 — 최근에 정한 것부터, 날짜를 모르는 것은 끝에. 찾는 낱말은 모두 들어 있어야 한다. */
export function listDecisions(
  rows: readonly NoteDecisionRow[],
  query: string,
  removedOnly: boolean,
  limit: number,
): { items: ListedDecision[]; matched: number; total: number; removedTotal: number } {
  const shown = foundIn(rows).map((d) => ({ ...d, removed: false }));
  const removed = rows.flatMap((r) => (r.removed ?? []).map((d) => ({ ...bare(d), note: r.note, removed: true })));
  const matches = decisionMatcher(query);
  const hits = (removedOnly ? removed : shown)
    .filter((d) => matches(d, d.note))
    .sort((a, b) => (b.on ?? "").localeCompare(a.on ?? "") || a.note.localeCompare(b.note) || a.topic.localeCompare(b.topic));
  return { items: hits.slice(0, limit), matched: hits.length, total: shown.length, removedTotal: removed.length };
}
