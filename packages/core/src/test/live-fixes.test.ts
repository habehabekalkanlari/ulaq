import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startServer, type UlaqServer } from "../server";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer | null;
let url: string;

beforeEach(() => {
  const a = tempDir("ulaq-live-home-");
  const b = tempDir("ulaq-live-cwd-");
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

function start() {
  const config = testConfig(home, work, {
    base_url: mock.url,
    model: "freepi",
    models: [
      { id: "freepi", label: "FreePi", base_url: mock.url, model: "mock-a" },
      { id: "sandbase-paid", label: "Sandbase Paid", base_url: mock.url, model: "mock-b" },
    ],
    fallback: ["sandbase-paid"],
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

describe("fallback uyarısı iş kaydına yazılır", () => {
  test("freepi -> sandbase-paid geçişi model, sebep ve paid işaretiyle kalıcı işe yazılır", async () => {
    start();
    mock.setTurns([{ error: "limit 429" }, { text: "yedek cevap" }]);
    const res = await fetch(url + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "selam" }),
    });
    const events = await readSse(res);
    const fallback = events.find((e) => e.type === "model_fallback");
    expect(fallback).toMatchObject({ from: "freepi", to: "sandbase-paid" });
    expect(String(fallback.reason)).toContain("limit 429");

    const jobs = await (await fetch(url + "/api/jobs")).json();
    expect(jobs.jobs).toHaveLength(1);
    expect(jobs.jobs[0]).toMatchObject({
      status: "bitti",
      fallbackFrom: "freepi",
      fallbackTo: "sandbase-paid",
      fallbackPaid: true,
    });
    expect(jobs.jobs[0].fallbackReason).toContain("limit 429");
    expect(app!.jobs.getJob(jobs.jobs[0].id)).toMatchObject({
      fallbackFrom: "freepi",
      fallbackTo: "sandbase-paid",
      fallbackPaid: true,
    });
  });
});
