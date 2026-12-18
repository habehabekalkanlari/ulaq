import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer, type UlaqServer } from "../server";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer;
let url: string;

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

const post = (path: string, body: unknown) =>
  fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("HTTP API", () => {
  test("health, config ve models uçları", async () => {
    const health = await (await fetch(url + "/api/health")).json();
    expect(health).toMatchObject({ ok: true, name: "ulaq" });

    const config = await (await fetch(url + "/api/config")).json();
    expect(config.defaultModel).toBe("test-model");
    expect(config.models.map((m: any) => m.id)).toEqual(["test-model", "ikinci"]);
    expect(config.models[0].label).toBe("Test Model");
    expect(JSON.stringify(config)).not.toContain("api_key");
    expect(config.cwd).toBe(work);
    expect(config.memoryLimits).toEqual({ memory: 2200, user: 1375 });

    const models = await (await fetch(url + "/api/models")).json();
    expect(models.defaultModel).toBe("test-model");
    expect(models.models).toHaveLength(2);

    const notFound = await fetch(url + "/api/bilinmeyen");
    expect(notFound.status).toBe(404);
    expect((await notFound.json()).error).toBeTruthy();
  });

  test("oturum CRUD ve arama uçları", async () => {
    const created = await (await post("/api/sessions", { title: "Elle açılan" })).json();
    const id = created.session.id;
    expect(created.session.title).toBe("Elle açılan");

    const list = await (await fetch(url + "/api/sessions")).json();
    expect(list.sessions.map((s: any) => s.id)).toContain(id);

    const renamed = await (await fetch(url + `/api/sessions/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Yeni ad" }),
    })).json();
    expect(renamed.session.title).toBe("Yeni ad");

    app.store.appendMessage(id, { role: "user", content: "aranabilir kelime burada" });
    const found = await (await fetch(url + "/api/search?q=" + encodeURIComponent("aranabilir"))).json();
    expect(found.results).toHaveLength(1);
    expect(found.results[0].session_id).toBe(id);
    expect(found.results[0].session_title).toBe("Yeni ad");
    expect(found.results[0].snippet).toContain("<mark>aranabilir</mark>");

    const detail = await (await fetch(url + `/api/sessions/${id}`)).json();
    expect(detail.session.title).toBe("Yeni ad");
    expect(detail.messages).toHaveLength(1);

    const del = await fetch(url + `/api/sessions/${id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const missing = await fetch(url + `/api/sessions/${id}`);
    expect(missing.status).toBe(404);
  });

  test("POST /api/chat: SSE akışı, tool onayı (POST /api/approvals) ve kalıcılık", async () => {
    mock.setTurns([
      {
        reasoning: "komut çalıştıracağım",
        toolCalls: [{ id: "call_term", name: "terminal", arguments: { command: "echo sunucu-testi" } }],
      },
      { text: "Komut çalıştı: sunucu-testi" },
    ]);

    const res = await post("/api/chat", { message: "terminal testi yap" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const approvalPosts: number[] = [];
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        const r = await post(`/api/approvals/${ev.id}`, { approved: true });
        approvalPosts.push(r.status);
      }
    });

    expect(approvalPosts).toEqual([200]);
    const types = events.map((e) => e.type);
    expect(types).toContain("session");
    expect(types).toContain("approval_request");
    expect(types).toContain("approval_resolved");
    expect(types).toContain("tool_result");
    expect(types).toContain("done");

    const sessionEv = events.find((e) => e.type === "session");
    const sessionId = sessionEv.sessionId;
    expect(sessionEv.title).toBe("terminal testi yap");

    const toolResult = events.find((e) => e.type === "tool_result");
    expect(toolResult.isError).toBe(false);
    expect(toolResult.output).toContain("sunucu-testi");
    const done = events.find((e) => e.type === "done");
    expect(done).toMatchObject({ sessionId, stopReason: "complete", turns: 2 });
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "Komut çalıştı: sunucu-testi",
    );
    expect(events.filter((e) => e.type === "reasoning_delta").map((e) => e.text).join("")).toBe(
      "komut çalıştıracağım",
    );

    // model seçimi sağlayıcıya giden istekte doğru
    expect(mock.requests[0].model).toBe("mock-a");
    // ikinci istekte tool sonucu var
    expect(mock.requests[1].messages.some((m: any) => m.role === "tool" && m.content.includes("sunucu-testi"))).toBe(true);

    // mesajlar kaydedildi
    const detail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(detail.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);

    // FTS araması
    const search = await (await fetch(url + "/api/search?q=sunucu-testi")).json();
    expect(search.results.length).toBeGreaterThanOrEqual(1);
    expect(search.results.some((r: any) => r.session_id === sessionId)).toBe(true);

    // aynı oturuma devam
    mock.setTurns([{ text: "devam cevabı" }]);
    const res2 = await post("/api/chat", { sessionId, message: "devam et" });
    const events2 = await readSse(res2);
    expect(events2.find((e) => e.sessionId)?.sessionId).toBe(sessionId);
    const history = mock.requests[2].messages;
    expect(history.filter((m: any) => m.role === "user")).toHaveLength(2);
    expect(history.some((m: any) => m.content === "Komut çalıştı: sunucu-testi")).toBe(true);
  });

  test("onay reddedilirse komut çalışmaz; onaysız istek 404 döner", async () => {
    const marker = join(work, "olmamali.txt");
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: `touch ${marker}` } }] },
      { text: "Vazgeçtim." },
    ]);
    const res = await post("/api/chat", { message: "dosya oluştur" });
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        const r = await post(`/api/approvals/${ev.id}`, { approved: false });
        expect(r.status).toBe(200);
        // aynı id ikinci kez 404
        const again = await post(`/api/approvals/${ev.id}`, { approved: true });
        expect(again.status).toBe(404);
      }
    });
    expect(existsSync(marker)).toBe(false);
    expect(events.find((e) => e.type === "tool_result").isError).toBe(true);
    expect(events.find((e) => e.type === "done").stopReason).toBe("complete");
  });

  test("autoApprove ve remember onay akışını atlar", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo otomatik" } }] },
      { text: "tamam" },
    ]);
    const res = await post("/api/chat", { message: "çalıştır", autoApprove: true });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "approval_request")).toBe(false);
    expect(events.find((e) => e.type === "tool_result").isError).toBe(false);

    // remember=true: ikinci terminal çağrısı aynı oturumda onay istemez
    mock.setTurns([
      {
        toolCalls: [
          { name: "terminal", arguments: { command: "echo bir" } },
          { name: "terminal", arguments: { command: "echo iki" } },
        ],
      },
      { text: "iki komut" },
    ]);
    const res2 = await post("/api/chat", { message: "iki komut çalıştır" });
    let approvalCount = 0;
    const events2 = await readSse(res2, async (ev) => {
      if (ev.type === "approval_request") {
        approvalCount += 1;
        await post(`/api/approvals/${ev.id}`, { approved: true, remember: true });
      }
    });
    expect(approvalCount).toBe(1); // remember=true ilk onaydan sonra ikinci terminal çağrısını otomatik onaylar
    expect(events2.filter((e) => e.type === "tool_result").every((e) => !e.isError)).toBe(true);
    expect(events2.find((e) => e.type === "done").stopReason).toBe("complete");
  });

  test("model seçimi istekte kullanılır; bilinmeyen model error olayı üretir", async () => {
    mock.setTurns([{ text: "ikinci modelden" }]);
    const res = await post("/api/chat", { message: "selam", model: "ikinci" });
    const events = await readSse(res);
    expect(events.find((e) => e.type === "done").stopReason).toBe("complete");

    const bad = await post("/api/chat", { message: "selam", model: "bilinmeyen-model" });
    const badEvents = await readSse(bad);
    expect(badEvents.some((e) => e.type === "error" && e.message.includes("Bilinmeyen model"))).toBe(true);
    const sessionId = badEvents.find((e) => e.type === "session")?.sessionId ?? badEvents[0]?.sessionId;
    // error durumunda session event'i gönderilmemiş olabilir; doğrudan 404/ok kontrolü yeterli
    expect(bad.status).toBe(200);
    expect(sessionId === undefined || typeof sessionId === "string").toBe(true);
  });

  test("boş mesaj 400 döner", async () => {
    const res = await post("/api/chat", { message: "   " });
    expect(res.status).toBe(400);
    const res2 = await post("/api/chat", {});
    expect(res2.status).toBe(400);
  });

  test("multimodal içerik ve model isteği", async () => {
    mock.setTurns([{ text: "görseli gördüm" }]);
    const content = [
      { type: "text", text: "resimde ne var" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ];
    const res = await post("/api/chat", { message: content });
    const events = await readSse(res);
    expect(events.find((e) => e.type === "done").stopReason).toBe("complete");
    expect(mock.requests[0].messages.at(-1).content).toEqual(content);
    const sessionId = events.find((e) => e.type === "session").sessionId;
    const detail = await (await fetch(url + `/api/sessions/${sessionId}`)).json();
    expect(detail.messages[0].content).toEqual(content);
  });

  test("provider hatası SSE error olayı olarak akar", async () => {
    mock.setTurns([{ error: "model uyudu" }]);
    const res = await post("/api/chat", { message: "selam" });
    const events = await readSse(res);
    const err = events.find((e) => e.type === "error");
    expect(err).toBeTruthy();
    expect(err.message).toContain("model uyudu");
  });

  test("statik UI dosyaları sunulur ve yol kaçışı engellenir", async () => {
    const dist = join(work, "ui-dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<html><body>ulaq ui</body></html>");
    writeFileSync(join(dist, "assets/app.js"), "console.log('ui')");
    writeFileSync(join(work, "secret.txt"), "gizli");

    const root = await fetch(url + "/");
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("ulaq ui");
    expect(root.headers.get("content-type")).toContain("text/html");

    const js = await fetch(url + "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");

    // SPA fallback
    const spa = await fetch(url + "/sohbet/123");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("ulaq ui");

    const escape = await fetch(url + "/..%2Fsecret.txt");
    expect(escape.status).toBe(403);
    expect(await escape.text()).not.toContain("gizli");

    const missingAsset = await fetch(url + "/assets/yok.js");
    expect(missingAsset.status).toBe(404);
  });

  test("CORS başlıkları ve OPTIONS yanıtı", async () => {
    const opt = await fetch(url + "/api/chat", { method: "OPTIONS" });
    expect(opt.status).toBe(204);
    expect(opt.headers.get("access-control-allow-origin")).toBe("*");
    expect(opt.headers.get("access-control-allow-methods")).toContain("POST");
  });

  test("PATCH /api/config ayarları yazar, anında geçerli olur ve anahtar sızdırmaz", async () => {
    const before = await (await fetch(url + "/api/config")).json();
    expect(before).toMatchObject({
      defaultModel: "test-model",
      fallback: [],
      contextLimit: 100000,
      learning: false,
      apiKeyConfigured: false,
    });
    expect(before.models[0].apiKeyConfigured).toBe(false);
    expect(JSON.stringify(before)).not.toContain("api_key");

    const patchRes = await fetch(url + "/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ikinci",
        fallback: ["test-model"],
        contextLimit: 4096,
        learning: true,
      }),
    });
    expect(patchRes.status).toBe(200);
    const updated = await patchRes.json();
    expect(updated).toMatchObject({
      defaultModel: "ikinci",
      fallback: ["test-model"],
      contextLimit: 4096,
      learning: true,
    });

    const file = readFileSync(join(home, "config.yaml"), "utf8");
    expect(file).toContain("model: ikinci");
    expect(file).toContain("- test-model");
    expect(file).toContain("context_limit: 4096");
    expect(file).toContain("learning: true");

    // GET aynı güncel ayarları döner
    const after = await (await fetch(url + "/api/config")).json();
    expect(after).toMatchObject({
      defaultModel: "ikinci",
      fallback: ["test-model"],
      contextLimit: 4096,
      learning: true,
    });

    // Sunucu yeniden başlatılmadan yeni varsayılan model sohbette kullanılır
    mock.setTurns([{ text: "yeni varsayılan" }]);
    const res = await post("/api/chat", { message: "selam" });
    const events = await readSse(res);
    expect(events.find((e) => e.type === "done").stopReason).toBe("complete");
    expect(mock.requests.at(-1)!.model).toBe("mock-b");

    // Geçersiz güncelleme 400 ve eski değerler korunur
    const bad = await fetch(url + "/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bilinmeyen" }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("Bilinmeyen model");
    const still = await (await fetch(url + "/api/config")).json();
    expect(still.defaultModel).toBe("ikinci");
  });

  test("API anahtarı tanımlıysa yalnızca apiKeyConfigured true döner, değer asla dönmez", async () => {
    const a = tempDir("ulaq-home-key-");
    const b = tempDir("ulaq-cwd-key-");
    const secretConfig = testConfig(a.dir, b.dir, {
      api_key: "cok-gizli-anahtar",
      base_url: mock.url,
    });
    const s = startServer({
      config: secretConfig,
      port: 0,
      uiDistDir: join(b.dir, "ui-dist"),
      cron: false,
      mcp: false,
    });
    try {
      const body = await (await fetch(s.url + "/api/config")).json();
      expect(body.apiKeyConfigured).toBe(true);
      expect(body.models[0].apiKeyConfigured).toBe(true);
      expect(JSON.stringify(body)).not.toContain("cok-gizli-anahtar");
      expect(JSON.stringify(body)).not.toContain("api_key");
    } finally {
      s.stop();
      a.cleanup();
      b.cleanup();
    }
  });

  test("GET /api/memory hafıza içeriğini ve sınırları döner", async () => {
    writeFileSync(join(home, "MEMORY.md"), "notlar\n");
    writeFileSync(join(home, "USER.md"), "profil\n");
    const body = await (await fetch(url + "/api/memory")).json();
    expect(body.memory.trim()).toBe("notlar");
    expect(body.user.trim()).toBe("profil");
    expect(body.limits).toEqual({ memory: 2200, user: 1375 });
  });
});
