import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../sessions";
import {
  TelegramBotApi,
  TelegramGateway,
  type TelegramApi,
  type TelegramMessage,
  type TelegramUpdate,
} from "../telegram";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";
import type { UlaqConfig } from "../config";
import type { ProviderFn } from "../provider";

class FakeTelegramApi implements TelegramApi {
  updates: TelegramUpdate[] = [];
  sent: Array<{ chatId: number | string; text: string; opts?: any }> = [];
  edits: Array<{ chatId: number | string; messageId: number; text: string }> = [];
  answers: Array<{ id: string; text?: string }> = [];
  private waiters: Array<() => void> = [];
  private nextMessageId = 500;

  push(...list: TelegramUpdate[]): void {
    this.updates.push(...list);
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w();
  }

  private take(offset: number): TelegramUpdate[] | null {
    const ready = this.updates.filter((u) => u.update_id >= offset);
    if (ready.length === 0) return null;
    const ids = new Set(ready.map((u) => u.update_id));
    this.updates = this.updates.filter((u) => !ids.has(u.update_id));
    return ready;
  }

  async getUpdates(offset: number, _timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    const immediate = this.take(offset);
    if (immediate) return immediate;
    return new Promise<TelegramUpdate[]>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const onAbort = () => reject(new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      const waiter = () => {
        signal?.removeEventListener("abort", onAbort);
        const got = this.take(offset);
        if (got) resolve(got);
        else this.waiters.push(waiter);
      };
      this.waiters.push(waiter);
    });
  }

  async sendMessage(
    chatId: number | string,
    text: string,
    opts?: { replyToMessageId?: number; replyMarkup?: any },
  ): Promise<TelegramMessage> {
    this.sent.push({ chatId, text, opts });
    const id = this.nextMessageId++;
    return {
      message_id: id,
      chat: { id: Number(chatId), type: "private" },
      text,
    };
  }

  async editMessageText(chatId: number | string, messageId: number, text: string): Promise<void> {
    this.edits.push({ chatId, messageId, text });
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    this.answers.push({ id, text });
  }
}

let home: string;
let work: string;
let cleanup: () => void;
let store: SessionStore;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  store = new SessionStore(":memory:");
});
afterEach(() => {
  store.close();
  cleanup();
});

function tgConfig(overrides: Partial<UlaqConfig> = {}): UlaqConfig {
  return testConfig(home, work, {
    telegram: { token: "TEST_TOKEN", allowedUsers: ["111"] },
    ...overrides,
  });
}

function userMessage(
  id: number,
  userId: number,
  text: string,
  updateId: number,
  name = "Ali",
): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: id,
      from: { id: userId, first_name: name },
      chat: { id: userId, type: "private" },
      text,
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 4000, label = "koşul"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor zaman aşımı: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeGateway(
  api: FakeTelegramApi,
  turns: ScriptTurn[],
  opts: { config?: UlaqConfig; provider?: ProviderFn } = {},
) {
  const scripted = scriptedProvider(turns);
  const config = opts.config ?? tgConfig();
  const gateway = new TelegramGateway({
    config,
    store,
    api,
    provider: opts.provider ?? scripted.provider,
  });
  return { gateway, scripted, config };
}

describe("TelegramGateway yapılandırma doğrulaması", () => {
  test("token veya allowed_users yoksa başlamadan hata verir", () => {
    const api = new FakeTelegramApi();
    expect(
      () => new TelegramGateway({ config: testConfig(home, work), store, api }),
    ).toThrow(/telegram\.token/);
    expect(
      () =>
        new TelegramGateway({
          config: testConfig(home, work, { telegram: { token: "t", allowedUsers: [] } }),
          store,
          api,
        }),
    ).toThrow(/allowed_users/);
  });
});

describe("TelegramGateway mesaj akışı", () => {
  test("izinsiz kullanıcıya cevap yok, agent çalışmaz", async () => {
    const api = new FakeTelegramApi();
    const { gateway, scripted } = makeGateway(api, [{ text: "asla" }]);
    const run = gateway.start();
    api.push(userMessage(10, 999, "merhaba", 1, "Yabancı"));
    await new Promise((r) => setTimeout(r, 120));
    expect(api.sent).toHaveLength(0);
    expect(scripted.requests).toHaveLength(0);
    expect(store.listSessions()).toHaveLength(0);
    gateway.stop();
    await run;
  });

  test("izinli mesaj aynı core döngüsüne gider, cevap Telegram'a döner ve oturum korunur", async () => {
    const api = new FakeTelegramApi();
    const cfg = tgConfig();
    const { gateway, scripted } = makeGateway(
      api,
      [{ text: "Merhaba Ali!" }, { text: "İyiyim, teşekkürler." }],
      { config: cfg },
    );
    const run = gateway.start();

    api.push(userMessage(10, 111, "selam", 1));
    await waitFor(() => api.sent.length >= 1, 4000, "ilk cevap");
    expect(api.sent[0]).toMatchObject({ chatId: 111 });
    expect(api.sent[0].text).toBe("Merhaba Ali!");
    expect(api.sent[0].opts).toMatchObject({ replyToMessageId: 10 });
    expect(scripted.requests).toHaveLength(1);
    expect(scripted.requests[0].messages.at(-1)).toEqual({ role: "user", content: "selam" });

    const sessions = store.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].title).toBe("Telegram: Ali");
    const mapFile = join(home, "telegram-sessions.json");
    expect(JSON.parse(readFileSync(mapFile, "utf8"))["111"]).toBe(sessions[0].id);

    // ikinci mesaj aynı oturumu ve geçmişi kullanır
    api.push(userMessage(11, 111, "nasılsın?", 2));
    await waitFor(() => api.sent.length >= 2, 4000, "ikinci cevap");
    expect(api.sent[1].text).toBe("İyiyim, teşekkürler.");
    expect(scripted.requests).toHaveLength(2);
    expect(
      scripted.requests[1].messages.some(
        (m) => m.role === "assistant" && String(m.content).includes("Merhaba Ali!"),
      ),
    ).toBe(true);
    expect(store.listSessions()).toHaveLength(1);

    gateway.stop();
    await run;

    // Yeni gateway aynı sohbet oturumunu sürdürür
    const api2 = new FakeTelegramApi();
    const { gateway: gateway2, scripted: scripted2 } = makeGateway(
      api2,
      [{ text: "Yeniden bağlandım." }],
      { config: cfg },
    );
    const run2 = gateway2.start();
    api2.push(userMessage(20, 111, "geri döndüm", 5));
    await waitFor(() => api2.sent.length >= 1, 4000, "yeniden bağlantı cevabı");
    expect(api2.sent[0].text).toBe("Yeniden bağlandım.");
    expect(store.listSessions()).toHaveLength(1);
    expect(store.getMessages(sessions[0].id).length).toBeGreaterThanOrEqual(6);
    expect(
      scripted2.requests[0].messages.some((m) => String(m.content).includes("nasılsın?")),
    ).toBe(true);
    gateway2.stop();
    await run2;
  });

  test("provider hatası chat'e hata olarak döner, gateway çalışmaya devam eder", async () => {
    const api = new FakeTelegramApi();
    const { gateway } = makeGateway(api, [{ error: "model uyudu" }]);
    const run = gateway.start();
    api.push(userMessage(10, 111, "selam", 1));
    await waitFor(() => api.sent.length >= 1, 4000, "hata cevabı");
    expect(api.sent[0].text).toContain("Hata: model uyudu");
    expect(gateway.isRunning).toBe(true);
    gateway.stop();
    await run;
  });

  test("uzun cevaplar 4000 karakterlik parçalara bölünür", async () => {
    const api = new FakeTelegramApi();
    const long = "A".repeat(4500);
    const { gateway } = makeGateway(api, [{ text: long }]);
    const run = gateway.start();
    api.push(userMessage(10, 111, "uzun yanıt", 1));
    await waitFor(() => api.sent.length >= 2, 4000, "bölünmüş cevap");
    expect(api.sent.length).toBe(2);
    expect(api.sent[0].text.length).toBeLessThanOrEqual(4000);
    expect(api.sent[1].text.length).toBeLessThanOrEqual(4000);
    expect(api.sent[0].text + api.sent[1].text).toBe(long);
    expect(api.sent[0].opts).toMatchObject({ replyToMessageId: 10 });
    expect(api.sent[1].opts).toBeUndefined();
    gateway.stop();
    await run;
  });
});

describe("TelegramGateway tool onayı (inline butonlar)", () => {
  test("Onayla butonu: izinsiz callback yok sayılır, izinli callback komutu çalıştırır", async () => {
    const api = new FakeTelegramApi();
    const marker = join(work, "tg-onay.txt");
    const { gateway, scripted } = makeGateway(api, [
      { toolCalls: [{ id: "t1", name: "terminal", arguments: { command: `echo onaylandi > ${marker}` } }] },
      { text: "Komut tamamlandı." },
    ]);
    const run = gateway.start();
    api.push(userMessage(30, 111, "komut çalıştır", 1));

    await waitFor(() => api.sent.length >= 1, 4000, "onay mesajı");
    const approval = api.sent[0];
    expect(approval.text).toContain("Onay gerekli");
    const buttons: any[] = approval.opts.replyMarkup.inline_keyboard.flat();
    const approveBtn = buttons.find((b) => b.text.includes("Onayla"));
    const denyBtn = buttons.find((b) => b.text.includes("Reddet"));
    expect(approveBtn.callback_data).toMatch(/^approve:/);
    expect(denyBtn.callback_data).toMatch(/^deny:/);
    expect(existsSync(marker)).toBe(false);

    // izinsiz kullanıcının callback'ine cevap verilmez, onay tüketilmez
    api.push({
      update_id: 2,
      callback_query: {
        id: "cb-bad",
        from: { id: 999, first_name: "Yabancı" },
        message: { message_id: 500, chat: { id: 111, type: "private" } },
        data: approveBtn.callback_data,
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(api.answers).toHaveLength(0);
    expect(abs().length).toBe(0);
    expect(existsSync(marker)).toBe(false);

    // izinli kullanıcı onaylar
    api.push({
      update_id: 3,
      callback_query: {
        id: "cb-1",
        from: { id: 111, first_name: "Ali" },
        message: { message_id: 500, chat: { id: 111, type: "private" } },
        data: approveBtn.callback_data,
      },
    });
    await waitFor(() => api.sent.length >= 2, 4000, "onay sonrası cevap");
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8").trim()).toBe("onaylandi");
    expect(api.sent[1].text).toBe("Komut tamamlandı.");
    expect(api.edits.some((e) => e.text.includes("Onaylandı"))).toBe(true);
    expect(api.answers.some((a) => a.id === "cb-1" && a.text === "Onaylandı")).toBe(true);
    expect(scripted.requests).toHaveLength(2);
    expect(scripted.requests[1].messages.some((m) => m.role === "tool")).toBe(true);

    function abs(): any[] {
      return api.answers;
    }

    gateway.stop();
    await run;
  });

  test("Reddet butonu komutu çalıştırmaz ve modele reddi bildirir", async () => {
    const api = new FakeTelegramApi();
    const marker = join(work, "tg-ret.txt");
    const { gateway, scripted } = makeGateway(api, [
      { toolCalls: [{ id: "t1", name: "terminal", arguments: { command: `echo red > ${marker}` } }] },
      { text: "Komutu çalıştırmadım." },
    ]);
    const run = gateway.start();
    api.push(userMessage(30, 111, "komut çalıştır", 1));
    await waitFor(() => api.sent.length >= 1, 4000, "onay mesajı");
    const buttons: any[] = api.sent[0].opts.replyMarkup.inline_keyboard.flat();
    const denyBtn = buttons.find((b) => b.text.includes("Reddet"));

    api.push({
      update_id: 2,
      callback_query: {
        id: "cb-2",
        from: { id: 111, first_name: "Ali" },
        message: { message_id: 500, chat: { id: 111, type: "private" } },
        data: denyBtn.callback_data,
      },
    });
    await waitFor(() => api.sent.length >= 2, 4000, "ret sonrası cevap");
    expect(existsSync(marker)).toBe(false);
    expect(api.sent[1].text).toBe("Komutu çalıştırmadım.");
    expect(api.edits.some((e) => e.text.includes("Reddedildi"))).toBe(true);
    expect(api.answers.some((a) => a.id === "cb-2" && a.text === "Reddedildi")).toBe(true);
    expect(
      scripted.requests[1].messages.some(
        (m) => m.role === "tool" && String(m.content).toLowerCase().includes("reddetti"),
      ),
    ).toBe(true);
    gateway.stop();
    await run;
  });

  test("bilinmeyen/süresi dolmuş onay callback'i bilgi döner, çökmez", async () => {
    const api = new FakeTelegramApi();
    const { gateway } = makeGateway(api, [{ text: "x" }]);
    const run = gateway.start();
    api.push({
      update_id: 1,
      callback_query: {
        id: "cb-x",
        from: { id: 111, first_name: "Ali" },
        message: { message_id: 1, chat: { id: 111, type: "private" } },
        data: "approve:yok-boyle-onay",
      },
    });
    await waitFor(() => api.answers.length >= 1, 4000, "callback cevabı");
    expect(api.answers[0].text).toContain("bulunamadı");
    gateway.stop();
    await run;
  });
});

describe("TelegramBotApi (HTTP)", () => {
  test("Bot API uç noktalarına doğru gövdeyle POST atar ve hataları fırlatır", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    let failNext = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json();
        calls.push({ path: url.pathname, body });
        if (failNext) {
          return Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 });
        }
        if (url.pathname.endsWith("/getUpdates")) {
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 7,
                message: { message_id: 1, chat: { id: 111, type: "private" }, text: "x" },
              },
            ],
          });
        }
        if (url.pathname.endsWith("/sendMessage")) {
          return Response.json({
            ok: true,
            result: { message_id: 42, chat: { id: 111, type: "private" }, text: body.text },
          });
        }
        return Response.json({ ok: true, result: true });
      },
    });
    try {
      const api = new TelegramBotApi("TOKEN123", `http://127.0.0.1:${server.port}`);
      const updates = await api.getUpdates(5, 25);
      expect(updates).toHaveLength(1);

      const sent = await api.sendMessage(111, "merhaba", {
        replyToMessageId: 9,
        replyMarkup: {
          inline_keyboard: [[{ text: "✅ Onayla", callback_data: "approve:req1" }]],
        },
      });
      expect(sent.message_id).toBe(42);

      await api.editMessageText(111, 42, "✅ Onaylandı: test");
      await api.answerCallbackQuery("cb1", "Onaylandı");

      expect(calls.map((c) => c.path)).toEqual([
        "/botTOKEN123/getUpdates",
        "/botTOKEN123/sendMessage",
        "/botTOKEN123/editMessageText",
        "/botTOKEN123/answerCallbackQuery",
      ]);
      expect(calls[0].body).toMatchObject({
        offset: 5,
        timeout: 25,
        allowed_updates: ["message", "callback_query"],
      });
      expect(calls[1].body).toMatchObject({
        chat_id: 111,
        text: "merhaba",
        reply_to_message_id: 9,
      });
      expect(calls[1].body.reply_markup.inline_keyboard[0][0]).toMatchObject({
        text: "✅ Onayla",
        callback_data: "approve:req1",
      });
      expect(calls[2].body).toMatchObject({
        chat_id: 111,
        message_id: 42,
        text: "✅ Onaylandı: test",
      });
      expect(calls[3].body).toMatchObject({ callback_query_id: "cb1", text: "Onaylandı" });

      failNext = true;
      await expect(api.sendMessage(111, "x")).rejects.toThrow(/Bad Request: chat not found/);
    } finally {
      server.stop(true);
    }
  });
});
