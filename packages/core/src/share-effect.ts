// 이 노트를 공유하면 동료에게 새로 보이는 것 (ISSUE-1770) — 플러그인의 공유 확인창이 쓴다.
//
// 콘솔의 확인 화면은 `org-graph.ts` 의 `shareEffectOf` 가 센다. 그 파일은 서버 전용 모듈이라 공개 미러에 실리는 플러그인이
// 물 수 없다(`scripts/sync-obsidian-mirror.mjs`). 그래서 본인 작업본만 읽는 셈을 여기 따로 두고, 두 셈이 같은 답을 내는지
// 코어 시험이 같은 그래프로 대조한다(`test/share-effect.test.ts`).
// ⚠️ 워크스페이스의 용어집은 여기 없다 — 용어집이 합치는 이름은 콘솔보다 많게 셀 수 있다. 적게 세지는 않는다.
import { outwardNameOf, pathEvidenceSql } from "./path-name.js";
import { listShares, type GraphStore } from "./store.js";
import { isUnshareableNotePath } from "./tracker-paths.js";

export interface NoteShareEffect {
  /** 이미 공유한 노트인가. */
  shared: boolean;
  /** 새로 보이게 되는 키워드 — 이미 공유한 노트로 보이던 것은 빠진다. */
  keywords: string[];
  relations: number;
}

function rows(store: GraphStore, sql: string): Record<string, unknown>[] {
  const stmt = store.db.prepare(sql);
  try {
    const out: Record<string, unknown>[] = [];
    while (stmt.step()) out.push(stmt.getAsObject() as Record<string, unknown>);
    return out;
  } finally {
    stmt.free();
  }
}

/** 그래프에 없는 노트와 공유할 수 없는 노트는 null — 사유는 `markShared` 가 말한다. 저장 0. */
export function noteShareEffect(store: GraphStore, note: string): NoteShareEffect | null {
  const nodes = rows(store, "SELECT id, name, kind, path FROM nodes").map((r) => ({
    id: String(r.id),
    name: String(r.name),
    kind: String(r.kind),
    path: r.path === null ? null : String(r.path),
  }));
  const edges = rows(store, "SELECT s, v, o, src_note, src_lost FROM edges").map((r) => ({
    s: String(r.s),
    v: String(r.v),
    o: String(r.o),
    note: r.src_note === null ? null : String(r.src_note),
    lost: Number(r.src_lost) !== 0,
  }));
  if (isUnshareableNotePath(note) || !(nodes.some((n) => n.path === note) || edges.some((e) => e.note === note))) return null;

  const sql = pathEvidenceSql("nodes", "edges");
  const outward = outwardNameOf({
    folders: rows(store, sql.folders).map((r) => String(r.folder)),
    linked: rows(store, sql.linked).map((r) => String(r.id)),
  });
  const nameOf = new Map(nodes.map((n) => [n.id, outward(n)]));
  const shares = listShares(store);
  const picked = new Set(shares.flatMap((s) => (s.kind === "node" ? [s.ref] : [])));
  const sharedNotes = new Set(shares.flatMap((s) => (s.kind === "note" && !isUnshareableNotePath(s.ref) ? [s.ref] : [])));

  const seen = (notes: ReadonlySet<string>): { names: Set<string>; relations: number } => {
    const visible = edges.filter((e) => (e.note !== null ? !e.lost && notes.has(e.note) : picked.has(e.s) && picked.has(e.o)));
    const ids = new Set([...picked, ...visible.flatMap((e) => [e.s, e.o])]);
    // 노트 자신(경로까지 공유된 파일)은 제목으로 보인다 — 키워드로 세지 않는다.
    const isTitle = (n: { id: string; path: string | null }): boolean => n.path !== null && (picked.has(n.id) || notes.has(n.path));
    const names = new Set(nodes.filter((n) => ids.has(n.id) && !isTitle(n)).map((n) => nameOf.get(n.id) as string));
    // 폴더를 뺀 이름이 같아진 줄은 한 번만 센다 (ISSUE-1882).
    const lines = new Set<string>();
    for (const e of visible) {
      const s = nameOf.get(e.s);
      const o = nameOf.get(e.o);
      if (s === undefined || o === undefined || (s === o && e.s !== e.o)) continue;
      lines.add(JSON.stringify([s, e.v, o, e.note]));
    }
    return { names, relations: lines.size };
  };
  const before = seen(sharedNotes);
  const after = seen(new Set([...sharedNotes, note]));
  return {
    shared: sharedNotes.has(note),
    keywords: [...after.names].filter((n) => !before.names.has(n)).sort((a, b) => a.localeCompare(b)),
    relations: after.relations - before.relations,
  };
}
