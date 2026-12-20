import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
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
    models: [{ id: "test-model", label: "Test Model", base_url: mock.url, model: "mock-a" }],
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

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await Bun.sleep(10);
  }
  throw new Error("waitFor zaman aşımı");
}

describe("bot durum göstergesi ve onay kuyruğu", () => {
  test("onay bekleyen iş tek listede görünür, bot durumu onay_bekliyor olur; çözülünce bitti olur", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo onay-kuyrugu" } }] },
      { text: "tamamlandı" },
    ]);

    const res = await post("/api/chat", { message: "onay kuyruğu testi", botId: "kodcu" });
    let pendingSeen = 0;
    let botStatusDuringApproval = "";
    const events = await readSse(res, async (ev) => {
      if (ev.type !== "approval_request") return;
      const list = await (await fetch(url + "/api/approvals")).json();
      expect(list.approvals).toHaveLength(1);
      pendingSeen = list.approvals.length;
      const item = list.approvals[0];
      expect(item).toMatchObject({
        id: ev.id,
        botId: "kodcu",
        tool: "terminal",
      });
      expect(item.description).toContain("echo onay-kuyrugu");
      expect(item.sessionId).toBeTruthy();

      const bots = await (await fetch(url + "/api/bots")).json();
      botStatusDuringApproval = bots.bots.find((b: any) => b.id === "kodcu").status;
      const statuses = await (await fetch(url + "/api/bot-status")).json();
      expect(statuses.statuses.kodcu).toBe("onay_bekliyor");

      const approval = await post(`/api/approvals/${ev.id}`, { approved: true });
      expect(approval.status).toBe(200);
    });

    expect(pendingSeen).toBe(1);
    expect(botStatusDuringApproval).toBe("onay_bekliyor");
    expect(events.some((e) => e.type === "tool_result" && !e.isError)).toBe(true);
    expect(events.some((e) => e.type === "done" && e.stopReason === "complete")).toBe(true);

    // Onay listesi boşaldı, bot durumu bitti.
    const afterApprovals = await (await fetch(url + "/api/approvals")).json();
    expect(afterApprovals.approvals).toHaveLength(0);
    const afterBots = await (await fetch(url + "/api/bots")).json();
    expect(afterBots.bots.find((b: any) => b.id === "kodcu").status).toBe("bitti");

    const activity = await (await fetch(url + "/api/activity")).json();
    const record = activity.activities[0];
    expect(record).toMatchObject({
      botId: "kodcu",
      jobStatus: "bitti",
      task: "onay kuyruğu testi",
    });
    expect(record.outputSummary).toContain("tamamlandı");
  });

  test("reddedilen onay kuyruktan düşer ve bot hata durumuna geçmeden işi bitirir", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo red" } }] },
      { text: "reddedildi" },
    ]);
    const res = await post("/api/chat", { message: "red testi" });
    await readSse(res, async (ev) => {
      if (ev.type !== "approval_request") return;
      const r = await post(`/api/approvals/${ev.id}`, { approved: false });
      expect(r.status).toBe(200);
    });
    const approvals = await (await fetch(url + "/api/approvals")).json();
    expect(approvals.approvals).toHaveLength(0);
    const bots = await (await fetch(url + "/api/bots")).json();
    expect(bots.bots.find((b: any) => b.id === "ulaq").status).toBe("bitti");
  });

  test("GET /api/events durum ve onay değişimlerini anlık yayınlar", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo canli" } }] },
      { text: "canlı bitti" },
    ]);
    const ac = new AbortController();
    const sseRes = await fetch(url + "/api/events", { signal: ac.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const liveEvents: any[] = [];
    const reading = (async () => {
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (!line.trim().startsWith("data:")) continue;
            try {
              liveEvents.push(JSON.parse(line.trim().slice(5).trim()));
            } catch {
              /* yoksay */
            }
          }
        }
      } catch {
        /* abort */
      }
    })();

    await waitFor(() => liveEvents.some((e) => e.type === "snapshot"));
    expect(liveEvents[0]).toMatchObject({ type: "snapshot" });

    const res = await post("/api/chat", { message: "canlı yayın testi", botId: "testci" });
    await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        await post(`/api/approvals/${ev.id}`, { approved: true });
      }
    });

    await waitFor(() =>
      liveEvents.some(
        (e) =>
          e.type === "bot_status" &&
          e.botId === "testci" &&
          e.status === "onay_bekliyor",
      ),
    );
    await waitFor(() =>
      liveEvents.some(
        (e) => e.type === "bot_status" && e.botId === "testci" && e.status === "bitti",
      ),
    );
    expect(liveEvents.some((e) => e.type === "approval_added")).toBe(true);
    expect(liveEvents.some((e) => e.type === "approval_removed")).toBe(true);

    ac.abort();
    await reading;
  });
});
