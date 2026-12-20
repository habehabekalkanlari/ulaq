import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { streamCompletion, type CompletionRequest } from "../provider";
import type { ProviderEvent } from "../types";

interface RecordingServer {
  port: number;
  paths: string[];
  bodies: any[];
  stop: () => void;
}

/**
 * /completion ve /chat/completions uçlarını birlikte sunan, 0.0.0.0'a bağlı
 * test sunucusu. Loopback (127.0.0.1) ve uzak (127.0.0.2) adreslerden aynı
 * porta gidilebilir; böylece yönlendirme farkı gerçek HTTP üzerinden ölçülür.
 */
function startRecordingServer(): RecordingServer {
  const paths: string[] = [];
  const bodies: any[] = [];
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      paths.push(url.pathname);
      const body = await req.json().catch(() => null);
      bodies.push(body);
      if (url.pathname === "/completion") {
        const enc = new TextEncoder();
        const pieces = ['[{"tool":"read_file","args":{"path":"a.ts"}}]'];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) {
              controller.enqueue(
                enc.encode(`data: ${JSON.stringify({ content: piece, stop: false })}\n\n`),
              );
            }
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ content: "", stop: true })}\n\n`),
            );
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname.endsWith("/chat/completions")) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: "uzak cevap" } }],
                })}\n\n`,
              ),
            );
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: "stop" }],
                })}\n\n`,
              ),
            );
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    port: server.port ?? 0,
    paths,
    bodies,
    stop: () => server.stop(true),
  };
}

async function collect(gen: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

const tools: CompletionRequest["tools"] = [
  {
    name: "read_file",
    description: "dosya oku",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
];

describe("streamCompletion yerel/uzak yönlendirmesi", () => {
  let server: RecordingServer;

  beforeEach(() => {
    server = startRecordingServer();
  });
  afterEach(() => {
    server.stop();
  });

  function request(baseUrl: string, reqTools: CompletionRequest["tools"]): CompletionRequest {
    return {
      baseUrl,
      apiKey: "",
      model: "qwen3-8b",
      messages: [
        { role: "system", content: "sistem" },
        { role: "user", content: "a.ts dosyasını oku" },
      ],
      tools: reqTools,
    };
  }

  test("loopback + tool varsa /completion'a grammar alanıyla gidilir", async () => {
    const events = await collect(
      streamCompletion(request(`http://127.0.0.1:${server.port}/v1`, tools)),
    );
    expect(server.paths).toEqual(["/completion"]);
    const body = server.bodies[0];
    expect(typeof body.grammar).toBe("string");
    expect(body.grammar).toContain("read_file");
    expect(body.prompt).toContain("<|im_start|>assistant");
    expect(events.some((e) => e.type === "tool_call")).toBe(true);
  });

  test("uzak adreste /completion kullanılmaz, chat/completions'a gidilir", async () => {
    const events = await collect(
      streamCompletion(request(`http://127.0.0.2:${server.port}/v1`, tools)),
    );
    expect(server.paths).toEqual(["/v1/chat/completions"]);
    expect(server.bodies[0].grammar).toBeUndefined();
    expect(server.bodies[0].tools?.length).toBe(1);
    const text = events
      .filter((e) => e.type === "text_delta")
      .map((e: any) => e.text)
      .join("");
    expect(text).toBe("uzak cevap");
  });

  test("loopback + toolsuz çağrı chat/completions yolunda kalır", async () => {
    const events = await collect(
      streamCompletion(request(`http://127.0.0.1:${server.port}/v1`, [])),
    );
    expect(server.paths).toEqual(["/v1/chat/completions"]);
    expect(server.bodies[0].prompt).toBeUndefined();
    const text = events
      .filter((e) => e.type === "text_delta")
      .map((e: any) => e.text)
      .join("");
    expect(text).toBe("uzak cevap");
  });
});
