import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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

function git(args: string[]) {
  const res = spawnSync("git", ["-C", work, ...args], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  git(["init", "-q"]);
  git(["config", "user.email", "test@ulaq.local"]);
  git(["config", "user.name", "Ulaq Test"]);
  writeFileSync(join(work, "a.txt"), "eski satir\n");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "ilk"]);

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

describe("komut çıktısı ve git diff paneli uçları", () => {
  test("terminal tool_result olayına git diff eklenir; çıktı kalıcı olarak kaydedilir ve filtrelenir", async () => {
    mock.setTurns([
      {
        toolCalls: [
          { name: "terminal", arguments: { command: "echo degisti > a.txt && echo cikti" } },
        ],
      },
      { text: "dosya güncellendi" },
    ]);

    const res = await post("/api/chat", { message: "diff testi", botId: "kodcu" });
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        await post(`/api/approvals/${ev.id}`, { approved: true });
      }
    });

    const toolResult = events.find(
      (e: any) => e.type === "tool_result" && e.name === "terminal" && !e.isError,
    ) as any;
    expect(toolResult).toBeTruthy();
    expect(typeof toolResult.diff).toBe("string");
    expect(toolResult.diff).toContain("-eski satir");
    expect(toolResult.diff).toContain("+degisti");
    expect(toolResult.diff).toContain("diff --git");

    // GET /api/diff güncel çalışma klasörü farkını döndürür.
    const diffRes = await (await fetch(url + "/api/diff")).json();
    expect(diffRes.diff).toContain("+degisti");
    expect(diffRes.diff).toContain("-eski satir");

    // Komut çıktısı kalıcı job_outputs tablosuna yazıldı.
    const out = await (await fetch(url + "/api/outputs?botId=kodcu")).json();
    expect(out.outputs).toHaveLength(1);
    expect(out.outputs[0]).toMatchObject({
      bot: "kodcu",
      tool: "terminal",
      command: "echo degisti > a.txt && echo cikti",
      isError: false,
    });
    expect(out.outputs[0].output).toContain("cikti");
    expect(out.outputs[0].jobId).toBeTruthy();
    expect(out.outputs[0].sessionId).toBeTruthy();

    // Bot ve oturum filtresi çalışır.
    expect((await (await fetch(url + "/api/outputs?botId=testci")).json()).outputs).toHaveLength(0);
    const bySession = await (
      await fetch(url + `/api/outputs?sessionId=${out.outputs[0].sessionId}`)
    ).json();
    expect(bySession.outputs).toHaveLength(1);
    expect((await (await fetch(url + "/api/outputs?botId=kodcu&sessionId=yok")).json()).outputs).toHaveLength(0);
  });

  test("değişiklik yokken /api/diff boş döner; write_file da diff ile zenginleşir", async () => {
    const empty = await (await fetch(url + "/api/diff")).json();
    expect(empty.diff).toBe("");

    mock.setTurns([
      { toolCalls: [{ name: "write_file", arguments: { path: "a.txt", content: "yeni\n" } }] },
      { text: "yazıldı" },
    ]);
    const res = await post("/api/chat", { message: "yaz testi" });
    const events = await readSse(res, async (ev) => {
      if (ev.type === "approval_request") {
        await post(`/api/approvals/${ev.id}`, { approved: true });
      }
    });
    const tr = events.find((e: any) => e.type === "tool_result" && e.name === "write_file") as any;
    expect(tr).toBeTruthy();
    expect(tr.diff).toContain("+yeni");

    // write_file çıktısı terminal çıktısı olarak kaydedilmez.
    const outs = await (await fetch(url + "/api/outputs")).json();
    expect(outs.outputs).toHaveLength(0);
  });
});
