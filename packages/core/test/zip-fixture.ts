// 코드로 만드는 zip 픽스처 (ISSUE-672) — **바이너리를 커밋하지 않는다**: 리뷰어가 읽을 수
// 없는 파일은 「무엇을 재는 시험인지」를 숨기고, 저장소에 들어온 바이너리는 다음 사람이 손댈
// 수 없다. 여기서 쓰는 것은 **진짜 zip** 이다(CRC32 · 중앙 디렉터리 · stored/deflate 양쪽) —
// 그래서 docx·pptx·hwpx 픽스처가 실제 파일과 같은 길로 읽힌다.
//
// 자리가 코어 test 인 이유: 플러그인 폴더 리더 시험(`packages/plugin/test/sources.test.ts`)이
// 같은 빌더를 쓴다 — 사본이 둘이면 픽스처가 갈린다 (이 이슈가 고친 바로 그 병이다).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = ((CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<BufferSource>({
    start(c) {
      c.enqueue(new Uint8Array(data));
      c.close();
    },
  });
  const out = await new Response(source.pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer();
  return new Uint8Array(out);
}

export interface ZipInput {
  name: string;
  text: string;
  /** 기본은 deflate(8) — Office·한컴이 내는 꼴. `true` 면 stored(0). */
  stored?: boolean;
}

export async function makeZip(entries: readonly ZipInput[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const dir: Uint8Array[] = [];
  let at = 0;
  for (const entry of entries) {
    const raw = enc.encode(entry.text);
    const stored = entry.stored === true;
    const body = stored ? raw : await deflateRaw(raw);
    const name = enc.encode(entry.name);
    const local = new Uint8Array(30 + name.length + body.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, stored ? 0 : 8, true);
    lv.setUint32(14, crc32(raw), true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(body, 30 + name.length);
    locals.push(local);

    const rec = new Uint8Array(46 + name.length);
    const rv = new DataView(rec.buffer);
    rv.setUint32(0, 0x02014b50, true);
    rv.setUint16(4, 20, true);
    rv.setUint16(6, 20, true);
    rv.setUint16(10, stored ? 0 : 8, true);
    rv.setUint32(16, crc32(raw), true);
    rv.setUint32(20, body.length, true);
    rv.setUint32(24, raw.length, true);
    rv.setUint16(28, name.length, true);
    rv.setUint32(42, at, true);
    rec.set(name, 46);
    dir.push(rec);
    at += local.length;
  }
  const dirSize = dir.reduce((n, d) => n + d.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, dirSize, true);
  ev.setUint32(16, at, true);

  const parts = [...locals, ...dir, eocd];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

// ---- 형식별 최소 픽스처 (실제 패키지 꼴 그대로) ----

export const docxXml = (paras: readonly string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="x"><w:body>${paras
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`)
    .join("")}</w:body></w:document>`;

export const slideXml = (paras: readonly string[]): string =>
  `<p:sld xmlns:a="x"><p:cSld><p:spTree>${paras
    .map((p) => `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`)
    .join("")}</p:spTree></p:cSld></p:sld>`;

export const sectionXml = (paras: readonly string[]): string =>
  `<hs:sec xmlns:hp="x">${paras.map((p) => `<hp:p><hp:run><hp:t>${p}</hp:t></hp:run></hp:p>`).join("")}</hs:sec>`;


// ---- xlsx 픽스처 (#679 ②) — 같은 빌더가 낸 **진짜 zip** 이라 실제 통합문서와 같은 길로 읽힌다 ----
//
// 담는 것은 실제 xlsx 가 쓰는 네 조각이다: 공유 문자열 · 통합문서(시트 이름·순서) · rels(시트
// 파일 자리) · 스타일(날짜 형식). 날짜를 빼면 「확인한 날」이 일련번호로 앉는 사고를 시험이
// 못 잡는다 — 그래서 픽스처가 스타일을 든다.

export interface XlsxCell {
  text?: string;
  num?: number;
  /** 수를 **날짜 형식**으로 — 읽는 쪽이 일련번호를 ISO 로 펴는지 보는 자리. */
  date?: boolean;
  bool?: boolean;
}

export interface XlsxSheet {
  name: string;
  rows: (XlsxCell | string)[][];
}

const colLetters = (index: number): string => {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
};

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** 시트들 → zip 항목들. `makeZip(xlsxParts(...))` 가 바로 xlsx 바이트다. */
export function xlsxParts(sheets: readonly XlsxSheet[]): ZipInput[] {
  const shared: string[] = [];
  const indexOfText = (text: string): number => {
    const at = shared.indexOf(text);
    if (at >= 0) return at;
    shared.push(text);
    return shared.length - 1;
  };

  const sheetXml = sheets.map((sheet) => {
    const rows = sheet.rows
      .map((row, r) => {
        const cells = row
          .map((cellIn, c) => {
            const cell: XlsxCell = typeof cellIn === "string" ? { text: cellIn } : cellIn;
            const ref = `${colLetters(c)}${String(r + 1)}`;
            if (cell.bool !== undefined) return `<c r="${ref}" t="b"><v>${cell.bool ? "1" : "0"}</v></c>`;
            if (cell.num !== undefined) {
              const style = cell.date === true ? ' s="1"' : "";
              return `<c r="${ref}"${style}><v>${String(cell.num)}</v></c>`;
            }
            if (cell.text === undefined || cell.text === "") return "";
            return `<c r="${ref}" t="s"><v>${String(indexOfText(cell.text))}</v></c>`;
          })
          .join("");
        return `<row r="${String(r + 1)}">${cells}</row>`;
      })
      .join("");
    return `<worksheet xmlns="x"><sheetData>${rows}</sheetData></worksheet>`;
  });

  return [
    {
      name: "xl/workbook.xml",
      text: `<workbook xmlns="x"><sheets>${sheets
        .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${String(i + 1)}" r:id="rId${String(i + 1)}"/>`)
        .join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: `<Relationships>${sheets
        .map((_, i) => `<Relationship Id="rId${String(i + 1)}" Target="worksheets/sheet${String(i + 1)}.xml"/>`)
        .join("")}</Relationships>`,
    },
    {
      // cellXfs 둘 — 0 은 일반, 1 은 내장 날짜 형식(numFmtId 14).
      name: "xl/styles.xml",
      text: `<styleSheet xmlns="x"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    },
    {
      name: "xl/sharedStrings.xml",
      text: `<sst xmlns="x" count="${String(shared.length)}">${shared.map((t) => `<si><t>${esc(t)}</t></si>`).join("")}</sst>`,
    },
    ...sheetXml.map((text, i) => ({ name: `xl/worksheets/sheet${String(i + 1)}.xml`, text })),
  ];
}
