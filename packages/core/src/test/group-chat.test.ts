import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { botMemoryStore } from "../bots";
import { startServer, type UlaqServer } from "../server";
import { tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer;
let url: string;

beforeEach(() => {
  const a = tempDir("ulaq-group-home-");
  const b = tempDir("ulaq-group-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mock = startMockProvider([{ text: "varsayılan cevap" }]);
  const config = testConfig(home, work, {
    base_url: mock.url,
    model: "test-model",
    models: [
      { id: "test-model", label: "Test Model", base_url: mock.url, model: "mock-a" },
      { id: "ikinci", label: "İkinci Model", base_url: mock.url, model: "mock-b" },
    ],
  });
  app = startServer({ config, port: 0, uiDistDir: join(work, "ui-dist"), approvalTimeoutMs: 5000 });
  url = app.url;
});

afterEach(() => {
  app.stop();
  mock.stop();
  cleanup();
});

const jsonReq = (method: string, path: string, body?: unknown) =>
  fetch(url + path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const post = (path: string, body: unknown) => jsonReq("POST", path, body);

async function createBot(input: Record<string, unknown>) {
  const res = await post("/api/bots", input);
  expect(res.status).toBe(201);
  return (await res.json()).bot;
}

describe("grup sohbeti mention akışı", () => {
  test("mention sırasına göre botlar sırayla yanıt verir; geçmiş paylaşılır, bot_id kaydedilir", async () => {
    await createBot({
      id: "bot-a",
      name: "Bot A",
      model: "test-model",
      systemPrompt: "PROMPT-A",
      tools: ["memory"],
    });
    await createBot({
      id: "bot-b",
      name: "Bot B",
      model: "ikinci",
      systemPrompt: "PROMPT-B",
      tools: ["memory", "read_file"],
    });

    mock.setTurns([{ text: "B cevabı" }, { text: "A cevabı" }]);
    const res = await post("/api/chat", {
      message: "@bot-b @bot-a birlikte cevap verin, @bot-b tekrar",
    });
    expect(res.status).toBe(200);
    const events = await readSse(res);

    expect(mock.requests).toHaveLength(2);
    expect(mock.requests.map((r) => r.model)).toEqual(["mock-b", "mock-a"]);

    const systemB = String(mock.requests[0].messages[0].content);
    const systemA = String(mock.requests[1].messages[0].content);
    expect(systemB).toContain("PROMPT-B");
    expect(systemB).not.toContain("PROMPT-A");
    expect(systemA).toContain("PROMPT-A");
    expect(systemA).not.toContain("PROMPT-B");

    // İkinci bot önceki botun cevabını aynı oturum geçmişinde görür.
    expect(
      mock.requests[1].messages.some(
        (m: any) => m.role === "assistant" && m.content === "B cevabı",
      ),
    ).toBe(true);
    expect(
      mock.requests[0].messages.some(
        (m: any) => m.role === "user" && String(m.content).includes("@bot-b"),
      ),
    ).toBe(true);

    // Profil tool listeleri sohbet yanıtlayıcılarına uygulanır.
    expect(
      mock.requests[0].tools.map((t: any) => t.function.name).sort(),
    ).toEqual(["memory", "read_file"]);
    expect(mock.requests[1].tools.map((t: any) => t.function.name)).toEqual(["memory"]);

    const starts = events.filter((e) => e.type === "bot_start");
    expect(starts.map((e) => e.botId)).toEqual(["bot-b", "bot-a"]);
    expect(starts.map((e) => e.botName)).toEqual(["Bot B", "Bot A"]);
    const botDones = events.filter((e) => e.type === "bot_done");
    expect(botDones.map((e) => e.botId)).toEqual(["bot-b", "bot-a"]);
    const finalDone = events.find((e) => e.type === "done");
    expect(finalDone).toMatchObject({ stopReason: "complete", turns: 2 });

    const sessionId = events.find((e) => e.type === "session").sessionId;
    const detail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(detail.session.bot_id).toBe("ulaq");
    const replies = detail.messages.filter((m: any) => m.role === "assistant");
    expect(replies.map((m: any) => ({ content: m.content, bot_id: m.bot_id }))).toEqual([
      { content: "B cevabı", bot_id: "bot-b" },
      { content: "A cevabı", bot_id: "bot-a" },
    ]);
    expect(detail.messages[0]).toMatchObject({ role: "user", bot_id: null });
  });

  test("her bot yalnızca kendi hafızasına erişir; oturum geçmişi ortaktır", async () => {
    await createBot({ id: "bot-a", name: "Bot A", systemPrompt: "PROMPT-A", tools: ["memory"] });
    await createBot({ id: "bot-b", name: "Bot B", systemPrompt: "PROMPT-B", tools: ["memory"] });
    botMemoryStore(home, "ulaq").write("memory", "ANA-HAFIZA");
    botMemoryStore(home, "bot-a").write("memory", "A-HAFIZA");
    botMemoryStore(home, "bot-b").write("memory", "B-HAFIZA");

    mock.setTurns([
      {
        toolCalls: [
          {
            name: "memory",
            arguments: { action: "add", target: "memory", content: "B-YENI" },
          },
        ],
      },
      { text: "B cevabı" },
      { text: "A cevabı" },
    ]);
    const res = await post("/api/chat", { message: "@bot-b @bot-a hafıza testi" });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "tool_result" && !e.isError)).toBe(true);

    expect(mock.requests).toHaveLength(3);
    const systemBFirst = String(mock.requests[0].messages[0].content);
    const systemA = String(mock.requests[2].messages[0].content);
    expect(systemBFirst).toContain("B-HAFIZA");
    expect(systemBFirst).not.toContain("A-HAFIZA");
    expect(systemBFirst).not.toContain("ANA-HAFIZA");
    expect(systemA).toContain("A-HAFIZA");
    expect(systemA).not.toContain("B-YENI");
    expect(systemA).not.toContain("B-HAFIZA");
    expect(systemA).not.toContain("ANA-HAFIZA");

    // Bot A, bot B'nin aynı oturumdaki cevabını geçmişte görür.
    expect(
      mock.requests[2].messages.some(
        (m: any) => m.role === "assistant" && m.content === "B cevabı",
      ),
    ).toBe(true);

    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toContain("ANA-HAFIZA");
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).not.toContain("B-YENI");
    const botAMemory = readFileSync(join(home, "bots", "bot-a", "MEMORY.md"), "utf8");
    const botBMemory = readFileSync(join(home, "bots", "bot-b", "MEMORY.md"), "utf8");
    expect(botAMemory).toContain("A-HAFIZA");
    expect(botAMemory).not.toContain("B-YENI");
    expect(botBMemory).toContain("B-YENI");

    const sessionId = events.find((e) => e.type === "session").sessionId;
    const detail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    const toolMessages = detail.messages.filter((m: any) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].bot_id).toBe("bot-b");
    const replies = detail.messages.filter((m: any) => m.role === "assistant");
    expect(replies.map((m: any) => m.bot_id)).toEqual(["bot-b", "bot-b", "bot-a"]);
  });

  test("pasif ve bilinmeyen mention'lar 400 ile reddedilir, oturum açılmaz", async () => {
    await createBot({ id: "pasif-bot", name: "Pasif Bot", enabled: false });

    const passive = await post("/api/chat", { message: "@pasif-bot selam" });
    expect(passive.status).toBe(400);
    expect((await passive.json()).error).toContain("Bot pasif: pasif-bot");

    const unknown = await post("/api/chat", { message: "@olmayan-bot selam" });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toContain("Bilinmeyen bot: olmayan-bot");

    expect(mock.requests).toHaveLength(0);
    const sessions = await (await fetch(url + "/api/sessions")).json();
    expect(sessions.sessions).toHaveLength(0);
  });

  test("mention yoksa oturumun ana botu yanıtlar; mention ana botu değiştirmez", async () => {
    await createBot({
      id: "ana-bot",
      name: "Ana Bot",
      model: "ikinci",
      systemPrompt: "ANA-PROMPT",
    });
    await createBot({
      id: "bot-a",
      name: "Bot A",
      model: "test-model",
      systemPrompt: "BOT-A-PROMPT",
    });

    mock.setTurns([{ text: "ana cevap" }]);
    const first = await post("/api/chat", { message: "selam ana", botId: "ana-bot" });
    const firstEvents = await readSse(first);
    const sessionId = firstEvents.find((e) => e.type === "session").sessionId;
    expect(mock.requests[0].model).toBe("mock-b");
    expect(String(mock.requests[0].messages[0].content)).toContain("ANA-PROMPT");
    const firstDetail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(firstDetail.session.bot_id).toBe("ana-bot");
    expect(firstDetail.messages.find((m: any) => m.role === "assistant").bot_id).toBe("ana-bot");

    // Aynı oturumda başka bir bot mention edilirse o yanıtlar, ana bot değişmez.
    const beforeMention = mock.requests.length;
    mock.setTurns([{ text: "A cevap" }]);
    const mentioned = await post("/api/chat", {
      sessionId,
      message: "@bot-a kısa bak",
      botId: "ana-bot",
    });
    const mentionedEvents = await readSse(mentioned);
    expect(mock.requests[beforeMention].model).toBe("mock-a");
    expect(String(mock.requests[beforeMention].messages[0].content)).toContain("BOT-A-PROMPT");
    expect(mentionedEvents.filter((e) => e.type === "bot_start").map((e) => e.botId)).toEqual([
      "bot-a",
    ]);
    const mentionedDetail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(mentionedDetail.session.bot_id).toBe("ana-bot");
    expect(mentionedDetail.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "A cevap",
      bot_id: "bot-a",
    });

    // Mention yoksa (e-posta adresi mention sayılmaz) yine ana bot yanıtlar.
    const beforeMain = mock.requests.length;
    mock.setTurns([{ text: "ana devam" }]);
    const mainAgain = await post("/api/chat", {
      sessionId,
      message: "ali@example.com adresine yaz",
      botId: "ana-bot",
    });
    const mainEvents = await readSse(mainAgain);
    expect(mainEvents.some((e) => e.type === "error")).toBe(false);
    expect(mock.requests[beforeMain].model).toBe("mock-b");
    expect(String(mock.requests[beforeMain].messages[0].content)).toContain("ANA-PROMPT");
    expect(mainEvents.filter((e) => e.type === "bot_start").map((e) => e.botId)).toEqual([
      "ana-bot",
    ]);
    const finalDetail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(finalDetail.session.bot_id).toBe("ana-bot");
    expect(finalDetail.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "ana devam",
      bot_id: "ana-bot",
    });
  });
});
