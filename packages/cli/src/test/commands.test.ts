import { afterEach, describe, expect, test } from "bun:test";
import { UlaqClient } from "../client";
import {
  durumCommand,
  onaylaCommand,
  reddetCommand,
  runBotCommand,
  type CommandIO,
} from "../commands";
import { resolveServerAddress } from "../server-url";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface Captured {
  method: string;
  url: string;
  body: any;
}

function captureIo(): { io: CommandIO; out: () => string; err: () => string } {
  let outText = "";
  let errText = "";
  return {
    io: {
      out: (text) => {
        outText += text;
      },
      err: (text) => {
        errText += text;
      },
    },
    out: () => outText,
    err: () => errText,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(lines: unknown[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const ev of lines) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("uzak CLI komutları (mock fetch)", () => {
  test("durum GET /api/bots ve /api/approvals çağırır, durumları ve onayları yazar", async () => {
    const calls: Captured[] = [];
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = String(input);
      calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith("/api/bots")) {
        return jsonResponse({
          bots: [
            { id: "ulaq", name: "Ulaq", status: "bosta", enabled: true },
            { id: "kodcu", name: "Kodcu", status: "onay_bekliyor", enabled: true },
          ],
        });
      }
      if (url.endsWith("/api/approvals")) {
        return jsonResponse({
          approvals: [
            {
              id: "apr_123",
              sessionId: "s1",
              botId: "kodcu",
              botName: "Kodcu",
              tool: "terminal",
              args: { command: "rm -rf x" },
              description: "Komut çalıştır: rm -rf x",
              createdAt: Date.UTC(2026, 0, 2, 3, 4),
            },
          ],
        });
      }
      return jsonResponse({ error: "yok" }, 404);
    }) as any;

    const { io, out, err } = captureIo();
    const code = await durumCommand(new UlaqClient("http://127.0.0.1:4317"), io);
    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(out()).toContain("Bot durumu:");
    expect(out()).toContain("Ulaq — boşta");
    expect(out()).toContain("Kodcu — onay bekliyor");
    expect(out()).toContain("Bekleyen onaylar (1):");
    expect(out()).toContain("apr_123");
    expect(out()).toContain("ulaq onayla apr_123");
    expect(calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual([
      "GET http://127.0.0.1:4317/api/approvals",
      "GET http://127.0.0.1:4317/api/bots",
    ]);
  });

  test("onayla POST /api/approvals/:id gövdesini doğru gönderir", async () => {
    const calls: Captured[] = [];
    globalThis.fetch = (async (input: any, init: any = {}) => {
      calls.push({
        method: init.method ?? "GET",
        url: String(input),
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return jsonResponse({ ok: true });
    }) as any;
    const client = new UlaqClient("http://127.0.0.1:4317");

    const a = captureIo();
    expect(await onaylaCommand(client, "apr_1", {}, a.io)).toBe(0);
    expect(a.out()).toContain("Onay verildi: apr_1");

    const b = captureIo();
    expect(await onaylaCommand(client, "apr_2", { remember: true }, b.io)).toBe(0);
    expect(b.out()).toContain("Onay verildi: apr_2");

    expect(calls).toEqual([
      {
        method: "POST",
        url: "http://127.0.0.1:4317/api/approvals/apr_1",
        body: { approved: true },
      },
      {
        method: "POST",
        url: "http://127.0.0.1:4317/api/approvals/apr_2",
        body: { approved: true, remember: true },
      },
    ]);
  });

  test("reddet POST /api/approvals/:id gövdesini approved:false ile gönderir", async () => {
    const calls: Captured[] = [];
    globalThis.fetch = (async (input: any, init: any = {}) => {
      calls.push({
        method: init.method ?? "GET",
        url: String(input),
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return jsonResponse({ ok: true });
    }) as any;

    const { io, out } = captureIo();
    const code = await reddetCommand(new UlaqClient("http://127.0.0.1:4317"), "apr_9", io);
    expect(code).toBe(0);
    expect(out()).toContain("Reddedildi: apr_9");
    expect(calls).toEqual([
      {
        method: "POST",
        url: "http://127.0.0.1:4317/api/approvals/apr_9",
        body: { approved: false },
      },
    ]);
  });

  test("run botId ve görevi /api/chat'e SSE olarak gönderir; akışı ve onay ipucunu yazar", async () => {
    let sentBody: any = null;
    let sentUrl = "";
    globalThis.fetch = (async (input: any, init: any = {}) => {
      sentUrl = String(input);
      sentBody = JSON.parse(init.body);
      return sseResponse([
        { type: "session", sessionId: "s-new" },
        { type: "text_delta", text: "Mer" },
        { type: "text_delta", text: "haba" },
        { type: "tool_call_start", id: "c1", name: "terminal", args: { command: "echo hi" } },
        { type: "approval_request", id: "apr_5", tool: "terminal", description: "Komutu çalıştır" },
        { type: "tool_result", id: "c1", name: "terminal", output: "hi", isError: false, summary: "ok" },
        { type: "done", sessionId: "s-new", text: "Merhaba", turns: 2, stopReason: "complete" },
      ]);
    }) as any;

    const { io, out, err } = captureIo();
    const code = await runBotCommand(
      new UlaqClient("http://127.0.0.1:4317"),
      { bot: "kodcu", task: "testleri çalıştır" },
      io,
    );
    expect(code).toBe(0);
    expect(err()).toBe("");
    expect(sentUrl).toBe("http://127.0.0.1:4317/api/chat");
    expect(sentBody).toEqual({
      message: "testleri çalıştır",
      botId: "kodcu",
      autoApprove: false,
    });
    expect(out()).toContain("Merhaba");
    expect(out()).toContain("[tool] terminal");
    expect(out()).toContain("Onay gerekiyor (apr_5)");
    expect(out()).toContain("ulaq onayla apr_5");
    expect(out()).toContain("ulaq reddet apr_5");
    expect(out()).toContain("✓ ok");
  });

  test("run --yes autoApprove true ve model/session alanlarını gövdeye ekler", async () => {
    let sentBody: any = null;
    globalThis.fetch = (async (_input: any, init: any = {}) => {
      sentBody = JSON.parse(init.body);
      return sseResponse([{ type: "text_delta", text: "tamam" }]);
    }) as any;
    const { io } = captureIo();
    const code = await runBotCommand(
      new UlaqClient("http://127.0.0.1:4317"),
      {
        bot: "ulaq",
        task: "selam",
        autoApprove: true,
        model: "m1",
        sessionId: "s1",
      },
      io,
    );
    expect(code).toBe(0);
    expect(sentBody).toEqual({
      message: "selam",
      botId: "ulaq",
      autoApprove: true,
      model: "m1",
      sessionId: "s1",
    });
  });

  test("SSE error olayı hata kodu döndürür ama stack basmaz", async () => {
    globalThis.fetch = (async () =>
      sseResponse([{ type: "error", message: "Bilinmeyen bot: yok" }])) as any;
    const { io, out, err } = captureIo();
    const code = await runBotCommand(
      new UlaqClient("http://127.0.0.1:4317"),
      { bot: "yok", task: "dene" },
      io,
    );
    expect(code).toBe(1);
    expect(out()).toContain("Hata: Bilinmeyen bot: yok");
    expect(err()).toBe("");
  });

  test("run TTY modunda spinner satırı, alt agent ağacı ve fiş basar", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        { type: "bot_start", botId: "arastirmaci", botName: "Araştırmacı", botIndex: 0, botTotal: 1 },
        { type: "turn_start", turn: 1 },
        { type: "tool_call_start", id: "c1", name: "web_search", args: { query: "bun" } },
        { type: "tool_result", id: "c1", name: "web_search", output: "uzun", isError: false, summary: "3 sonuç" },
        { type: "subagent_start", id: "s1", role: "kodcu", task: "yaz" },
        { type: "subagent_done", id: "s1", role: "kodcu", ok: true, turns: 1, summary: "ok" },
        { type: "text_delta", text: "Hazır" },
        { type: "done", sessionId: "s", text: "Hazır", turns: 1, stopReason: "complete" },
      ])) as any;
    const { io, out } = captureIo();
    const code = await runBotCommand(new UlaqClient("http://127.0.0.1:4317"), { bot: "arastirmaci", task: "ara" }, io, {
      tty: true,
    });
    expect(code).toBe(0);
    const text = out();
    // bot varsayılanı searching, tool searching, kodcu writing; ağaç canlı bölgede yeniden çizilir
    expect(text).toContain("\r●··· tur 1\x1b[K");
    expect(text).toContain('\r●··· web_search "bun"\x1b[K');
    expect(text).toContain("\r\x1b[K  ✓ 3 sonuç\n");
    expect(text).toContain("Ulaq\n└─ kodcu (writing) █   \n");
    expect(text).toContain("Ulaq\n└─ kodcu ✓ 0sn\n");
    expect(text).toContain("Hazır\n");
    expect(text).toContain("┌─ Ulaq fişi");
    expect(text).toContain("│ Bot: arastirmaci");
    expect(text).toContain("│ Tool: 1 (web_search ×1)");
    expect(text).toContain("│ Alt agent: 1 (kodcu ✓)");
    expect(text).not.toContain("[tool]");
  });

  test("run (TTY değil) görev bitince fiş basar", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        { type: "tool_call_start", id: "c1", name: "read_file", args: { path: "a" } },
        { type: "tool_result", id: "c1", name: "read_file", output: "içerik", isError: false, summary: "ok" },
        { type: "done", sessionId: "s", text: "bitti", turns: 1, stopReason: "max_turns", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
      ])) as any;
    const { io, out } = captureIo();
    const code = await runBotCommand(new UlaqClient("http://127.0.0.1:4317"), { bot: "testci", task: "t" }, io, {
      tty: false,
    });
    expect(code).toBe(0);
    expect(out()).toContain("[tool] read_file {\"path\":\"a\"}");
    expect(out()).toContain("  ✓ ok");
    expect(out()).toContain("(tur bütçesi doldu: 1 tur)");
    expect(out()).toContain("│ Bot: testci");
    expect(out()).toContain("│ Tool: 1 (read_file ×1)");
    expect(out()).toContain("│ Token: 15 (girdi 10 · çıktı 5)");
    expect(out()).toContain("│ Durum: tur bütçesi doldu");
    expect(out()).not.toContain("\x1b");
  });

  test("sunucu kapalıysa anlaşılır Türkçe hata verir (stack trace yok)", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Unable to connect");
    }) as any;
    const client = new UlaqClient("http://127.0.0.1:1");
    const durumIo = captureIo();
    expect(await durumCommand(client, durumIo.io)).toBe(1);
    expect(durumIo.err()).toContain("Ulaq sunucusuna bağlanılamadı (http://127.0.0.1:1)");
    expect(durumIo.err()).toContain("ulaq serve");
    expect(durumIo.err()).not.toContain("    at ");

    const onayIo = captureIo();
    expect(await onaylaCommand(client, "apr_1", {}, onayIo.io)).toBe(1);
    expect(onayIo.err()).toContain("Ulaq sunucusuna bağlanılamadı");
    expect(onayIo.err()).not.toContain("    at ");

    const runIo = captureIo();
    expect(await runBotCommand(client, { bot: "ulaq", task: "dene" }, runIo.io)).toBe(1);
    expect(runIo.err()).toContain("Ulaq sunucusuna bağlanılamadı");
    expect(runIo.err()).not.toContain("    at ");
  });

  test("404 onay hatası sunucunun Türkçe mesajını gösterir", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Onay isteği bulunamadı" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })) as any;
    const { io, err } = captureIo();
    const code = await reddetCommand(new UlaqClient("http://127.0.0.1:4317"), "yok", io);
    expect(code).toBe(1);
    expect(err()).toContain("Hata: Onay isteği bulunamadı");
  });
});

describe("resolveServerAddress", () => {
  test("--server > ULAQ_URL > --port > config.port sırası", () => {
    const config = { port: 4317 };
    expect(resolveServerAddress(config, {}, {})).toBe("http://127.0.0.1:4317");
    expect(resolveServerAddress({ port: 5000 }, {}, {})).toBe("http://127.0.0.1:5000");
    expect(resolveServerAddress(config, { port: 6000 }, {})).toBe("http://127.0.0.1:6000");
    expect(
      resolveServerAddress(config, { port: 6000 }, { ULAQ_URL: "http://127.0.0.1:7777/" }),
    ).toBe("http://127.0.0.1:7777");
    expect(
      resolveServerAddress(
        config,
        { server: "http://127.0.0.1:8888/", port: 6000 },
        { ULAQ_URL: "http://127.0.0.1:7777/" },
      ),
    ).toBe("http://127.0.0.1:8888");
  });
});
