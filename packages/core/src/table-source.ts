// 표 소스 읽기 — [ISSUE-679](https://github.com/Moayo-app/OntoFlow/issues/679) ②
// (Henry 판정 2026-11-21 「표는 문장이 아니지만 **칼럼과 값을 가지고 있잖아**」).
//
// ---- 두 길을 가른 것이 이 이슈의 전부다 ----
// ⛔ 표를 문장으로 꾸며 LLM 에 먹이기 — 없던 관계를 만든다. 기각 그대로다(#672 의 경계).
// ⭕ 표를 **표로** 읽어 노드 + 속성으로 — 행이 엔터티, 칼럼이 속성 키, 셀이 값.
//    **LLM 을 부르지 않는다**: 결정적 변환이라 같은 파일은 언제나 같은 그래프를 낸다.
//    속성 축(#679 ① · `node-props.ts`)의 첫 생산자가 이 길이다.
//
// ---- 변환 자리 = 클라이언트 (ISSUE-672 의 규율 그대로) ----
// 허브는 바이너리를 받지 않는다 — 브라우저가 파일을 읽어 **노드 이름과 키-값만** 올린다:
// ⑴ 저장하지 않음에 유리 ⑵ 서버 파서 의존 0 ⑶ 외부 표면 +0. 그래서 이 파일의 함수는
// `console-html.ts` 가 `Function.prototype.toString()` 으로 인라인해 싣는다
// ⇒ **자기 완결이어야 한다**: 모듈 스코프 상수 참조 0(상수는 함수 안에 산다), 참조는 함께
// 인라인되는 코어 함수(`openZip`·`sourceFormatOf`)뿐이다. 상수를 참조하면 번들러의 이름
// 변경이 **번들에서만** 터진다(formats.ts 머리말이 적은 그 사고).
//
// ⭐ xlsx 의 zip 해제는 #672 가 세운 `openZip` 을 **그대로** 쓴다 — xlsx 는 docx·pptx 와 같은
//    OOXML zip 이다. 두 번째 zip 파서를 만들지 않는 것이 그 export 의 이유였다.
import { openZip } from "./doc-text.js";
import { sourceFormatOf } from "./formats.js";
import { eraseUniqueIdCells } from "./unique-ids.js";

/** 한 장의 표 — 셀은 **사람이 본 꼴의 문자열**이다(날짜는 ISO, 수는 그대로). */
export interface TableSheet {
  name: string;
  rows: string[][];
}

export interface TableDoc {
  sheets: TableSheet[];
}

/**
 * 표 파일 → 시트들. xlsx 는 zip+XML, csv·tsv 는 글자다. 던진다 — 표는 **한 장을 고르고
 * 미리 보는** 흐름이라(폴더 수백 장과 다르다) 실패를 삼키면 사용자가 까닭을 못 본다.
 * 고유식별정보는 여기서 지운다(ISSUE-2080) — 콘솔 올리기와 소스 가져오기가 함께 지나는 자리다.
 */
export async function readTable(name: string, bytes: Uint8Array): Promise<TableDoc> {
  if (sourceFormatOf(name) !== "sheet") throw new Error("표 파일이 아닙니다 (xlsx·csv·tsv).");
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const doc = ext === "xlsx" ? await readXlsx(bytes) : { sheets: [{ name: stripTableExt(name), rows: readSeparated(decodeTableText(bytes)) }] };
  return { sheets: doc.sheets.map((s) => ({ name: s.name, rows: eraseUniqueIdCells(s.rows) })) };
}

/** 파일 이름에서 표 확장자만 뗀다 — 시트 이름의 기본값 자리(csv 는 시트 이름이 없다). */
export function stripTableExt(name: string): string {
  const base = (name.split("/").pop() ?? name).replace(/\.(xlsx|csv|tsv)$/i, "");
  return base;
}

/**
 * 글자 디코딩 — UTF-8 이 먼저고, 한국어 Excel 이 내는 **CP949(EUC-KR)** 가 폴백이다.
 * 판정은 치환문자(U+FFFD)의 등장뿐이다 — 인코딩 선언이 없는 csv 에서 쓸 수 있는 유일한 신호다.
 */
export function decodeTableText(bytes: Uint8Array): string {
  const utf8 = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  if (!utf8.includes("�")) return utf8.replace(/\r\n/g, "\n");
  try {
    return new TextDecoder("euc-kr").decode(bytes).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  } catch {
    return utf8.replace(/\r\n/g, "\n");
  }
}

/** 앞뒤의 빈 줄만 떨군다 — 가운데 빈 줄은 블록 경계라 남는다 (#684). */
export function trimBlankEdges(rows: readonly (readonly string[])[]): string[][] {
  const blank = (row: readonly string[]): boolean => !row.some((c) => c.trim() !== "");
  let head = 0;
  let tail = rows.length;
  while (head < tail && blank(rows[head] ?? [])) head++;
  while (tail > head && blank(rows[tail - 1] ?? [])) tail--;
  return rows.slice(head, tail).map((row) => [...row]);
}

/**
 * 구분자 있는 표(csv·tsv) — RFC4180: 큰따옴표 안의 구분자·줄바꿈은 글자이고 `""` 는 `"` 다.
 * 구분자는 첫 줄에서 셈으로 고른다(쉼표·세미콜론·탭) — 선언이 없는 꼴이라 셈이 유일한 신호다.
 */
export function readSeparated(text: string): string[][] {
  const head = text.slice(0, text.indexOf("\n") < 0 ? text.length : text.indexOf("\n"));
  const count = (ch: string): number => head.split(ch).length - 1;
  const sep = count("\t") > count(",") ? "\t" : count(";") > count(",") ? ";" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // ⚠️ 가운데 빈 줄은 **남긴다** (#684) — 표 위아래의 설명 문단을 가르는 경계가 그 빈 줄이기
  // 때문이다(`sheetBlocks`). 앞뒤의 빈 줄만 떨군다 — 끝의 개행 한 줄이 행으로 세어지지 않게.
  return trimBlankEdges(rows);
}

/**
 * xlsx — `sharedStrings.xml` + 시트 XML. 날짜는 **형식(styles.xml)을 보고** ISO 로 편다:
 * 안 그러면 「확인한 날」이 `45678` 로 앉는다(표를 들이는 뜻이 사라지는 자리다).
 */
export async function readXlsx(bytes: Uint8Array): Promise<TableDoc> {
  const zip = openZip(bytes);
  const textOf = async (entry: string): Promise<string> => new TextDecoder("utf-8").decode(await zip.read(entry));
  const has = (entry: string): boolean => zip.names.includes(entry);

  const unescape = (s: string): string =>
    s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
      if (body === "amp") return "&";
      if (body === "lt") return "<";
      if (body === "gt") return ">";
      if (body === "quot") return '"';
      if (body === "apos") return "'";
      const code = body.charAt(1) === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });

  // ⚠️ 여기의 XML 은 남이 만든 파일이다 — 여는 표지에서 끝까지 훑는 정규식(`<row[^>]*>([\s\S]*?)</row>`)은 닫히지 않는
  //    표지가 이어지면 길이의 제곱으로 느려져 허브를 멈춘다. indexOf 로 앞으로만 걷고, 닫는 표지가 없으면 거기서 끝낸다.
  const inner = (xml: string, open: string, close: string, bare: boolean): string[] => {
    const out: string[] = [];
    let from = 0;
    for (;;) {
      const start = xml.indexOf(open, from);
      if (start < 0) return out;
      // `<t` 는 `<t>` · `<t ` 만이다 — `<tableParts>` 같은 다른 표지를 삼키지 않는다.
      if (!bare && !/[\s>]/.test(xml.charAt(start + open.length))) {
        from = start + open.length;
        continue;
      }
      const gt = xml.indexOf(">", start);
      const end = gt < 0 ? -1 : xml.indexOf(close, gt + 1);
      if (end < 0) return out;
      out.push(xml.slice(gt + 1, end));
      from = end + close.length;
    }
  };
  const textsIn = (xml: string): string => inner(xml, "<t", "</t>", false).map(unescape).join("");
  /** `<이름` 으로 시작하는 태그들 — 다음 `<` 앞까지를 한 조각으로 본다. */
  const tagsOf = (xml: string, name: string): string[] => xml.split("<").filter((piece) => piece.startsWith(name));

  // 공유 문자열 — `<si>` 하나가 서식 조각(`<r><t>`) 여럿으로 쪼개져 있을 수 있어 **이어 붙인다**.
  const shared: string[] = [];
  if (has("xl/sharedStrings.xml")) {
    const xml = await textOf("xl/sharedStrings.xml");
    for (const si of xml.split("<si>").slice(1)) {
      const body = si.slice(0, si.indexOf("</si>") < 0 ? si.length : si.indexOf("</si>"));
      shared.push(textsIn(body));
    }
  }

  // 날짜 형식 — 내장 번호(14~22·45~47) 또는 사용자 형식 코드에 y·m·d·h·s 가 있는 자리.
  const dateStyles = new Set<number>();
  if (has("xl/styles.xml")) {
    const xml = await textOf("xl/styles.xml");
    const custom = new Map<number, string>();
    for (const tag of tagsOf(xml, "numFmt")) {
      const id = /numFmtId="(\d+)"/.exec(tag)?.[1];
      const code = /formatCode="([^"]*)"/.exec(tag)?.[1];
      if (id !== undefined && code !== undefined) custom.set(Number(id), unescape(code).slice(0, 1000));
    }
    const builtin = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
    const block = xml.slice(xml.indexOf("<cellXfs"));
    let index = 0;
    for (const tag of tagsOf(block, "xf")) {
      const found = /numFmtId="(\d+)"/.exec(tag)?.[1];
      if (found === undefined) continue;
      const id = Number(found);
      const code = custom.get(id);
      const looksDate = code !== undefined && /[ymdhs]/.test(code.replace(/\[[^\]]*\]/g, "").replace(/"[^"]*"/g, ""));
      if (builtin.has(id) || looksDate) dateStyles.add(index);
      index++;
    }
  }

  // 1904 꼴(옛 맥 Excel)은 기준일이 다르다 — 안 보면 모든 날짜가 4년 1일씩 어긋난다.
  const epoch1904 = has("xl/workbook.xml") ? /date1904="(1|true)"/.test(await textOf("xl/workbook.xml")) : false;
  const serialToIso = (serial: number): string => {
    // 1904 꼴은 1900 꼴보다 1462일 늦게 센다 — 더해 놓고 한 자로 푼다.
    const days = epoch1904 ? serial + 1462 : serial;
    // 1900 꼴에는 **없는 날 1900-02-29**(serial 60)가 들어 있다 — Excel 의 유명한 버그다.
    // 그 뒤(61 이상)는 기준일을 하루 당겨야 날짜가 맞고, 그 앞은 당기지 않는다.
    const ms = (days >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)) + Math.floor(days) * 86400000;
    const date = new Date(ms);
    const iso = date.toISOString();
    const frac = serial - Math.floor(serial);
    if (frac <= 0) return iso.slice(0, 10);
    const secs = Math.round(frac * 86400);
    const hh = String(Math.floor(secs / 3600)).padStart(2, "0");
    const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, "0");
    return `${iso.slice(0, 10)} ${hh}:${mm}`;
  };

  // 시트 이름·순서는 workbook.xml 이 정본이고, 파일 자리는 rels 가 잇는다 (sheet1.xml 이
  // 첫 시트라는 보장이 없다). rels 가 없으면 번호 순서로 떨어진다.
  const rels = new Map<string, string>();
  if (has("xl/_rels/workbook.xml.rels")) {
    for (const tag of tagsOf(await textOf("xl/_rels/workbook.xml.rels"), "Relationship")) {
      const id = /Id="([^"]+)"/.exec(tag)?.[1];
      const target = /Target="([^"]+)"/.exec(tag)?.[1];
      if (id !== undefined && target !== undefined) rels.set(id, target.replace(/^\/?xl\//, "").replace(/^\.\//, ""));
    }
  }
  const planned: { name: string; entry: string }[] = [];
  if (has("xl/workbook.xml")) {
    for (const tag of tagsOf(await textOf("xl/workbook.xml"), "sheet")) {
      if (!/\s/.test(tag.charAt(5))) continue; // `<sheets>` · `<sheetPr>` 는 시트가 아니다
      const sheetName = unescape(/name="([^"]*)"/.exec(tag)?.[1] ?? "");
      const target = rels.get(/r:id="([^"]+)"/.exec(tag)?.[1] ?? "");
      const entry = target === undefined ? null : `xl/${target}`;
      if (entry !== null && has(entry)) planned.push({ name: sheetName, entry });
    }
  }
  if (planned.length === 0) {
    for (const entry of zip.names
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)/.exec(a)?.[1] ?? 0) - Number(/(\d+)/.exec(b)?.[1] ?? 0))) {
      planned.push({ name: entry.replace(/^xl\/worksheets\//, "").replace(/\.xml$/, ""), entry });
    }
  }

  const colOf = (ref: string): number => {
    let n = 0;
    for (const ch of ref) {
      const code = ch.charCodeAt(0);
      if (code < 65 || code > 90) break;
      n = n * 26 + (code - 64);
    }
    return Math.max(0, n - 1);
  };

  const sheets: TableSheet[] = [];
  // 칸 번호는 파일이 적은 대로다 — `ZZZZZZ1` 한 칸이면 빈 칸 3억 개를 메우게 된다. Excel 의 마지막 열(XFD) 밖은
  // 버리고, 메운 칸까지 합쳐 상한을 둔다(마지막 열만 쓴 행을 수없이 적는 꼴).
  let room = 5_000_000;
  for (const sheet of planned) {
    const xml = await textOf(sheet.entry);
    const rows: string[][] = [];
    for (const row of inner(xml, "<row", "</row>", true)) {
      const cells: string[] = [];
      let from = 0;
      for (;;) {
        const start = row.indexOf("<c", from);
        const gt = start < 0 ? -1 : row.indexOf(">", start);
        if (gt < 0) break;
        if (!/\s/.test(row.charAt(start + 2))) {
          from = start + 2;
          continue;
        }
        const attrs = row.slice(start + 3, gt);
        const end = row.indexOf("</c>", gt + 1);
        const body = row.slice(gt + 1, end < 0 ? row.length : end);
        from = end < 0 ? row.length : end + 4;
        const at = colOf(/r="([A-Z]+)/.exec(attrs)?.[1] ?? "");
        if (at >= 16384) continue;
        const type = /t="([^"]*)"/.exec(attrs)?.[1] ?? "";
        const vAt = body.indexOf("<v>");
        const vEnd = vAt < 0 ? -1 : body.indexOf("</v>", vAt + 3);
        const raw = vEnd < 0 ? "" : body.slice(vAt + 3, vEnd);
        let value = "";
        if (type === "s") value = shared[Number(raw)] ?? "";
        else if (type === "inlineStr") value = textsIn(body);
        else if (type === "b") value = raw === "1" ? "true" : "false";
        else if (type === "e") value = ""; // 수식 오류(#REF! 등) — 값이 아니라 빈 칸이다
        else if (raw !== "") {
          const style = Number(/s="(\d+)"/.exec(attrs)?.[1] ?? -1);
          const num = Number(raw);
          value = type === "" && dateStyles.has(style) && Number.isFinite(num) ? serialToIso(num) : unescape(raw);
        }
        while (cells.length < at) cells.push(""); // 빈 칸은 `<c>` 가 아예 없다 — 자리를 메운다
        cells[at] = value;
      }
      room -= cells.length + 1;
      if (room < 0) throw new Error("표가 너무 큽니다.");
      rows.push(cells); // 빈 행도 자리를 지킨다 (#684) — 블록 경계의 유일한 신호다
    }
    sheets.push({ name: sheet.name, rows: trimBlankEdges(rows) });
  }
  return { sheets };
}

/**
 * 첫 행이 칼럼명인가 — 사용자가 뒤집을 수 있는 **기본값**이다(화면의 체크 하나).
 *
 * 판정: ⑴ 데이터 행이 있어야 하고 ⑵ 첫 행에 빈 칸·중복이 없어야 하고 ⑶ 첫 행에 수·날짜 꼴이
 * 없어야 한다(칼럼명이 숫자인 표는 드물고, 그때는 사람이 끈다). 셋 다 참일 때만 머리다 —
 * 틀리면 **데이터 한 줄이 조용히 사라지는** 쪽이라 보수적으로 민다.
 */
export function judgeHeader(rows: readonly (readonly string[])[]): boolean {
  if (rows.length < 2) return false;
  const head = (rows[0] ?? []).map((c) => c.trim());
  if (head.length === 0 || head.some((c) => c === "")) return false;
  if (new Set(head).size !== head.length) return false;
  const numberish = (c: string): boolean => /^-?[\d,]+(\.\d+)?$/.test(c) || /^\d{4}-\d{2}-\d{2}/.test(c);
  return !head.some(numberish);
}

// ---- 블록과 방향 ([#685](https://github.com/Moayo-app/OntoFlow/issues/685)) ----
//
// ⛔ 처음 판(#679 ②)은 **첫 행만** 머리로 떼는 행 방향 하나를 가정했다. 현실의 표는 셋이다 —
//    Henry 2026-11-21 「컬럼이 상단에만 있을 수도, 좌측에만 있을 수도, 둘 다일 수도 있잖아」.
// ⚠️ **자동 판별은 틀린다는 전제**로 간다: 아래 휴리스틱은 미리보기의 **기본값**일 뿐이고,
//    사람이 고른 방향으로 수가 다시 세어진다. 틀린 방향으로 1,000개 노드가 서는 것이 가장
//    비싼 실수라, 들이기 전에 보이는 수가 유일한 방어다.

/**
 * - `rows` 행 방향 — 첫 행이 칼럼명, 각 행이 레코드 (가장 흔하다).
 * - `columns` 열 방향 — 첫 열이 속성명, 각 열이 레코드. 사람이 세로로 적은 카드 꼴이다.
 * - `matrix` 교차표 — 상단·좌측 둘 다 머리, 교차점이 값. 한 겹으로 못 담아 **키를 합성**한다.
 */
export type TableOrientation = "rows" | "columns" | "matrix";

/** 행과 열을 바꾼다 — 열 방향은 전치해서 같은 매핑으로 떨어진다(규칙이 둘이 되지 않게). */
export function transposeRows(rows: readonly (readonly string[])[]): string[][] {
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const out: string[][] = [];
  for (let c = 0; c < width; c++) out.push(rows.map((r) => r[c] ?? ""));
  return out;
}

/**
 * 빈 줄로 갈린 덩이들 (#684) — 표 위아래의 설명 문단이 표와 **같은 시트에** 사는 흔한 꼴을
 * 가르는 유일한 신호다. 빈 줄이 없으면 시트 전체가 한 덩이다.
 */
export function sheetBlocks(rows: readonly (readonly string[])[]): string[][][] {
  const blocks: string[][][] = [];
  let current: string[][] = [];
  for (const row of rows) {
    if (row.some((c) => c.trim() !== "")) current.push([...row]);
    else if (current.length > 0) {
      blocks.push(current);
      current = [];
    }
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}

/**
 * 덩이가 **표**인가 — 2열 이상이고 2행 이상. 한 줄짜리·한 칸짜리 덩이는 설명 문단이다
 * (#684 의 「비표 영역」). 이 한 줄이 「무엇을 매핑하고 무엇을 추출로 보낼지」를 가른다.
 */
export function isTabularBlock(block: readonly (readonly string[])[]): boolean {
  if (block.length < 2) return false;
  return block.reduce((n, r) => Math.max(n, r.filter((c) => c.trim() !== "").length), 0) >= 2;
}

/** 매핑이 읽는 덩이 — 첫 표 덩이, 없으면 시트 전체(빈 표도 수를 세어 보여야 한다). */
export function mappedBlockOf(sheet: TableSheet): string[][] {
  const blocks = sheetBlocks(sheet.rows);
  return blocks.find((b) => isTabularBlock(b)) ?? blocks[0] ?? [];
}

/**
 * 방향의 **기본값** — 사람이 고치라고 내놓는 첫 제안이다.
 *
 * ⭐ 교차표의 고전적 지표: **좌상단이 비었는데 첫 행·첫 열이 둘 다 레이블**이다 — 그 빈 칸이
 *    「여기는 이름이 아니라 축이 만나는 자리」라는 표시다. 그 다음은 행 방향(머리 판별이
 *    참이면), 그 다음이 전치해서 머리가 서는 열 방향, 끝으로 머리 없는 행 방향이다.
 */
export function detectOrientation(sheet: TableSheet, onTie: "rows" | "columns" = "columns"): TableOrientation {
  // 첫 행을 머리로 볼 때 「칼럼다운」 칼럼의 수 (ISSUE-1272) — 데이터 칸이 둘 이상이고 ① 전부 수 · 날짜이거나 ② 같은 값이
  // 되풀이된다. 이름 열(첫 열)은 세지 않는다. ⚠️ 함수 **안**에 둔다 — 이 함수는 콘솔 셸에 `toString()` 으로 실려
  // 모듈 스코프를 참조할 수 없다(`isProseCell` 과 같은 규율).
  const recordColumnEvidence = (grid: readonly (readonly string[])[]): number => {
    const numberish = (c: string): boolean => /^-?[\d,]+(\.\d+)?$/.test(c) || /^\d{4}-\d{2}-\d{2}/.test(c);
    const span = grid.reduce((n, r) => Math.max(n, r.length), 0);
    let score = 0;
    for (let col = 1; col < span; col++) {
      const cells = grid.slice(1).map((r) => (r[col] ?? "").trim()).filter((c) => c !== "");
      if (cells.length < 2) continue;
      if (cells.every(numberish) || new Set(cells).size < cells.length) score += 1;
    }
    return score;
  };
  const block = mappedBlockOf(sheet);
  if (block.length < 2) return "rows";
  const head = block[0] ?? [];
  const labelish = (cells: readonly string[]): number => cells.filter((c) => c.trim() !== "").length;
  const firstColumn = block.map((r) => r[0] ?? "");
  const corner = (head[0] ?? "").trim();
  if (corner === "" && labelish(head.slice(1)) >= 2 && labelish(firstColumn.slice(1)) >= 2) return "matrix";
  // ⚠️ 네모난 표는 **둘 다로 읽힌다** — 첫 행도 첫 열도 레이블처럼 생겼으면 기계가 가를 수
  //    없다. 그래서 가르는 것은 꼴이다: 세로로 긴 표(행 > 열)에서 전치했을 때 머리가 서면
  //    그것이 카드(열 방향)다. 애매하면 가장 흔한 쪽(행 방향)으로 민다 — 고르는 것은 사람이다.
  const width = block.reduce((n, r) => Math.max(n, r.length), 0);
  if (block.length > width && judgeHeader(transposeRows(block))) {
    // ⛔ 옛 판은 여기서 바로 열 방향이었다 — 첫 열이 서로 다른 이름인 **보통 명부**(행 10 · 열 3)도 전치하면 머리가
    //    서서 「이름」「소속」「건수」 셋이 노드가 됐다(ISSUE-1272 실측 — 사람이 미리보기 없이 들이는 Drive 표에서 터진다).
    //    양쪽 다 머리로 읽히면 **칼럼의 꼴**로 가른다: 세로로 같은 꼴(수 · 날짜)이거나 같은 값이 되풀이되는 칼럼(소속 ·
    //    상태)은 행 방향의 표지다. 전치 쪽도 같은 셈을 하고, 같으면 옛 규칙(세로로 길면 카드)이다.
    if (!judgeHeader(block)) return "columns";
    const byRows = recordColumnEvidence(block);
    const byColumns = recordColumnEvidence(transposeRows(block));
    if (byRows !== byColumns) return byRows > byColumns ? "rows" : "columns";
    // 저울이 같으면 — 콘솔은 미리보기를 보는 사람이 고치므로 옛 규칙(카드)을 내놓고, 미리보기 없이 들이는 소스
    // 가져오기는 가장 흔한 쪽(행)으로 민다(`defaultTableOptions`).
    return onTie;
  }
  if (judgeHeader(block)) return "rows";
  if (judgeHeader(transposeRows(block))) return "columns";
  return "rows";
}

/**
 * 사람이 고르지 않은 표의 선택 (ISSUE-1272) — 콘솔 「표로 가져오기」가 처음 내놓는 기본값과 같은 셈이다
 * (`tableSyncSheetDefaults`: 방향 = `detectOrientation` · 머리줄 = 그 방향의 덩이에 `judgeHeader` · 이름 열 = 첫 열).
 * ⚠️ 한 군데만 다르다 — 방향이 애매하면(양쪽 다 머리로 읽히고 칼럼 꼴의 저울도 같다) **행**이다. 미리보기 없이 들이므로
 *    가장 흔한 꼴로 민다(카드를 행으로 읽는 것보다 명부를 카드로 읽는 일이 훨씬 잦다 — 「이름」「소속」이 노드가 된다).
 * 같은 파일 · 같은 선택은 같은 그래프다 — 소스 가져오기(Drive 표)가 이 값으로 들인다.
 */
export function defaultTableOptions(sheet: TableSheet, rowCap: number): TablePlanOptions {
  const orientation = detectOrientation(sheet, "rows");
  const block = mappedBlockOf(sheet);
  return {
    orientation,
    header: judgeHeader(orientation === "columns" ? transposeRows(block) : block),
    entityColumn: 0,
    rowCap,
  };
}

// ---- 표 → 노드 + 속성 (매핑의 판정) ----

/** 한 행이 세울 노드 — 이름 하나와 그 행의 키-값. */
export interface TablePlanNode {
  name: string;
  props: Record<string, string | number | boolean>;
}

export interface TablePlanOptions {
  /**
   * 표의 꼴 (#685) — 기본값은 `detectOrientation`, 사람이 고른다. `columns` 는 전치해서
   * 같은 매핑으로 떨어지고, `matrix` 는 머리 둘을 합성해 키를 만든다.
   */
  orientation: TableOrientation;
  /** 첫 줄이 이름줄인가 — 기본값은 `judgeHeader`, 사람이 뒤집는다. 교차표에서는 늘 참이다. */
  header: boolean;
  /** 어느 칼럼이 노드 이름인가 — 기본 첫 열(0), 사람이 바꾼다. 교차표에서는 늘 0 이다. */
  entityColumn: number;
  /** 행 수 상한 — 넘는 만큼은 **세어서 알리고 들이지 않는다**(대량 생성 가드). */
  rowCap: number;
}

export interface TablePlan {
  /** 적용된 방향 — 화면이 고른 것을 그대로 되비친다(무엇을 센 수인지가 수와 함께 온다). */
  orientation: TableOrientation;
  /** 칼럼 이름 — 머리줄이면 그 글자, 아니면 스프레드시트 글자(A·B·C…). */
  columns: string[];
  nodes: TablePlanNode[];
  /** 속성 키 전부(정렬) — 미리보기의 「속성 M종」. */
  propKeys: string[];
  /** 데이터 행 수(머리행 제외) · 실제로 쓴 행 수 · 상한 초과 여부. */
  rowsTotal: number;
  rowsUsed: number;
  overCap: boolean;
  /** 엔터티 칸이 빈 행 — 노드가 없으니 들이지 않는다. */
  skippedEmpty: number;
  /** 같은 이름이 다시 나와 **합쳐진** 행 — 노드 수가 행 수보다 적은 까닭이다. */
  mergedRows: number;
}

/**
 * 표 한 장 → 세울 노드와 속성. **LLM 0 · 결정적**이다 — 같은 파일·같은 선택은 같은 결과다.
 *
 * ⛔ 관계는 여기서 만들지 않는다. 다른 엔터티를 가리키는 듯한 칼럼의 승격은 **검토함 제안**이고
 *    (그래프를 가진 서버가 판정한다 — `table-graph.ts`), 자동 승격은 0 이다(#540 판정 그대로).
 * ⚠️ 빈 셀은 키를 만들지 않는다 — 빈 문자열 속성이 수백 개 서는 것은 값이 아니라 소음이다.
 */
export function planTable(sheet: TableSheet, options: TablePlanOptions): TablePlan {
  const letters = (index: number): string => {
    let n = index + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const value = (cell: string): string | number | boolean => {
    const text = cell.trim();
    if (text === "true") return true;
    if (text === "false") return false;
    // 되돌려 같은 글자일 때만 수다 — `007`·`1,000`·`01-02` 는 글자 그대로 남는다(무손실).
    const num = Number(text);
    return text !== "" && Number.isFinite(num) && String(num) === text ? num : text;
  };

  // 매핑이 읽는 것은 **첫 표 덩이**다 (#684) — 표 위아래의 설명 문단은 여기 들어오지 않고
  // 추출로 간다(`collectTableProse`). 빈 줄이 없는 시트는 전체가 한 덩이라 전과 같다.
  const block = mappedBlockOf(sheet);
  // 열 방향은 **전치**해서 같은 매핑으로 떨어진다 — 규칙이 둘이 되면 둘 다 반만 맞는다 (#685).
  const grid = options.orientation === "columns" ? transposeRows(block) : block;
  const matrix = options.orientation === "matrix";
  // 교차표는 머리 둘이 전제다 — 체크와 열 고르개가 설 자리가 없다(화면도 그래서 감춘다).
  const header = matrix ? true : options.header;
  const entityAt = matrix ? 0 : options.entityColumn;

  const body = header ? grid.slice(1) : grid;
  const width = grid.reduce((n, r) => Math.max(n, r.length), 0);
  const head = header ? (grid[0] ?? []) : [];
  // 교차표의 좌상단은 이름이 아니라 **축 이름**이다 — 키에 붙여 「2026-01」이 아니라
  // 「2026-01 매출」로 세운다(다음 표의 같은 달과 섞이지 않게). 비어 있으면 붙이지 않는다.
  const axis = matrix ? (head[0] ?? "").trim() : "";
  const columns: string[] = [];
  for (let i = 0; i < width; i++) {
    const label = (head[i] ?? "").trim();
    // 빈·중복 이름은 글자 자리로 떨어진다 — 사람이 머리줄을 억지로 켠 표에서도 키가 겹치지 않는다.
    const base = label === "" ? letters(i) : label;
    const named = matrix && i !== 0 && axis !== "" ? `${base} ${axis}` : base;
    columns.push(columns.includes(named) ? `${named} (${letters(i)})` : named);
  }

  const entity = Math.max(0, Math.min(entityAt, Math.max(0, width - 1)));
  const byName = new Map<string, TablePlanNode>();
  const keys = new Set<string>();
  let skippedEmpty = 0;
  let mergedRows = 0;
  let rowsUsed = 0;

  for (const row of body) {
    if (rowsUsed >= options.rowCap) break;
    const name = (row[entity] ?? "").trim();
    if (name === "") {
      skippedEmpty++;
      continue;
    }
    rowsUsed++;
    const node = byName.get(name) ?? { name, props: {} };
    if (byName.has(name)) mergedRows++;
    for (let i = 0; i < width; i++) {
      if (i === entity) continue;
      const cell = (row[i] ?? "").trim();
      if (cell === "") continue;
      const key = columns[i] as string;
      node.props[key] = value(cell);
      keys.add(key);
    }
    byName.set(name, node);
  }

  const usable = body.filter((row) => (row[entity] ?? "").trim() !== "").length;
  return {
    orientation: options.orientation,
    columns,
    nodes: [...byName.values()],
    propKeys: [...keys].sort(),
    rowsTotal: body.length,
    rowsUsed,
    overCap: usable > options.rowCap,
    skippedEmpty,
    mergedRows,
  };
}

// ---- 표 속 **문장** ([#684](https://github.com/Moayo-app/OntoFlow/issues/684)) ----
//
// ⛔ 처음 판(#679 ②)은 표를 **구조로만** 읽었다. 그래서 셀 안의 문장(「2분기 매출 하락은
//    공급망 지연 때문」)이 속성 값으로만 남고 그 안의 인과가 그래프에 서지 못했다. Notion 의
//    같은 표는 md 로 와서 추출을 타는데 xlsx 로 오면 안 타는 **불일치**도 그 구멍이었다.
//    ⇒ **한 파일이 두 경로를 함께 탄다**: 구조는 노드+속성(LLM 0), 문장은 추출(보낸 만큼 과금).
//
// ⭐ 이것은 「표를 문장으로 꾸미기」가 **아니다**. 꾸미기는 라벨 셀에서 없던 서술을 지어내는
//    일이고(「김연구의 소속은 지식팀이다」 — 없던 관계가 생긴다), 여기서 보내는 것은 **이미
//    문장인 셀**과 **표가 아닌 영역의 글자**뿐이다. 긴 셀에는 그 행의 엔터티와 칼럼 이름만
//    앞에 붙인다 — 지어내는 것이 아니라 **주어를 되찾아 주는 것**이다(주어 없는 문장은
//    추출이 엉뚱한 노드에 건다).
//
// ⚠️ 긴 셀은 **속성으로도 남고 추출에도 간다**(둘 다 · #684 처방) — 값으로 조회되면서 관계로도 선다.

/**
 * 문장으로 보는 문턱 — **이름이 있는 자리**다(화면·가이드·시험이 이 수를 가리킨다).
 *
 * ⚠️ 값의 사본이 `isProseCell` 안에 산다 — 그 함수는 콘솔 셸에 `toString()` 으로 실리므로
 *    모듈 스코프 상수를 참조할 수 없다(이 파일 머리말의 자기 완결 규율 · 참조하면 **번들에서만**
 *    `ReferenceError` 다 — 실제로 한 번 터뜨리고 런타임 검증이 잡았다). 둘이 갈리면
 *    `table-source.test.ts` 의 경계 시험이 선다.
 */
export const TABLE_PROSE_MIN_CHARS = 20;
/** 문장으로 보는 최소 띄어쓰기 — 세 낱말 이상. 「진행 중」·「지식팀 전략팀」이 걸리지 않는다. */
export const TABLE_PROSE_MIN_SPACES = 2;

/**
 * 이 셀이 문장인가 — **길이와 낱말 수**뿐이다(언어 추측 0).
 *
 * 문턱을 둘로 둔 이유: 길이만 보면 주소·긴 코드가 걸리고, 낱말 수만 보면 짧은 라벨이 걸린다.
 * Henry 가 든 예(「2분기 매출 하락은 공급망 지연 때문」 = 20자·띄어쓰기 5)가 걸리고,
 * 「서울특별시 강남구 테헤란로 123」(18자)·「진행 중」은 걸리지 않는 자리다.
 * ⚠️ 그래도 틀린다 — 그래서 **미리보기가 건수와 크레딧을 먼저 보이고**, 끄는 체크가 있다.
 * ⚠️ 수가 함수 안에 사는 이유는 위 상수의 주석을 보라 (자기 완결 — 콘솔 셸이 인라인한다).
 */
export function isProseCell(text: string): boolean {
  const minChars = 20;
  const minSpaces = 2;
  const trimmed = text.trim();
  if (trimmed.length < minChars) return false;
  return (trimmed.match(/\s/g) ?? []).length >= minSpaces;
}

export interface TableProseNote {
  /** 노트 제목 — 출처가 보이게 `<표 이름> · <시트>` 꼴이다. */
  title: string;
  md: string;
  chars: number;
}

export interface TableProse {
  notes: TableProseNote[];
  /** 문장 조각 수 — 미리보기의 「문장 K건」. */
  fragments: number;
  /** 보낼 글자 수 합 — 크레딧 어림의 분모다(1크레딧 = 4,000자). */
  chars: number;
}

export interface TableProseOptions {
  /** 매핑에 고른 시트 — 그 시트의 첫 표 덩이만 「구조로 읽는 표」다. */
  sheetIndex: number;
  orientation: TableOrientation;
  header: boolean;
  entityColumn: number;
  rowCap: number;
}

/**
 * 파일 하나에서 추출로 보낼 글자를 모은다. 보내는 것은 셋뿐이다 —
 * ⑴ **표가 아닌 덩이**(표 위아래의 설명 문단·메모·회의록 시트)의 글자 그대로,
 * ⑵ 표 덩이 안의 **문장인 셀**(주어·칼럼 이름을 앞에 붙여),
 * ⑶ 고르지 않은 시트의 같은 둘.
 *
 * ⛔ **표 덩이 자체는 보내지 않는다** — 고르지 않은 시트의 표도 마찬가지다(나중에 구조로
 *    들일 수 있는 것을 지금 문장으로 먹이면, 그게 바로 기각된 그 길이다).
 */
export function collectTableProse(doc: TableDoc, name: string, options: TableProseOptions): TableProse {
  const notes: TableProseNote[] = [];
  let fragments = 0;

  doc.sheets.forEach((sheet, at) => {
    const blocks = sheetBlocks(sheet.rows);
    const mapped = at === options.sheetIndex ? blocks.find((b) => isTabularBlock(b)) : undefined;
    const lines: string[] = [];

    for (const block of blocks) {
      if (!isTabularBlock(block)) {
        // 비표 영역 — 글자 그대로다. 한 행의 칸들은 한 줄로 잇는다(표가 아니니 칸은 조각일 뿐).
        for (const row of block) {
          const line = row.map((c) => c.trim()).filter((c) => c !== "").join(" ");
          if (line !== "") {
            lines.push(line);
            fragments++;
          }
        }
        continue;
      }
      // 표 덩이 — **문장인 셀만**. 고른 시트의 매핑 덩이는 방향·머리·엔터티 열을 그대로 보고,
      // 그 밖의 표는 가장 흔한 꼴(머리 첫 행·이름 첫 열)로 주어를 찾는다(귀속은 낮은 위험이다).
      const isMapped = block === mapped;
      const grid = isMapped && options.orientation === "columns" ? transposeRows(block) : block;
      const matrix = isMapped && options.orientation === "matrix";
      const header = isMapped ? (matrix ? true : options.header) : true;
      const entity = isMapped ? (matrix ? 0 : options.entityColumn) : 0;
      const head = header ? (grid[0] ?? []) : [];
      const body = header ? grid.slice(1) : grid;
      let used = 0;
      for (const row of body) {
        if (isMapped && used >= options.rowCap) break; // 들이지 않은 행의 문장은 보내지 않는다
        const subject = (row[entity] ?? "").trim();
        if (subject !== "") used++;
        for (let i = 0; i < row.length; i++) {
          if (i === entity) continue;
          const cell = (row[i] ?? "").trim();
          if (!isProseCell(cell)) continue;
          const column = (head[i] ?? "").trim();
          // 주어를 되찾아 준다 — 지어내는 말은 한 글자도 없다(엔터티·칼럼·원문뿐).
          const prefix = subject === "" ? "" : column === "" ? `「${subject}」 ` : `「${subject}」 ${column}: `;
          lines.push(`${prefix}${cell}`);
          fragments++;
        }
      }
    }

    if (lines.length === 0) return;
    const md = lines.join("\n\n");
    notes.push({
      title: doc.sheets.length > 1 ? `${name} · ${sheet.name}` : name,
      md,
      chars: md.length,
    });
  });

  return { notes, fragments, chars: notes.reduce((n, note) => n + note.chars, 0) };
}
