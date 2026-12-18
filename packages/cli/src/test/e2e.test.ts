import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMockProvider, type MockProvider } from "../../../core/src/test/mock-provider";
import { tempDir } from "../../../core/src/test/helpers";

const CLI = join(import.meta.dir, "..", "index.ts");

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mock = startMockProvider([{ text: "CLI cevabı" }]);
  writeFileSync(
    join(home, "config.yaml"),
    `base_url: ${mock.url}\nmodel: mock-model\nport: 0\nlearning: false\n`,
  );
});

afterEach(() => {
  mock.stop();
  cleanup();
});

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: string[], stdinText: string): Promise<CliResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !["ULAQ_CONFIG", "ULAQ_SERVER", "ULAQ_API_KEY", "OPENAI_API_KEY", "ULAQ_PORT"].includes(k)) {
      env[k] = v;
    }
  }
  env.ULAQ_HOME = home;
  env.ULAQ_PORT = "0";
  env.NO_COLOR = "1";

  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: work,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(stdinText);
  await proc.stdin.end();

  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* zaten ölü */
      }
      reject(new Error("CLI zaman aşımına uğradı"));
    }, 20000);
  });
  const result = await Promise.race([
    (async () => {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout as ReadableStream).text(),
        new Response(proc.stderr as ReadableStream).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    })(),
    timeout,
  ]);
  return result as CliResult;
}

describe("ulaq CLI uçtan uca", () => {
  test("chat: sunucuyu kendisi başlatır, cevabı akıtır ve /exit ile çıkar", async () => {
    mock.setTurns([{ reasoning: "kısa düşünce", text: "Merhaba CLI, hazırım." }]);
    const res = await runCli(["chat"], "selam\n/exit\n");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Ulaq 0.1.0");
    expect(res.stdout).toContain("model: mock-model");
    expect(res.stdout).toContain("Merhaba CLI, hazırım.");
    expect(res.stderr).toBe("");
    // oturum SQLite'a yazıldı
    const detail = await fetchSessionCount();
    expect(detail).toBeGreaterThanOrEqual(1);
  }, 25000);

  test("chat: başlangıç istemi argümandan gelir, --once çıkar", async () => {
    mock.setTurns([{ text: "Tek seferlik cevap." }]);
    const res = await runCli(["merhaba", "--once"], "");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Tek seferlik cevap.");
    expect(mock.requests[0].messages.at(-1).content).toBe("merhaba");
  }, 25000);

  test("chat: terminal tool onayı stdin'den 'e' ile verilir", async () => {
    mock.setTurns([
      { toolCalls: [{ id: "c1", name: "terminal", arguments: { command: "echo cli-onay-testi" } }] },
      { text: "Komut tamamlandı." },
    ]);
    const res = await runCli(["chat"], "komutu çalıştır\ne\n/exit\n");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Onay gerekiyor");
    expect(res.stdout).toContain("cli-onay-testi");
    expect(res.stdout).toContain("Komut tamamlandı.");
    expect(res.stdout).toContain("[tool] terminal");
  }, 25000);

  test("chat: reddedilen onay komutu çalıştırmaz", async () => {
    mock.setTurns([
      { toolCalls: [{ id: "c1", name: "terminal", arguments: { command: "echo asla-calışmamalı" } }] },
      { text: "Reddettim." },
    ]);
    const res = await runCli(["chat"], "dene\nh\n/exit\n");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Onay gerekiyor");
    expect(res.stdout).not.toContain("exit_code: 0");
    expect(res.stdout).toContain("Reddettim.");
  }, 25000);

  test("config komutu çözümlenmiş yapılandırmayı anahtarı maskeleyerek yazar", async () => {
    const res = await runCli(["config"], "");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Ulaq yapılandırması");
    expect(res.stdout).toContain("base_url:");
    expect(res.stdout).toContain("mock-model");
    expect(res.stdout).toContain("(boş)");
  }, 25000);

  test("bilinmeyen seçenek hata koduyla yardım yazar", async () => {
    const res = await runCli(["--zart"], "");
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Bilinmeyen seçenek");
    expect(res.stderr).toContain("Kullanım:");
  }, 25000);

  test("cron add/list/remove: komut cron.json'a yazar ve listeler", async () => {
    const added = await runCli(
      ["cron", "add", "her gun 09:00", "Günlük özet", "--name", "gunluk"],
      "",
    );
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toContain("Eklendi:");
    expect(added.stdout).toContain("her gun 09:00");

    const scripted = await runCli(
      ["cron", "add", "30dk", "--script", "echo naber", "--name", "naber"],
      "",
    );
    expect(scripted.exitCode).toBe(0);

    const { readFileSync } = await import("node:fs");
    const jobs = JSON.parse(readFileSync(join(home, "cron.json"), "utf8"));
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      schedule: "her gun 09:00",
      prompt: "Günlük özet",
      name: "gunluk",
    });
    expect(jobs[1]).toMatchObject({ schedule: "30dk", script: "echo naber", name: "naber" });

    const listed = await runCli(["cron", "list"], "");
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("gunluk");
    expect(listed.stdout).toContain("naber");

    const removed = await runCli(["cron", "remove", jobs[0].id.slice(0, 7)], "");
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout).toContain("Kaldırıldı");

    const after = JSON.parse(readFileSync(join(home, "cron.json"), "utf8"));
    expect(after).toHaveLength(1);
    expect(after[0].name).toBe("naber");

    const bad = await runCli(["cron", "add", "saçma", "x"], "");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("Hata:");
  }, 25000);

  test("gateway: telegram ayarı yoksa açıklayıcı hata ile çıkar", async () => {
    const res = await runCli(["gateway"], "");
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("telegram.token");
  }, 25000);
});

async function fetchSessionCount(): Promise<number> {
  // ulăq.db'nin oluştuğunu doğrula (SQLite dosyası)
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(home, "ulaq.db"), { readonly: true });
  const row = db.query("SELECT COUNT(*) AS c FROM sessions").get() as { c: number };
  db.close();
  return row.c;
}
