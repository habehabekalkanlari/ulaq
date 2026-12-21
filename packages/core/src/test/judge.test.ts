import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { judgeJob, parseJudgeResponse, missingEvidence, analyzeTaskExpectations, gatherJobEvidence } from "../judge";
import { startServer, type UlaqServer } from "../server";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { scriptedProvider, tempDir, testConfig } from "./helpers";

const judgeReply = (approved: boolean, reason: string) =>
  JSON.stringify({ approved, reason });

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer | null;
let url: string;

beforeEach(() => {
  const a = tempDir("ulaq-judge-home-");
  const b = tempDir("ulaq-judge-cwd-");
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

const post = (path: string, body: unknown) =>
  fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("yargıç yardımcıları", () => {
  test("JSON yanıtını ayrıştırır; dosya/test/araştırma beklentilerini ve kanıtı anlar", () => {
    expect(parseJudgeResponse('```json\n{"approved":true,"reason":"Dosya diskte var."}\n```')).toEqual({
      approved: true,
      reason: "Dosya diskte var.",
    });
    expect(parseJudgeResponse("bozuk cevap")).toBeNull();

    expect(analyzeTaskExpectations("rapor.txt dosyasını oluştur")).toMatchObject({
      file: true,
      test: false,
      research: false,
    });
    expect(analyzeTaskExpectations("testleri çalıştır")).toMatchObject({
      file: false,
      test: true,
      research: false,
    });
    expect(analyzeTaskExpectations("konuyu kaynaklarıyla araştır")).toMatchObject({
      file: false,
      test: false,
      research: true,
    });
    expect(analyzeTaskExpectations("selam, nasılsın")).toMatchObject({
      file: false,
      test: false,
      research: false,
    });

    const testEvidence = gatherJobEvidence({
      cwd: work,
      task: "testleri çalıştır",
      calls: [
        {
          name: "terminal",
          args: { command: "bun test" },
          output: "3 pass\n0 fail",
          isError: false,
        },
      ],
    });
    expect(
      missingEvidence({ file: false, test: true, research: false }, testEvidence),
    ).toEqual([]);
  });

  test("araştırma kaynağı yoksa yargıç reddeder; kaynak varsa onaylar", async () => {
    const config = testConfig(home, work);
    const rejectProvider = scriptedProvider([
      { text: judgeReply(false, "Araştırma için hiçbir kaynak getirilmedi.") },
    ]);
    const rejected = await judgeJob({
      config,
      task: "konuyu kaynaklarıyla araştır",
      claim: "Araştırdım, her şey doğru.",
      cwd: work,
      calls: [],
      provider: rejectProvider.provider,
    });
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toContain("kaynak");

    const okProvider = scriptedProvider([
      { text: judgeReply(true, "Kaynak bağlantısı kanıt olarak mevcut.") },
    ]);
    const approved = await judgeJob({
      config,
      task: "konuyu kaynaklarıyla araştır",
      claim: "Araştırdım.",
      cwd: work,
      calls: [
        {
          name: "web_search",
          args: { query: "ulaq harness" },
          output: "1. Ulaq dokümanı - https://example.com/kaynak",
          isError: false,
        },
      ],
      provider: okProvider.provider,
    });
    expect(approved.approved).toBe(true);
    expect(approved.reason).toBe("Kaynak bağlantısı kanıt olarak mevcut.");
  });
});

describe("sunucu yargıç akışı", () => {
  test("kanıtlı iş onaylanır: dosya diskten okunur, yargıç ayrı çağrıdır", async () => {
    start();
    mock.setTurns([
      {
        toolCalls: [
          { name: "write_file", arguments: { path: "rapor.txt", content: "Merhaba kanıt" } },
        ],
      },
      { text: "rapor.txt oluşturuldu, tamamlandı." },
      { text: judgeReply(true, "rapor.txt diskte içeriğiyle doğrulandı.") },
    ]);

    const res = await post("/api/chat", {
      message: "rapor.txt dosyasını oluştur",
      botId: "kodcu",
    });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "done")).toBe(true);
    const judgeEvent = events.find((e) => e.type === "judge_result");
    expect(judgeEvent).toMatchObject({
      approved: true,
      reason: "rapor.txt diskte içeriğiyle doğrulandı.",
      final: true,
    });
    expect(existsSync(join(work, "rapor.txt"))).toBe(true);
    expect(readFileSync(join(work, "rapor.txt"), "utf8")).toBe("Merhaba kanıt");

    // Yargıç ayrı bir çağrı ve ayrı bir prompttur; dosya içeriği kanıt olarak gider.
    expect(mock.requests).toHaveLength(3);
    const judgeSystem = String(mock.requests[2].messages[0].content);
    const judgeUser = String(mock.requests[2].messages[1].content);
    expect(judgeSystem).toContain("independent judge");
    expect(judgeUser).toContain("Merhaba kanıt");
    expect(judgeUser).toContain("Botun iddiası");

    const jobs = await (await fetch(url + "/api/jobs")).json();
    expect(jobs.jobs[0]).toMatchObject({
      status: "bitti",
      judgeStatus: "onaylandi",
      judgeReason: "rapor.txt diskte içeriğiyle doğrulandı.",
    });
    const activity = await (await fetch(url + "/api/activity")).json();
    expect(activity.activities[0]).toMatchObject({
      judgeStatus: "onaylandi",
      judgeReason: "rapor.txt diskte içeriğiyle doğrulandı.",
    });
  });

  test("kanıtsız iş reddedilir, bir kez tekrar dener ve ikinci redde yarim_kaldi kalır; red sebebi derse yazılır", async () => {
    start();
    const reason1 = "notlar.txt dosyası diskte bulunamadı.";
    const reason2 = "notlar.txt hâlâ oluşturulmadı, kanıt yok.";
    mock.setTurns([
      { text: "notlar.txt oluşturuldu, tamamlandı." },
      { text: judgeReply(false, reason1) },
      { text: "tamamlandı." },
      { text: judgeReply(false, reason2) },
      { text: "Dosya oluşturma işlerinde önce dosyanın diskte oluştuğunu doğrula; notlar.txt hâlâ oluşturulmadı, kanıt yok." },
    ]);

    const res = await post("/api/chat", {
      message: "notlar.txt dosyasını oluştur",
      botId: "kodcu",
    });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "done")).toBe(true);

    const judgeEvents = events.filter((e) => e.type === "judge_result");
    expect(judgeEvents).toHaveLength(2);
    expect(judgeEvents[0]).toMatchObject({ approved: false, reason: reason1, final: false });
    expect(judgeEvents[1]).toMatchObject({ approved: false, reason: reason2, final: true });
    expect(existsSync(join(work, "notlar.txt"))).toBe(false);

    // İkinci deneme promptunda ilk red sebebi var; sonsuz döngü yok (2 ajan + 2 yargıç + 1 ders).
    expect(mock.requests).toHaveLength(5);
    const retryReq = mock.requests[2];
    const retryText = JSON.stringify(retryReq.messages);
    expect(retryText).toContain(reason1);
    expect(retryText).toContain("Yargıç reddi");

    const jobs = await (await fetch(url + "/api/jobs")).json();
    expect(jobs.jobs).toHaveLength(1);
    expect(jobs.jobs[0]).toMatchObject({
      status: "yarim_kaldi",
      error: reason2,
      judgeStatus: "reddedildi",
      judgeReason: reason2,
      task: "notlar.txt dosyasını oluştur",
    });

    // Red sebebi ders defterine yazıldı (1. adım akışı).
    const lessons = (await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons;
    expect(lessons).toHaveLength(1);
    expect(lessons[0].lesson).toContain("notlar.txt hâlâ oluşturulmadı");
    expect(lessons[0].sourceJobId).toBe(jobs.jobs[0].id);
    // Ders çıkarma çağrısı yargıç red sebebini promptunda taşıdı.
    expect(JSON.stringify(mock.requests[4].messages)).toContain(`Yargıç red sebebi: ${reason2}`);
  });

  test("ilk redden sonra ikinci deneme kanıt üretirse iş onaylanır", async () => {
    start();
    const rejectReason = "sonuc.txt dosyası bulunamadı.";
    mock.setTurns([
      { text: "sonuc.txt oluşturuldu, tamamlandı." },
      { text: judgeReply(false, rejectReason) },
      {
        toolCalls: [
          { name: "write_file", arguments: { path: "sonuc.txt", content: "kanıt 42" } },
        ],
      },
      { text: "sonuc.txt oluşturuldu." },
      { text: judgeReply(true, "sonuc.txt diskte kanıt 42 içeriğiyle var.") },
    ]);

    const res = await post("/api/chat", {
      message: "sonuc.txt dosyasını oluştur",
      botId: "kodcu",
    });
    const events = await readSse(res);
    const judgeEvents = events.filter((e) => e.type === "judge_result");
    expect(judgeEvents).toHaveLength(2);
    expect(judgeEvents[0]).toMatchObject({ approved: false, final: false });
    expect(judgeEvents[1]).toMatchObject({ approved: true, final: true });
    expect(existsSync(join(work, "sonuc.txt"))).toBe(true);
    expect(mock.requests).toHaveLength(5);

    const jobs = await (await fetch(url + "/api/jobs")).json();
    expect(jobs.jobs[0]).toMatchObject({
      status: "bitti",
      judgeStatus: "onaylandi",
      judgeReason: "sonuc.txt diskte kanıt 42 içeriğiyle var.",
    });
    const lessons = (await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons;
    expect(lessons).toHaveLength(0);
  });

  test("sohbet cevabında yargıç koşmaz, ek çağrı ve gecikme olmaz", async () => {
    start();
    mock.setTurns([{ text: "İyiyim, teşekkür ederim!" }]);
    const res = await post("/api/chat", { message: "selam, nasılsın?", botId: "kodcu" });
    const events = await readSse(res);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.some((e) => e.type === "judge_result")).toBe(false);
    expect(mock.requests).toHaveLength(1);

    const jobs = await (await fetch(url + "/api/jobs")).json();
    expect(jobs.jobs[0]).toMatchObject({
      status: "bitti",
      judgeStatus: null,
      judgeReason: null,
    });
  });
});
