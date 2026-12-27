// OpenAI 호환 추출 엔진 전송 (#88) — 모아요 서빙(vLLM)과 BYO(사용자 엔드포인트: Ollama·vLLM·
// LM Studio 류)가 같은 매핑을 쓴다. 계약(싱킹 off · temperature 0 · json_schema)은
// buildEngineCall/assertEngineContract 가 강제하고 여기는 전송만 산다 — 스키마를 못 받는
// 엔드포인트여도 위반 출력은 parseEngineOutput 이 기각하므로(#88 AC2) 정본 도달은 막힌다.
import { HubError, OutputTruncatedError, REPEATED_ITEMS_LIMIT, type Engine } from "./hub.js";

export type EngineFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<EngineReply>;

interface EngineReply {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  /** 본문을 오는 대로 읽는 길 — 있으면 되풀이하는 답을 도중에 끊는다. 없으면 다 받은 뒤에 읽는다. */
  body?: AsyncIterable<Uint8Array> | null;
}

export interface OpenAiCompatConfig {
  baseUrl: string; // 예: http://localhost:11434 (BYO) · http://vllm.internal:8000 (모아요 서빙)
  /** 모델명 대체 — BYO 는 사용자 모델명(품질 비보증이라 선택은 사용자 몫), 비우면 호출의 모델(모아요 서빙 계약) 그대로. */
  model?: string | null;
  /** Authorization: Bearer — 값은 이 헤더로만 흐른다: 로그·오류 문구에 싣지 않는다 (#88 AC4). */
  apiKey?: string | null;
  /**
   * 호출의 답 길이 한도를 `max_tokens` 로 보낸다 (ISSUE-1821) — 우리 서빙만 켠다. 사용자 끝점(BYO)은 이 필드를
   * 모르거나 거절할 수 있어 보내지 않는다. 잘렸다는 답(`finish_reason`)은 보내지 않아도 읽는다.
   */
  sendMaxTokens?: boolean;
  /**
   * 한도를 실은 호출의 답을 오는 대로 읽어, 같은 항목만 되풀이하면 연결을 끊는다 (ISSUE-1821) — 우리 서빙만 켠다.
   * vLLM 은 연결이 끊기면 그 답을 그만 쓴다. 끊긴 답은 잘린 답과 같다 — 추출이 본문을 나눠 다시 묻는다.
   */
  stopRepeating?: boolean;
}

/**
 * 되풀이를 알아본다 — 답의 조각을 순서대로 받아, 새 항목 없이 이미 낸 항목만 `REPEATED_ITEMS_LIMIT` 번 이어지면 true.
 * 항목 = 안에 다른 객체가 없는 `{…}`(추출 답의 edges · retracts · proposals 한 줄). 문자열 안의 중괄호는 세지 않는다.
 */
export function repeatWatch(): (text: string) => boolean {
  const seen = new Set<string>();
  let item: string | null = null;
  let inString = false;
  let escaped = false;
  let run = 0;
  return (text) => {
    for (const ch of text) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") item = "";
      else if (/\s/.test(ch)) continue;
      if (item === null) continue;
      item += ch;
      if (inString || ch !== "}") continue;
      run = seen.has(item) ? run + 1 : 0;
      seen.add(item);
      item = null;
      if (run >= REPEATED_ITEMS_LIMIT) return true;
    }
    return false;
  };
}

interface Choice {
  finish_reason?: unknown;
  message?: { content?: unknown };
  delta?: { content?: unknown };
}

const cutOff = (): HubError => new HubError(502, ["AI 처리 서버의 답이 중간에 끊겼습니다"]);

/** `stream: true` 의 답(SSE)을 읽는다. 스트림을 모르는 서버 · 본문을 통째로 주는 전송(시험의 가짜)이 준 JSON 도 받는다. */
async function readStreamed(res: EngineReply): Promise<Choice> {
  const repeating = repeatWatch();
  const decoder = new TextDecoder();
  let content = "";
  let finish: unknown = null;
  let rest = ""; // 아직 줄이 끝나지 않은 조각
  let raw: string | null = ""; // 사건이 하나도 없으면 통째로 온 JSON 이다
  const take = (text: string): void => {
    if (raw !== null) raw += text;
    const lines = (rest + text).split("\n");
    rest = lines.pop() as string;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      raw = null;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      const doc = JSON.parse(data) as { error?: unknown; choices?: Choice[] };
      if (doc.error !== undefined) throw cutOff(); // 쓰는 도중의 서버 오류 — 본문은 싣지 않는다
      const choice = doc.choices?.[0];
      const piece = choice?.delta?.content;
      if (typeof piece === "string") {
        content += piece;
        if (repeating(piece)) throw new OutputTruncatedError(true);
      }
      finish = choice?.finish_reason ?? finish;
    }
  };
  try {
    if (res.body) {
      // 던지고 나가면 본문이 취소되고 연결이 닫힌다
      for await (const bytes of res.body) take(decoder.decode(bytes, { stream: true }));
    } else take(await res.text());
    if (raw !== null) return (JSON.parse(raw) as { choices?: Choice[] }).choices?.[0] ?? {};
    take("\n");
  } catch (e) {
    throw e instanceof HubError ? e : cutOff();
  }
  if (finish === null) throw cutOff(); // 끝났다는 표시 없이 닫혔다
  return { finish_reason: finish, message: { content } };
}

export function openAiCompatEngine(config: OpenAiCompatConfig, fetchFn: EngineFetchLike): Engine {
  if (config.baseUrl.trim().length === 0) {
    throw new HubError(400, ["AI 처리 서버 주소가 비어 있습니다"]);
  }
  const base = config.baseUrl.replace(/\/$/, "");
  const model = config.model ?? null;
  const apiKey = config.apiKey ?? null;
  return {
    async complete(call) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey !== null && apiKey.length > 0) headers.authorization = `Bearer ${apiKey}`;
      const limited = config.sendMaxTokens === true && call.maxTokens !== undefined;
      const streamed = config.stopRepeating === true && call.maxTokens !== undefined;
      const bodyOf = (withLimit: boolean): string => JSON.stringify({
        model: model === null || model.length === 0 ? call.model : model,
        messages: [{ role: "user", content: call.prompt }],
        temperature: call.temperature,
        ...(withLimit ? { max_tokens: call.maxTokens } : {}),
        ...(streamed ? { stream: true } : {}),
        // think:false 의 전송 꼴 — vLLM 챗 템플릿의 싱킹 스위치 (#270 운영 발견 1).
        // 다른 OpenAI 호환 서버는 모르는 필드를 무시한다 — 계약 위반이 아니다.
        chat_template_kwargs: { enable_thinking: call.think },
        // 스키마 강제 — 동사 enum 이 실린 output json_schema (#270 결의 3).
        response_format: {
          type: "json_schema",
          json_schema: { name: "ontoflow_extraction", strict: true, schema: call.schema },
        },
      });
      // ⚠️ **전송 자체의 실패**를 HubError 로 바꾼다. 전역 fetch 는 연결 거부·DNS 실패·시한
      //    초과를 `{ok:false}` 가 아니라 **거절(TypeError)** 로 낸다 — 그대로 흘리면
      //    extractIncremental 의 `e instanceof HubError` 를 지나쳐 **요청 전체가 죽는다**
      //    (노트 하나 보류로 끝날 일이 전부 유실로 보이는 자리). 서버리스 자세에서 유휴 뒤
      //    첫 호출이 바로 여기다.
      let res: EngineReply;
      try {
        res = await fetchFn(`${base}/v1/chat/completions`, { method: "POST", headers, body: bodyOf(limited) });
        // 본문과 한도의 합이 문맥을 넘으면 서버가 400 으로 거절한다 (ISSUE-1821) — 그때 남은 문맥은 한도보다 짧으니
        // 한도 없이 보내도 더 길어지지 않는다. 한도 탓이 아닌 400 은 여기서도 400 이라 아래에서 지금처럼 실패한다.
        if (limited && res.status === 400) {
          await res.text().catch(() => ""); // 연결을 돌려준다 — 내용은 보지 않는다
          res = await fetchFn(`${base}/v1/chat/completions`, { method: "POST", headers, body: bodyOf(false) });
        }
      } catch (e) {
        // 원인 문구는 싣지 않는다 — 주소·본문이 섞일 수 있다. 종류만. (engine 거절과 같은 자세)
        throw new HubError(502, [`AI 처리 서버에 연결하지 못했습니다 (${(e as Error).name})`]);
      }
      if (!res.ok) {
        // 엔진 거절 본문은 싣지 않는다 — 상태만. 호출 측(코어)이 노트 단위 보류로 다룬다.
        throw new HubError(502, [`AI 처리 서버가 ${res.status} 로 거절했습니다`]);
      }
      const choice = streamed ? await readStreamed(res) : (JSON.parse(await res.text()) as { choices?: Choice[] }).choices?.[0];
      // 한도를 실은 호출만 잘림으로 가른다 — 나머지 호출은 지금처럼 받은 본문을 그대로 돌려준다.
      if (call.maxTokens !== undefined && choice?.finish_reason === "length") throw new OutputTruncatedError();
      const content = choice?.message?.content;
      if (typeof content !== "string") {
        throw new HubError(502, ["AI 처리 서버 응답에 본문이 없습니다"]);
      }
      return content;
    },
  };
}
