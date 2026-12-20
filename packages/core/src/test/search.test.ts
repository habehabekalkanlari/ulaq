import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { JobStore } from "../jobs";
import { MemoryStore } from "../memory";
import { searchAll } from "../search";
import { startServer, type UlaqServer } from "../server";
import { SessionStore } from "../sessions";
import { tempDir, testConfig } from "./helpers";

let dir: string;
let cleanup: () => void;
let config: ReturnType<typeof testConfig>;
let sessions: SessionStore;
let jobs: JobStore;
let memory: MemoryStore;

beforeEach(() => {
  const t = tempDir("ulaq-search-");
  dir = t.dir;
  cleanup = t.cleanup;
  config = testConfig(dir, dir);
  sessions = new SessionStore(join(dir, "ulaq.db"));
  jobs = new JobStore((sessions as any).db, { ownsDb: false });
  memory = new MemoryStore(dir);
});

afterEach(() => {
  jobs.close();
  sessions.close();
  cleanup();
});

function seed() {
  const s = sessions.createSession({ title: "Kedi sohbeti", botId: "kodcu" });
  sessions.appendMessage(s.id, { role: "user", content: "bugün kedi gördüm", bot_id: "kodcu" });
  sessions.appendMessage(s.id, { role: "assistant", content: "kediler hakkında konuştuk", bot_id: "kodcu" });
  jobs.createJob({
    id: "j1",
    bot: "testci",
    sessionId: s.id,
    task: "kedi testlerini çalıştır",
    status: "bitti",
    outputSummary: "tamam",
  });
  jobs.addOutput({
    jobId: "j1",
    bot: "testci",
    sessionId: s.id,
    tool: "terminal",
    command: "echo kedi",
    output: "stdout:\nkedi miyav",
  });
  memory.write("memory", "Kullanıcının kedisi pamuk.\nİkinci satır.");
  memory.write("user", "Kedi sever.");
}

describe("gruplu arama (searchAll)", () => {
  test("sohbet, iş, çıktı ve hafıza sonuçlarını gruplar; tarih/bot/snippet taşır", () => {
    seed();
    const res = searchAll({
      query: "kedi",
      config,
      sessions,
      jobs,
      memory,
      limit: 10,
    });
    expect(res.engine).toBe(sessions.ftsAvailable ? "fts5" : "like");
    expect(res.results.length).toBe(2);
    expect(res.groups.chats).toHaveLength(2);
    const chat = res.groups.chats[0];
    expect(chat).toMatchObject({
      type: "chat",
      sessionId: expect.any(String),
      botId: "kodcu",
      botName: expect.any(String),
      date: expect.any(Number),
      role: expect.any(String),
    });
    expect(chat.snippet.toLowerCase()).toContain("kedi");
    expect(chat.botName).not.toBe("kodcu");

    expect(res.groups.jobs).toHaveLength(1);
    const job = res.groups.jobs[0];
    expect(job).toMatchObject({
      type: "job",
      botId: "testci",
      jobId: "j1",
      status: "bitti",
      title: "kedi testlerini çalıştır",
    });
    expect(job.botName).not.toBe("testci");
    expect(job.date).toBeGreaterThan(0);
    expect(job.snippet.toLowerCase()).toContain("kedi");

    expect(res.groups.outputs).toHaveLength(1);
    const out = res.groups.outputs[0];
    expect(out).toMatchObject({
      type: "output",
      jobId: "j1",
      command: "echo kedi",
      output: "stdout:\nkedi miyav",
    });
    expect(out.date).toBeGreaterThan(0);
    expect(out.botName).not.toBe("testci");

    expect(res.groups.memory).toHaveLength(2);
    expect(res.groups.memory.map((m) => m.fileName).sort()).toEqual(["MEMORY.md", "USER.md"]);
    for (const m of res.groups.memory) {
      expect(m.date).toBeGreaterThan(0);
      expect(m.botName).toBeTruthy();
      expect(m.snippet.toLowerCase()).toContain("kedi");
    }
  });

  test("FTS5 kapalıyken LIKE yedeği aynı sonuçları bulur", () => {
    seed();
    (sessions as any).ftsAvailable = false;
    (jobs as any).ftsAvailable = false;
    const res = searchAll({
      query: "kedi",
      config,
      sessions,
      jobs,
      memory,
      limit: 10,
    });
    expect(res.engine).toBe("like");
    expect(res.groups.chats).toHaveLength(2);
    expect(res.groups.jobs).toHaveLength(1);
    expect(res.groups.outputs).toHaveLength(1);
    expect(res.groups.memory).toHaveLength(2);
  });

  test("boş sorgu ve eşleşmeyen sorgu boş gruplar döner", () => {
    seed();
    for (const q of ["   ", "hiçbircikmayankelime"]) {
      const res = searchAll({ query: q, config, sessions, jobs, memory });
      expect(res.groups).toEqual({ chats: [], jobs: [], outputs: [], memory: [] });
      expect(res.results).toEqual([]);
    }
  });

  test("özel FTS karakterleri hata fırlatmaz", () => {
    seed();
    const res = searchAll({ query: '"*/() AND OR', config, sessions, jobs, memory });
    expect(res.groups.chats).toEqual([]);
  });
});

describe("GET /api/search", () => {
  let app: UlaqServer;
  beforeEach(() => {
    app = startServer({ config, port: 0, uiDistDir: join(dir, "yok"), cron: false, mcp: false });
  });
  afterEach(() => {
    app.stop();
  });

  test("gruplu yanıt ve eski düz results alanını birlikte döndürür", async () => {
    const s = app.store.createSession({ title: "Sunucu araması" });
    app.store.appendMessage(s.id, { role: "user", content: "sunucu araması kelimesi" });
    app.jobs.createJob({
      id: "j-srv",
      bot: "ulaq",
      sessionId: s.id,
      task: "sunucu araması işi",
      status: "bitti",
    });
    app.jobs.addOutput({
      jobId: "j-srv",
      bot: "ulaq",
      sessionId: s.id,
      tool: "terminal",
      command: "echo araması",
      output: "sunucu araması çıktısı",
    });
    memory.write("memory", "sunucu araması notu");

    const res = await fetch(
      app.url + "/api/search?q=" + encodeURIComponent("araması"),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.query).toBe("araması");
    expect(["fts5", "like"]).toContain(data.engine);
    expect(Array.isArray(data.results)).toBe(true);
    expect(data.results[0]).toMatchObject({ session_id: s.id, snippet: expect.any(String) });
    expect(Object.keys(data.groups).sort()).toEqual(["chats", "jobs", "memory", "outputs"]);
    expect(data.groups.chats[0]).toMatchObject({
      type: "chat",
      botId: "ulaq",
      botName: "Ulaq",
      date: expect.any(Number),
      snippet: expect.any(String),
    });
    expect(data.groups.jobs[0]).toMatchObject({
      type: "job",
      jobId: "j-srv",
      botName: "Ulaq",
      date: expect.any(Number),
    });
    expect(data.groups.outputs[0]).toMatchObject({
      type: "output",
      jobId: "j-srv",
      output: "sunucu araması çıktısı",
    });
    expect(data.groups.memory[0]).toMatchObject({
      type: "memory",
      fileName: "MEMORY.md",
      snippet: expect.stringContaining("araması"),
    });
  });
});
