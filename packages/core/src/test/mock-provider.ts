import { chunks, type ScriptTurn } from "./helpers";

export interface MockProvider {
  url: string;
  requests: any[];
  stop: () => void;
  setTurns: (turns: ScriptTurn[]) => void;
}

/**
 * OpenAI uyumlu /v1/chat/completions sağlayıcısını taklit eden gerçek HTTP sunucusu.
 * Sunucu 0.0.0.0'a bağlanır ve adres olarak 127.0.0.2 verilir: bu adres
 * isLoopbackBaseUrl() kapsamı dışında olduğu için testler uzak sağlayıcı
 * yolunu (chat/completions) çalıştırır.
 * SSE parçalarını bilinçli olarak bölerek gönderir (tool call argümanları birden fazla chunk).
 */
export function startMockProvider(initialTurns: ScriptTurn[]): MockProvider {
  let turns = initialTurns;
  let index = 0;
  const requests: any[] = [];

  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = await req.json();
      requests.push(body);
      const turn = turns[Math.min(index, turns.length - 1)];
      index += 1;
      if (!turn) {
        return new Response(JSON.stringify({ error: { message: "no scripted turn" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (turn.error) {
        return new Response(JSON.stringify({ error: { message: turn.error } }), {
          status: turn.error === "bad request" ? 400 : 500,
          headers: { "content-type": "application/json" },
        });
      }

      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (turn.delayMs) await Bun.sleep(turn.delayMs);
          const send = (obj: unknown) =>
            controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          if (turn.reasoning) {
            for (const piece of chunks(turn.reasoning)) {
              send({ choices: [{ delta: { reasoning_content: piece } }] });
            }
          }
          if (turn.text) {
            for (const piece of chunks(turn.text, 4)) {
              send({ choices: [{ delta: { content: piece } }] });
            }
          }
          (turn.toolCalls ?? []).forEach((tc, idx) => {
            const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
            const mid = Math.max(1, Math.floor(args.length / 2));
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        id: tc.id ?? `call_${index}_${idx}`,
                        type: "function",
                        function: { name: tc.name, arguments: args.slice(0, mid) },
                      },
                    ],
                  },
                },
              ],
            });
            if (args.slice(mid)) {
              send({
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: idx, function: { arguments: args.slice(mid) } }],
                    },
                  },
                ],
              });
            }
          });
          const finishReason =
            turn.finishReason ?? (turn.toolCalls?.length ? "tool_calls" : "stop");
          send({ choices: [{ delta: {}, finish_reason: finishReason }] });
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });

      return new Response(stream, {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    },
  });

  return {
    url: `http://127.0.0.2:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
    setTurns(next) {
      turns = next;
      index = 0;
    },
  };
}

/** SSE yanıt gövdesini olay dizisine çevirir. */
export function parseSseText(text: string): any[] {
  const events: any[] = [];
  for (const block of text.split(/\n\n/)) {
    for (const line of block.split(/\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try {
        events.push(JSON.parse(data));
      } catch {
        /* yoksay */
      }
    }
  }
  return events;
}

/** SSE akışını okur; her olayda callback çağırır (onay POST'u gibi ara işlemler için). */
export async function readSse(
  res: Response,
  onEvent?: (ev: any) => void | Promise<void>,
): Promise<any[]> {
  const events: any[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = async (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    try {
      const ev = JSON.parse(data);
      events.push(ev);
      if (onEvent) await onEvent(ev);
    } catch {
      /* yoksay */
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      await handleLine(line);
    }
  }
  if (buffer.trim()) await handleLine(buffer);
  return events;
}
