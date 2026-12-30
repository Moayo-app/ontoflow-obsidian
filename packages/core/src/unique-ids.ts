// 고유식별정보 지우기 (ISSUE-2080) — 주민등록번호 · 외국인등록번호 · 운전면허번호 · 여권번호.
//
// 동의가 있어도 저장할 수 없는 번호라(개인정보 보호법 제24조 · 제24조의2) 저장하기 전에 지운다. 모든 소스와 두 요금제가 같다.
// 자리 표시도 남기지 않는다(Henry 2026-12-29) — 표시를 남기면 그것이 그래프의 이름이 되어 서로 다른 사람이 한곳에 이어진다.
// ⚠️ 숫자만 이어진 13자리는 시각 값 · 바코드 · 주문 번호와 꼴이 같다 — 번호의 이름이 함께 있을 때만 지운다.
// ⚠️ 임포트 0 · 뒤돌아보기 0 — 수집이 물어 플러그인 번들에 든다(옛 iOS 는 뒤돌아보기를 모른다).
// ⚠️ 콘솔이 `uniqueIdTools` 를 `toString()` 으로 브라우저에 싣는다(표 가져오기) — 상수와 함수를 전부 이 함수 안에 둔다.
//    밖의 것을 부르면 브라우저에서만 죽는다. 허브의 `console-script-names.test.ts` 가 지킨다.

export function uniqueIdTools() {
  const D = "[0-9０-９]";
  const DASH = "[-‐‑‒–—−－]";
  const EDGE = "(^|[^0-9A-Za-z０-９])";
  const END = "(?![0-9A-Za-z０-９])";
  const re = (body: string): RegExp => new RegExp(`${EDGE}(${body})${END}`, "g");

  const RESIDENT = re(`${D}{6}\\s?${DASH}\\s?${D}{7}`);
  const RESIDENT_BARE = re(`${D}{6} ?${D}{7}`);
  const LICENCE = re(`${D}{2}${DASH}${D}{2}${DASH}${D}{6}${DASH}${D}{2}`);
  const LICENCE_BARE = re(`${D}{2}[ ]?${D}{2}[ ]?${D}{6}[ ]?${D}{2}`);
  const LICENCE_OLD = /(서울|부산|경기|강원|충북|충남|전북|전남|경북|경남|제주|대구|인천|광주|대전|울산)( ?)(\d{2}-\d{6}-\d{2})(?!\d)/g;
  const PASSPORT = re("[A-Za-z][0-9]{8}|[A-Za-z][0-9]{3}[A-Za-z][0-9]{4}");

  const RESIDENT_WORD = /주민 ?(?:등록)? ?번호|외국인 ?등록 ?번호|거소 ?신고 ?번호|resident registration|alien registration|\bRRN\b/i;
  const LICENCE_WORD = /면허 ?(?:증)? ?번호|운전 ?면허|driver'?s? licen[cs]e/i;
  const PASSPORT_WORD = /여권|passport/i;

  const digits = (text: string): string => text.normalize("NFKC").replace(/\D/g, "");

  /** 앞 여섯 자리가 생년월일이고 일곱째가 1~8 인가. 검증 숫자는 보지 않는다 — 2020년 10월 뒤에 받은 번호에는 없다. */
  function isResident(text: string): boolean {
    const n = digits(text);
    const month = Number(n.slice(2, 4));
    const day = Number(n.slice(4, 6));
    return n.length === 13 && month >= 1 && month <= 12 && day >= 1 && day <= 31 && /[1-8]/.test(n[6] ?? "");
  }

  const isLicence = (text: string): boolean => {
    const area = Number(digits(text).slice(0, 2));
    return area >= 11 && area <= 28;
  };

  /** 한 덩이의 글에서 지운다. `named` 는 그 덩이 밖(표의 머리글)에서 온 번호 이름이다. */
  function eraseBlock(text: string, named: string): string {
    const has = (word: RegExp): boolean => word.test(text) || word.test(named);
    const swap = (from: string, pattern: RegExp, ok: (hit: string) => boolean): string =>
      from.replace(pattern, (whole: string, edge: string, hit: string, at: number, all: string) => {
        if (!ok(hit)) return whole;
        const next = all[at + whole.length];
        return edge === " " && (next === undefined || next === " " || next === "\n") ? "" : edge; // 빈칸 둘을 남기지 않는다
      });
    let out = swap(text, RESIDENT, isResident);
    out = swap(out, LICENCE, isLicence).replace(LICENCE_OLD, (_all, area: string) => area);
    if (has(RESIDENT_WORD)) out = swap(out, RESIDENT_BARE, isResident);
    if (has(LICENCE_WORD)) out = swap(out, LICENCE_BARE, isLicence);
    if (has(PASSPORT_WORD)) out = swap(out, PASSPORT, () => true);
    return out;
  }

  /**
   * 글에서 고유식별정보를 지운다. 번호의 이름은 같은 문단(빈 줄로 나뉜 덩이) 안에서 찾고, 글 밖에서 온 이름(속성의 키)은 `named` 로 받는다.
   * 지운 자리의 앞뒤가 붙어 새 번호 꼴이 될 수 있어, 더 지울 것이 없을 때까지 본다. 다시 불러도 같은 글이다.
   */
  function eraseUniqueIds(text: string, named = ""): string {
    let out = text;
    for (;;) {
      if (!/[0-9０-９]{6}/.test(out) && !PASSPORT_WORD.test(out) && !PASSPORT_WORD.test(named)) return out;
      const next = out
        .split(/(\n[ \t]*\n)/)
        .map((block, i) => (i % 2 === 1 ? block : eraseBlock(block, named)))
        .join("");
      if (next === out) return out;
      out = next;
    }
  }

  /** 표의 칸들 — 번호의 이름은 같은 열이나 같은 행의 칸에서 찾는다. */
  function eraseCells(rows: readonly (readonly string[])[]): string[][] {
    const word = (cell: string): boolean => [RESIDENT_WORD, LICENCE_WORD, PASSPORT_WORD].some((w) => w.test(cell));
    const columns: string[] = [];
    const byRow = rows.map((r) => r.filter((cell, i) => {
      if (!word(cell)) return false;
      columns[i] = `${columns[i] ?? ""} ${cell}`;
      return true;
    }));
    return rows.map((r, y) => {
      // 머리글 줄에는 번호 이름이 여럿이라 그 줄의 이름을 옆 칸에 빌려주지 않는다.
      const row = (byRow[y] ?? []).length === 1 ? (byRow[y] ?? []).join(" ") : "";
      return r.map((cell, x) => eraseUniqueIds(cell, `${columns[x] ?? ""} ${row}`));
    });
  }

  return { eraseUniqueIds, eraseCells };
}

const TOOLS = uniqueIdTools();

export const eraseUniqueIds = (text: string, named = ""): string => TOOLS.eraseUniqueIds(text, named);

export const hasUniqueId = (text: string): boolean => eraseUniqueIds(text) !== text;

/** 표의 칸들. 콘솔이 이 함수도 그대로 싣는다. */
export function eraseUniqueIdCells(rows: readonly (readonly string[])[]): string[][] {
  return uniqueIdTools().eraseCells(rows);
}
