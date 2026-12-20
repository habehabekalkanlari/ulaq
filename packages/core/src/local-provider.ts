import { buildToolCallGrammar } from "./grammar";
import { ProviderError, streamCompletion, type CompletionRequest, type ProviderFn, type ToolSpec } from "./provider";
import type { ChatMessage, ProviderEvent } from "./types";

/**
 * Yerel llama-server bağlantısı: OpenAI uyumlu /chat/completions yerine
 * /completion ucuna gider; isteğe `grammar` (GBNF), `cache_prompt` ve sabit
 * `id_slot` alanlarını ekler. Yalnızca yerel (loopback) sağlayıcılar için
 * kullanılır; uzak sağlayıcılar normal chat/completions yolundan devam eder.
 */

/** Sabit slot: istekler hep aynı slota gidince llama-server prompt cache'i sıcak kalır. */
export const LOCAL_SLOT_ID = 0;

/** Modelin prompt/gramer davranışını belirleyen yerel profil. */
export interface LocalModelProfile {
  id: string;
  /** Model kendi reasoning bloğunu üretir; gramer root'u think-prelude ile başlar. */
  thinkPrelude: boolean;
  /** Prompt sonunda assistant açılışından sonra açılış etiketi ön eki eklenir. */
  promptThinkPrefix: boolean;
  reasoningOpenTag: string;
  reasoningCloseTag: string;
  /** Thinking kapalıyken chat template'in boş düşünce bloğu. */
  thinkingDisabledMarker: string;
}

export const QWEN_THINK_PROFILE: LocalModelProfile = {
  id: "qwen-think",
  thinkPrelude: true,
  promptThinkPrefix: true,
  reasoningOpenTag: "<think>",
  reasoningCloseTag: "</think>",
  thinkingDisabledMarker: "<think>\n\n</think>\n\n",
};

export const QWEN_PLAIN_PROFILE: LocalModelProfile = {
  id: "qwen-plain",
  thinkPrelude: false,
  promptThinkPrefix: false,
  reasoningOpenTag: "<think>",
  reasoningCloseTag: "</think>",
  thinkingDisabledMarker: "<think>\n\n</think>\n\n",
};

/** Thinking sınırı: düşünce gövdesi en fazla bu kadar karakter (llama.cpp tekrar sınırı 1999). */
export const GRAMMAR_THINK_BUDGET_CHARS = 1999;

/** Model adına göre yerel profil; Qwen3 ailesi düşünce bloğu üretir. */
export function detectLocalProfile(model: string, thinking = true): LocalModelProfile {
  const name = String(model ?? "").toLowerCase();
  const isQwen = name.includes("qwen") || name.includes("qwq");
  if (!isQwen) return QWEN_PLAIN_PROFILE;
  return thinking ? QWEN_THINK_PROFILE : QWEN_PLAIN_PROFILE;
}

/** Yerel llama-server mı? (yalnızca bu adreslerde /completion + grammar kullanılır) */
export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return ["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(url.hostname);
  } catch {
    return false;
  }
}

/** `http://host:8080/v1` → `http://host:8080/completion`. */
export function completionUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const root = trimmed.replace(/\/v1$/, "");
  return `${root}/completion`;
}

function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part.type === "text" ? part.text : "[görsel]"))
    .join("\n");
}

/**
 * Mesajları Qwen3 ChatML promptuna çevirir. Sistem/kullanıcı/assistant/tool
 * turları `<|im_start|>…<|im_end|>` bloklarıdır; tool sonuçları user turu
 * içinde `<tool_response>` olarak verilir. Prompt, assistant açılışıyla biter
 * ve profile göre açılış etiketi ön eki (thinking açıkken) ya da boş düşünce
 * bloğu (kapalıyken) eklenir.
 */
export function renderPrompt(messages: ChatMessage[], profile: LocalModelProfile): string {
  const parts: string[] = [];
  for (const m of messages) {
    const text = contentText(m.content);
    if (m.role === "system") {
      parts.push(`<|im_start|>system\n${text}<|im_end|>\n`);
    } else if (m.role === "user") {
      parts.push(`<|im_start|>user\n${text}<|im_end|>\n`);
    } else if (m.role === "assistant") {
      let body = text;
      if (m.tool_calls && m.tool_calls.length > 0) {
        const calls = m.tool_calls
          .map((c) => {
            let args = c.function.arguments ?? "{}";
            try {
              args = JSON.stringify(JSON.parse(args));
            } catch {
              /* ham metin kalır */
            }
            return `<tool_call>\n{"tool":"${c.function.name}","args":${args}}\n</tool_call>`;
          })
          .join("\n");
        body = body ? `${body}\n${calls}` : calls;
      }
      parts.push(`<|im_start|>assistant\n${body}<|im_end|>\n`);
    } else {
      // tool: kullanıcı turu olarak geri verilir
      parts.push(
        `<|im_start|>user\n<tool_response name="${m.name ?? "tool"}">\n${text}\n</tool_response><|im_end|>\n`,
      );
    }
  }
  parts.push(
    profile.promptThinkPrefix
      ? `<|im_start|>assistant\n${profile.reasoningOpenTag}\n`
      : `<|im_start|>assistant\n${profile.thinkingDisabledMarker}`,
  );
  return parts.join("");
}

/**
 * Tool çağrısı grameri + (thinking açıkken) düşünce prelude'u.
 * Prelude: `root ::= think-prelude call-array`; gövde sınırlı sayıda
 * karakter (`think-char{0,1999}`), kapanış etiketi, ardından ws.
 * Kapanış etiketi dışındaki `</` gövdede yasaktır, böylece prelude erken
 * kapanıp yarım bir düşünce bloğu modelin ağzında bırakılmaz.
 */
export function buildLocalGrammar(tools: ToolSpec[], profile: LocalModelProfile): string {
  const base = buildToolCallGrammar(tools);
  if (!profile.thinkPrelude) return base;
  const rootLine = "root ::= think-prelude call-array";
  const withRoot = base.replace(/^root ::= .*$/m, rootLine);
  const close = `"${profile.reasoningCloseTag.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const prelude = [
    `think-prelude ::= think-body ${close} ws`,
    `think-body ::= think-char{0,${GRAMMAR_THINK_BUDGET_CHARS}}`,
    `think-char ::= [^<] | "<" [^/]`,
  ].join("\n");
  return `${withRoot.trimEnd()}\n${prelude}\n`;
}

/**
 * Metni reasoning + gövde olarak ikiye ayırır: kapanış etiketi varsa ondan
 * öncesi düşünce (varsa açılış etiketi kırpılır), sonrası gövdedir.
 * Etiket yoksa reasoning boş kalır, tamamı gövdedir.
 */
export function splitReasoning(
  text: string,
  openTag = "<think>",
  closeTag = "</think>",
): { reasoning: string; body: string } {
  const closeIdx = closeTag ? text.indexOf(closeTag) : -1;
  if (closeIdx < 0) return { reasoning: "", body: text.trim() };
  let reasoning = text.slice(0, closeIdx);
  if (openTag && reasoning.startsWith(openTag)) reasoning = reasoning.slice(openTag.length);
  return { reasoning: reasoning.trim(), body: text.slice(closeIdx + closeTag.length).trim() };
}

interface LocalCall {
  tool: string;
  args: Record<string, unknown>;
}

/** Gramerli çıktının gövdesini çağrı dizisine çevirir; dizi değilse null. */
function parseCallArray(body: string): LocalCall[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const calls: LocalCall[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const tool = typeof record.tool === "string" ? record.tool : "";
    if (!tool) return null;
    const args =
      record.args && typeof record.args === "object" && !Array.isArray(record.args)
        ? (record.args as Record<string, unknown>)
        : {};
    calls.push({ tool, args });
  }
  return calls;
}

/** Çağrı dizisini olaylara çevirir: reply/finish metne, diğerleri tool_call'a. */
function callEvents(calls: LocalCall[]): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  const texts: string[] = [];
  const toolCalls: Array<{ id: string; name: string; args: string }> = [];
  calls.forEach((call, index) => {
    if (call.tool === "reply") {
      const value = call.args.text;
      if (typeof value === "string" && value) texts.push(value);
      return;
    }
    if (call.tool === "finish") {
      const value = call.args.summary ?? call.args.text;
      if (typeof value === "string" && value) texts.push(value);
      return;
    }
    toolCalls.push({ id: `call_local_${index}`, name: call.tool, args: JSON.stringify(call.args) });
  });
  for (const text of texts) events.push({ type: "text_delta", text });
  toolCalls.forEach((call, index) => {
    events.push({
      type: "tool_call",
      index,
      id: call.id,
      name: call.name,
      argumentsDelta: call.args,
    });
  });
  events.push({ type: "finish", finishReason: toolCalls.length > 0 ? "tool_calls" : "stop" });
  return events;
}

/** Yerel akış ayrıştırıcı ayarları. */
export interface LocalParserOptions {
  /** Düşünce kapanış etiketi (profilden); boşsa düşünce bloğu aranmaz. */
  closeTag: string;
  /** Düşünce açılış etiketi; reasoning metninden kırpılır. */
  openTag?: string;
  /** Gövde JSON çağrı dizisi mi (tool turu) yoksa serbest metin mi? */
  arrayBody: boolean;
}

/**
 * /completion akışını parça parça işler:
 * - düşünce bloğu kapanış etiketi görülene kadar tamponlanır ve tek
 *   reasoning_delta olarak verilir (gramerde en fazla 1999 karakter),
 * - kapanış etiketi bölünmüş gelse de (chunk sınırı) doğru ayrılır,
 * - kapanış etiketinden sonra gövde: tool turunda çağrı dizisi tamamlanmayı
 *   bekler, sohbet turunda metin parça parça akar,
 * - kapanış etiketi hiç gelmezse tüm çıktı gövde sayılır (splitReasoning ile aynı).
 */
export class LocalCompletionParser {
  private raw = "";
  private cursor = 0;
  private thinkClosed: boolean;
  private textStarted = false;

  constructor(private readonly opts: LocalParserOptions) {
    this.thinkClosed = !opts.closeTag;
  }

  /** Yeni içerik parçası; işlenmeye hazır olayları döndürür. */
  push(chunk: string): ProviderEvent[] {
    if (!chunk) return [];
    this.raw += chunk;
    return this.step(false);
  }

  /** Akış bitti: kalan tamponu boşaltır, gerekirse finish olayını üretir. */
  finish(): ProviderEvent[] {
    return this.step(true);
  }

  private step(final: boolean): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    if (!this.thinkClosed) {
      const idx = this.raw.indexOf(this.opts.closeTag);
      if (idx < 0) {
        if (!final) return events;
        // Kapanış etiketi hiç gelmedi: splitReasoning gibi tamamı gövdedir.
        this.thinkClosed = true;
        this.cursor = 0;
      } else {
        const reasoning = this.reasoningText(this.raw.slice(0, idx));
        this.thinkClosed = true;
        this.cursor = idx + this.opts.closeTag.length;
        if (reasoning) events.push({ type: "reasoning_delta", text: reasoning });
      }
    }
    if (this.opts.arrayBody) {
      if (final) events.push(...this.finishArray());
      return events;
    }
    events.push(...this.drainText(final));
    if (final) events.push({ type: "finish", finishReason: "stop" });
    return events;
  }

  private reasoningText(text: string): string {
    const open = this.opts.openTag ?? "";
    const body = open && text.startsWith(open) ? text.slice(open.length) : text;
    return body.trim();
  }

  /** Sohbet turu: gövdeyi parça parça akıtır (baştaki/sondaki boşluk kırpılır). */
  private drainText(final: boolean): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    if (!this.textStarted) {
      const rest = this.raw.slice(this.cursor);
      this.cursor += rest.length - rest.replace(/^\s+/, "").length;
    }
    let text = this.raw.slice(this.cursor);
    if (!text) return events;
    if (final) text = text.replace(/\s+$/, "");
    if (text) {
      this.textStarted = true;
      this.cursor += text.length;
      events.push({ type: "text_delta", text });
    }
    return events;
  }

  /** Tool turu: çağrı dizisini ayrıştırır; dizi değilse metin olarak akar. */
  private finishArray(): ProviderEvent[] {
    const body = this.raw.slice(this.cursor).trim();
    const calls = parseCallArray(body);
    if (calls === null) {
      const events: ProviderEvent[] = [];
      if (body) events.push({ type: "text_delta", text: body });
      events.push({ type: "finish", finishReason: "stop" });
      return events;
    }
    return callEvents(calls);
  }
}

async function* localCompletion(
  req: CompletionRequest,
  options: { grammar: boolean; thinking: boolean },
): AsyncGenerator<ProviderEvent> {
  const profile = detectLocalProfile(req.model, options.thinking);
  const prompt = renderPrompt(req.messages, profile);
  const useGrammar = options.grammar && req.tools.length > 0;
  const grammar = useGrammar ? buildLocalGrammar(req.tools, profile) : undefined;

  const url = completionUrl(req.baseUrl);
  const body: Record<string, unknown> = {
    prompt,
    stream: true,
    cache_prompt: true,
    id_slot: LOCAL_SLOT_ID,
    ...(grammar ? { grammar } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  };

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
    throw new ProviderError(`Yerel sağlayıcıya bağlanılamadı (${url}): ${(err as Error).message}`, 0, "");
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ProviderError(`Yerel sağlayıcı hatası ${res.status}: ${text.slice(0, 500)}`, res.status, text);
  }

  const parser = new LocalCompletionParser({
    closeTag: profile.reasoningCloseTag,
    openTag: profile.reasoningOpenTag,
    arrayBody: req.tools.length > 0,
  });

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await res.json()) as any;
    if (json.error) {
      throw new ProviderError(
        typeof json.error === "string" ? json.error : String(json.error.message ?? "hata"),
        res.status,
        "",
      );
    }
    const content = typeof json.content === "string" ? json.content : "";
    for (const ev of parser.push(content)) yield ev;
  } else {
    if (!res.body) throw new ProviderError("Yerel sağlayıcı yanıt gövdesi boş", res.status, "");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const handleLine = (rawLine: string): ProviderEvent[] => {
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
        throw new ProviderError(
          typeof json.error === "string" ? json.error : String(json.error.message ?? "hata"),
          res.status,
          data,
        );
      }
      if (typeof json.content === "string") return parser.push(json.content);
      return [];
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        for (const ev of handleLine(line)) yield ev;
      }
    }
    if (buffer.trim()) {
      for (const ev of handleLine(buffer)) yield ev;
    }
  }

  for (const ev of parser.finish()) yield ev;
}

/**
 * Yerel llama-server sağlayıcısı. Loopback adreslerde /completion ucunu
 * kullanır ve `grammar` seçeneği açıksa isteğe botun izinli tool listesinden
 * üretilen GBNF gramerini ekler; uzak adreslerde (veya fallback sırasında bir
 * bulut modeline geçildiğinde) normal chat/completions akışına döner.
 */
export function createLocalProvider(options: { grammar: boolean; thinking: boolean }): ProviderFn {
  return async function* provider(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    if (!isLoopbackBaseUrl(req.baseUrl)) {
      yield* streamCompletion(req);
      return;
    }
    yield* localCompletion(req, options);
  };
}
