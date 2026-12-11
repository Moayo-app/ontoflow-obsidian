// 노트에서 정한 것 (ISSUE-1443) — 노트가 「무엇을 무엇으로 정했다」고 적은 것을 근거 문장과 함께 뽑는다.
// 사람이 그래프에 내린 판단의 기록(`canonical_decisions` — 판단 기록)과 다른 것이다.
//
// 추출과 따로 부른다: 추출 지시문 · 품질 기록 · 크레딧은 그대로다. 지시문과 꼴은 봉인 시험을 넘은 것 그대로다
// (fixtures/decision-gate — 정밀도 99.2% · 재현율 97.5%). 고치면 그 시험을 다시 넘어야 하고 NOTE_DECISION_VERSION 을 올린다.
import { DEFAULT_CONTEXT_BUDGET, ENGINE_MODEL, isContactShaped, mapNotePool, splitBody, type Engine } from "./hub.js";
import { ENGINE_FAILURE_FUSE } from "./normalize.js";

export const NOTE_DECISION_VERSION = "d1";

export interface NoteDecision {
  topic: string;
  value: string;
  /** 본문에 그대로 있는 문장. */
  quote: string;
  /** 정한 날 `YYYY-MM-DD`. 글에 날짜가 없으면 null 이다. */
  on: string | null;
  /** 이름을 가리기 전 문장의 지문(`quotePrint`) — 멤버마다 가린 이름이 달라도 같은 문장이다. 화면과 AI 에는 내지 않는다. */
  print?: string;
}

/** 노트 한 장의 결과. 정한 것이 없어도 행이 선다 — 같은 본문을 다시 묻지 않는다. */
export interface NoteDecisionRow {
  note: string;
  hash: string;
  /** 노트에서 읽은 것 그대로 — 보일 것은 `shownDecisions` 가 고른다. */
  items: NoteDecision[];
  /** 사용자가 콘솔에서 지운 것. 노트를 다시 읽어도 되살아나지 않는다. */
  removed?: NoteDecision[];
  /** 완전히 지운 근거 문장의 지문(`quotePrint`) — 문장은 남기지 않고, 같은 문장을 다시 읽어도 저장하지 않는다. */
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
    if ([topic, value, quote].some(isContactShaped)) continue;
    out.set(JSON.stringify([flat(topic), flat(value)]), { topic, value, quote, on: decidedOn(note, body, quote) });
  }
  return [...out.values()];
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
  const there = (quote: string): boolean => quote.split(MASK).every((part) => page.includes(flat(part)));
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
    return { ...d, topic: hide(d.topic), quote };
  };
}

/**
 * 근거 문장의 지문 — 완전히 지운 문장을 글 없이 기억한다. 워크스페이스의 비밀 키로 만들어, 문장을 아는 사람도 대 볼 수 없고
 * 관리자가 끄면 키와 함께 뜻을 잃는다(변호사 답 2026-12-08).
 */
export async function quotePrint(secret: string, quote: string): Promise<string> {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, text.encode(flat(quote)) as BufferSource);
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const DATE = /(?:^|\D)(20\d{2})(?:\s*[-./]\s*|년\s*)(\d{1,2})(?:\s*[-./]\s*|월\s*)(\d{1,2})(?!\d)/;

function dateIn(text: string): string | null {
  const m = DATE.exec(text);
  if (m === null) return null;
  const day = `${m[1]!}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day) ? day : null;
}

const DATE_LABEL = /^\s*(?:[-*]\s+)?\**(?:날짜|일시|회의\s?일시|회의일|작성일|date|created|created[-_ ]at)\**\s*[:：]/i;
const COMMENT_HEAD = /^### .* — 20\d{2}-\d{2}-\d{2}T/; // 이슈 · 카드의 댓글 머리 (sources.ts)
const HEAD_LINES = 15;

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
  for (const line of lines.slice(0, HEAD_LINES)) {
    const day = DATE_LABEL.test(line) ? dateIn(line) : null;
    if (day !== null) return day;
  }
  return dateIn(note.split("/").at(-1) ?? "");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const noteDecisionHash = (body: string): Promise<string> => sha256(`${NOTE_DECISION_VERSION}\n${body}`);

async function decisionsOf(engine: Engine, note: string, body: string): Promise<NoteDecision[]> {
  let chunks: string[];
  try {
    chunks = splitBody(body, DEFAULT_CONTEXT_BUDGET);
  } catch {
    return []; // 나눌 수 없는 노트 — 추출도 들이지 못한다. 본문이 바뀌면 다시 본다.
  }
  const out = new Map<string, NoteDecision>();
  for (const chunk of chunks) {
    const text = await engine.complete({ model: ENGINE_MODEL, think: false, temperature: 0, prompt: noteDecisionPrompt(chunk), schema: NOTE_DECISION_SCHEMA });
    for (const d of parseNoteDecisions(text, note, body)) out.set(JSON.stringify([flat(d.topic), flat(d.value)]), d);
  }
  return [...out.values()];
}

/**
 * 본문이 바뀐 노트만 다시 읽어 한 장씩 저장한다. 실패한 노트는 적지 않아 다음에 다시 본다.
 * 엔진이 이어서 실패하면 멈춘다 — 꺼진 엔진에 노트 수만큼 묻지 않는다.
 */
export async function refreshNoteDecisions(
  engine: Engine,
  notes: readonly { note: string; body: string }[],
  known: ReadonlyMap<string, string>,
  save: (row: NoteDecisionRow, body: string) => Promise<void>,
  concurrency: number,
): Promise<{ read: number; found: number; failed: number }> {
  const counts = { read: 0, found: 0, failed: 0 };
  let streak = 0;
  await mapNotePool(notes, concurrency, async ({ note, body }) => {
    if (streak >= ENGINE_FAILURE_FUSE) return;
    const hash = await noteDecisionHash(body);
    if (known.get(note) === hash) return;
    let items: NoteDecision[];
    try {
      items = await decisionsOf(engine, note, body);
    } catch {
      streak += 1;
      counts.failed += 1;
      return;
    }
    streak = 0;
    await save({ note, hash, items }, body);
    counts.read += 1;
    counts.found += items.length;
  });
  return counts;
}

export interface FoundDecision extends NoteDecision {
  note: string;
}

export interface DecisionSearch {
  /** 날짜순(오래된 것부터). */
  dated: FoundDecision[];
  /** 정한 날을 모르는 것 — 순서를 말할 수 없다. */
  undated: FoundDecision[];
  /** 위에 없는 것의 주제 — 같은 것을 다른 말로 불렀을 때 다시 찾는 재료. */
  otherTopics: string[];
  total: number;
}

export const DECISION_HITS_MAX = 40;
export const DECISION_TOPICS_MAX = 200;

/** 찾는 말의 조각 — 조사와 띄어쓰기가 달라도 닿게 한글은 두 글자씩, 나머지는 낱말로 자른다. */
function pieces(query: string): string[] {
  const words = query.normalize("NFC").toLowerCase().match(/[가-힣]+|[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.flatMap((w) => (/^[가-힣]{3,}$/.test(w) ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w])))];
}

export function searchDecisions(rows: readonly NoteDecisionRow[], query: string): DecisionSearch {
  const all = rows.flatMap((r) => shownDecisions(r).map(({ print: _print, ...d }) => ({ ...d, note: r.note })));
  const wanted = pieces(query);
  const latest = (a: FoundDecision, b: FoundDecision): number => (b.on ?? "").localeCompare(a.on ?? "") || a.note.localeCompare(b.note);
  const hits = all
    .map((d) => {
      const has = (text: string): number => wanted.filter((p) => text.normalize("NFC").toLowerCase().includes(p)).length;
      // 주제에 닿은 것이 근거 문장에만 닿은 것보다 앞선다.
      return { d, score: wanted.length === 0 ? 1 : 2 * has(d.topic) + has(`${d.value} ${d.quote}`) };
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || latest(a.d, b.d))
    .slice(0, DECISION_HITS_MAX)
    .map((h) => h.d);
  const shown = new Set(hits);
  const named = new Set(hits.map((d) => d.topic));
  const others = all.filter((d) => !shown.has(d) && !named.has(d.topic)).sort(latest);
  return {
    dated: hits.filter((d) => d.on !== null).sort((a, b) => a.on!.localeCompare(b.on!) || a.note.localeCompare(b.note)),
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
    const text = `${d.topic} ${d.value} ${d.quote} ${note} ${d.on ?? ""}`.normalize("NFC").toLowerCase();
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
  const shown = rows.flatMap((r) => shownDecisions(r).map(({ print: _print, ...d }) => ({ ...d, note: r.note, removed: false })));
  const removed = rows.flatMap((r) => (r.removed ?? []).map(({ print: _print, ...d }) => ({ ...d, note: r.note, removed: true })));
  const matches = decisionMatcher(query);
  const hits = (removedOnly ? removed : shown)
    .filter((d) => matches(d, d.note))
    .sort((a, b) => (b.on ?? "").localeCompare(a.on ?? "") || a.note.localeCompare(b.note) || a.topic.localeCompare(b.topic));
  return { items: hits.slice(0, limit), matched: hits.length, total: shown.length, removedTotal: removed.length };
}
