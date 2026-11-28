// 문서 → 텍스트 변환 (ISSUE-672 — Henry 판정 2026-11-21 「docx·pptx·hwpx·텍스트 레이어 PDF
// 전부 들인다」).
//
// ---- 변환은 **클라이언트**가 한다 ----
// 콘솔 업로드(브라우저)와 플러그인이 텍스트만 뽑아 올린다 — 허브는 바이너리를 받지 않는다:
// ⑴ 저장하지 않음(zero-retention)에 유리하다 — 바이너리가 서버 처리 버퍼에 들어올 자리가 없다
// ⑵ 서버 파서 의존 0 ⑶ 외부 표면 +0. 그래서 변환기가 코어의 이 한 자리에 살고 두 표면이
// 같은 함수를 쓴다 — 허브 콘솔 셸은 이 파일의 함수를 `Function.prototype.toString()` 으로
// 인라인해 싣는다(`console-html.ts` 의 기존 규율). ⇒ **이 파일의 함수는 자기 완결이어야
// 한다**: 모듈 스코프 참조는 `formats.ts` 의 판정 함수들뿐이고, 그것들도 함께 인라인된다.
//
// ---- 의존 비용으로 두 덩이 (판정의 집행 설계) ----
// ⓵ zip+XML (docx·pptx·hwpx) — **런타임 의존 0**. 표준 `DecompressionStream("deflate-raw")`
//    (Node 20+ · 모던 브라우저 · Electron)로 풀고 XML 에서 텍스트 노드를 잇는다. 레이아웃
//    복원이 아니라 **결정적** 추출이라 #76 기각 논거(「휴리스틱 영구 돌봄」)가 걸리지 않는다.
// ⓶ PDF — 파서 의존 1 이 필요하다(xref·스트림·폰트 인코딩). 그래서 이 파일은 파서를 **주입
//    받는다**(`PdfLoader`): 코어는 의존 0 을 지키고, 각 표면이 제 사정에 맞게 싣는다.
//    주입이 없으면 읽지 않고 `no-reader` 로 센다 — 안내는 스캔본과 같다(연결된 AI 에 읽히기).
//
// ⚠️ xlsx 는 여기 없다 — **표는 문장이 아니다**. 노드+속성 매핑이 제 몫이라
//    [#679](https://github.com/Moayo-app/OntoFlow/issues/679) 로 갈랐고, 그쪽이 `openZip` 을
//    그대로 재사용한다(그래서 export 다).
import { sourceFormatOf, type SourceFormat } from "./formats.js";

// ---- zip 읽기 — 외부 라이브러리 0 (#679 가 재사용한다) ----

export interface ZipFiles {
  /** 중앙 디렉터리에 적힌 그대로의 항목 이름들. */
  names: string[];
  /** 한 항목의 바이트. stored(0)·deflate(8) 둘만 푼다 — 그 밖은 명시 오류다. */
  read(name: string): Promise<Uint8Array>;
}

/**
 * zip 중앙 디렉터리를 읽어 항목 표를 세운다 — 푸는 것은 `read` 를 부를 때뿐이다(필요한 항목만).
 *
 * ⚠️ 중앙 디렉터리가 정본이고 로컬 헤더는 **데이터 시작 위치 계산에만** 쓴다(이름·extra 길이가
 *    둘에서 다를 수 있어서다). zip64 는 32비트 자리가 포화일 때만 읽는다.
 */
export function openZip(bytes: Uint8Array): ZipFiles {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p: number): number => view.getUint16(p, true);
  const u32 = (p: number): number => view.getUint32(p, true);
  const u64 = (p: number): number => Number(view.getBigUint64(p, true));
  const names = new TextDecoder("utf-8");

  // EOCD 를 뒤에서 찾는다 — zip 주석이 최대 65535바이트라 그만큼만 거슬러 본다.
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 22 - 0xffff);
  for (let p = bytes.length - 22; p >= floor; p--) {
    if (u32(p) === 0x06054b50) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip 꼴이 아닙니다 — 끝 레코드를 찾지 못했습니다.");

  let count = u16(eocd + 10);
  let start = u32(eocd + 16);
  if ((count === 0xffff || start === 0xffffffff) && eocd >= 20 && u32(eocd - 20) === 0x07064b50) {
    const z64 = u64(eocd - 20 + 8);
    if (u32(z64) !== 0x06064b50) throw new Error("zip64 끝 레코드가 깨졌습니다.");
    count = u64(z64 + 32);
    start = u64(z64 + 48);
  }

  const recs = new Map<string, { method: number; csize: number; offset: number }>();
  const order: string[] = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    if (u32(p) !== 0x02014b50) throw new Error("zip 중앙 디렉터리가 깨졌습니다.");
    const method = u16(p + 10);
    const csize = u32(p + 20);
    const nameLen = u16(p + 28);
    const extraLen = u16(p + 30);
    const commentLen = u16(p + 32);
    const offset = u32(p + 42);
    const name = names.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (!recs.has(name)) order.push(name);
    recs.set(name, { method, csize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
    const source = new ReadableStream<BufferSource>({
      start(c) {
        // 복사 한 번 — 스트림 API 는 ArrayBuffer 로 뒷받침된 뷰만 받고(SharedArrayBuffer 배제),
        // `subarray` 가 준 뷰는 그 보장을 타입으로 들고 있지 않다. 압축분은 작아 복사가 싸다.
        c.enqueue(new Uint8Array(data));
        c.close();
      },
    });
    const reader = source.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value as Uint8Array;
      chunks.push(chunk);
      total += chunk.length;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  return {
    names: order,
    async read(name: string): Promise<Uint8Array> {
      const rec = recs.get(name);
      if (rec === undefined) throw new Error(`zip 안에 ${name} 이 없습니다.`);
      if (rec.offset === 0xffffffff) throw new Error("zip64 항목 위치는 아직 읽지 않습니다.");
      const lo = rec.offset;
      if (u32(lo) !== 0x04034b50) throw new Error("zip 항목 머리가 깨졌습니다.");
      const at = lo + 30 + u16(lo + 26) + u16(lo + 28);
      const raw = bytes.subarray(at, at + rec.csize);
      if (rec.method === 0) return raw; // stored — 그대로다
      if (rec.method !== 8) throw new Error(`지원하지 않는 zip 압축 방식입니다 (${String(rec.method)}).`);
      return inflateRaw(raw);
    },
  };
}

// ---- XML 텍스트 — 문단 경계를 살린다 ----

/**
 * `textTag` 안의 글자를 모아 `paraTag` 가 닫힐 때마다 한 문단으로 끊는다.
 *
 * ⭐ 문단 경계를 살리는 것이 이 함수의 값이다 — 추출 엔진이 **문장 단위**로 읽으므로, 전부
 *    한 줄로 이어 붙이면 주어·동사·목적어가 문단을 넘어 엉킨다.
 * ⚠️ 태그를 `<…>` 로 끊는 가벼운 스캔이다. XML 속성값 안의 `>` 는 적법하지만 OOXML·OWPML 가
 *    내는 자리가 아니다 — 들어오면 그 문단이 어긋난다(파서 의존을 들이지 않는 대가).
 */
export function xmlParagraphs(xml: string, textTag: string, paraTag: string): string[] {
  const decode = (s: string): string =>
    s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
      if (body === "amp") return "&";
      if (body === "lt") return "<";
      if (body === "gt") return ">";
      if (body === "quot") return '"';
      if (body === "apos") return "'";
      const code = body.charAt(1) === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
    });

  const out: string[] = [];
  let buf = "";
  const flush = (): void => {
    const line = buf.replace(/[ \t]+$/, "");
    if (line.trim() !== "") out.push(line);
    buf = "";
  };

  const tags = /<[^>]*>/g;
  let depth = 0;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tags.exec(xml)) !== null) {
    if (depth > 0) buf += decode(xml.slice(cursor, m.index));
    cursor = tags.lastIndex;
    const tag = m[0];
    const closing = tag.charAt(1) === "/";
    const name = (tag.slice(closing ? 2 : 1).split(/[\s/>]/)[0] ?? "").trim();
    if (name === textTag) {
      if (closing) depth = depth > 0 ? depth - 1 : 0;
      else if (!tag.endsWith("/>")) depth++;
    } else if (name === paraTag && closing) {
      flush();
    } else if (name === "w:br" || name === "a:br" || name === "w:cr") {
      buf += "\n";
    } else if (name === "w:tab") {
      buf += "\t";
    }
  }
  flush();
  return out;
}

/**
 * zip+XML 문서의 본문 텍스트 — 문단은 빈 줄로 끊어 md 에 가깝게 낸다.
 *
 * ⚠️ **본문만** 읽는다: docx 의 머리말·꼬리말·각주, pptx 의 발표자 노트는 들이지 않는다.
 *    추출의 분모를 사용자가 본 화면과 같게 두는 쪽을 골랐다 — 넓히는 것은 실측 뒤 별건이다.
 */
export async function zipDocText(format: SourceFormat, bytes: Uint8Array): Promise<string> {
  const zip = openZip(bytes);
  const xmlOf = async (name: string): Promise<string> => new TextDecoder("utf-8").decode(await zip.read(name));
  // 번호 붙은 조각들(슬라이드·구역)은 **수 순서**다 — 이름 순이면 slide10 이 slide2 앞에 선다.
  const numbered = (shape: RegExp): string[] =>
    zip.names
      .filter((n) => shape.test(n))
      .sort((a, b) => Number(/(\d+)/.exec(a)?.[1] ?? 0) - Number(/(\d+)/.exec(b)?.[1] ?? 0));

  if (format === "docx") {
    return xmlParagraphs(await xmlOf("word/document.xml"), "w:t", "w:p").join("\n\n");
  }
  if (format === "pptx") {
    const parts: string[] = [];
    for (const name of numbered(/^ppt\/slides\/slide\d+\.xml$/)) {
      const text = xmlParagraphs(await xmlOf(name), "a:t", "a:p").join("\n\n");
      if (text !== "") parts.push(text);
    }
    return parts.join("\n\n");
  }
  if (format === "hwpx") {
    // OWPML — 본문은 `Contents/section<N>.xml`, 글자는 `<hp:t>`, 문단은 `<hp:p>` 다.
    const parts: string[] = [];
    for (const name of numbered(/^Contents\/section\d+\.xml$/i)) {
      const text = xmlParagraphs(await xmlOf(name), "hp:t", "hp:p").join("\n\n");
      if (text !== "") parts.push(text);
    }
    return parts.join("\n\n");
  }
  throw new Error(`zip 문서가 아닙니다 (${format}).`);
}

// ---- PDF — 파서는 주입받는다 (코어 의존 0) ----

/** 주입되는 PDF 파서의 최소 표면 — `unpdf` 의 `extractText` 가 이 꼴이다. */
export interface PdfTextReader {
  extractText(data: Uint8Array, options: { mergePages: true }): Promise<{ totalPages: number; text: string }>;
}
export type PdfLoader = () => Promise<PdfTextReader>;

/**
 * 왜 건너뛰었나 — 건수를 **이유별로** 세기 위한 값이다(「그냥 안 됐다」로 뭉치지 않는다).
 * - `ok` 텍스트를 얻었다 · `unsupported` 분모 밖 형식(xlsx 포함 — #679)
 * - `no-text` 열었지만 글자가 없다(스캔본 PDF·빈 문서) · `no-reader` 이 표면에 파서가 없다
 * - `failed` 깨졌거나 암호가 걸렸다
 *
 * ⭐ `no-text`·`no-reader` 의 **안내는 같다** — 「연결된 AI 에 읽히고 저장하세요」(#1 결의의
 *    공식 경로). 사용자가 할 일이 같아서다. 셈만 갈라 둔 것은 실측을 뭉개지 않으려는 것이다.
 */
export type DocTextReason = "ok" | "unsupported" | "no-text" | "no-reader" | "failed";

export interface DocTextResult {
  text: string | null;
  reason: DocTextReason;
}

/**
 * 파일 하나 → 노트 본문. 이름으로 형식을 가리고(`formats.ts` 한 자리) 형식별로 뽑는다.
 * 던지지 않는다 — 폴더 하나에 수백 개가 들어오는 자리라 한 장의 실패가 전체를 멈추면 안 된다.
 */
export async function docTextOf(name: string, bytes: Uint8Array, loadPdf?: PdfLoader | null): Promise<DocTextResult> {
  const format = sourceFormatOf(name);
  const done = (text: string): DocTextResult => (text.trim() === "" ? { text: null, reason: "no-text" } : { text, reason: "ok" });
  try {
    if (format === "text") {
      // BOM 은 떼고 CRLF 는 LF 로 — 디프·위키링크 처리가 vault 노트와 같은 꼴을 본다.
      return done(new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "").replace(/\r\n/g, "\n"));
    }
    if (format === "docx" || format === "pptx" || format === "hwpx") {
      return done(await zipDocText(format, bytes));
    }
    if (format === "pdf") {
      if (loadPdf === undefined || loadPdf === null) return { text: null, reason: "no-reader" };
      const pdf = await loadPdf();
      const got = await pdf.extractText(bytes, { mergePages: true });
      // 스캔본은 텍스트 레이어가 없어 빈 문자열이 온다 — 그 길은 `no-text` 다(OCR 비채택).
      return done(got.text);
    }
    return { text: null, reason: "unsupported" };
  } catch {
    // 이유는 나르지 않는다 — 파일 이름·내용이 로그에 앉지 않게 (저장하지 않음 규율).
    return { text: null, reason: "failed" };
  }
}
