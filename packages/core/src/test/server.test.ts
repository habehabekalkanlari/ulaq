import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startServer, type UlaqServer } from "../server";
import { loadConfig } from "../config";
import { CronStore, cronFilePath } from "../cron";
import { SessionStore } from "../sessions";
import { createSkillViewTool, scanSkills } from "../skills";
import { loadSkill, setSkillsDir } from "../skills/skillLoader";
import { resetSkillState } from "../skills/skillState";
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

  test("GET /api/activity: çalışan, onay bekleyen ve biten işleri canlı listeler", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo aktivite-testi" } }] },
      { text: "bitti" },
    ]);

    const res = await post("/api/chat", { message: "aktivite testi" });
    let midTitle = "";
    let midSession = "";
    let midStatus = "";
    let midDuration = -1;
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        const listing = await (await fetch(url + "/api/activity")).json();
        expect(listing.activities).toHaveLength(1);
        const item = listing.activities[0];
        expect(item.status).toBe("waiting_approval");
        expect(item.title).toBe("aktivite testi");
        midTitle = item.title;
        midSession = item.sessionId;
        midStatus = item.status;
        midDuration = item.durationMs;
        await post(`/api/approvals/${ev.id}`, { approved: true });
      }
    });
    expect(midTitle).toBe("aktivite testi");
    expect(midStatus).toBe("waiting_approval");
    expect(midDuration).toBeGreaterThanOrEqual(0);

    const sessionId = events.find((e) => e.type === "session")?.sessionId;
    expect(midSession).toBe(sessionId);

    const after = await (await fetch(url + "/api/activity")).json();
    expect(after.activities).toHaveLength(1);
    expect(after.activities[0]).toMatchObject({
      sessionId,
      title: "aktivite testi",
      status: "done",
    });
    expect(after.activities[0].finishedAt).toBeGreaterThanOrEqual(after.activities[0].startedAt);
    expect(after.activities[0].durationMs).toBeGreaterThanOrEqual(0);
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

  test("onay beklerken aynı oturumda yeni mesaj yeni tur olarak çalışır ve eski onay kartı işini bitirir", async () => {
    mock.setTurns([
      { toolCalls: [{ id: "c_bekleyen", name: "terminal", arguments: { command: "echo birinci-cikti" } }] },
      { text: "ikinci mesaj cevabı" },
      { text: "birinci istek devam etti" },
    ]);

    const res1 = await post("/api/chat", { message: "birinci istek" });
    let sessionId = "";
    let resolveApproval!: (ev: any) => void;
    const approvalSeen = new Promise<any>((resolve) => {
      resolveApproval = resolve;
    });
    const events1Promise = readSse(res1, (ev) => {
      if (ev.type === "session") sessionId = ev.sessionId;
      if (ev.type === "approval_request") resolveApproval(ev);
    });
    const approval = await approvalSeen;
    expect(sessionId).toBeTruthy();

    // İlk istek onay beklerken aynı oturuma yeni mesaj gönder
    const res2 = await post("/api/chat", { sessionId, message: "ikinci istek" });
    const events2 = await readSse(res2);
    expect(events2.some((e) => e.type === "approval_request")).toBe(false);
    expect(events2.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "ikinci mesaj cevabı",
    );
    expect(events2.find((e) => e.type === "done")).toMatchObject({
      sessionId,
      stopReason: "complete",
    });
    expect(mock.requests).toHaveLength(2);
    expect(
      mock.requests[1].messages.some(
        (m: any) => m.role === "user" && m.content === "ikinci istek",
      ),
    ).toBe(true);

    // İlk isteğin onayı hâlâ bekliyor ve kendi yanıtını tamamlıyor
    const approved = await post(`/api/approvals/${approval.id}`, { approved: true });
    expect(approved.status).toBe(200);
    const events1 = await events1Promise;
    const result1 = events1.find((e) => e.type === "tool_result");
    expect(result1.isError).toBe(false);
    expect(result1.output).toContain("birinci-cikti");
    expect(events1.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "birinci istek devam etti",
    );
    expect(events1.find((e) => e.type === "done").stopReason).toBe("complete");
  });

  test("aynı oturumda birden fazla bekleyen onay ayrı ayrı çözülür ve doğru işe yönlenir", async () => {
    const markerA = join(work, "onay-a.txt");
    const markerB = join(work, "onay-b.txt");
    mock.setTurns([
      { toolCalls: [{ id: "call_a", name: "terminal", arguments: { command: `touch ${markerA}` } }] },
      { toolCalls: [{ id: "call_b", name: "terminal", arguments: { command: `touch ${markerB}` } }] },
      { text: "devam bir" },
      { text: "devam iki" },
    ]);

    const resA = await post("/api/chat", { message: "A işi" });
    let sessionId = "";
    let resolveA!: (ev: any) => void;
    const approvalA = new Promise<any>((resolve) => {
      resolveA = resolve;
    });
    const eventsAPromise = readSse(resA, (ev) => {
      if (ev.type === "session") sessionId = ev.sessionId;
      if (ev.type === "approval_request") resolveA(ev);
    });
    const aprA = await approvalA;

    const resB = await post("/api/chat", { sessionId, message: "B işi" });
    let resolveB!: (ev: any) => void;
    const approvalB = new Promise<any>((resolve) => {
      resolveB = resolve;
    });
    const eventsBPromise = readSse(resB, (ev) => {
      if (ev.type === "approval_request") resolveB(ev);
    });
    const aprB = await approvalB;
    expect(aprA.id).not.toBe(aprB.id);
    expect(aprA.args.command).toContain("onay-a.txt");
    expect(aprB.args.command).toContain("onay-b.txt");

    // Önce ikinci işin onayını ver: yalnızca B komutu çalışmalı
    const approveB = await post(`/api/approvals/${aprB.id}`, { approved: true });
    expect(approveB.status).toBe(200);
    const eventsB = await eventsBPromise;
    expect(eventsB.find((e) => e.type === "approval_resolved")).toMatchObject({
      id: aprB.id,
      approved: true,
    });
    expect(eventsB.find((e) => e.type === "tool_result").isError).toBe(false);
    expect(existsSync(markerB)).toBe(true);
    expect(existsSync(markerA)).toBe(false);

    // A hâlâ kendi onayını bekliyor; şimdi onu çöz
    const approveA = await post(`/api/approvals/${aprA.id}`, { approved: true });
    expect(approveA.status).toBe(200);
    const eventsA = await eventsAPromise;
    expect(eventsA.find((e) => e.type === "approval_resolved")).toMatchObject({
      id: aprA.id,
      approved: true,
    });
    expect(eventsA.find((e) => e.type === "tool_result").isError).toBe(false);
    expect(existsSync(markerA)).toBe(true);
    expect(eventsA.find((e) => e.type === "done").stopReason).toBe("complete");
    expect(eventsB.find((e) => e.type === "done").stopReason).toBe("complete");
  });

  test("istek abort edilince bekleyen onay approved:false çözülür ve sentetik tool mesajı yazılır", async () => {
    const marker = join(work, "abort-calismamali.txt");
    mock.setTurns([
      { toolCalls: [{ id: "call_abort", name: "terminal", arguments: { command: `touch ${marker}` } }] },
    ]);
    const controller = new AbortController();
    const res = await fetch(url + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ message: "abort testi" }),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sessionId = "";
    let callId = "";
    let approval: any = null;
    while (!approval) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) >= 0 && !approval) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const ev = JSON.parse(line.slice(5).trim());
          if (ev.type === "session") sessionId = ev.sessionId;
          if (ev.type === "tool_call_start") callId = ev.id;
          if (ev.type === "approval_request") approval = ev;
        }
      }
    }
    expect(approval).toBeTruthy();
    expect(sessionId).toBeTruthy();
    expect(callId).toBe("call_abort");

    controller.abort();
    try {
      await reader.cancel();
    } catch {
      /* akış zaten kapanmış olabilir */
    }

    // Abort, bekleyen onayı false ile çözmeli ve sentetik tool mesajını kalıcı yazmalı.
    const deadline = Date.now() + 2_500;
    let toolMsg: any = null;
    while (Date.now() < deadline && !toolMsg) {
      toolMsg = app.store
        .getMessages(sessionId)
        .find((m) => m.role === "tool" && m.tool_call_id === callId);
      if (!toolMsg) await new Promise((r) => setTimeout(r, 15));
    }
    expect(toolMsg).toBeTruthy();
    expect(String(toolMsg.content)).toContain("iptal edildi");
    expect(existsSync(marker)).toBe(false);

    // Onay haritasından temizlenmiş olmalı: geç gelen cevap 404 döner.
    const late = await post(`/api/approvals/${approval.id}`, { approved: true });
    expect(late.status).toBe(404);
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

  test("GET /api/config genişletilmiş ayarları, MCP ve güvenli Telegram durumunu döner", async () => {
    const body = await (await fetch(url + "/api/config")).json();
    expect(body).toMatchObject({
      baseUrl: mock.url,
      port: 0,
      searchUrl: "",
      maxTurns: 25,
      subagentMaxTurns: 15,
      terminalTimeoutMs: 30000,
      approvalMode: "ask",
      apiKeyConfigured: false,
      mcpServers: [],
      mcp: [],
    });
    expect(body.telegram).toMatchObject({
      configured: false,
      tokenConfigured: false,
      allowedUsers: [],
      running: false,
    });
    expect(body.telegram.tokenEnv).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("api_key");
  });

  test("PATCH /api/config yeni agent ayarlarını dosyaya yazar ve canlı uygular", async () => {
    const res = await fetch(url + "/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mock.url,
        port: 5555,
        searchUrl: "http://searx.local/",
        maxTurns: 4,
        subagentMaxTurns: 6,
        terminalTimeoutMs: 12000,
        approvalMode: "deny",
      }),
    });
    expect(res.status).toBe(200);
    const updated = await res.json();
    expect(updated).toMatchObject({
      baseUrl: mock.url,
      port: 5555,
      searchUrl: "http://searx.local",
      maxTurns: 4,
      subagentMaxTurns: 6,
      terminalTimeoutMs: 12000,
      approvalMode: "deny",
    });

    const file = readFileSync(join(home, "config.yaml"), "utf8");
    expect(file).toContain("max_turns: 4");
    expect(file).toContain("subagent_max_turns: 6");
    expect(file).toContain("terminal_timeout_ms: 12000");
    expect(file).toContain("approval_mode: deny");
    expect(file).toContain("search_url: http://searx.local");
    expect(file).toContain("port: 5555");

    // approval_mode deny canlı olarak onay sormadan reddeder
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo engellendi" } }] },
      { text: "Reddedildi." },
    ]);
    const denied = await readSse(await post("/api/chat", { message: "komut çalıştır" }));
    expect(denied.some((e) => e.type === "approval_request")).toBe(false);
    const deniedResult = denied.find((e) => e.type === "tool_result");
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.output).toContain("reddetti");

    // auto olarak güncellenince aynı sunucuda onaysız çalışır
    const autoRes = await fetch(url + "/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approvalMode: "auto" }),
    });
    expect((await autoRes.json()).approvalMode).toBe("auto");
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo canli-auto" } }] },
      { text: "Tamam." },
    ]);
    const autoEvents = await readSse(await post("/api/chat", { message: "oto çalıştır" }));
    expect(autoEvents.some((e) => e.type === "approval_request")).toBe(false);
    const autoResult = autoEvents.find((e) => e.type === "tool_result");
    expect(autoResult.isError).toBe(false);
    expect(autoResult.output).toContain("canli-auto");
  });

  test("PATCH /api/config modelleri ekler/siler; bağlantı testi anahtarı sızdırmaz", async () => {
    process.env.TEST_SERVER_KEY = "server-gizli-anahtar";
    try {
      const addRes = await fetch(url + "/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: [
            {
              id: "test-model",
              label: "Test Model",
              base_url: mock.url,
              model: "mock-a",
            },
            {
              id: "yeni-model",
              label: "Yeni Model",
              base_url: mock.url,
              model: "mock-c",
              apiKeyEnv: "TEST_SERVER_KEY",
            },
          ],
        }),
      });
      expect(addRes.status).toBe(200);
      const added = await addRes.json();
      expect(added.models.map((m: any) => m.id)).toEqual(["test-model", "yeni-model"]);
      expect(added.models[1]).toMatchObject({
        apiKeyEnv: "TEST_SERVER_KEY",
        apiKeyConfigured: true,
      });
      expect(JSON.stringify(added)).not.toContain("server-gizli-anahtar");
      expect(JSON.stringify(added)).not.toContain("api_key");
      const file = readFileSync(join(home, "config.yaml"), "utf8");
      expect(file).toContain("api_key: ${TEST_SERVER_KEY}");
      expect(file).not.toContain("server-gizli-anahtar");

      // kayıtlı model bağlantı testi
      mock.setTurns([{ text: "cevap" }]);
      const tested = await (await post("/api/config/models/test", { id: "yeni-model" })).json();
      expect(tested).toMatchObject({ ok: true, model: "mock-c", baseUrl: mock.url });
      expect(typeof tested.latencyMs).toBe("number");
      expect(JSON.stringify(tested)).not.toContain("server-gizli-anahtar");

      // kaydedilmemiş taslak model testi env adıyla çalışır
      mock.setTurns([{ text: "cevap" }]);
      const draft = await (
        await post("/api/config/models/test", {
          base_url: mock.url,
          model: "mock-d",
          apiKeyEnv: "TEST_SERVER_KEY",
        })
      ).json();
      expect(draft).toMatchObject({ ok: true, model: "mock-d" });
      expect(JSON.stringify(draft)).not.toContain("server-gizli-anahtar");

      const badEnv = await post("/api/config/models/test", {
        base_url: mock.url,
        model: "mock-d",
        apiKeyEnv: "kötü ad",
      });
      expect(badEnv.status).toBe(400);
      expect((await badEnv.json()).error).toContain("ortam");

      const badUrl = await post("/api/config/models/test", { base_url: "ftp://x", model: "m" });
      expect(badUrl.status).toBe(400);

      // /api/models de güncel model listesini döner
      const models = await (await fetch(url + "/api/models")).json();
      expect(models.models.map((m: any) => m.id)).toEqual(["test-model", "yeni-model"]);

      // silme
      const delRes = await fetch(url + "/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: [
            {
              id: "test-model",
              label: "Test Model",
              base_url: mock.url,
              model: "mock-a",
            },
          ],
        }),
      });
      expect(delRes.status).toBe(200);
      const deleted = await delRes.json();
      expect(deleted.models.map((m: any) => m.id)).toEqual(["test-model"]);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("${TEST_SERVER_KEY}");
    } finally {
      delete process.env.TEST_SERVER_KEY;
    }
  });

  test("PATCH /api/config Telegram ve MCP ayarlarını günceller; token değeri dönmez", async () => {
    process.env.TEST_SERVER_TG = "tg-canli-gizli";
    try {
      const res = await fetch(url + "/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          telegram: { tokenEnv: "TEST_SERVER_TG", allowedUsers: ["123", "456"] },
          mcpServers: [],
        }),
      });
      expect(res.status).toBe(200);
      const updated = await res.json();
      expect(updated.telegram).toMatchObject({
        configured: true,
        tokenConfigured: true,
        tokenEnv: "TEST_SERVER_TG",
        allowedUsers: ["123", "456"],
        running: false,
      });
      expect(JSON.stringify(updated)).not.toContain("tg-canli-gizli");
      const file = readFileSync(join(home, "config.yaml"), "utf8");
      expect(file).toContain("token: ${TEST_SERVER_TG}");
      expect(file).not.toContain("tg-canli-gizli");

      const bad = await fetch(url + "/api/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ telegram: { allowedUsers: ["sayı değil"] } }),
      });
      expect(bad.status).toBe(400);
    } finally {
      delete process.env.TEST_SERVER_TG;
    }
  });

  test("GET /api/config Telegram token değerini programatik config'te de sızdırmaz", async () => {
    const a = tempDir("ulaq-home-tg-");
    const b = tempDir("ulaq-cwd-tg-");
    const cfg = testConfig(a.dir, b.dir, {
      base_url: mock.url,
      telegram: { token: "tg-cok-gizli", allowedUsers: ["42"] },
      telegramTokenEnv: "ULAQ_TELEGRAM_TOKEN",
    });
    const s = startServer({
      config: cfg,
      port: 0,
      uiDistDir: join(b.dir, "ui-dist"),
      cron: false,
      mcp: false,
    });
    try {
      const body = await (await fetch(s.url + "/api/config")).json();
      expect(body.telegram).toMatchObject({
        configured: true,
        tokenConfigured: true,
        tokenEnv: "ULAQ_TELEGRAM_TOKEN",
        allowedUsers: ["42"],
        running: false,
      });
      expect(JSON.stringify(body)).not.toContain("tg-cok-gizli");
      expect(JSON.stringify(body)).not.toContain("api_key");
    } finally {
      s.stop();
      a.cleanup();
      b.cleanup();
    }
  });

  test("PUT /api/memory hafızayı günceller, sınır aşımını reddeder", async () => {
    const res = await fetch(url + "/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memory: "yeni notlar", user: "yeni profil" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.memory.trim()).toBe("yeni notlar");
    expect(body.user.trim()).toBe("yeni profil");
    expect(body.limits).toEqual({ memory: 2200, user: 1375 });
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toBe("yeni notlar\n");
    expect(readFileSync(join(home, "USER.md"), "utf8")).toBe("yeni profil\n");

    const tooLong = await fetch(url + "/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memory: "x".repeat(2201) }),
    });
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toContain("sınır");

    // bir alan geçersizse diğer alan da yazılmaz
    const partial = await fetch(url + "/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memory: "yazılmamalı", user: "y".repeat(1376) }),
    });
    expect(partial.status).toBe(400);
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toBe("yeni notlar\n");

    const empty = await fetch(url + "/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(empty.status).toBe(400);
  });

  test("GET/PUT /api/skills skill listesini ve içeriğini yönetir", async () => {
    mkdirSync(join(home, "skills"), { recursive: true });
    const file = join(home, "skills", "ozet.md");
    writeFileSync(
      file,
      "---\nname: ozet\ndescription: Özet çıkarır\n---\n# Özet\nil veri\n",
    );

    const list = await (await fetch(url + "/api/skills")).json();
    expect(list.skills).toHaveLength(1);
    expect(list.skills[0]).toMatchObject({
      name: "ozet",
      description: "Özet çıkarır",
    });
    expect(list.skills[0].content).toContain("il veri");

    const saved = await fetch(url + "/api/skills/ozet", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "---\nname: ozet\ndescription: Güncel\n---\n# Özet\nyeni veri\n",
      }),
    });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json();
    expect(savedBody.skill.content).toContain("yeni veri");
    expect(readFileSync(file, "utf8")).toContain("yeni veri");

    const single = await (await fetch(url + "/api/skills/ozet")).json();
    expect(single.skill.description).toContain("Güncel");

    const bad = await fetch(url + "/api/skills/ozet", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);
    const missing = await fetch(url + "/api/skills/yok");
    expect(missing.status).toBe(404);
  });

  test("GET /api/skills index ve dosya skill'lerini birleştirir; PATCH enabled kalıcıdır ve core uygular", async () => {
    const skillsDir = join(work, "skills");
    mkdirSync(join(skillsDir, "review"), { recursive: true });
    writeFileSync(
      join(skillsDir, "review", "SKILL.md"),
      "---\nname: review\ndescription: Diff inceler\n---\nREVIEW_GOVDE\n",
    );
    writeFileSync(
      join(skillsDir, "index.json"),
      JSON.stringify({
        skills: [{ id: "review", name: "Diff Review", description: "Diff inceler", triggers: ["diff"] }],
      }),
    );
    mkdirSync(join(home, "skills"), { recursive: true });
    writeFileSync(
      join(home, "skills", "ozet.md"),
      "---\nname: ozet\ndescription: Özet çıkarır\n---\nOZET_GOVDE\n",
    );
    setSkillsDir(skillsDir);
    const jsonHeaders = { "content-type": "application/json" };
    const patch = (id: string, body: unknown) =>
      fetch(url + `/api/skills/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
    const getRow = async (id: string) =>
      (await (await fetch(url + "/api/skills")).json()).skills.find((s: any) => s.id === id);

    try {
      const list = await (await fetch(url + "/api/skills")).json();
      expect(list.indexError).toBeNull();
      expect(list.skills.map((s: any) => s.id)).toEqual(["ozet", "review"]);
      expect(list.skills.find((s: any) => s.id === "review")).toMatchObject({
        name: "Diff Review",
        description: "Diff inceler",
        source: "index",
        path: join(skillsDir, "review", "SKILL.md"),
        loaded: false,
        enabled: true,
        error: null,
        triggers: ["diff"],
      });
      expect(list.skills.find((s: any) => s.id === "review").content).toContain("REVIEW_GOVDE");
      expect(list.skills.find((s: any) => s.id === "ozet")).toMatchObject({
        name: "ozet",
        description: "Özet çıkarır",
        source: "home",
        enabled: true,
        loaded: false,
        error: null,
      });

      // Bu süreçte lazy yüklenen skill "yüklü" görünür, diğeri beklemede kalır.
      await loadSkill("review");
      expect((await getRow("review")).loaded).toBe(true);
      expect((await getRow("ozet")).loaded).toBe(false);

      // Kapat: config.yaml'a yazılır
      const off = await patch("review", { enabled: false });
      expect(off.status).toBe(200);
      expect((await off.json()).skill.enabled).toBe(false);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(
        "skills:\n  disabled:\n    - review",
      );

      // Core uygular: statik index'te yok, skill_view açamaz, dinamik load reddeder.
      const allDirs = [join(home, "skills"), skillsDir];
      expect(scanSkills(allDirs).map((s) => s.name)).toEqual(["ozet"]);
      const view = createSkillViewTool(scanSkills(allDirs));
      expect((await view.execute({ name: "review" }, {} as any)).isError).toBe(true);
      await expect(loadSkill("review")).rejects.toThrow(/devre disi/);
      // Yönetim listesi kapalıyı görür (tekrar açmak için).
      expect(await getRow("review")).toMatchObject({ enabled: false });

      // Restart simülasyonu: config dosyasından yüklenen yeni sunucu da kapalıyı uygular.
      process.env.ULAQ_HOME = home;
      let restarted: UlaqServer | undefined;
      try {
        const fresh = loadConfig({ cwd: work });
        expect(fresh.skillsDisabled).toEqual(["review"]);
        restarted = startServer({
          config: fresh,
          store: new SessionStore(":memory:"),
          port: 0,
          uiDistDir: join(work, "ui-dist"),
          cron: false,
          mcp: false,
        });
        const row = (await (await fetch(restarted.url + "/api/skills")).json()).skills.find(
          (s: any) => s.id === "review",
        );
        expect(row.enabled).toBe(false);
        expect(scanSkills(allDirs).map((s) => s.name)).toEqual(["ozet"]);
      } finally {
        restarted?.stop();
        delete process.env.ULAQ_HOME;
      }

      // Tekrar aç: listeden çıkar, core geri getirir.
      const on = await patch("review", { enabled: true });
      expect((await on.json()).skill.enabled).toBe(true);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("review");
      expect(scanSkills(allDirs).map((s) => s.name)).toEqual(["ozet", "review"]);
      expect((await loadSkill("review")).content).toContain("REVIEW_GOVDE");

      // Editör sözleşmesi: index skill'i görünen adıyla içerik kaydeder.
      const edit = await fetch(url + `/api/skills/${encodeURIComponent("Diff Review")}`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ content: "---\nname: review\ndescription: Diff inceler\n---\nYENI_GOVDE\n" }),
      });
      expect(edit.status).toBe(200);
      expect(readFileSync(join(skillsDir, "review", "SKILL.md"), "utf8")).toContain("YENI_GOVDE");
      expect((await edit.json()).skill.content).toContain("YENI_GOVDE");

      // Geçersiz istekler
      expect((await patch("review", { enabled: "evet" })).status).toBe(400);
      expect((await patch("yok", { enabled: true })).status).toBe(404);
      expect((await patch("review", {})).status).toBe(400);
    } finally {
      delete process.env.ULAQ_HOME;
      resetSkillState();
      setSkillsDir(resolve(process.cwd(), "skills"));
    }
  });

  test("GET /api/skills yüklenemeyen skill'i satır hatasıyla döner, liste boşalmaz", async () => {
    const skillsDir = join(work, "skills");
    // sal: ~/.ulaq/skills altında (sunucunun statik taraması buraya bakar) ve index'te kayıtlı.
    mkdirSync(join(home, "skills", "sal"), { recursive: true });
    writeFileSync(
      join(home, "skills", "sal", "SKILL.md"),
      "---\nname: sal\ndescription: Sağlam\n---\nSAL_GOVDE\n",
    );
    // bozuk: index'te var ama SKILL.md yok.
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, "index.json"),
      JSON.stringify({
        skills: [
          { id: "bozuk", name: "Bozuk", description: "Dosyası yok", triggers: [] },
          { id: "sal", name: "Sal", description: "Sağlam", triggers: [] },
        ],
      }),
    );
    setSkillsDir(skillsDir);
    try {
      const list = await (await fetch(url + "/api/skills")).json();
      expect(list.indexError).toBeNull();
      expect(list.skills.map((s: any) => s.id)).toEqual(["bozuk", "sal"]);
      expect(list.skills[0]).toMatchObject({
        id: "bozuk",
        enabled: true,
        loaded: false,
        error: "SKILL.md bulunamadi",
        path: join(skillsDir, "bozuk", "SKILL.md"),
      });
      expect(list.skills[1]).toMatchObject({
        id: "sal",
        error: null,
        source: "index",
        path: join(home, "skills", "sal", "SKILL.md"),
      });
      expect(list.skills[1].content).toContain("SAL_GOVDE");

      // Gerçek yükleme hatası da satıra düşer.
      await expect(loadSkill("bozuk")).rejects.toThrow();
      const after = (await (await fetch(url + "/api/skills")).json()).skills.find(
        (s: any) => s.id === "bozuk",
      );
      expect(after.error?.length).toBeGreaterThan(0);
      expect(after.loaded).toBe(false);

      // Bozuk index.json: istek yine 200 döner, hata indexError'da görünür; dosya skill'leri listelenir.
      writeFileSync(join(skillsDir, "index.json"), JSON.stringify({ skills: "degil" }));
      const broken = await (await fetch(url + "/api/skills")).json();
      expect(broken.indexError).toContain("gecersiz format");
      expect(broken.skills.map((s: any) => s.id)).toEqual(["sal"]);
    } finally {
      resetSkillState();
      setSkillsDir(resolve(process.cwd(), "skills"));
    }
  });

  test("GET /api/cron listeler ve DELETE /api/cron/:id siler", async () => {
    const cronStore = new CronStore(cronFilePath({ home }));
    const job = cronStore.add({
      schedule: "her gun 09:00",
      prompt: "günlük özet çıkar",
      name: "Günlük özet",
    });

    const list = await (await fetch(url + "/api/cron")).json();
    expect(list.jobs).toHaveLength(1);
    expect(list.jobs[0]).toMatchObject({
      id: job.id,
      name: "Günlük özet",
      schedule: "her gun 09:00",
      prompt: "günlük özet çıkar",
    });

    const del = await fetch(url + `/api/cron/${job.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await del.json()).ok).toBe(true);
    expect(new CronStore(cronFilePath({ home })).list()).toHaveLength(0);

    const again = await fetch(url + `/api/cron/${job.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);
  });

  test("POST /api/chat: yavaş sağlayıcıda heartbeat gönderir, akış bitince interval durur", async () => {
    const slowHome = tempDir("ulaq-home-");
    const slowWork = tempDir("ulaq-cwd-");
    const slowMock = startMockProvider([{ text: "geç cevap", delayMs: 150 }]);
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let heartbeatHandle: ReturnType<typeof setInterval> | undefined;
    const cleared: unknown[] = [];
    globalThis.setInterval = ((fn: any, ms?: number, ...args: any[]) => {
      const handle = origSetInterval(fn, ms, ...args);
      if (ms === 25) heartbeatHandle = handle;
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: any) => {
      cleared.push(handle);
      return origClearInterval(handle);
    }) as typeof clearInterval;
    const slowConfig = testConfig(slowHome.dir, slowWork.dir, {
      base_url: slowMock.url,
      models: [{ id: "test-model", label: "Test Model", base_url: slowMock.url, model: "mock-a" }],
    });
    const slowApp = startServer({
      config: slowConfig,
      port: 0,
      uiDistDir: join(slowWork.dir, "ui-dist"),
      heartbeatMs: 25,
      cron: false,
      mcp: false,
    });
    try {
      const res = await fetch(slowApp.url + "/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "yavaş model selam" }),
      });
      expect(res.status).toBe(200);
      const events = await readSse(res);
      expect(events.filter((e) => e.type === "heartbeat").length).toBeGreaterThanOrEqual(2);
      expect(events.some((e) => e.type === "done")).toBe(true);
      expect(events.some((e) => e.type === "text_delta")).toBe(true);
      expect(heartbeatHandle).toBeDefined();
      expect(cleared).toContain(heartbeatHandle);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      slowApp.stop();
      slowMock.stop();
      slowHome.cleanup();
      slowWork.cleanup();
    }
  });
});
