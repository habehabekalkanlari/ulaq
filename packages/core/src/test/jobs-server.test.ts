import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { JobStore } from "../jobs";
import { startServer, type UlaqServer } from "../server";
import { tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer | null;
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
  app = null;
});

afterEach(() => {
  app?.stop();
  app = null;
  mock.stop();
  cleanup();
});

function config() {
  return testConfig(home, work, {
    base_url: mock.url,
    models: [{ id: "test-model", label: "Test Model", base_url: mock.url, model: "mock-a" }],
  });
}

function start(): UlaqServer {
  app = startServer({
    config: config(),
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

describe("işlerin kalıcılığı ve sunucu yeniden başlatma", () => {
  test("tamamlanan iş ulaq.db'ye yazılır; sunucu kapanıp açılınca iş listesi ve durum geri gelir", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo kalici" } }] },
      { text: "kalıcı cevap" },
    ]);
    start();
    const res = await post("/api/chat", { message: "kalıcılık sınavı", botId: "kodcu" });
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        await post(`/api/approvals/${ev.id}`, { approved: true });
      }
    });
    expect(events.some((e) => e.type === "done")).toBe(true);

    const first = await (await fetch(url + "/api/jobs")).json();
    expect(first.jobs).toHaveLength(1);
    expect(first.jobs[0]).toMatchObject({
      bot: "kodcu",
      task: "kalıcılık sınavı",
      status: "bitti",
      outputSummary: "kalıcı cevap",
    });
    expect(first.jobs[0].startedAt).toBeGreaterThan(0);
    expect(first.jobs[0].finishedAt).toBeGreaterThanOrEqual(first.jobs[0].startedAt);

    const jobId = first.jobs[0].id;
    app?.stop();
    app = null;

    // Diskten doğrudan doğrula: aynı ulaq.db dosyası kullanılıyor.
    const direct = new JobStore(join(home, "ulaq.db"));
    expect(direct.getJob(jobId)).toMatchObject({ status: "bitti", bot: "kodcu" });
    direct.close();

    start();
    const jobsAfter = await (await fetch(url + "/api/jobs")).json();
    expect(jobsAfter.jobs).toHaveLength(1);
    expect(jobsAfter.jobs[0]).toMatchObject({ id: jobId, status: "bitti", task: "kalıcılık sınavı" });

    const activity = await (await fetch(url + "/api/activity")).json();
    expect(activity.activities[0]).toMatchObject({
      id: jobId,
      jobStatus: "bitti",
      task: "kalıcılık sınavı",
    });
    const bots = await (await fetch(url + "/api/bots")).json();
    expect(bots.bots.find((b: any) => b.id === "kodcu").status).toBe("bitti");
    // Yeniden başlatma tamamlanmış işi tekrar çalıştırmaz.
    expect(mock.requests).toHaveLength(2);
  });

  test("sunucu kapanırken calisiyor kalan iş yeni açılışta yarim_kaldi olur ve otomatik başlatılmaz", async () => {
    const pre = new JobStore(join(home, "ulaq.db"));
    pre.createJob({
      id: "act_yarim",
      bot: "arastirmaci",
      sessionId: null,
      task: "yarıda kalan araştırma",
      status: "calisiyor",
      startedAt: 1234,
    });
    pre.createJob({
      id: "act_onay",
      bot: "testci",
      sessionId: null,
      task: "onayda kalan iş",
      status: "onay_bekliyor",
      startedAt: 1235,
    });
    pre.close();

    start();
    const jobs = await (await fetch(url + "/api/jobs")).json();
    const interrupted = jobs.jobs.find((j: any) => j.id === "act_yarim");
    expect(interrupted).toMatchObject({
      status: "yarim_kaldi",
      bot: "arastirmaci",
      task: "yarıda kalan araştırma",
    });
    expect(interrupted.finishedAt).toBeGreaterThanOrEqual(1234);
    expect(jobs.jobs.find((j: any) => j.id === "act_onay").status).toBe("yarim_kaldi");

    const bots = await (await fetch(url + "/api/bots")).json();
    expect(bots.bots.find((b: any) => b.id === "arastirmaci").status).toBe("yarim_kaldi");
    const activity = await (await fetch(url + "/api/activity")).json();
    expect(activity.activities.some((a: any) => a.jobStatus === "yarim_kaldi")).toBe(true);

    // Otomatik yeniden başlatma yok: sağlayıcıya hiç istek gitmedi.
    expect(mock.requests).toHaveLength(0);

    // İkinci restart yarim_kaldi durumunu korur.
    app?.stop();
    app = null;
    start();
    const jobs2 = await (await fetch(url + "/api/jobs")).json();
    expect(jobs2.jobs.find((j: any) => j.id === "act_yarim").status).toBe("yarim_kaldi");
    expect(mock.requests).toHaveLength(0);
  });
});
