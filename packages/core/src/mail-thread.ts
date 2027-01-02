// 답장을 읽을 때 함께 보는 앞선 메일 (ISSUE-2097) — 저장은 메일 한 통씩 그대로이고, 읽는 동안에만 잇는다.
//
//  · 잇는 것은 답장이 가리키는 메일 하나뿐이다(수집 상태의 `replies`). 제목이 같다고 묶지 않는다.
//  · 노트로 남은 메일만 잇는다 — 민감해서 뺐거나 지운 메일에서 끊기고, 그 앞으로도 가지 않는다.
//  · 숨은 참조로 받은 사본과 첨부 문서는 어느 쪽으로도 잇지 않는다(`mailNoteKey` 가 null 이다).
import { isClearedStat, type CollectState } from "./collect.js";
import { mailNoteKey } from "./tracker-paths.js"; // company-mail.ts 를 물면 워크스페이스 코드가 플러그인까지 딸려 간다

export interface ThreadMail {
  note: string;
  title: string;
  body: string;
}

export const THREAD_MAX_MAILS = 10;

/** 노트마다의 앞선 메일, 오래된 것부터. `closed` 는 대화를 끊을 노트다 — 외부 AI 에 보내지 않는 글의 이름이 답장의 관계로 나가지 않게. */
export function mailThreads(state: Pick<CollectState, "files" | "replies"> | undefined, closed: ReadonlySet<string> = new Set()): (note: string) => ThreadMail[] {
  const replies = state?.replies ?? {};
  const byKey = new Map(Object.keys(state?.files ?? {}).flatMap((note) => ((key) => (key === null ? [] : [[key, note] as const]))(mailNoteKey(note))));
  return (note) => {
    const out: ThreadMail[] = [];
    const seen = new Set([note]);
    for (let at = mailNoteKey(note); at !== null && out.length < THREAD_MAX_MAILS; ) {
      at = replies[at] ?? null;
      const before = at === null ? undefined : byKey.get(at);
      const file = before === undefined ? undefined : state!.files[before];
      if (before === undefined || file === undefined || isClearedStat(file) || closed.has(before) || seen.has(before)) break;
      seen.add(before);
      out.unshift({ note: before, title: mailTitle(before), body: file.body });
    }
    return out;
  };
}

/** 회사 메일의 본문 노트인가 — 첨부 문서와 숨은 참조로 받은 메일은 아니다. */
export const isMailNote = (note: string): boolean => note.startsWith("msmail:/") && mailNoteKey(note) !== null;

export const mailTitle = (note: string): string => (note.split("/").at(-1) ?? "").replace(/\.md$/, "");

/** 글자 수 한도 안의 앞선 메일 — 가까운 것부터 담고, 다 들지 않는 메일은 앞부분의 줄만 남긴다. */
export function fitThread(mails: readonly ThreadMail[], budget: number): ThreadMail[] {
  const out: ThreadMail[] = [];
  let left = budget;
  for (const m of [...mails].reverse()) {
    left -= m.title.length + 20; // 머리 줄
    if (left <= 0) break;
    if (m.body.length <= left) {
      out.unshift(m);
      left -= m.body.length;
      continue;
    }
    const cut = m.body.slice(0, left);
    const body = cut.slice(0, Math.max(0, cut.lastIndexOf("\n")));
    if (body.trim() !== "") out.unshift({ ...m, body });
    break;
  }
  return out;
}

/** 엔진에 보일 글 — 앞선 메일이 없으면 빈 글이다. */
export const threadText = (mails: readonly ThreadMail[]): string => mails.map((m, i) => `[앞선 메일 ${String(i + 1)}] ${m.title}\n${m.body}`).join("\n\n");

/** 앞선 메일이 달라졌는가 — 지워졌거나 뒤늦게 들어왔으면 답장을 다시 읽는다. 글이 바뀐 적 없는 메일이라 노트의 이름만 본다. */
export function changedThreads(before: CollectState | undefined, now: CollectState | undefined): string[] {
  if (before === undefined || now === undefined) return [];
  const [was, is] = [mailThreads(before), mailThreads(now)];
  const names = (mails: ThreadMail[]): string => mails.map((m) => m.note).join("\n");
  return Object.keys(now.files).filter((note) => mailNoteKey(note) !== null && before.files[note] !== undefined && names(was(note)) !== names(is(note)));
}
