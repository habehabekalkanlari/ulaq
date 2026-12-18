import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ProviderError,
  serializeMessages,
  serializeTools,
  streamCompletion,
} from "../provider";
import { parseSseText, startMockProvider, type MockProvider } from "./mock-provider";
import { tempDir, testConfig } from "./helpers";
import { loadConfig } from "../config";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

describe("serializeMessages / serializeTools", () => {
  test("assistant tool_calls, tool rolü ve multimodal içerik doğru serileşir", () => {
    const msgs = serializeMessages([
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "bak" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] },
      {
        role: "assistant",
        content: null,
        reasoning: "iç düşünce",
        tool_calls: [{ id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", name: "list_files", content: "a.txt" },
    ]);
    expect(msgs[0]).toEqual({ role: "system", content: "sys" });
    expect(Array.isArray(msgs[1].content)).toBe(true);
    expect(msgs[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } }],
    });
    expect((msgs[2] as any).reasoning).toBeUndefined();
    expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "c1", name: "list_files", content: "a.txt" });
  });

  test("tool şemaları OpenAI function formatına çevrilir", () => {
    const tools = serializeTools([
      { name: "t", description: "d", parameters: { type: "object" } },
    ]);
    expect(tools).toEqual([
      { type: "function", function: { name: "t", description: "d", parameters: { type: "object" } } },
    ]);
  });
});

describe("streamCompletion", () => {
  let mock: MockProvider;
  let home: string;
  let work: string;
  let cleanup: () => void;

  beforeEach(() => {
    const a = tempDir("ulaq-home-");
    const b = tempDir("ulaq-cwd-");
    home = a.dir;
    work = b.dir;
    cleanup = () => {
      a.cleanup();
      b.cleanup();
    };
    mock = startMockProvider([]);
  });
  afterEach(() => {
    mock.stop();
    cleanup();
  });

  test("SSE stream'inden reasoning, metin ve parçalı tool call olaylarını toplar", async () => {
    mock.setTurns([
      {
        reasoning: "önce düşünüyorum",
        text: "Merhaba dünya",
        toolCalls: [{ id: "call_x", name: "read_file", arguments: { path: "a.txt" } }],
      },
    ]);
    const req = {
      baseUrl: mock.url + "/",
      apiKey: "test-key",
      model: "mock-model",
      messages: [{ role: "user" as const, content: "selam" }],
      tools: [{ name: "read_file", description: "oku", parameters: { type: "object" }, execute: async () => ({ output: "" }) }],
    };
    const events = [];
    for await (const ev of streamCompletion(req)) events.push(ev);

    const reasoning = events.filter((e) => e.type === "reasoning_delta").map((e: any) => e.text).join("");
    const text = events.filter((e) => e.type === "text_delta").map((e: any) => e.text).join("");
    expect(reasoning).toBe("önce düşünüyorum");
    expect(text).toBe("Merhaba dünya");

    const callEvents = events.filter((e) => e.type === "tool_call") as any[];
    expect(callEvents.length).toBeGreaterThanOrEqual(2);
    expect(callEvents[0].id).toBe("call_x");
    expect(callEvents[0].name).toBe("read_file");
    const args = callEvents.map((e) => e.argumentsDelta ?? "").join("");
    expect(JSON.parse(args)).toEqual({ path: "a.txt" });
    expect(events.at(-1)).toMatchObject({ type: "finish", finishReason: "tool_calls" });

    // gönderilen istek doğru
    const sent = mock.requests[0];
    expect(sent.model).toBe("mock-model");
    expect(sent.stream).toBe(true);
    expect(sent.messages).toEqual([{ role: "user", content: "selam" }]);
    expect(sent.tools[0].function.name).toBe("read_file");
  });

  test("Authorization başlığı gönderilir, apiKey boşsa gönderilmez", async () => {
    mock.setTurns([{ text: "ok" }]);
    let headers: Headers | null = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      headers = new Headers(init?.headers);
      return originalFetch(input, init);
    }) as any;
    try {
      for await (const _ of streamCompletion({
        baseUrl: mock.url,
        apiKey: "secret-token",
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools: [],
      })) {
        /* tüket */
      }
      expect(headers!.get("authorization")).toBe("Bearer secret-token");
      expect(headers!.get("content-type")).toBe("application/json");

      headers = null;
      for await (const _ of streamCompletion({
        baseUrl: mock.url,
        apiKey: "",
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools: [],
      })) {
        /* tüket */
      }
      expect(headers!.get("authorization")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HTTP hata yanıtı ProviderError fırlatır", async () => {
    mock.setTurns([{ error: "bad request" }]);
    let caught: any;
    try {
      for await (const _ of streamCompletion({
        baseUrl: mock.url,
        apiKey: "",
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools: [],
      })) {
        /* tüket */
      }
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught.status).toBe(400);
    expect(caught.message).toContain("bad request");
  });

  test("bağlanılamayan sunucu anlaşılır ProviderError verir", async () => {
    let caught: any;
    try {
      for await (const _ of streamCompletion({
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "",
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools: [],
      })) {
        /* tüket */
      }
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught.status).toBe(0);
    expect(caught.message).toContain("bağlanılamadı");
  });

  test("stream=true isteğine JSON dönen sunucu da desteklenir (non-stream fallback)", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Tek parça cevap",
                  tool_calls: [
                    { id: "c9", type: "function", function: { name: "list_files", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const events = [];
      for await (const ev of streamCompletion({
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "",
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tools: [],
      })) {
        events.push(ev);
      }
      expect(events.some((e: any) => e.type === "text_delta" && e.text === "Tek parça cevap")).toBe(true);
      expect(events.some((e: any) => e.type === "tool_call" && e.name === "list_files")).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: "finish", finishReason: "tool_calls" });
    } finally {
      server.stop(true);
    }
  });

  test("parseSseText yardımcı testi ve config'den sağlayıcı çözümü", () => {
    expect(parseSseText('data: {"a":1}\n\ndata: {"b":2}\n\n')).toEqual([{ a: 1 }, { b: 2 }]);
    writeFileSync(
      join(home, "config.yaml"),
      `base_url: ${mock.url}\nmodel: mock-model\n`,
    );
    process.env.ULAQ_HOME = home;
    const config = loadConfig({ cwd: work });
    expect(testConfig(home, work).model).toBe("test-model");
    expect(config.base_url).toBe(mock.url);
    delete process.env.ULAQ_HOME;
  });
});
