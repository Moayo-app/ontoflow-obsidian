// 경로 꼴 이름 (ISSUE-1882) — 노트에 `[[폴더/노트]]` 로 적은 링크는 「폴더/노트」라는 개념 이름이 된다. 다른 사람에게
// 나가는 자리에서는 마지막 마디만 남긴다. 본인 그래프의 이름은 그대로다 — 저장한 것을 고치지 않는다.
//
// 빗금이 있다고 다 경로는 아니다(`TCP/IP` · `CI/CD`). 셋 중 하나일 때만 줄인다:
//   ① 위키링크의 대상으로 선 적이 있다 ② 앞부분이 그 사람의 노트가 실제로 든 폴더다 ③ 노트 자신(파일 노드)이다.
// ①②는 공유한 노트만이 아니라 **그 사람의 그래프 전체**에서 본다 — 감출 폴더는 대개 공유하지 않은 쪽에 있다.
// ⚠️ 남는 것 둘: `[[TCP/IP]]` 라고 링크로 적은 개념은 「IP」로 나간다(옵시디언에서 그 링크는 TCP 폴더의 IP 노트다).
//    그리고 폴더째 가져오기에서 뺀 노트를 링크가 아닌 꼴(임베드 · 코드)로만 적었으면 근거가 없어 줄지 않는다.

export interface PathNameEvidence {
  /** 그 사람의 노트가 든 폴더 — 끝에 빗금이 붙는다. */
  folders: readonly string[];
  /** 위키링크의 대상으로 선 노드 id — 이름에 빗금이 든 것만. */
  linked: readonly string[];
}

/** 근거 둘의 SQL — SQLite 와 PostgreSQL 이 같은 글을 쓴다. `rtrim(x, 빗금 뺀 글자들)` 은 마지막 빗금까지 남긴다. */
export const pathEvidenceSql = (nodes: string, edges: string): { folders: string; linked: string } => {
  const named = `SELECT 1 FROM ${nodes} WHERE name LIKE '%/%' AND kind <> 'file'`; // 빗금 든 이름이 없으면 노트를 훑지 않는다
  const folder = (col: string): string => `rtrim(${col}, replace(${col}, '/', ''))`;
  return {
    folders:
      `SELECT ${folder("src_note")} AS folder FROM ${edges} WHERE src_note LIKE '%/%' AND EXISTS (${named}) ` +
      `UNION SELECT ${folder("path")} AS folder FROM ${nodes} WHERE path LIKE '%/%' AND EXISTS (${named})`,
    linked: `SELECT n.id FROM ${nodes} n WHERE n.name LIKE '%/%' AND EXISTS (SELECT 1 FROM ${edges} e WHERE e.o = n.id AND e.origin = 'wikilink')`,
  };
};

/** 마지막 마디 — `.md` 는 뺀다. 마디가 하나도 없으면(빗금뿐) 그대로 둔다. */
function lastSegment(name: string): string {
  const last = name.split("/").map((p) => p.trim()).filter((p) => p !== "").at(-1);
  return last === undefined ? name : last.replace(/(.)\.md$/i, "$1");
}

/** 노드 → 밖으로 나가는 이름. */
export function outwardNameOf(evidence: PathNameEvidence): (n: { id: string; name: string; kind: string }) => string {
  const folders = evidence.folders.map((f) => `\n/${f}`).join("");
  const linked = new Set(evidence.linked);
  return (n) => {
    const cut = n.name.lastIndexOf("/");
    if (cut < 0) return n.name;
    const isPath = n.kind === "file" || linked.has(n.id) || folders.includes(`/${n.name.slice(0, cut + 1)}`);
    return isPath ? lastSegment(n.name) : n.name;
  };
}
