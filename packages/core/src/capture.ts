// 수집함 캡처 판정 (#75 보강 결의) — 외부 LLM 의 「이 대화 저장해」가 놓고 가는 파일 한 장의
// 규율. 캡처는 그래프 쓰기가 아니라 소스 유입이다: 수집함(vault 안 고정 폴더)에 md 로 서고,
// 이후는 기존 파이프라인(수집→추출→리뷰 큐 사용자 확정→그래프→합성)이다 — 그래프 직행 0.
// 쓸 수 있는 자리는 이 폴더 하나뿐이고 경로는 제목에서 소독해 만든다 — 임의 파일 쓰기 통로 0 (AC6).
import type { FileIo } from "./store.js";

export class CaptureError extends Error {
  constructor(readonly problems: string[]) {
    super(`캡처 거부:\n- ${problems.join("\n- ")}`);
    this.name = "CaptureError";
  }
}

/**
 * MCP 캡처 본문 상한 (#1292 판정 Q2) — 캡처는 대화록이 아니라 사용자가 확정한 결정 메모다. 코드 포인트
 * 기준. 집행은 MCP 처리기 한 자리(로컬·원격 공통)이고, 플러그인 등 다른 유입(captureToInbox)엔 미치지 않는다.
 * 긴 글(회의록)은 콘솔 올리기·감시 폴더의 길이다.
 */
export const CAPTURE_MAX_CHARS = 1500;

/** 수집함 — vault 안 고정 폴더. 기계 자리(합성 ontoflow-notes)·홈(.ontoflow)과 달리 수집 대상이다. */
export const CAPTURE_DIR = "ontoflow-inbox";

/**
 * 서러게이트 안전 절단 (#441) — `slice(0, n)` 은 UTF-16 짝(이모지·보충 평면 한자)을 반으로
 * 갈라 외톨이 서러게이트를 남긴다: URI 인코딩·파일명에서 � 로 깨진다. 상한은 UTF-16 단위
 * 그대로 두되(호출부 계약 무변) 코드 포인트 경계에서만 자른다 — clip·capture·sources 공용.
 */
export function sliceAtCodePoint(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

// 파일명 소독 — 경로 구분자·순회·옵시디언 금지 문자를 접는다 (sources.ts 와 같은 결).
function sanitizeTitle(title: string): string {
  const flat = title
    .replace(/[\\/:#^[\]|?*]/g, " ")
    .replace(/\.+/g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return sliceAtCodePoint(flat, 120).trim();
}

export interface CaptureInput {
  title: string;
  md: string;
}

/** 같은 캡처인가의 잣대 (ISSUE-1306) — 유니코드 꼴과 공백만 접는다. 뜻이 비슷한 본문은 합치지 않는다. */
const normalizeCaptureBody = (md: string): string => md.normalize("NFC").replace(/\s+/g, " ").trim();

/** 수신함 캡처의 노트 키 (ISSUE-1306) — 본문이 같으면 같은 노트다. 제목은 AI 가 매번 달리 지어 넣지 않는다. */
export async function captureNoteKey(md: string): Promise<string> {
  // Slack 스레드는 주소가 열쇠다 — 답글이 늘어 다시 남기면 새 노트가 아니라 같은 노트가 갱신된다.
  const thread = /^---\nsource: (https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Z0-9]+\/p\d+)\nclipped-at: /.exec(md)?.[1];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(thread ?? normalizeCaptureBody(md)));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${thread === undefined ? "capture" : "slack"}:/${hex.slice(0, 16)}.md`;
}

/**
 * 캡처 한 장 — 같은 제목의 **다른** 본문은 타임스탬프로 갈라 선다(덮어쓰기 0: 캡처는 소유 이전이 없는
 * 유입이다). 같은 제목 · 같은 본문이면 쓰지 않고 있던 파일을 돌려준다 (ISSUE-1306). FileIo 에 폴더 목록이
 * 없어 제목이 다른 같은 본문은 여기서 못 알아본다.
 */
export async function captureToInbox(
  io: FileIo,
  vaultDir: string,
  input: CaptureInput,
  now: string,
): Promise<{ path: string }> {
  const problems: string[] = [];
  const title = sanitizeTitle(typeof input.title === "string" ? input.title : "");
  if (title.length === 0) problems.push("제목이 비어 있다 — 소독 뒤 남는 글자가 있어야 한다");
  if (typeof input.md !== "string" || input.md.trim().length === 0) problems.push("본문(md)이 비어 있다");
  if (problems.length > 0) throw new CaptureError(problems);

  const dir = `${vaultDir}/${CAPTURE_DIR}`;
  await io.mkdir(dir);
  let path = `${dir}/${title}.md`;
  const existing = await io.readText(path);
  if (existing !== null && normalizeCaptureBody(existing) === normalizeCaptureBody(input.md)) return { path };
  if (existing !== null) {
    const stamp = now.replace(/[:.]/g, "-");
    path = `${dir}/${title} ${stamp}.md`;
  }
  await io.writeText(path, input.md);
  return { path };
}
