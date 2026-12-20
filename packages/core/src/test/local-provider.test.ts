import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildLocalGrammar,
  completionUrl,
  createLocalProvider,
  detectLocalProfile,
  QWEN_PLAIN_PROFILE,
  QWEN_THINK_PROFILE,
  renderPrompt,
  splitReasoning,
  isLoopbackBaseUrl,
} from "../local-provider";
import { buildToolCallGrammar } from "../grammar";
import type { CompletionRequest, ToolSpec } from "../provider";
import type { ProviderEvent } from "../types";
import { parseGbnf } from "./gbnf-check";

const tools: ToolSpec[] = [
  {
    name: "read_file",
    description: "dosya oku",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "terminal",
    description: "komut çalıştır",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

interface CompletionServer {
  url: string;
  requests: any[];
  reply: (content: string) => void;
  stop: () => void;
}

function startCompletionServer(): CompletionServer {
  let nextContent = "";
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/completion") {
        return new Response("not found", { status: 404 });
      }
      const body = await req.json();
      requests.push(body);
      const enc = new TextEncoder();
      const pieces = nextContent.match(/.{1,8}/gs) ?? [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) {
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ content: piece, stop: false })}\n\n`),
            );
          }
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({ content: "", stop: true, tokens_predicted: 10 })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    reply: (content: string) => {
      nextContent = content;
    },
    stop: () => server.stop(true),
  };
}

async function collect(gen: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("completionUrl", () => {
  test("/v1 ile biten base_url kök /completion adresine gider", () => {
    expect(completionUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/completion");
    expect(completionUrl("http://127.0.0.1:8080/v1/")).toBe("http://127.0.0.1:8080/completion");
    expect(completionUrl("http://localhost:8080")).toBe("http://localhost:8080/completion");
  });

  test("isLoopbackBaseUrl yerel adresleri tanır", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:8080/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
  });
});

describe("model profili", () => {
  test("qwen modelleri Qwen profiline düşer", () => {
    expect(detectLocalProfile("qwen3-8b", true)).toBe(QWEN_THINK_PROFILE);
    expect(detectLocalProfile("qwen3-8b", false)).toBe(QWEN_PLAIN_PROFILE);
    expect(detectLocalProfile("Qwen2.5-Coder-7B-Instruct", true)).toBe(QWEN_THINK_PROFILE);
  });

  test("bilinmeyen model düz profildir", () => {
    expect(detectLocalProfile("llama-3.1-8b-instruct", true)).toBe(QWEN_PLAIN_PROFILE);
  });
});

describe("prompt biçimi (Qwen3)", () => {
  const messages = [
    { role: "system" as const, content: "sistem" },
    { role: "user" as const, content: "merhaba" },
  ];

  test("thinking açıkken assistant açılışından sonra  thinking ön eki eklenir", () => {
    const prompt = renderPrompt(messages, QWEN_THINK_PROFILE);
    expect(prompt).toContain("<|im_start|>system\nsistem<|im_end|>");
    expect(prompt).toContain("<|im_start|>user\nmerhaba<|im_end|>");
    expect(prompt.endsWith("<|im_start|>assistant\n<think>\n")).toBe(true);
  });

  test("thinking kapalıyken boş ve kapatılmış düşünce bloğu eklenir", () => {
    const prompt = renderPrompt(messages, QWEN_PLAIN_PROFILE);
    expect(prompt.endsWith("<|im_start|>assistant\n<think>\n\n</think>\n\n")).toBe(true);
  });

  test("tool sonuçları promptta user turu olarak yer alır", () => {
    const prompt = renderPrompt(
      [
        ...messages,
        {
          role: "assistant" as const,
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function" as const,
              function: { name: "read_file", arguments: '{"path":"a.ts"}' },
            },
          ],
        },
        {
          role: "tool" as const,
          tool_call_id: "call_1",
          name: "read_file",
          content: "dosya içeriği",
        },
      ],
      QWEN_PLAIN_PROFILE,
    );
    expect(prompt).toContain("read_file");
    expect(prompt).toContain("dosya içeriği");
    // assistant tool_calls turu + sonda assistant acilisi = 2 eslesme, split -> 3
expect(prompt.split("<|im_start|>assistant").length).toBe(3);
  });
});

describe("gramer + düşünce prelude", () => {
  test("düz profilde gramer buildToolCallGrammar ile aynıdır", () => {
    expect(buildLocalGrammar(tools, QWEN_PLAIN_PROFILE)).toBe(buildToolCallGrammar(tools));
  });

  test("Qwen thinking profilinde kök think-prelude + call-array olur", () => {
    const grammar = buildLocalGrammar(tools, QWEN_THINK_PROFILE);
    const parsed = parseGbnf(grammar);
    expect(parsed.rules.has("think-prelude")).toBe(true);
    expect(grammar).toContain('root ::= think-prelude call-array');
  });

  test("thinking grameri düşünce bloğu sonrası diziyi kabul eder, </think> olmadan reddeder", () => {
    const grammar = buildLocalGrammar(tools, QWEN_THINK_PROFILE);
    const parsed = parseGbnf(grammar);
    const call = '[{"tool":"read_file","args":{"path":"a.ts"}}]';
    expect(parsed.match(`düşünüyorum</think>\n${call}`)).toBe(true);
    expect(parsed.match(call)).toBe(false);
    // düşünce içindeki '<' tek başına kabul edilir
    expect(parsed.match(`a < b</think>\n${call}`)).toBe(true);
    // kapanış etiketi yerine başka bir etiket kapanış sayılmaz
    expect(parsed.match(`düşünce</other>${call}`)).toBe(false);
  });

  test("thinking gramerinde tool beyaz listesi korunur", () => {
    const grammar = buildLocalGrammar([tools[0]!], QWEN_THINK_PROFILE);
    expect(grammar).not.toContain("call-terminal");
    expect(parseGbnf(grammar).match('düşünce</think>[{"tool":"terminal","args":{"command":"ls"}}]')).toBe(false);
  });
});

describe("splitReasoning", () => {
  test("think bloğunu gövdeden ayırır", () => {
    const out = splitReasoning(" thinking\ndüşündüm\n response\n[1]", " thinking", " response");
    expect(out).toEqual({ reasoning: "düşündüm", body: "[1]" });
  });

  test("think bloğu yoksa gövde olduğu gibi kalır", () => {
    expect(splitReasoning("[1]")).toEqual({ reasoning: "", body: "[1]" });
  });
});
describe("createLocalProvider (/completion + grammar)", () => {
  let server: CompletionServer;

  beforeEach(() => {
    server = startCompletionServer();
  });
  afterEach(() => {
    server.stop();
  });

  function request(overrides: Partial<CompletionRequest> = {}): CompletionRequest {
    return {
      baseUrl: `${server.url}/v1`,
      apiKey: "",
      model: "qwen3-8b",
      messages: [
        { role: "system", content: "sistem" },
        { role: "user", content: "a.ts dosyasını oku" },
      ],
      tools,
      ...overrides,
    };
  }

  test("yerel sağlayıcıda /completion isteğine grammar alanı eklenir", async () => {
    server.reply('</think>\n[{"tool":"read_file","args":{"path":"a.ts"}}]');
    const provider = createLocalProvider({ grammar: true, thinking: true });
    await collect(provider(request()));
    expect(server.requests.length).toBe(1);
    const body = server.requests[0];
    expect(typeof body.grammar).toBe("string");
    expect(body.grammar).toContain('\\"read_file\\"');
    expect(body.grammar).toContain('\\"terminal\\"');
    expect(body.prompt).toContain("<|im_start|>assistant");
    expect(body.prompt.endsWith("<think>\n")).toBe(true);
    expect(body.stream).toBe(true);
  });

  test("grammar kapalıyken /completion isteğinde grammar alanı yoktur", async () => {
    server.reply('</think>\n[{"tool":"read_file","args":{"path":"a.ts"}}]');
    const provider = createLocalProvider({ grammar: false, thinking: true });
    await collect(provider(request()));
    expect(server.requests[0].grammar).toBeUndefined();
  });

  test("tool yoksa (özet çağrısı) grammar gönderilmez", async () => {
    server.reply("özet metni");
    const provider = createLocalProvider({ grammar: true, thinking: true });
    await collect(provider(request({ tools: [] })));
    expect(server.requests[0].grammar).toBeUndefined();
  });

  test("thinking açıkken gramer think prelude içerir", async () => {
    server.reply('</think>\n[{"tool":"read_file","args":{"path":"a.ts"}}]');
    const provider = createLocalProvider({ grammar: true, thinking: true });
    await collect(provider(request()));
    expect(server.requests[0].grammar).toContain("think-prelude");
  });

  test("thinking kapalıyken gramer doğrudan call-array kökü kullanır", async () => {
    server.reply('[{"tool":"read_file","args":{"path":"a.ts"}}]');
    const provider = createLocalProvider({ grammar: true, thinking: false });
    await collect(provider(request()));
    expect(server.requests[0].grammar).not.toContain("think-prelude");
    expect(server.requests[0].grammar).toContain("root ::= call-array");
  });

  test("model çıktısındaki tool çağrıları tool_call olayına çevrilir", async () => {
    server.reply('düşündüm\n</think>\n[{"tool":"read_file","args":{"path":"a.ts"}}]');
    const provider = createLocalProvider({ grammar: true, thinking: true });
    const events = await collect(provider(request()));
    const calls = events.filter((e) => e.type === "tool_call") as any[];
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe("read_file");
    expect(JSON.parse(calls[0].argumentsDelta)).toEqual({ path: "a.ts" });
    const reasoning = events
      .filter((e) => e.type === "reasoning_delta")
      .map((e: any) => e.text)
      .join("");
    expect(reasoning).toBe("düşündüm");
    expect(events.at(-1)).toMatchObject({ type: "finish" });
  });

  test("reply çağrısı metin olayına çevrilir", async () => {
    server.reply('</think>\n[{"tool":"reply","args":{"text":"Merhaba, dosya okunamadı."}}]');
    const provider = createLocalProvider({ grammar: true, thinking: true });
    const events = await collect(provider(request()));
    const text = events
      .filter((e) => e.type === "text_delta")
      .map((e: any) => e.text)
      .join("");
    expect(text).toBe("Merhaba, dosya okunamadı.");
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
  });

  test("finish çağrısı özet metni olarak akar", async () => {
    server.reply('</think>\n[{"tool":"finish","args":{"summary":"İş bitti."}}]');
    const provider = createLocalProvider({ grammar: true, thinking: true });
    const events = await collect(provider(request()));
    const text = events
      .filter((e) => e.type === "text_delta")
      .map((e: any) => e.text)
      .join("");
    expect(text).toBe("İş bitti.");
  });

  test("birden fazla çağrı sırayla tool_call olayına dönüşür", async () => {
    server.reply(
      '</think>\n[{"tool":"read_file","args":{"path":"a.ts"}},{"tool":"terminal","args":{"command":"ls"}}]',
    );
    const provider = createLocalProvider({ grammar: true, thinking: true });
    const events = await collect(provider(request()));
    const calls = events.filter((e) => e.type === "tool_call") as any[];
    expect(calls.map((c) => c.name)).toEqual(["read_file", "terminal"]);
    expect(calls.map((c) => c.index)).toEqual([0, 1]);
  });

  test("gramer dışı bozuk çıktı metin olarak akar, hata fırlatmaz", async () => {
    server.reply("bu JSON değil");
    const provider = createLocalProvider({ grammar: true, thinking: true });
    const events = await collect(provider(request()));
    const text = events
      .filter((e) => e.type === "text_delta")
      .map((e: any) => e.text)
      .join("");
    expect(text).toContain("bu JSON değil");
    expect(events.at(-1)).toMatchObject({ type: "finish" });
  });

  test("uzak sağlayıcıda /completion kullanılmaz, chat/completions'a düşer", async () => {
    const provider = createLocalProvider({ grammar: true, thinking: true });
    // Uzak base_url: /completion sunucusu olmadığı için istek chat/completions'a gider ve bağlantı hatası verir
    const gen = provider({
      ...request(),
      baseUrl: "http://127.0.0.2:1/v1",
    });
    await expect(collect(gen)).rejects.toThrow();
    expect(server.requests.length).toBe(0);
  });
});
