import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startServer, type UlaqServer } from "@ulaq/core";
import {
  readSse,
  startMockProvider,
  type MockProvider,
} from "../../../core/src/test/mock-provider";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { ApiError, UlaqClient } from "../client";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer;
let client: UlaqClient;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mock = startMockProvider([{ text: "istemci cevabı" }]);
  const config = testConfig(home, work, {
    base_url: mock.url,
    models: [
      { id: "test-model", label: "Test", base_url: mock.url, model: "mock-model" },
      { id: "ikinci", label: "İkinci", base_url: mock.url, model: "mock-2" },
    ],
  });
  app = startServer({ config, port: 0, uiDistDir: join(work, "yok"), approvalTimeoutMs: 5000 });
  client = new UlaqClient(app.url);
});

afterEach(() => {
  app.stop();
  mock.stop();
  cleanup();
});

describe("UlaqClient", () => {
  test("health, config, oturum listesi ve arama uçlarını çağırır", async () => {
    expect((await client.health()).ok).toBe(true);
    const cfg = await client.getConfig();
    expect(cfg.defaultModel).toBe("test-model");
    expect(cfg.models[0].id).toBe("test-model");

    const created = await client.createSession("İstemci oturumu");
    expect(created.title).toBe("İstemci oturumu");
    expect((await client.listSessions()).some((s) => s.id === created.id)).toBe(true);

    const detail = await client.getSession(created.id);
    expect(detail.session.id).toBe(created.id);
    expect(detail.messages).toEqual([]);

    app.store.appendMessage(created.id, { role: "user", content: "aranacak kelime burada" });
    const results = await client.search("aranacak");
    expect(results).toHaveLength(1);
    expect(results[0].session_id).toBe(created.id);

    await client.deleteSession(created.id);
    await expect(client.getSession(created.id)).rejects.toBeInstanceOf(ApiError);
  });

  test("streamChat metin akışını olaylarla tüketir ve oturumu korur", async () => {
    mock.setTurns([{ reasoning: "kısa düşünce", text: "Merhaba istemci!" }]);
    const events: any[] = [];
    await client.streamChat({ message: "selam" }, (ev) => {
      events.push(ev);
    });
    expect(events.find((e) => e.type === "session").sessionId).toBeTruthy();
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "Merhaba istemci!",
    );
    expect(events.filter((e) => e.type === "reasoning_delta").map((e) => e.text).join("")).toBe(
      "kısa düşünce",
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "complete" });
    const sessionId = events.find((e) => e.type === "session").sessionId;
    const detail = await client.getSession(sessionId);
    expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("streamChat sırasında onay isteğini approve() ile yanıtlar", async () => {
    const marker = join(work, "istemci-onay.txt");
    mock.setTurns([
      { toolCalls: [{ id: "t1", name: "terminal", arguments: { command: `echo ok > ${marker}` } }] },
      { text: "Komut çalıştı." },
    ]);
    const events: any[] = [];
    await client.streamChat({ message: "dosya yaz" }, async (ev) => {
      events.push(ev);
      if (ev.type === "approval_request") {
        await client.approve(ev.id, { approved: true });
      }
    });
    expect(existsSync(marker)).toBe(true);
    expect(events.find((e) => e.type === "approval_resolved")).toMatchObject({ approved: true });
    expect(events.find((e) => e.type === "tool_result").isError).toBe(false);
    expect(events.find((e) => e.type === "done").stopReason).toBe("complete");
  });

  test("autoApprove isteği onay sormadan geçer; model seçimi body'de gider", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo oto-istemci" } }] },
      { text: "tamam" },
    ]);
    const events: any[] = [];
    await client.streamChat({ message: "çalıştır", autoApprove: true, model: "test-model" }, (ev) => {
      events.push(ev);
    });
    expect(events.some((e) => e.type === "approval_request")).toBe(false);
    expect(events.find((e) => e.type === "tool_result").output).toContain("oto-istemci");
    expect(mock.requests[0].model).toBe("mock-model");
  });

  test("HTTP hataları ApiError olarak fırlar", async () => {
    await expect(client.streamChat({ message: "  " }, () => {})).rejects.toBeInstanceOf(ApiError);
    let err: any;
    try {
      await client.streamChat({ message: "x", model: "yok-boyle-model" }, () => {});
    } catch (e) {
      err = e;
    }
    // bilinmeyen model SSE içinde error olayı olarak akar (HTTP 200)
    expect(err).toBeUndefined();

    const dead = new UlaqClient("http://127.0.0.1:1");
    await expect(dead.health()).rejects.toBeInstanceOf(ApiError);
  });

  test("bilinmeyen model SSE error olayı üretir", async () => {
    const events: any[] = [];
    await client.streamChat({ message: "x", model: "yok-boyle-model" }, (ev) => {
      events.push(ev);
    });
    expect(events.some((e) => e.type === "error" && e.message.includes("Bilinmeyen model"))).toBe(true);
  });

  test("readSse yardımcısı ham SSE metnini ayrıştırır (sözleşme)", () => {
    const res = new Response(
      'data: {"type":"text_delta","text":"a"}\n\ndata: {"type":"done"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
    return readSse(res).then((events) => {
      expect(events).toEqual([{ type: "text_delta", text: "a" }, { type: "done" }]);
    });
  });
});
