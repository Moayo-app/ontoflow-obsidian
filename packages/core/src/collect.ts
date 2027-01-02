// 수집 (F1) — 플러그인 쪽 파이프라인 입구. vault 변경을 감지해 unified diff 를 만들어
// 허브 증분 호출(API1)의 입력 큐를 채운다. 허브 호출·패치 적용은 ISSUE-8 몫이다.
//
// 이 자리의 몫 셋:
// - 자기 메아리 금지(AC19): 파이프라인이 쓴 투영 블록(`written-by: ontoflow`)은 수집 입력에서
//   벗겨 낸다. 비교·디프는 전부 벗겨 낸 본문(수집 입력) 기준이다 — 투영만 바뀐 저장은 디프 0.
// - 위키링크 폴백(설계 결정 ⓓ, AC20): 본문 `[[위키링크]]` 는 엔진을 거치지 않고
//   `related-to`+`fallback`(origin: wikilink) 엣지 후보가 되고, 타이핑 제안이 검토 큐(S2)에 선다.
// - 따라잡기(AC6): 수집 상태(그래프 홈의 collect.json — 기본 `.ontoflow/`, #31 지정 가능)에
//   파일별 스탯 + 수집 입력 본문을 들고,
//   재시작 시 스탯이 어긋난 파일만 다시 읽는다 — 전 파일 재해시 0. 본문을 들고 있는 값으로
//   수정 디프가 선다(디프에는 옛 본문이 필요하다).
import type { ProblemCode } from "./problem-code.js";
import { createPatch } from "diff";
import { FALLBACK_VERB_ID } from "./registry.js";
import { eraseUniqueIds } from "./unique-ids.js";
import { ONTOFLOW_DIR, resolveHome, type EdgeRetract, type EdgeWrite, type FileIo, type NoteDeparture } from "./store.js";

export const COLLECT_STATE_FILE = "collect.json";
export const COLLECT_SCHEMA_VERSION = 1;

export class CollectError extends Error {
  constructor(
    readonly problems: string[],
    /** 화면이 제 언어로 말할 재료 (ISSUE-1793) — 사용자가 고칠 수 있는 오류에만 있다. */
    readonly codes: readonly ProblemCode[] = [],
  ) {
    super(`수집 실패:\n- ${problems.join("\n- ")}`);
    this.name = "CollectError";
  }
}

export interface VaultFileStat {
  path: string; // vault 상대 경로
  mtime: number;
  size: number;
}

// vault 열람의 최소 표면 — 플러그인은 옵시디언 Vault API 로, 테스트는 메모리로 구현한다.
export interface VaultReader {
  list(): Promise<VaultFileStat[]>;
  read(path: string): Promise<string>;
}

export interface CollectState {
  schema: typeof COLLECT_SCHEMA_VERSION;
  // body = 수집 입력(투영 블록 제거본). 스탯은 따라잡기의 싼 선별 기준(AC6).
  files: Record<string, { mtime: number; size: number; body: string }>;
  /** API 소스의 증분 커서 자리 (#57 Evernote syncState · #61 Drive pageToken). vault 수집은 쓰지 않는다. */
  cursor?: number | string;
  /** 커서 지름길로 닫힌 당김의 연속 횟수 (ISSUE-1142) — 수정 시각 커서 소스의 전체 대조 바닥을 센다. */
  cursorSkips?: number;
  /** 커서를 준 대상의 표지 (ISSUE-1372) — 허브가 만든 값을 그대로 돌려준다. 이것이 없는 커서는 쓰지 않는다. */
  cursorTarget?: string;
  /**
   * 이 사본을 준 **본인 연결**의 표지 (ISSUE-2006) — 허브 가져오기가 적는다. 원격 MCP 의 원문 찾기는 지금 연결의 표지와 같은
   * 소스만 읽는다. 없으면 관리자 연결로 받았거나 어느 연결의 것인지 모르는 사본이다.
   */
  copiesOf?: string;
  /** 원본에서 마지막으로 확인된 날(`YYYY-MM-DD` · ISSUE-2090) — 답이 온 가져오기만 적는다. 같은 이슈로 이어진 지식이 오래된 사본을 거른다. */
  checkedOn?: string;
  /**
   * 마지막 가져오기 뒤에 새로 받은 원문 (ISSUE-2008) — `files` 와 다른 것만 든다. ⛔ `files` 에 섞지 않는다: 그것은 「추출까지 끝난
   * 본문」이라, 거기 적으면 다음 가져오기가 바뀐 것이 없다고 읽어 그래프에 영영 반영되지 않는다. 원문 찾기만 이것을 먼저 읽고,
   * 소스를 다시 대조한 가져오기가 지운다.
   */
  fresh?: FreshCopies;
  /**
   * 접근권을 잃어 걷힌 연결 (ISSUE-1228) — 원본이 「토큰은 살아 있는데 가져올 대상이 안 보인다」로 답해
   * 그 유래를 걷은 뒤다. 다음 당김의 known 에 실려, 같은 답을 「첫 수집 · 경로 오타」(오류)가 아니라
   * 「여전히 못 들어간다」(빈 전량 · 조용히 넘김)로 가르게 한다. 대상이 다시 보이는 당김이 지운다.
   */
  accessLost?: true;
  /**
   * 들인 표의 스탯 (ISSUE-1272) — 파일 id → 수정 시각. 표를 노드 + 속성으로 앉히는 호출자(허브 가져오기)만 쓴다.
   * 없으면 「아직 표를 받아 본 적 없는 장부」다 — 첫 당김이 커서 지름길 없이 전체를 걷는다.
   */
  tables?: Record<string, number>;
  /**
   * 안쪽 블록까지 읽은 Notion 페이지 — 페이지 id → 그때의 수정 시각. 없거나 시각이 다르면 첫 단계만 읽은 본문이라 한 번 다시 읽는다.
   * 파일 스탯에 섞지 않는다: 이 칸을 모르는 옛 허브로 되돌려도 수집이 그대로 돈다.
   */
  nestedRead?: Record<string, number>;
  /** 수정되지 않았는데 우리가 다시 읽은 Notion 페이지 — 페이지 id → 수정 시각 (ISSUE-2002). 그 판의 추출은 크레딧이 0 이다. */
  nestedReread?: Record<string, number>;
  /** 회사 메일의 답장 → 그 답장이 가리키는 메일 (ISSUE-2097 · 둘 다 메일의 열쇠). 둘 다 노트로 있을 때만 적는다. */
  replies?: Record<string, string>;
}

/** 새로 받은 글 하나 — 본문이 없으면 `files` 의 것과 같다(고친 시각만 다르다). `gone` 은 원본에서 사라졌거나 더는 볼 수 없는 글이다. */
export type FreshCopy = { mtime: number; size: number; body?: string } | { gone: true };

export interface FreshCopies extends Pick<CollectState, "cursor" | "cursorSkips" | "cursorTarget"> {
  files: Record<string, FreshCopy>;
}

export interface TypingProposal {
  kind: "typing";
  s: string;
  o: string;
  note: string;
  /** 링크가 선 줄의 발췌 (ISSUE-853) — 타이핑 카드의 재료. 사용자 자리에만 산다. */
  excerpt?: string;
}

// 수집 산출 한 건 — 그대로 증분 호출 입력 큐의 원소다(AC1).
export interface CollectedChange {
  note: string;
  kind: "created" | "modified" | "deleted" | "renamed";
  renamedFrom?: string;
  /** 수집 입력 본문의 unified diff. deleted(철회는 디프가 아니라 retractNote 몫)면 null. */
  diff: string | null;
  wikilinkAdds: EdgeWrite[];
  wikilinkRetracts: EdgeRetract[];
  typingProposals: TypingProposal[];
  /**
   * 소스 메타 링크 (ISSUE-856) — 수집기가 스스로 합성한 메타 줄(`작성:`·`담당:`·코멘트 머리글)
   * 에서 선 링크의 대상 → 원문. `now` 는 새 본문, `before` 는 옛 본문의 것이다. 사실만 싣는다 —
   * 등록부로 해석(직발행·관측)하는 것은 `resolveSourceMeta` 의 몫이다. 메타 줄을 합성하는 API
   * 소스에만 선다(사용자가 쓴 노트·파일 소스는 부재 — 일반 위키링크 자동 타이핑은 범위 밖).
   */
  sourceMeta?: { now: Record<string, string>; before: Record<string, string> };
}

export function emptyCollectState(): CollectState {
  return { schema: COLLECT_SCHEMA_VERSION, files: {} };
}

export async function loadCollectState(io: FileIo, vaultDir: string): Promise<CollectState> {
  const home = await resolveHome(io, vaultDir);
  const path = `${home.dir}/${COLLECT_STATE_FILE}`;
  const text = await io.readText(path);
  if (text === null) return emptyCollectState();
  // 손상 자가 복구 (#441) — 깨진 상태 파일이 throw 로 남으면 **매 주기 같은 Notice** 가 서고
  // 수집이 영구 정지한다(복구 커맨드도 없었다). 원본은 지우지 않고 `.corrupt` 로 밀어 둔 뒤
  // (조용한 삭제 0 — vault 안에 실물이 남는다) 빈 상태로 새로 시작한다: 비용은 전량 재대조
  // 1회이고, 같은 달 재추출 과금은 무소비 장부(#193 유지권)가 막는다.
  const recover = async (): Promise<CollectState> => {
    await io.rename(path, `${path}.corrupt`);
    return emptyCollectState();
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return recover();
  }
  const state = parsed as CollectState;
  if (state?.schema !== COLLECT_SCHEMA_VERSION || typeof state.files !== "object" || state.files === null) {
    return recover();
  }
  return state;
}

export async function saveCollectState(io: FileIo, vaultDir: string, state: CollectState): Promise<void> {
  const { dir } = await resolveHome(io, vaultDir);
  await io.mkdir(dir);
  const path = `${dir}/${COLLECT_STATE_FILE}`;
  const tmp = `${path}.tmp`;
  await io.writeText(tmp, JSON.stringify(state));
  await io.rename(tmp, path);
}

// 수집 대상 판별 (AC5) — 그래프 홈은 정본·상태의 자리지 입력이 아니고, 노트는 마크다운뿐이다.
// excluded = 수집에서 빼는 루트들의 vault 상대 경로 — 지정 홈(resolveHome().rel — 이슈 #31 AC5)
// 하나였다가 #55 에서 목록으로 일반화됐다(합성 자리(#59)가 다음 자리다). `.ontoflow/` 는 홈이
// 어디든 포인터의 자리라 언제나 제외다.
export function isCollectable(path: string, excluded?: string | readonly string[] | null): boolean {
  if (!path.endsWith(".md")) return false;
  if (path.startsWith(`${ONTOFLOW_DIR}/`) || path.includes(`/${ONTOFLOW_DIR}/`)) return false;
  const roots = typeof excluded === "string" ? [excluded] : (excluded ?? []);
  return !roots.some((r) => r !== "" && path.startsWith(`${r}/`));
}

export function noteName(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/, "");
}

// 투영 블록 제거 (AC19) — frontmatter 최상위 `ontoflow:` 블록 중 `written-by: ontoflow` 마커가
// 있는 것만 벗긴다. 사용자가 직접 쓴 `ontoflow:` 키(마커 없음)는 사용자 입력이므로 남긴다.
export function stripProjection(content: string): string {
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content);
  if (!m) return content;
  const lines = (m[1] ?? "").split("\n");
  const start = lines.findIndex((l) => /^ontoflow:/.test(l));
  if (start === -1) return content;
  let end = start + 1;
  while (end < lines.length && /^[ \t]/.test(lines[end] ?? "")) end++;
  if (!lines.slice(start, end).join("\n").includes("written-by: ontoflow")) return content;
  const rest = [...lines.slice(0, start), ...lines.slice(end)];
  const body = content.slice(m[0].length);
  if (rest.every((l) => l.trim() === "")) return body;
  return `---\n${rest.join("\n")}\n---\n${body}`;
}

// 기계 저작 문서 판별 (AC3 일반화 — #55 · #53 「메아리 차단 규칙의 소스별 꼴」) — frontmatter
// 최상위(비들여쓰기) `written-by: ontoflow` 는 문서 전체가 파이프라인 산출(그래프→정본 노트 합성,
// #59)이라는 마커다: 블록이 아니라 문서가 기계 소유물이므로 수집 산출 0 이어야 자기 메아리가 없다.
// 투영 블록의 마커(`ontoflow:` 블록 안, 들여쓰기)와 자리가 달라 충돌하지 않는다 — 그쪽은
// stripProjection 이 블록만 벗기고 사용자 본문은 수집한다. 파일 자리 합성(vault·클라우드 동기화
// 폴더)과 API 목적지 합성(OneNote·Evernote — 집행은 #56·#57 몫)이 전부 이 꼴을 쓴다.
export function isMachineAuthored(content: string): boolean {
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content);
  if (!m) return false;
  return (m[1] ?? "").split("\n").some((l) => /^written-by:\s*ontoflow\s*$/.test(l));
}

// 본문 위키링크 수집 (설계 결정 ⓓ) — 코드 펜스 안은 서술이 아니고, 임베드(`![[…]]`)는
// 참조가 아니라 포함이라 후보에서 뺀다. `|별칭`·`#머리글` 은 대상명만 남긴다.
// 인라인 코드(`` `…[[x]]…` ``)도 펜스와 같다 — 링크 문법을 **설명하는** 자리이지 링크가 아니다(옵시디언도
// 링크로 치지 않는다). 전에는 펜스만 걸러 이슈 본문의 `` `작성: [[author]]` `` 가 「author」 노드와 다듬기
// 카드가 됐다(ISSUE-1130).
export function extractWikilinks(body: string): string[] {
  return [...scanWikilinks(body, true).keys()];
}

/**
 * 인라인 코드를 걷은 줄 — 백틱 묶음은 같은 길이의 백틱 묶음으로 닫힌다(CommonMark). 닫히지 않은 묶음은 글자다.
 * 묶음은 통째로 센다: 긴 묶음의 일부가 짧은 묶음을 열거나 닫지 않는다.
 * ⚠️ 정규식 뒤돌아보기(lookbehind)를 쓰지 않는다 — 이 파일은 옵시디언 미러로 가고 포털 심사가 그것을
 * iOS 16.4 이전 미지원 Error 로 세운다(ISSUE-1197 · 조립 스크립트 5b 가드).
 */
export function stripInlineCode(line: string): string {
  const runs = [...line.matchAll(/`+/g)].map((m) => ({ at: m.index, len: m[0].length }));
  let out = "";
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!;
    const j = runs.findIndex((r, k) => k > i && r.len === open.len);
    if (j < 0) continue;
    const close = runs[j]!;
    out += `${line.slice(pos, open.at)} `;
    pos = close.at + close.len;
    i = j;
  }
  return out + line.slice(pos);
}

/**
 * 대상명 → 처음 선 줄. `skipInlineCode` 가 false 면 옛 꼴(펜스만 거른다)이다 — 그 차이가 옛 수집이 잘못
 * 세운 링크다(`inlineCodeOnlyLinks`).
 */
function scanWikilinks(body: string, skipInlineCode: boolean): Map<string, string> {
  const out = new Map<string, string>();
  let inFence = false;
  for (const line of body.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const scanned = skipInlineCode ? stripInlineCode(line) : line;
    for (const match of scanned.matchAll(/(!?)\[\[([^\]]+)\]\]/g)) {
      if (match[1] === "!") continue;
      const target = (match[2] ?? "").split("|")[0]?.split("#")[0]?.trim();
      if (target && !out.has(target)) out.set(target, line);
    }
  }
  return out;
}

/**
 * 인라인 코드 안에만 선 링크 대상 (ISSUE-1130) — 옛 수집이 링크로 잘못 세운 것이다. 같은 대상이 코드 밖에도
 * 있으면 진짜 링크라 들지 않는다. 당김 끝 다듬기가 이 대상의 폴백 엣지를 걷는다.
 */
export function inlineCodeOnlyLinks(body: string): string[] {
  const now = scanWikilinks(body, true);
  return [...scanWikilinks(body, false).keys()].filter((t) => !now.has(t));
}

/**
 * 옛 수집이 세운 인라인 코드 링크의 철회 목록 (ISSUE-1130) — 수집 상태 본문은 지금도 그 줄을 들고 있어서
 * 대조(linkDelta)로는 걷히지 않는다(본문이 안 바뀌면 diff 가 없다). 폴백 위키링크 엣지만 걷는다 — 철회는
 * `by:auto` 에만 닿으므로 사람이 정한 관계는 지나간다(applyPatch).
 */
export function inlineCodeLinkRetracts(states: Readonly<Record<string, CollectState>>): EdgeRetract[] {
  const out: EdgeRetract[] = [];
  for (const state of Object.values(states)) {
    for (const [path, f] of Object.entries(state.files)) {
      const name = noteName(path);
      for (const o of inlineCodeOnlyLinks(f.body)) {
        if (o !== name) out.push({ s: name, v: FALLBACK_VERB_ID, o, note: path });
      }
    }
  }
  return out;
}

// 발췌 상한 — 한 줄이 이보다 길면 접는다: 카드 재료지 본문 사본이 아니다.
export const TYPING_EXCERPT_CAP = 160;

// 링크 주변 문장 발췌 (ISSUE-853) — 그 링크가 처음 선 줄을 담는다. 펜스·임베드 규칙은
// extractWikilinks 와 같다(펜스 안은 서술이 아니고, 임베드는 참조가 아니다).
export function wikilinkExcerpts(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [target, line] of scanWikilinks(body, true)) {
    const text = line.trim();
    out.set(target, text.length > TYPING_EXCERPT_CAP ? `${text.slice(0, TYPING_EXCERPT_CAP)}…` : text);
  }
  return out;
}

function wikilinkEdge(s: string, o: string, note: string, excerpt?: string): EdgeWrite {
  return {
    s,
    v: FALLBACK_VERB_ID,
    o,
    confidence: 1, // 사용자가 명시로 적은 링크다 — 불확실한 건 관계의 종류뿐이고, 그건 fallback 이 든다
    fallback: true,
    by: "auto",
    src: { note, origin: "wikilink" },
    // 근거 발췌 (ISSUE-876) — 타이핑 카드와 같은 값(링크가 선 줄)이 엣지에도 산다: MCP 가
    // 「이 관계가 정말 그렇게 적혀 있나」를 원문 없이 확인하는 재료다.
    ...(excerpt !== undefined ? { excerpt } : {}),
  };
}

function linkDelta(
  name: string,
  note: string,
  oldLinks: string[],
  newLinks: string[],
  excerpts?: ReadonlyMap<string, string>,
): Pick<CollectedChange, "wikilinkAdds" | "wikilinkRetracts" | "typingProposals"> {
  const oldSet = new Set(oldLinks);
  const newSet = new Set(newLinks);
  const adds = [...newSet].filter((o) => !oldSet.has(o) && o !== name).map((o) => wikilinkEdge(name, o, note, excerpts?.get(o)));
  const retracts: EdgeRetract[] = [...oldSet]
    .filter((o) => !newSet.has(o))
    .map((o) => ({ s: name, v: FALLBACK_VERB_ID, o, note }));
  return {
    wikilinkAdds: adds,
    wikilinkRetracts: retracts,
    typingProposals: adds.map((e) => typingProposal(e.s, e.o, note, excerpts)),
  };
}

function typingProposal(s: string, o: string, note: string, excerpts?: ReadonlyMap<string, string>): TypingProposal {
  const excerpt = excerpts?.get(o);
  return { kind: "typing", s, o, note, ...(excerpt !== undefined ? { excerpt } : {}) };
}

/**
 * 보류 표지 (ISSUE-1139) — 일시 보류 노트의 수집 상태 항목은 지우지 않고 스탯만 이 값으로 바꾼다.
 * 본문이 남아야 그 본문을 읽는 기능(system 동사 재적용 · 분해 진단 · 인라인 코드 철회)이 보류 노트를
 * 놓치지 않고, 원본에서 사라진 보류 노트도 삭제 대조에 잡힌다. 실제 스탯(mtime·size ≥ 0)과 절대
 * 같지 않으니 다음 대조가 반드시 다시 읽고, `collectWrite` 는 표지 항목을 **없던 것**으로 보아
 * 지금처럼 `created`(전량 디프)로 재추출한다 — 재시도 의미론은 항목을 지우던 때와 같다.
 */
export const HELD_STAT = -1;

/** 보류 표지를 단다 — 항목이 없으면 무연산(보류 노트가 장부 밖 — 수신함 캡처 등). */
export function markHeld(state: CollectState, path: string): void {
  const f = state.files[path];
  if (f === undefined) return;
  state.files[path] = { mtime: HELD_STAT, size: HELD_STAT, body: f.body };
}

export const isHeldStat = (f: { mtime: number; size: number }): boolean => f.mtime === HELD_STAT && f.size === HELD_STAT;

/**
 * 비운 표지 (ISSUE-1370) — 연결을 해제해 본문을 지우고 링크 대상만 남긴 항목이다(source-copies.ts). 보류 표지처럼
 * 실제 스탯과 같을 수 없어 다음 대조가 반드시 다시 읽는다. 링크 대조는 남은 대상으로 하고, 디프는 전량이다.
 */
export const CLEARED_STAT = -2;

export const isClearedStat = (f: { mtime: number; size: number }): boolean => f.mtime === CLEARED_STAT && f.size === CLEARED_STAT;

/**
 * 대기 표지 (ISSUE-1512) — 모았지만 이번 주행이 아직 처리하지 못한 노트다. 보류와 다르다: 실패가 아니라 순서가
 * 오지 않은 것이라 보류 수 · 문제 줄에 들지 않는다. 항목은 **모으기 전의 것**으로 되돌리고(본문 = 옛 본문) 스탯만
 * 이 값으로 바꾼다 — 실제 스탯과 같을 수 없으니 다음 대조가 반드시 다시 읽고, 옛 본문과의 차이로 같은 변경을 다시 낸다.
 */
export const PENDING_STAT = -3;

export const isPendingStat = (f: { mtime: number; size: number }): boolean => f.mtime === PENDING_STAT && f.size === PENDING_STAT;

/**
 * 대기로 되돌린다 — `before` 는 모으기 전의 항목이다. 없던 노트(새로 본 것)는 항목을 지운다: 다음 대조가 다시 「새 노트」로 본다.
 * 이미 표지가 선 항목(보류 · 비움 · 대기)은 그대로 되돌린다 — 그 표지의 뜻이 남아야 한다.
 */
export function markPending(state: CollectState, path: string, before: CollectState["files"][string] | undefined): void {
  if (before === undefined) {
    delete state.files[path];
    return;
  }
  state.files[path] = before.mtime < 0 ? { ...before } : { mtime: PENDING_STAT, size: PENDING_STAT, body: before.body };
}

/**
 * 생성·수정 수집. 수집 입력이 그대로면(투영만 바뀐 저장 포함) null — 디프 0 · 허브 호출 0
 * (AC2·AC3). 스탯은 null 이어도 갱신해 둔다 — 따라잡기의 선별이 다시 읽지 않게.
 */
export function collectWrite(
  state: CollectState,
  path: string,
  content: string,
  stat: { mtime: number; size: number },
  excluded?: string | readonly string[] | null,
): CollectedChange | null {
  if (!isCollectable(path, excluded)) return null;
  // 기계 저작 문서(합성 산출)는 수집 대상 밖이다 (AC3). 추적 중이었다면(사용자 노트가 마커를
  // 얻은 드문 경우 — 마커째 복제 등) 추적과 엣지를 끊는다: 산출은 삭제 한 건뿐, 본문은 0.
  if (isMachineAuthored(content)) return collectDelete(state, path);
  const body = eraseUniqueIds(stripProjection(content)); // 고유식별정보는 저장하기 전에 지운다 (ISSUE-2080)
  // 보류 표지(ISSUE-1139)가 선 항목은 없던 것으로 본다 — 본문이 같아도 created 로 다시 추출한다.
  const kept = state.files[path];
  const prev = kept !== undefined && isHeldStat(kept) ? undefined : kept;
  state.files[path] = { mtime: stat.mtime, size: stat.size, body };
  const cleared = prev !== undefined && isClearedStat(prev);
  if (prev && !cleared && prev.body === body) return null;
  const name = noteName(path);
  return {
    note: path,
    kind: prev ? "modified" : "created",
    diff: createPatch(path, cleared ? "" : eraseUniqueIds(prev?.body ?? ""), body),
    ...linkDelta(name, path, prev ? extractWikilinks(prev.body) : [], extractWikilinks(body), wikilinkExcerpts(body)),
  };
}

/** 노트 본문의 위키링크 전부를 관계로 — 디프 없이 전문에서 세우는 길(첫 색인 · 빠진 링크 보충)의 재료다. */
export function wikilinkAddsOf(path: string, body: string): EdgeWrite[] {
  return linkDelta(noteName(path), path, [], extractWikilinks(body), wikilinkExcerpts(body)).wikilinkAdds;
}

/** 노트 전문을 새로 본 것으로 — 보류 큐에 전문째 다시 세울 때 쓴다. 보류 큐는 추출 몫만 들므로 링크는 싣지 않는다. */
export function wholeNoteChange(path: string, body: string): CollectedChange {
  return { note: path, kind: "created", diff: createPatch(path, "", eraseUniqueIds(body)), wikilinkAdds: [], wikilinkRetracts: [], typingProposals: [] };
}

/** 삭제 수집 — 엣지 철회는 디프가 아니라 정본의 retractNote(AC12 규칙) 몫이라 디프 없이 알린다. */
export function collectDelete(state: CollectState, path: string): CollectedChange | null {
  if (!state.files[path]) return null;
  delete state.files[path];
  return { note: path, kind: "deleted", diff: null, wikilinkAdds: [], wikilinkRetracts: [], typingProposals: [] };
}

/**
 * 이름변경 수집. 노드 이름·출처 경로가 함께 바뀌므로 옛 이름의 위키링크 엣지는 전부 철회하고
 * 새 이름으로 다시 올린다. 타이핑 제안은 정말 새 링크에만 — 이름만 바뀐 링크로 S2 를 채우지 않는다.
 */
export function collectRename(
  state: CollectState,
  from: string,
  to: string,
  content: string,
  stat: { mtime: number; size: number },
  excluded?: string | readonly string[] | null,
): CollectedChange | null {
  const prev = state.files[from];
  if (prev) delete state.files[from];
  if (!isCollectable(to, excluded) || isMachineAuthored(content)) {
    // 수집 대상 밖으로 나갔다(경로 제외 또는 기계 저작 마커 — AC3) — 추적만 끊는다.
    // 대상이던 적도 없으면 알릴 것도 없다.
    return prev
      ? { note: from, kind: "deleted", diff: null, wikilinkAdds: [], wikilinkRetracts: [], typingProposals: [] }
      : null;
  }
  if (!prev) return collectWrite(state, to, content, stat, excluded);
  const body = eraseUniqueIds(stripProjection(content));
  state.files[to] = { mtime: stat.mtime, size: stat.size, body };
  const oldLinks = extractWikilinks(prev.body);
  const newLinks = extractWikilinks(body);
  const newName = noteName(to);
  const genuinelyNew = new Set(newLinks.filter((o) => !oldLinks.includes(o)));
  const excerpts = wikilinkExcerpts(body);
  const adds = newLinks.filter((o) => o !== newName).map((o) => wikilinkEdge(newName, o, to, excerpts.get(o)));
  return {
    note: to,
    kind: "renamed",
    renamedFrom: from,
    diff: prev.body === body ? null : createPatch(to, eraseUniqueIds(prev.body), body),
    wikilinkAdds: adds,
    wikilinkRetracts: oldLinks.map((o) => ({ s: noteName(from), v: FALLBACK_VERB_ID, o, note: from })),
    typingProposals: adds
      .filter((e) => genuinelyNew.has(e.o))
      .map((e) => typingProposal(e.s, e.o, to, excerpts)),
  };
}

/**
 * 노트가 떠난 경로 — 공유 표시를 거둘 자리다. 이름 변경은 새 경로로 옮기지 않고 거둔다: 옮긴 자리까지
 * 공유하려는 뜻인지 알 수 없어 안전한 쪽이 기본이다. 도착 경로에 묵은 표시가 있어도 이어받지 않는다.
 */
export function vacatedPaths(changes: readonly CollectedChange[]): string[] {
  return changes.flatMap((c) =>
    c.kind === "deleted" ? [c.note] : c.renamedFrom !== undefined ? [c.renamedFrom, c.note] : [],
  );
}

/** 관계를 옮기거나 걷을 몫 — 정본의 `departNotes` 입력이다. */
export function departuresOf(changes: readonly CollectedChange[]): NoteDeparture[] {
  return changes.flatMap((c): NoteDeparture[] =>
    c.kind === "deleted" ? [{ from: c.note, to: null }] : c.renamedFrom !== undefined ? [{ from: c.renamedFrom, to: c.note }] : [],
  );
}

/**
 * 한 묶음의 변경을 노트가 마지막에 선 경로로 맞춘다 (ISSUE-1409) — 새 노트를 만들자마자 이름을 바꾸면 앞 변경이
 * 옛 경로를 들고 있어, 추출 결과가 노트가 떠난 자리에 쓰인다. 뒤에서 지운 노트의 앞 변경은 뺀다. 이름 변경은
 * 링크 전부를 새 이름으로 다시 올리므로 앞 변경의 링크는 걷고, 타이핑 제안만 새 이름으로 잇는다.
 * 이름 변경·삭제 자체는 순서대로 남는다(정본이 그 순서로 옮긴다) — 손댄 경로는 줄지 않는다.
 */
export function settleChanges(changes: readonly CollectedChange[]): CollectedChange[] {
  const ends = new Map<string, string | null>(); // 이 시점에 그 경로에 있던 노트가 묶음 끝에 서는 자리 — null 은 지워졌다
  const out: CollectedChange[][] = [];
  for (const change of [...changes].reverse()) {
    const left = ends.has(change.note);
    const end = ends.get(change.note) ?? null;
    if (change.kind === "deleted") ends.set(change.note, null);
    else if (change.renamedFrom !== undefined) ends.set(change.renamedFrom, left ? end : change.note);
    if (!left || change.kind === "deleted") {
      out.push([change]);
      continue;
    }
    const bare = { ...change, diff: null, wikilinkAdds: [], wikilinkRetracts: [], typingProposals: [] };
    out.push([
      ...(change.renamedFrom !== undefined ? [bare] : []), // 옮길 짝만 남긴다
      ...(end === null
        ? []
        : [
            {
              ...bare,
              note: end,
              kind: change.kind === "renamed" ? ("modified" as const) : change.kind,
              renamedFrom: undefined,
              diff: change.diff,
              typingProposals: change.typingProposals.map((t) => ({ ...t, s: noteName(end), note: end })),
            },
          ]),
    ]);
  }
  return out.reverse().flat();
}

/**
 * 따라잡기 (AC6) — 플러그인 꺼진 동안의 변경을 스냅샷 대조로 줍는다. 스탯(mtime·size)이
 * 그대로인 파일은 읽지 않는다 — 대조 비용은 변경 파일 수에 비례한다. 꺼진 동안의 이름변경은
 * 구분할 단서가 없어 삭제+생성으로 잡힌다.
 */
export async function reconcile(
  reader: VaultReader,
  state: CollectState,
  excluded?: string | readonly string[] | null,
): Promise<CollectedChange[]> {
  const listed = (await reader.list()).filter((f) => isCollectable(f.path, excluded));
  const seen = new Set<string>();
  const changes: CollectedChange[] = [];
  for (const f of listed) {
    seen.add(f.path);
    const prev = state.files[f.path];
    if (prev && prev.mtime === f.mtime && prev.size === f.size) continue;
    const change = collectWrite(state, f.path, await reader.read(f.path), f, excluded);
    if (change) changes.push(change);
  }
  for (const path of Object.keys(state.files)) {
    if (seen.has(path)) continue;
    const change = collectDelete(state, path);
    if (change) changes.push(change);
  }
  return changes;
}

// ---- 오프라인 보류 큐 (이슈 #12 AC5) — 허브가 안 닿을 때 수집 산출이 기다리는 자리.
// 로컬 기능(정본 조회·투영·내보내기)은 허브 의존이 없어 그대로 돌고, 추출만 여기 쌓인다.
// 자리는 그래프 홈 (기본 `.ontoflow/` — 설계 결정 ⓐ, #31 지정 가능) — 홈 이동에 보류분도 함께 간다.

export const HOLD_FILE = "pending-extractions.json";

export interface HoldQueue {
  schema: typeof COLLECT_SCHEMA_VERSION;
  items: CollectedChange[];
}

export function emptyHoldQueue(): HoldQueue {
  return { schema: COLLECT_SCHEMA_VERSION, items: [] };
}

export async function loadHoldQueue(io: FileIo, vaultDir: string): Promise<HoldQueue> {
  const home = await resolveHome(io, vaultDir);
  const text = await io.readText(`${home.dir}/${HOLD_FILE}`);
  if (text === null) return emptyHoldQueue();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new CollectError([`${HOLD_FILE} 이 JSON 이 아니다: ${(e as Error).message}`], [{ code: "stateFileBroken", values: { file: HOLD_FILE } }]);
  }
  const queue = parsed as HoldQueue;
  if (queue?.schema !== COLLECT_SCHEMA_VERSION || !Array.isArray(queue.items)) {
    throw new CollectError([`${HOLD_FILE} 스키마가 맞지 않는다 (기대 ${COLLECT_SCHEMA_VERSION})`], [{ code: "stateFileBroken", values: { file: HOLD_FILE } }]);
  }
  return queue;
}

export async function saveHoldQueue(io: FileIo, vaultDir: string, queue: HoldQueue): Promise<void> {
  const { dir } = await resolveHome(io, vaultDir);
  await io.mkdir(dir);
  const path = `${dir}/${HOLD_FILE}`;
  const tmp = `${path}.tmp`;
  await io.writeText(tmp, JSON.stringify(queue));
  await io.rename(tmp, path);
}

// 순서 보존 적재 — 디프는 저장본끼리의 사슬(v1→v2, v2→v3)이라 앞 것을 지우면 그 구간의
// 관계가 영영 추출되지 않는다. 합치기(coalesce)는 본문 없이 불가능하므로 전부 순서대로 든다.
export function enqueueHold(queue: HoldQueue, change: CollectedChange): HoldQueue {
  return { ...queue, items: [...queue.items, change] };
}

// ---- 반영 전 되감기 장부 (ISSUE-939) — PG 정본 모드에서 「아직 PG 에 서지 않은 수집」 ----
// 수집 상태는 전송 전에 저장된다(#439 ① — 처리 전 기록이 계약이다). PG 정본 모드에서 반영
// (flush)이 rev 가드 409(허브가 먼저 썼다 — 자동 당김·콘솔 평결)로 꺾이면 재적재가 작업본을
// PG 로 덮어 그 사이의 추출분이 사라지는데, 수집 상태는 「이미 본 것」이라 다시 줍지 않았다 —
// 노트를 다시 고치기 전까지 영구 유실이었다. 장부는 반영이 서기 전에 손댄 경로의 「손대기 전」
// 항목을 든다: 반영이 서면 걷고(settleRewind), 409·재시작이면 이 값으로 수집 상태를 되감아
// 따라잡기(reconcile)가 같은 디프를 다시 줍는다 — 같은 달 같은 노트 재추출은 무소비다(#193
// 유지권). 자리는 그래프 홈의 rewind.json 이고 collect.json 보다 **먼저** 쓴다: 사이에 죽으면
// 장부의 「손대기 전」이 곧 저장된 상태라 되감기는 무연산일 뿐이다.

export const REWIND_FILE = "rewind.json";

type CollectEntry = CollectState["files"][string];

export interface RewindJournal {
  schema: typeof COLLECT_SCHEMA_VERSION;
  /** 경로 → 반영 이후 처음 손대기 전 항목. null = 그때는 없던 경로(이 창에서 생겼다). */
  entries: Record<string, CollectEntry | null>;
  /**
   * 이 창에서 노트가 떠난 경로(삭제 · 이름 변경 — ISSUE-1409). 되감기는 순변경만 다시 줍기 때문에, 지운 뒤 같은 경로에
   * 새로 만든 노트는 「수정」으로 보인다 — 그대로면 재적재본에 남은 공유 표시가 새 노트에 붙는다.
   */
  vacated?: string[];
}

const emptyRewindJournal = (): RewindJournal => ({ schema: COLLECT_SCHEMA_VERSION, entries: {} });
// Object.hasOwn(ES2022 런타임)을 피한다 — 이 모듈은 옵시디언 모바일 번들에도 실린다.
const hasEntry = (journal: RewindJournal, path: string): boolean =>
  Object.prototype.hasOwnProperty.call(journal.entries, path);

export async function loadRewindJournal(io: FileIo, vaultDir: string): Promise<RewindJournal> {
  const home = await resolveHome(io, vaultDir);
  const text = await io.readText(`${home.dir}/${REWIND_FILE}`);
  if (text === null) return emptyRewindJournal();
  try {
    const parsed = JSON.parse(text) as RewindJournal;
    if (parsed?.schema === COLLECT_SCHEMA_VERSION && typeof parsed.entries === "object" && parsed.entries !== null) {
      return parsed;
    }
  } catch {
    // 아래로 — 깨진 장부가 수집을 멈추게 두지 않는다(collect.json 자가 복구 #441 과 같은 결)
  }
  return emptyRewindJournal(); // 비용은 되감기 1회 상실뿐이고, 다음 저장이 새로 쓴다
}

async function saveRewindJournal(io: FileIo, vaultDir: string, journal: RewindJournal): Promise<void> {
  const { dir } = await resolveHome(io, vaultDir);
  const path = `${dir}/${REWIND_FILE}`;
  // 빈 장부는 파일째 걷는다 — 반영이 서 있는 평시엔 자리가 0 이다.
  if (Object.keys(journal.entries).length === 0 && (journal.vacated ?? []).length === 0) {
    await io.remove(path);
    return;
  }
  await io.mkdir(dir);
  const tmp = `${path}.tmp`;
  await io.writeText(tmp, JSON.stringify(journal));
  await io.rename(tmp, path);
}

/**
 * 장부 적기 — `prior`(손대기 전 files 의 얕은 사본)와 `state` 가 갈린 경로마다 손대기 전 항목을
 * 적는다. 수집기(collectWrite·collectRename·collectDelete·reconcile)는 손댄 항목을 늘 새 객체로
 * 갈아 끼우므로 동일성 비교가 곧 「손댐」이다(스탯만 바뀐 저장 포함 — 투영 블록 편집의 승격도
 * 작업본에 섰으니 되감기 대상이다). 경로별 첫 손댐만 남는다 — 창의 시작점. saveCollectState 보다
 * 먼저 부른다.
 */
export async function journalRewind(
  io: FileIo,
  vaultDir: string,
  prior: Readonly<Record<string, CollectEntry>>,
  state: CollectState,
  changes: readonly CollectedChange[] = [],
): Promise<void> {
  const touched = new Set(
    [...Object.keys(prior), ...Object.keys(state.files)].filter((p) => prior[p] !== state.files[p]),
  );
  const vacated = vacatedPaths(changes);
  if (touched.size === 0 && vacated.length === 0) return;
  const journal = await loadRewindJournal(io, vaultDir);
  let added = false;
  for (const path of touched) {
    if (hasEntry(journal, path)) continue;
    journal.entries[path] = prior[path] ?? null;
    added = true;
  }
  if (vacated.length > 0) {
    journal.vacated = [...new Set([...(journal.vacated ?? []), ...vacated])];
    added = true;
  }
  if (added) await saveRewindJournal(io, vaultDir, journal);
}

/**
 * 되감기 — 장부의 경로를 손대기 전으로 돌리고 장부를 비운다. 다음 따라잡기가 그 경로들을 스탯
 * 어긋남으로 다시 읽어 창의 순변경을 같은 디프로 낸다(삭제는 다시 삭제로). 수집 상태를 먼저
 * 저장하고 장부를 뒤에 걷는다 — 사이에 죽으면 다음 되감기가 같은 값을 다시 쓸 뿐이다.
 */
export async function rewindCollectState(io: FileIo, vaultDir: string): Promise<{ rewound: string[] }> {
  const journal = await loadRewindJournal(io, vaultDir);
  const rewound = Object.keys(journal.entries);
  if (rewound.length === 0) return { rewound };
  const state = await loadCollectState(io, vaultDir);
  for (const path of rewound) {
    const prev = journal.entries[path] ?? null;
    if (prev === null) delete state.files[path];
    else state.files[path] = prev;
  }
  await saveCollectState(io, vaultDir, state);
  // 떠난 경로는 남긴다 — 다시 반영이 설 때까지 공유 표시를 거둘 근거다(settleRewind 가 걷는다).
  await saveRewindJournal(io, vaultDir, { ...emptyRewindJournal(), vacated: journal.vacated ?? [] });
  return { rewound };
}

/** 반영이 섰다 — 그 경로들의 장부를 걷는다. 장부가 없으면 읽기 한 번으로 끝난다. */
export async function settleRewind(io: FileIo, vaultDir: string, paths: Iterable<string>): Promise<void> {
  const journal = await loadRewindJournal(io, vaultDir);
  const vacated = new Set(journal.vacated ?? []);
  if (Object.keys(journal.entries).length === 0 && vacated.size === 0) return;
  let removed = false;
  for (const path of paths) {
    if (vacated.delete(path)) removed = true;
    if (!hasEntry(journal, path)) continue;
    delete journal.entries[path];
    removed = true;
  }
  if (removed) await saveRewindJournal(io, vaultDir, { ...journal, vacated: [...vacated] });
}
