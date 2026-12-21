import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MAX_BOT_ADDITIONS, SuggestionStore, classifyFailure, parseSuggestionResponse } from "../proposer";
import { startServer, type UlaqServer } from "../server";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { tempDir, testConfig } from "./helpers";

const judgeReject = (reason: string) =>
  JSON.stringify({ approved: false, reason });

const suggestionReply = (text: string, rationale: string, kind = "rule") =>
  JSON.stringify({ kind, text, rationale });

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer | null;
let url: string;

beforeEach(() => {
  const a = tempDir("ulaq-proposer-home-");
  const b = tempDir("ulaq-proposer-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mock = startMockProvider([{ text: "varsayılan" }]);
  app = null;
});

afterEach(() => {
  app?.stop();
  app = null;
  mock.stop();
  cleanup();
});

function start(): UlaqServer {
  const config = testConfig(home, work, {
    base_url: mock.url,
    model: "test-model",
    models: [{ id: "test-model", label: "Test Model", base_url: mock.url, model: "mock-a" }],
  });
  app = startServer({
    config,
    port: 0,
    uiDistDir: join(work, "ui-dist"),
    approvalTimeoutMs: 5000,
  });
  url = app.url;
  return app;
}

const post = (path: string, body?: unknown) =>
  fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

function rejectedJobTurns(
  reason: string,
  lessonText: string,
  suggestion?: { text: string; rationale: string; kind?: string },
) {
  const turns: Array<{ text: string }> = [
    { text: "notlar.txt oluşturuldu, tamamlandı." },
    { text: judgeReject(reason) },
    { text: "tamamlandı." },
    { text: judgeReject(reason) },
    { text: lessonText },
  ];
  if (suggestion) {
    turns.push({
      text: suggestionReply(suggestion.text, suggestion.rationale, suggestion.kind),
    });
  }
  return turns;
}

async function runRejectedJob(turns: Array<{ text: string }>) {
  mock.setTurns(turns);
  const res = await post("/api/chat", {
    message: "notlar.txt dosyasını oluştur",
    botId: "kodcu",
  });
  return readSse(res);
}

describe("önerici yardımcıları", () => {
  test("başarısızlık türlerini sınıflandırır ve öneri JSON'unu ayrıştırır", () => {
    expect(classifyFailure("notlar.txt dosyası diskte bulunamadı; kanıt yok.", "notlar.txt oluştur")).toBe(
      "dosya-kaniti-yok",
    );
    expect(classifyFailure("test çıktısı yok", "testleri çalıştır")).toBe("test-kaniti-yok");
    expect(classifyFailure("kaynak bulunamadı", "konuyu araştır")).toBe("kaynak-kaniti-yok");
    expect(classifyFailure("disk dolu", "dosya kaydet")).toBe("disk-alani");

    expect(
      parseSuggestionResponse(
        '```json\n{"kind":"system_prompt","text":"Dosyayı önce doğrula.","rationale":"Kanıtsız tamamlandı dedi."}\n```',
      ),
    ).toEqual({
      kind: "system_prompt",
      text: "Dosyayı önce doğrula.",
      rationale: "Kanıtsız tamamlandı dedi.",
    });
    expect(parseSuggestionResponse("bozuk")).toBeNull();
  });
});

describe("sunucu önerici akışı", () => {
  test("tek hatada öneri yok; aynı tür hata 2 kez olunca tek öneri üretilir ve kendiliğinden uygulanmaz", async () => {
    start();
    const reason = "notlar.txt dosyası diskte bulunamadı; kanıt yok.";
    const suggestionText = "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.";
    const rationale = "notlar.txt dosyası iki kez kanıtsız bırakıldı.";

    // 1. başarısızlık: tek hata -> sadece ders yazılır, öneri yok.
    const events1 = await runRejectedJob(
      rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."),
    );
    expect(events1.some((e) => e.type === "done")).toBe(true);
    expect((await (await fetch(url + "/api/suggestions")).json()).suggestions).toHaveLength(0);
    expect(mock.requests).toHaveLength(5); // 2 ajan + 2 yargıç + 1 ders

    // 2. aynı tür hata: önerici ayrı çağrı yapar, öneri kuyruğa düşer.
    const events2 = await runRejectedJob(
      rejectedJobTurns(reason, "Dosya kanıtı olmadan tamamlandı deme.", {
        text: suggestionText,
        rationale,
        kind: "rule",
      }),
    );
    expect(events2.some((e) => e.type === "done")).toBe(true);
    const proposerReq = mock.requests[10];
    expect(JSON.stringify(proposerReq.messages)).toContain("prompt improvement proposer");
    expect(JSON.stringify(proposerReq.messages)).toContain("dosya-kaniti-yok");

    const suggestions = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      botId: "kodcu",
      botName: "Kodcu",
      kind: "rule",
      text: suggestionText,
      rationale,
      failureType: "dosya-kaniti-yok",
      status: "pending",
    });

    // Onaylanmadan kalıcı ek yok, sonraki promptta öneri geçmez.
    expect(app!.suggestions.listAdditions("kodcu")).toHaveLength(0);
    const beforeChat = mock.requests.length;
    mock.setTurns([{ text: "merhaba" }]);
    await readSse(await post("/api/chat", { message: "selam", botId: "kodcu" }));
    const system = String(mock.requests[beforeChat].messages[0].content);
    expect(system).not.toContain(suggestionText);
    expect(system).not.toContain("Kalıcı Prompt Ekleri");
  });

  test("kabul edince kalıcı prompt ekine yazılır ve sonraki işte prompta girer; tek tek kaldırılabilir", async () => {
    start();
    const reason = "notlar.txt dosyası diskte bulunamadı; kanıt yok.";
    const suggestionText = "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.";
    await runRejectedJob(rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."));
    await runRejectedJob(
      rejectedJobTurns(reason, "Dosya kanıtı olmadan tamamlandı deme.", {
        text: suggestionText,
        rationale: "notlar.txt dosyası iki kez kanıtsız bırakıldı.",
        kind: "rule",
      }),
    );

    const pending = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
    expect(pending).toHaveLength(1);
    const accepted = await post(`/api/suggestions/${pending[0].id}/accept`);
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.json();
    expect(acceptedBody.addition.text).toBe(suggestionText);

    // Kuyruk boşaldı; ek botun kalıcı eklerinde görünüyor.
    expect((await (await fetch(url + "/api/suggestions")).json()).suggestions).toHaveLength(0);
    const additionsRes = await (await fetch(url + "/api/bots/kodcu/additions")).json();
    expect(additionsRes).toMatchObject({ botId: "kodcu", limit: MAX_BOT_ADDITIONS, full: false });
    expect(additionsRes.additions).toHaveLength(1);
    expect(additionsRes.additions[0].text).toBe(suggestionText);

    // Sonraki işin sistem promptunda kabul edilen ek var.
    const beforeChat = mock.requests.length;
    mock.setTurns([{ text: "merhaba" }]);
    await readSse(await post("/api/chat", { message: "selam", botId: "kodcu" }));
    const system = String(mock.requests[beforeChat].messages[0].content);
    expect(system).toContain("Kalıcı Prompt Ekleri");
    expect(system).toContain(suggestionText);

    // Ek kaldırılınca sonraki prompttan çıkar.
    const additionId = additionsRes.additions[0].id;
    const del = await fetch(url + `/api/bots/kodcu/additions/${additionId}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect((await (await fetch(url + "/api/bots/kodcu/additions")).json()).additions).toHaveLength(0);

    const beforeAfterDelete = mock.requests.length;
    mock.setTurns([{ text: "merhaba" }]);
    await readSse(await post("/api/chat", { message: "selam", botId: "kodcu" }));
    const afterSystem = String(mock.requests[beforeAfterDelete].messages[0].content);
    expect(afterSystem).not.toContain(suggestionText);
  });

  test("reddedilen öneri kuyruktan silinir ve aynı hata türünde tekrar üretilmez", async () => {
    start();
    const reason = "notlar.txt dosyası diskte bulunamadı; kanıt yok.";
    const suggestionText = "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.";
    await runRejectedJob(rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."));
    await runRejectedJob(
      rejectedJobTurns(reason, "Dosya kanıtı olmadan tamamlandı deme.", {
        text: suggestionText,
        rationale: "notlar.txt dosyası iki kez kanıtsız bırakıldı.",
        kind: "rule",
      }),
    );
    const pending = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
    expect(pending).toHaveLength(1);
    const rejected = await post(`/api/suggestions/${pending[0].id}/reject`);
    expect(rejected.status).toBe(200);
    expect((await (await fetch(url + "/api/suggestions")).json()).suggestions).toHaveLength(0);
    expect(app!.suggestions.listSuggestions("kodcu", "rejected")).toHaveLength(1);

    // Aynı hata türü yeniden olsa bile önerici çağrılmaz, yeni öneri açılmaz.
    const before = mock.requests.length;
    const events = await runRejectedJob(rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."));
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(mock.requests.length - before).toBe(5); // önerici çağrısı yok
    expect((await (await fetch(url + "/api/suggestions")).json()).suggestions).toHaveLength(0);
    expect(app!.suggestions.listSuggestions("kodcu", "pending")).toHaveLength(0);
  });

  test("10 kabul edilmiş ek sınırı: yeni ek ve yeni öneri üretilmez, arayüz notu için full döner", async () => {
    start();
    for (let i = 1; i <= MAX_BOT_ADDITIONS; i++) {
      const res = app!.suggestions.addAddition({
        botId: "kodcu",
        kind: "rule",
        text: `Kalıcı kural ${i}: kanıt olmadan tamamlandı deme.`,
      });
      expect(res.addition).toBeTruthy();
    }
    const over = app!.suggestions.addAddition({
      botId: "kodcu",
      kind: "rule",
      text: "On birinci kural eklenemez.",
    });
    expect(over.addition).toBeNull();
    expect(over.error).toContain("en fazla 10");

    const list = await (await fetch(url + "/api/bots/kodcu/additions")).json();
    expect(list.full).toBe(true);
    expect(list.additions).toHaveLength(MAX_BOT_ADDITIONS);

    const reason = "notlar.txt dosyası diskte bulunamadı; kanıt yok.";
    await runRejectedJob(rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."));
    const beforeSecond = mock.requests.length;
    await runRejectedJob(rejectedJobTurns(reason, "Kanıtsız tamamlandı deme."));

    // Sınır dolu: önerici ayrı çağrısı yok, bekleyen öneri oluşmaz.
    expect(mock.requests.length - beforeSecond).toBe(5);
    expect((await (await fetch(url + "/api/suggestions")).json()).suggestions).toHaveLength(0);
    const bots = await (await fetch(url + "/api/bots")).json();
    expect(bots.bots.find((b: any) => b.id === "kodcu")).toMatchObject({
      additionsCount: MAX_BOT_ADDITIONS,
      additionsFull: true,
    });

    // Prompt şişmesin: 10 ek system prompta girer ama öneri metni girmez.
    const beforeChat = mock.requests.length;
    mock.setTurns([{ text: "merhaba" }]);
    await readSse(await post("/api/chat", { message: "selam", botId: "kodcu" }));
    const system = String(mock.requests[beforeChat].messages[0].content);
    expect(system).toContain("Kalıcı kural 10");
    expect(system).not.toContain("On birinci kural");
  });

  test("reddedilen öneri aynı botun farklı hata türünü engellemez", () => {
    const store = new SuggestionStore(join(home, "ulaq.db"));
    const rejected = store.createSuggestion({
      botId: "kodcu",
      kind: "rule",
      text: "Dosyayı doğrula.",
      rationale: "Dosya hatası.",
      failureType: "dosya-kaniti-yok",
    })!;
    store.rejectSuggestion(rejected.id);
    expect(store.hasRejectedSuggestion("kodcu", "dosya-kaniti-yok")).toBe(true);
    expect(store.hasRejectedSuggestion("kodcu", "test-kaniti-yok")).toBe(false);
    store.close();
  });
});
