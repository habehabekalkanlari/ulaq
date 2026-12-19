import { createLocalProvider, isLoopbackBaseUrl } from "./local-provider";
import type { ChatMessage, ProviderEvent } from "./types";

/** buildFallbackChain'in ürettiği model kaydının yapısal tipi (config'e import bağımlılığı kurmamak için). */
export type FallbackTarget = {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  requiresApproval?: boolean;
}

export interface CompletionRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  temperature?: number;
}

export type ProviderFn = (req: CompletionRequest) => AsyncGenerator<ProviderEvent>;

/**
 * Bir model zincirini sırayla dener: ikinci turdan itibaren düşülen modelden devam edilir.
 * Ana model 429/5xx gibi bir hatayla düşerse sıradaki fallback denenir; hepsi düşerse son hata fırlatılır.
 * Abort sinyali geldiğinde zincir denenmeden hata fırlatılır.
 */
export async function* streamWithFallback(
  chain: FallbackTarget[],
  request: Omit<CompletionRequest, "baseUrl" | "apiKey" | "model">,
  provider: ProviderFn,
  options: {
    signal?: AbortSignal;
    startIndex?: number;
    onFallback?: (info: { from: FallbackTarget; to: FallbackTarget; reason: string; index: number }) => void;
  } = {},
): AsyncGenerator<
  ProviderEvent,
  { modelIndex: number; model: FallbackTarget | undefined },
  void
> {
  let lastFailure: unknown;
  for (let ci = Math.max(0, options.startIndex ?? 0); ci < chain.length; ci++) {
    const candidate = chain[ci];
    try {
      for await (const ev of provider({
        ...request,
        baseUrl: candidate.baseUrl,
        apiKey: candidate.apiKey,
        model: candidate.model,
      })) {
        yield ev;
      }
      return { modelIndex: ci, model: candidate };
    } catch (err) {
      lastFailure = err;
      if (options.signal?.aborted) throw err;
      const next = chain[ci + 1];
      if (!next) break;
      options.onFallback?.({
        from: candidate,
        to: next,
        reason: err instanceof Error ? err.message : String(err),
        index: ci,
      });
    }
  }
  throw lastFailure instanceof Error ? lastFailure : new Error(String(lastFailure ?? "Model çağrısı başarısız"));
}

export class ProviderError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.body = body;
  }
}

/** ChatMessage dizisini OpenAI chat/completions gövdesine çevirir. */
export function serializeMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role };
    if (m.role === "assistant") {
      out.content = m.content ?? null;
      if (m.tool_calls && m.tool_calls.length > 0) out.tool_calls = m.tool_calls;
    } else if (m.role === "tool") {
      out.tool_call_id = m.tool_call_id;
      if (m.name) out.name = m.name;
      out.content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    } else {
      out.content = m.content ?? "";
    }
    return out;
  });
}

export function serializeTools(tools: ToolSpec[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function errorText(json: any, fallback: string): string {
  if (!json) return fallback;
  if (typeof json.error === "string") return json.error;
  if (json.error?.message) return String(json.error.message);
  return fallback;
}

/**
 * OpenAI uyumlu /chat/completions ucuna streaming istek atar.
 * Metin, reasoning ve tool_call delta olaylarını sırayla üretir.
 */
export async function* streamCompletion(
  req: CompletionRequest,
): AsyncGenerator<ProviderEvent> {
  // Yerel llama-server + tool turu: /completion ucuna gramerli istek at.
  if (isLoopbackBaseUrl(req.baseUrl) && req.tools.length > 0) {
    yield* createLocalProvider({ grammar: true, thinking: true })(req);
    return;
  }

  const url = `${req.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body: Record<string, unknown> = {
    model: req.model,
    messages: serializeMessages(req.messages),
    stream: true,
  };
  if (req.tools.length > 0) body.tools = serializeTools(req.tools);
  if (req.temperature !== undefined) body.temperature = req.temperature;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(req.apiKey ? { authorization: `Bearer ${req.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });
  } catch (err) {
    throw new ProviderError(
      `Sağlayıcıya bağlanılamadı (${url}): ${(err as Error).message}`,
      0,
      "",
    );
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let detail = text;
    try {
      detail = errorText(JSON.parse(text), text);
    } catch {
      /* düz metin */
    }
    throw new ProviderError(
      `Sağlayıcı hatası ${res.status}: ${detail.slice(0, 500)}`,
      res.status,
      text,
    );
  }

  const contentType = res.headers.get("content-type") ?? "";

  // Bazı sunucular stream=true isteğine rağmen tek JSON döner.
  if (contentType.includes("application/json")) {
    const json = (await res.json()) as any;
    if (json.error) throw new ProviderError(errorText(json, "Bilinmeyen hata"), res.status, "");
    const choice = json.choices?.[0];
    const msg = choice?.message ?? {};
    const reasoning = msg.reasoning_content ?? msg.reasoning;
    if (typeof reasoning === "string" && reasoning) {
      yield { type: "reasoning_delta", text: reasoning };
    }
    if (typeof msg.content === "string" && msg.content) {
      yield { type: "text_delta", text: msg.content };
    }
    for (const [i, tc] of (msg.tool_calls ?? []).entries()) {
      yield {
        type: "tool_call",
        index: tc.index ?? i,
        id: tc.id,
        name: tc.function?.name,
        argumentsDelta: tc.function?.arguments ?? "",
      };
    }
    yield { type: "finish", finishReason: choice?.finish_reason ?? "stop", usage: json.usage };
    return;
  }

  if (!res.body) throw new ProviderError("Sağlayıcı yanıt gövdesi boş", res.status, "");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawFinish = false;

  const parseLine = (rawLine: string): ProviderEvent[] => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return [];
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return [];
    let json: any;
    try {
      json = JSON.parse(data);
    } catch {
      return [];
    }
    if (json.error) {
      throw new ProviderError(errorText(json, "Sağlayıcı akış hatası"), res.status, data);
    }
    const choice = json.choices?.[0];
    if (!choice) return [];
    const delta = choice.delta ?? choice.message ?? {};
    const events: ProviderEvent[] = [];
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning) {
      events.push({ type: "reasoning_delta", text: reasoning });
    }
    if (typeof delta.content === "string" && delta.content) {
      events.push({ type: "text_delta", text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        events.push({
          type: "tool_call",
          index: tc.index ?? 0,
          id: tc.id,
          name: tc.function?.name,
          argumentsDelta: tc.function?.arguments,
        });
      }
    }
    if (choice.finish_reason) {
      sawFinish = true;
      events.push({ type: "finish", finishReason: choice.finish_reason, usage: json.usage });
    }
    return events;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      for (const ev of parseLine(line)) yield ev;
    }
  }
  if (buffer.trim()) {
    for (const ev of parseLine(buffer)) yield ev;
  }
  if (!sawFinish) yield { type: "finish", finishReason: "stop" };
}
