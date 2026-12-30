import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Inbox } from "../inbox";
import { startServer, type UlaqServer } from "../server";
import { tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";

describe("Inbox (bot tarafı fonksiyonlar)", () => {
  test("approval ve question Promise döner, cevaplanınca çözülür ve satır düşer", async () => {
    const inbox = new Inbox();

    const approvalPromise = inbox.approval("kodcu", "rm -rf tmp");
    const questionPromise = inbox.question("arastirmaci", "Hangi dosya?", ["a.ts", "b.ts"]);

    let list = inbox.list();
    expect(list.map((i) => i.kind)).toEqual(["approval", "question"]);
    expect(list[0]).toMatchObject({
      agent: "kodcu",
      kind: "approval",
      title: "rm -rf tmp",
      options: ["Onayla", "Reddet"],
    });
    expect(list[1]).toMatchObject({
      agent: "arastirmaci",
      kind: "question",
      options: ["a.ts", "b.ts"],
    });
    expect(inbox.pendingCount()).toBe(2);

    expect(inbox.answer(list[0].id, "Onayla")).toBe(true);
    expect(await approvalPromise).toBe("Onayla");
    expect(inbox.pendingCount()).toBe(1);
    expect(inbox.list().map((i) => i.kind)).toEqual(["question"]);

    expect(inbox.answer(list[1].id, "b.ts")).toBe(true);
    expect(await questionPromise).toBe("b.ts");
    expect(inbox.pendingCount()).toBe(0);
    expect(inbox.list()).toHaveLength(0);
    // Aynı satır ikinci kez cevaplanamaz.
    expect(inbox.answer(list[1].id, "a.ts")).toBe(false);
  });

  test("error ve done satırları cevap beklemez, en eski en üstte sıralanır", () => {
    const inbox = new Inbox();
    const done = inbox.done("ulaq", "rapor hazır");
    const err = inbox.error("testci", "testler kırmızı");

    expect(inbox.pendingCount()).toBe(0);
    expect(done.kind).toBe("done");
    expect(err.kind).toBe("error");
    expect(inbox.list().map((i) => i.id)).toEqual([done.id, err.id]);
    expect(inbox.dismiss(err.id)).toBe(true);
    expect(inbox.list().map((i) => i.id)).toEqual([done.id]);
    expect(inbox.dismiss(done.id)).toBe(true);
    expect(inbox.list()).toHaveLength(0);
  });
});

describe("Inbox sunucu akışı", () => {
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

  test("onay isteği inbox'a düşer; inbox'tan cevaplanınca bot çalışmaya döner ve iş bitince done satırı gelir", async () => {
    mock.setTurns([
      { toolCalls: [{ name: "terminal", arguments: { command: "echo inbox-testi" } }] },
      { text: "inbox tamamlandı" },
    ]);

    const res = await post("/api/chat", { message: "inbox onay testi", botId: "kodcu" });
    let inboxItemId = "";
    await readSse(res, async (ev) => {
      if (ev.type !== "approval_request") return;
      const data = await (await fetch(url + "/api/inbox")).json();
      expect(data.pending).toBe(1);
      const item = data.items.find((i: any) => i.kind === "approval");
      expect(item).toMatchObject({
        id: ev.id,
        agent: "kodcu",
        kind: "approval",
        options: ["Onayla", "Reddet"],
      });
      inboxItemId = item.id;

      // Bot waiting durumunda.
      const states = await (await fetch(url + "/api/bot-status")).json();
      expect(states.states.kodcu).toBe("waiting");

      const answerRes = await post(`/api/inbox/${item.id}`, { answer: "Onayla" });
      expect(answerRes.status).toBe(200);
    });

    expect(inboxItemId).toBeTruthy();

    // Onay satırı düştü, iş bitince done satırı eklendi.
    const after = await (await fetch(url + "/api/inbox")).json();
    expect(after.pending).toBe(0);
    expect(after.items.some((i: any) => i.kind === "approval")).toBe(false);
    expect(after.items.some((i: any) => i.kind === "done" && i.agent === "kodcu")).toBe(true);

    // Bot working/done durumuna döndü (onay_bekliyor değil).
    const bots = await (await fetch(url + "/api/bots")).json();
    const kodcu = bots.bots.find((b: any) => b.id === "kodcu");
    expect(kodcu.status).toBe("bitti");
    expect(kodcu.state).toBe("done");
  });

  test("soru satırı inbox'tan cevaplanınca Promise çözülür; bilgi satırı kapatılabilir", async () => {
    const questionPromise = app.inbox.question("arastirmaci", "Hangi dosya?", ["a.ts", "b.ts"]);
    const data = await (await fetch(url + "/api/inbox")).json();
    expect(data.pending).toBe(1);
    const item = data.items.find((i: any) => i.kind === "question");
    expect(item.options).toEqual(["a.ts", "b.ts"]);

    const res = await post(`/api/inbox/${item.id}`, { answer: "b.ts" });
    expect(res.status).toBe(200);
    expect(await questionPromise).toBe("b.ts");

    app.inbox.error("testci", "testler kırmızı");
    const withError = await (await fetch(url + "/api/inbox")).json();
    expect(withError.pending).toBe(0);
    const errorRow = withError.items.find((i: any) => i.kind === "error");
    expect(errorRow.title).toBe("testler kırmızı");

    const dismissed = await post(`/api/inbox/${errorRow.id}`, { dismiss: true });
    expect(dismissed.status).toBe(200);
    const empty = await (await fetch(url + "/api/inbox")).json();
    expect(empty.items.some((i: any) => i.id === errorRow.id)).toBe(false);
  });
});
