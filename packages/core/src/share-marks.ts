// 콘솔에서 정한 공유 (ISSUE-1769) — 멤버 스키마의 공유 표시는 작성자가 둘이다: 콘솔과 플러그인의 워크스페이스 투영.
//
// 플러그인은 자기 노트의 공유 표시를 **자기 작업본의 것으로 통째로 갈아 끼운다**(plugin sync.ts mergeProjectionDump).
// 그대로 두면 콘솔에서 공유한 것은 다음 동기화에 풀리고, 콘솔에서 취소한 것은 되살아난다. 그래서 콘솔이 정한 것을
// `canonical_meta` 의 `share:<노트>` 줄에 적고, 허브가 플러그인의 저장을 받을 때 `withShareMarks` 로 다시 얹는다.
// meta 는 덤프에 실려 이관 · 반출 · 재적재를 저절로 따라간다. 개인 데이터베이스에는 이 줄이 서지 않는다.
import type { CanonicalDump } from "./pg-store.js";

export const SHARE_MARK_PREFIX = "share:";

export interface ShareMark {
  on: boolean;
  /** 콘솔에서 공유한 시각. 거둔 기록이면 빈 문자열이다. */
  at: string;
  /** 경로에서 제목이 나오지 않는 노트(`capture:/<해시>.md`)의 제목 — 공유할 때 본인에게 보여 준 그대로다. */
  title?: string;
  /**
   * 콘솔이 거둔 표시의 시각들. 플러그인이 같은 시각의 표시를 다시 보내면 거두기 전의 것이고, 다른 시각이면 그 뒤에 새로
   * 공유한 것이다. 두 기기의 시계는 견주지 않는다 — 같은지만 본다.
   */
  was: string[];
}

export const isCaptureNote = (note: string): boolean => note.startsWith("capture:/");

type MetaRows = readonly { key: string; value: string }[];

export function shareMarksOf(meta: MetaRows): Map<string, ShareMark> {
  const out = new Map<string, ShareMark>();
  for (const { key, value } of meta) {
    if (!key.startsWith(SHARE_MARK_PREFIX)) continue;
    let doc: Partial<ShareMark>;
    try {
      doc = JSON.parse(value) as Partial<ShareMark>;
    } catch {
      doc = {}; // 손으로 고친 줄 — 읽지 못하면 거둔 것으로 본다(공유는 넓어지지 않는다)
    }
    out.set(key.slice(SHARE_MARK_PREFIX.length), {
      on: doc.on === true,
      at: String(doc.at ?? ""),
      ...(typeof doc.title === "string" ? { title: doc.title } : {}),
      was: Array.isArray(doc.was) ? doc.was.map(String) : [],
    });
  }
  return out;
}

/** 공유한 노트의 제목 — 합집합 · 공유 검색 · 미리보기가 같은 것을 읽는다. */
export function shareTitlesOf(meta: MetaRows): Map<string, string> {
  return new Map([...shareMarksOf(meta)].flatMap(([note, m]) => (m.on && m.title !== undefined ? [[note, m.title] as const] : [])));
}

type Shares = NonNullable<CanonicalDump["shares"]>;

function dumpWith(dump: CanonicalDump, shares: Shares, marks: ReadonlyMap<string, ShareMark>): CanonicalDump {
  const by = <T>(key: (x: T) => string) => (a: T, b: T): number => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  return {
    ...dump,
    shares: [...shares].sort(by((s) => `${s.kind}\u0000${s.ref}`)),
    meta: [
      ...dump.meta.filter((m) => !m.key.startsWith(SHARE_MARK_PREFIX)),
      ...[...marks].map(([note, m]) => ({ key: SHARE_MARK_PREFIX + note, value: JSON.stringify(m) })),
    ].sort(by((m) => m.key)),
  };
}

/** 콘솔의 공유 · 취소 한 번 — 이미 그 상태인 노트는 그대로 둔다. 공유해도 되는 노트인지는 호출자가 먼저 가른다. */
export function setSharesInDump(
  dump: CanonicalDump,
  notes: readonly string[],
  on: boolean,
  now: string,
  titles: ReadonlyMap<string, string> = new Map(),
): CanonicalDump {
  const shares = new Map((dump.shares ?? []).map((s) => [`${s.kind}\u0000${s.ref}`, s]));
  const marks = shareMarksOf(dump.meta);
  for (const note of new Set(notes)) {
    const key = `note\u0000${note}`;
    const row = shares.get(key);
    const was = marks.get(note)?.was ?? [];
    if (on) {
      if (row !== undefined) continue;
      shares.set(key, { kind: "note", ref: note, shared_at: now });
      const title = titles.get(note);
      marks.set(note, { on: true, at: now, ...(title === undefined ? {} : { title }), was });
      continue;
    }
    if (row === undefined) continue;
    shares.delete(key);
    // 캡처는 플러그인 작업본에 없어 되살릴 쪽이 없다 — 제목까지 지운다.
    if (isCaptureNote(note)) marks.delete(note);
    else marks.set(note, { on: false, at: "", was: [...new Set([...was, row.shared_at])] });
  }
  return dumpWith(dump, [...shares.values()], marks);
}

/** 플러그인이 보낸 덤프에 콘솔에서 정한 것을 다시 얹는다 — `stored` 는 지금 멤버 스키마에 적힌 기록이다. */
export function withShareMarks(dump: CanonicalDump, stored: ReadonlyMap<string, ShareMark>): CanonicalDump {
  if (stored.size === 0 && !dump.meta.some((m) => m.key.startsWith(SHARE_MARK_PREFIX))) return dump;
  const landed = new Set<string>();
  for (const e of dump.edges) if (e.src_note !== null && e.src_lost === 0) landed.add(e.src_note);
  for (const n of dump.nodes) if (n.path !== null) landed.add(n.path);
  const shares = new Map((dump.shares ?? []).map((s) => [`${s.kind}\u0000${s.ref}`, s]));
  const marks = new Map<string, ShareMark>();
  for (const [note, mark] of stored) {
    const key = `note\u0000${note}`;
    const row = shares.get(key);
    if (mark.on) {
      if (!landed.has(note)) continue; // 지우거나 옮긴 노트 — 같은 경로에 새 노트가 서도 공유는 이어지지 않는다 (ISSUE-1409)
      if (row === undefined) shares.set(key, { kind: "note", ref: note, shared_at: mark.at });
      // 플러그인도 공유한 노트는 그쪽 표시를 따른다 — 그래야 플러그인에서 취소하면 풀린다.
      if (row === undefined || isCaptureNote(note)) marks.set(note, mark);
      continue;
    }
    if (row === undefined || !mark.was.includes(row.shared_at)) continue; // 플러그인도 거뒀거나, 거둔 뒤 새로 공유했다
    shares.delete(key);
    marks.set(note, mark);
  }
  return dumpWith(dump, [...shares.values()], marks);
}
