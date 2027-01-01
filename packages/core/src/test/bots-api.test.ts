import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botMemoryDir, botMemoryStore, getBot } from "../bots";
import { tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { startServer, type UlaqServer } from "../server";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer;
let url: string;

const SECRET_KEY = "sk-super-secret-api-key-value";

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mock = startMockProvider([{ text: "varsayılan cevap" }]);
  const config = testConfig(home, work, {
    base_url: mock.url,
    api_key: SECRET_KEY,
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

describe("bot API ve profil akışı", () => {
  test("GET /api/bots varsayılanları döner; API anahtarı değeri yanıtlarda görünmez", async () => {
    const res = await fetch(url + "/api/bots");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_KEY);
    const data = JSON.parse(text);
    expect(data.bots.map((b: any) => b.id)).toEqual([
      "ulaq",
      "kodcu",
      "elestirmen",
      "arastirmaci",
      "testci",
      "hata-avcisi",
    ]);
    expect(data.bots.find((b: any) => b.id === "ulaq").avatar).toBe("droid");
    expect(data.bots.find((b: any) => b.id === "kodcu").systemPrompt).toContain("kodcu");
  });

  test("POST/PATCH/DELETE /api/bots: CRUD, doğrulama ve ulaq silme koruması", async () => {
    const badModel = await post("/api/bots", {
      name: "Kötü Model",
      model: "olmayan-model",
    });
    expect(badModel.status).toBe(400);
    expect((await badModel.json()).error).toContain("Bilinmeyen model");

    const createRes = await post("/api/bots", {
      name: "Fikir Botu",
      avatar: "cat",
      color: "#112233",
      systemPrompt: "Sen fikir botusun.",
      model: "ikinci",
      fallback: ["test-model"],
      approvalMode: "auto",
      enabled: true,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()).bot;
    expect(created).toMatchObject({
      id: "fikir-botu",
      name: "Fikir Botu",
      avatar: "cat",
      color: "#112233",
      systemPrompt: "Sen fikir botusun.",
      model: "ikinci",
      fallback: ["test-model"],
      approvalMode: "auto",
      enabled: true,
    });

    const patchRes = await jsonReq("PATCH", "/api/bots/fikir-botu", {
      name: "Fikir Botu Güncel",
      model: null,
      fallback: [],
      approvalMode: "deny",
      enabled: false,
      avatar: "ghost",
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()).bot;
    expect(updated).toMatchObject({
      id: "fikir-botu",
      name: "Fikir Botu Güncel",
      avatar: "ghost",
      model: null,
      fallback: [],
      approvalMode: "deny",
      enabled: false,
      systemPrompt: "Sen fikir botusun.",
    });

    const invalidPatch = await jsonReq("PATCH", "/api/bots/fikir-botu", {
      fallback: ["yok-model"],
    });
    expect(invalidPatch.status).toBe(400);
    expect((await invalidPatch.json()).error).toContain("Bilinmeyen model");

    const missing = await jsonReq("PATCH", "/api/bots/yok-bot", { name: "X" });
    expect(missing.status).toBe(404);

    const delUlaq = await jsonReq("DELETE", "/api/bots/ulaq");
    expect(delUlaq.status).toBe(400);
    expect((await delUlaq.json()).error).toContain("silinemez");
    const listStill = await (await fetch(url + "/api/bots")).json();
    expect(listStill.bots.some((b: any) => b.id === "ulaq")).toBe(true);

    const del = await jsonReq("DELETE", "/api/bots/fikir-botu");
    expect(del.status).toBe(200);
    const after = await (await fetch(url + "/api/bots")).json();
    expect(after.bots.some((b: any) => b.id === "fikir-botu")).toBe(false);
  });

  test("PATCH /api/bots/:id codemode boolean kabul eder, başka tipi reddeder", async () => {
    const created = (await (await post("/api/bots", { name: "Kod Bot", tools: ["web_search"] })).json()).bot;
    expect(created.codemode).toBe(false);

    const bad = await jsonReq("PATCH", "/api/bots/kod-bot", { codemode: "evet" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("codemode");
    expect(getBot({ home, cwd: work }, "kod-bot")?.codemode).toBe(false);

    const on = await jsonReq("PATCH", "/api/bots/kod-bot", { codemode: true });
    expect(on.status).toBe(200);
    expect((await on.json()).bot.codemode).toBe(true);
    expect(readFileSync(join(home, "bots", "kod-bot", "profile.yaml"), "utf8")).toContain("codemode: true");
    expect(getBot({ home, cwd: work }, "kod-bot")?.codemode).toBe(true);

    const off = await jsonReq("PATCH", "/api/bots/kod-bot", { codemode: false });
    expect((await off.json()).bot.codemode).toBe(false);
  });

  test("POST /api/chat profil modelini, promptunu ve izole hafızasını uygular", async () => {
    writeFileSync(join(home, "MEMORY.md"), "ANA-HAFIZA\n");

    const created = (
      await (
        await post("/api/bots", {
          id: "profil-bot",
          name: "Profil Bot",
          systemPrompt: "PROFIL-PROMPT-XYZ",
          model: "ikinci",
        })
      ).json()
    ).bot;

    mock.setTurns([
      {
        toolCalls: [
          {
            name: "memory",
            arguments: { action: "add", target: "memory", content: "BOT-HAFIZA" },
          },
        ],
      },
      { text: "bot cevabı" },
    ]);

    const res = await post("/api/chat", { message: "selam bot", botId: created.id });
    expect(res.status).toBe(200);
    const events = await readSse(res);
    expect(events.some((e) => e.type === "tool_result" && !e.isError)).toBe(true);
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "bot cevabı",
    );

    expect(mock.requests[0].model).toBe("mock-b");
    const system = String(mock.requests[0].messages[0].content);
    expect(system).toContain("PROFIL-PROMPT-XYZ");
    expect(system).not.toContain("ANA-HAFIZA");
    expect(system).not.toContain("BOT-HAFIZA");

    expect(existsSync(botMemoryDir(home, created.id))).toBe(true);
    expect(readFileSync(join(botMemoryDir(home, created.id), "MEMORY.md"), "utf8")).toContain(
      "BOT-HAFIZA",
    );
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toBe("ANA-HAFIZA\n");

    const sessionEv = events.find((e) => e.type === "session");
    const detail = await (await fetch(url + `/api/sessions/${sessionEv.sessionId}`)).json();
    expect(detail.session.bot_id).toBe(created.id);

    // Ana ulaq sohbeti kendi ana hafızasını kullanır; bot hafızası ona karışmaz.
    const afterBotRequests = mock.requests.length;
    mock.setTurns([{ text: "ana cevap" }]);
    const mainRes = await post("/api/chat", { message: "ana sohbet" });
    const mainEvents = await readSse(mainRes);
    expect(mainEvents.some((e) => e.type === "done")).toBe(true);
    expect(mock.requests[afterBotRequests].model).toBe("mock-a");
    const mainSystem = String(mock.requests[afterBotRequests].messages[0].content);
    expect(mainSystem).toContain("ANA-HAFIZA");
    expect(mainSystem).not.toContain("BOT-HAFIZA");

    // Oturum listesi botId ile filtrelenir; ulaq oturumu bu filtrede görünmez.
    const filtered = await (await fetch(url + "/api/sessions?botId=profil-bot")).json();
    expect(filtered.sessions.map((s: any) => s.id)).toEqual([sessionEv.sessionId]);
    const all = await (await fetch(url + "/api/sessions")).json();
    expect(all.sessions.length).toBe(2);
    expect(all.sessions.map((s: any) => s.bot_id)).toEqual(
      expect.arrayContaining(["ulaq", "profil-bot"]),
    );

    // Mevcut bot oturumuna devam ederken botId gönderilmese bile profil uygulanır.
    const beforeResume = mock.requests.length;
    mock.setTurns([{ text: "devam cevabı" }]);
    const res2 = await post("/api/chat", {
      sessionId: sessionEv.sessionId,
      message: "devam",
    });
    const events2 = await readSse(res2);
    expect(events2.some((e) => e.type === "done")).toBe(true);
    expect(mock.requests[beforeResume].model).toBe("mock-b");
    expect(String(mock.requests[beforeResume].messages[0].content)).toContain("PROFIL-PROMPT-XYZ");

    // Farklı bot kimliğiyle aynı oturuma mesaj reddedilir.
    const mismatch = await post("/api/chat", {
      sessionId: sessionEv.sessionId,
      message: "yanlış bot",
      botId: "ulaq",
    });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).error).toContain("farklı bir bota ait");

    // Pasif bot sohbeti ve session oluşturma reddedilir.
    await jsonReq("PATCH", "/api/bots/profil-bot", { enabled: false });
    const passiveChat = await post("/api/chat", { message: "x", botId: "profil-bot" });
    expect(passiveChat.status).toBe(400);
    const passiveSession = await post("/api/sessions", { botId: "profil-bot" });
    expect(passiveSession.status).toBe(400);
  });

  test("profil fallback zinciri ve onay modu profil değerlerinden gelir", async () => {
    await post("/api/bots", {
      id: "fallback-bot",
      name: "Fallback Bot",
      model: "test-model",
      fallback: ["ikinci"],
    });
    mock.setTurns([{ error: "limit" }, { text: "yedekten cevap" }]);
    const res = await post("/api/chat", { message: "dene", botId: "fallback-bot" });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "model_fallback")).toBe(true);
    expect(mock.requests.map((r) => r.model)).toEqual(["mock-a", "mock-b"]);
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "yedekten cevap",
    );

    await post("/api/bots", {
      id: "oto-bot",
      name: "Oto Bot",
      approvalMode: "auto",
    });
    const marker = join(work, "oto-bot.txt");
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: `echo oto > "${marker}"` } }] },
      { text: "oto bitti" },
    ]);
    const res2 = await post("/api/chat", { message: "komut çalıştır", botId: "oto-bot" });
    const events2 = await readSse(res2);
    expect(events2.some((e) => e.type === "approval_request")).toBe(false);
    expect(events2.some((e) => e.type === "tool_result" && !e.isError)).toBe(true);
    expect(existsSync(marker)).toBe(true);

    const patchDeny = await jsonReq("PATCH", "/api/bots/oto-bot", {
      approvalMode: "deny",
    });
    expect(patchDeny.status).toBe(200);
    const deniedMarker = join(work, "denied.txt");
    mock.setTurns([
      {
        toolCalls: [
          { name: "terminal", arguments: { command: `echo no > "${deniedMarker}"` } },
        ],
      },
      { text: "reddedildi" },
    ]);
    const res3 = await post("/api/chat", { message: "komut dene", botId: "oto-bot" });
    const events3 = await readSse(res3);
    expect(events3.some((e) => e.type === "approval_request")).toBe(false);
    expect(events3.some((e) => e.type === "tool_result" && e.isError)).toBe(true);
    expect(existsSync(deniedMarker)).toBe(false);
  });

  test("ulaq profili mevcut ana hafızayı korur; ulaq dışı botlar ayrı dizin kullanır", () => {
    const main = botMemoryStore(home, "ulaq");
    main.write("memory", "mevcut ana hafıza");
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toContain("mevcut ana hafıza");

    const other = botMemoryStore(home, "kodcu");
    other.write("memory", "kodcu hafızası");
    expect(readFileSync(join(home, "bots", "kodcu", "MEMORY.md"), "utf8")).toContain(
      "kodcu hafızası",
    );
    expect(main.read("memory")).toBe("mevcut ana hafıza\n");
    expect(other.read("memory")).toBe("kodcu hafızası\n");
  });
});
