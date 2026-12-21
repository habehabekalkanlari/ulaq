import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createIsolatedWorktree } from "../probe";
import { startServer, type UlaqServer } from "../server";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import { tempDir, testConfig } from "./helpers";

const judgeReply = (approved: boolean, reason: string) =>
  JSON.stringify({ approved, reason });

let home: string;
let work: string;
let cleanup: () => void;
let mock: MockProvider;
let app: UlaqServer | null;
let url: string;

beforeEach(() => {
  const a = tempDir("ulaq-probe-home-");
  const b = tempDir("ulaq-probe-cwd-");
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

function git(cwd: string, args: string[]) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} başarısız: ${res.stderr || res.stdout}`);
  }
  return res;
}

function initGitRepo(dir: string) {
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "README.md"), "ana alan\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "ilk"]);
}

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

function seedSuggestion(text = "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.") {
  app!.jobs.createJob({
    id: "job_probe",
    bot: "kodcu",
    sessionId: null,
    task: "sonuc.txt dosyasını oluştur",
    status: "yarim_kaldi",
    error: "sonuc.txt dosyası diskte bulunamadı.",
  });
  const suggestion = app!.suggestions.createSuggestion({
    botId: "kodcu",
    kind: "rule",
    text,
    rationale: "sonuc.txt iki kez kanıtsız bırakıldı.",
    failureType: "dosya-kaniti-yok",
    sourceJobId: "job_probe",
  })!;
  return suggestion;
}

describe("izole deneme (probe) yardımcıları", () => {
  test("worktree kurulamazsa sebep döner; temiz repoda worktree açılıp temizlenir", () => {
    const nonGit = createIsolatedWorktree(work, home);
    expect(nonGit.ok).toBe(false);
    if (!nonGit.ok) expect(nonGit.reason).toContain("git deposu değil");

    initGitRepo(work);
    writeFileSync(join(work, "kirli.txt"), "izinsiz değişiklik");
    const dirty = createIsolatedWorktree(work, home);
    expect(dirty.ok).toBe(false);
    if (!dirty.ok) expect(dirty.reason).toContain("temiz değil");
    spawnSync("git", ["-C", work, "clean", "-fd"]);

    const clean = createIsolatedWorktree(work, home);
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(existsSync(clean.dir)).toBe(true);
      clean.cleanup();
      expect(existsSync(clean.dir)).toBe(false);
    }
  });
});

describe("sunucu izole deneme akışı", () => {
  test("deneme worktree'de koşar, ana alan değişmez, yargıç sonucu karta yazılır, ders/iş listesi kirlenmez", async () => {
    initGitRepo(work);
    start();
    const suggestion = seedSuggestion(
      "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.",
    );

    mock.setTurns([
      {
        toolCalls: [
          { name: "write_file", arguments: { path: "sonuc.txt", content: "probe kanıtı" } },
        ],
      },
      { text: "sonuc.txt oluşturuldu." },
      { text: judgeReply(true, "Denemede sonuc.txt diskte oluştu.") },
    ]);

    const res = await post(`/api/suggestions/${suggestion.id}/probe`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestion).toMatchObject({
      id: suggestion.id,
      status: "pending",
      probeStatus: "approved",
      probeReason: "Denemede sonuc.txt diskte oluştu.",
    });

    // Promptta öneri vardı.
    const probeSystem = String(mock.requests[0].messages[0].content);
    expect(probeSystem).toContain("Deneme Önerisi");
    expect(probeSystem).toContain(suggestion.text);

    // Ana çalışma alanına hiç dokunulmadı; dosya sadece worktree'de oluştu.
    expect(existsSync(join(work, "sonuc.txt"))).toBe(false);
    expect(readFileSync(join(work, "README.md"), "utf8")).toBe("ana alan\n");
    expect(git(work, ["status", "--porcelain"]).stdout.trim()).toBe("");
    const wtBase = join(home, "probe-worktrees");
    expect(existsSync(wtBase) ? readdirSync(wtBase) : []).toEqual([]);

    // Kalıcı iş listesi ve ders defteri deneme kaydı almaz.
    expect(app!.jobs.listJobs()).toHaveLength(1);
    expect(app!.jobs.getJob("job_probe")).toBeTruthy();
    const lessons = (await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons;
    expect(lessons).toHaveLength(0);
    expect(app!.suggestions.listAdditions("kodcu")).toHaveLength(0);

    const pending = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      probeStatus: "approved",
      probeReason: "Denemede sonuc.txt diskte oluştu.",
    });
  });

  test("yargıç denemeyi reddederse kartta 'yargıç reddetti' ve sebep görünür", async () => {
    initGitRepo(work);
    start();
    const suggestion = seedSuggestion();
    const reason = "Denemede sonuc.txt dosyası diskte bulunamadı.";
    mock.setTurns([
      { text: "sonuc.txt oluşturuldu, tamamlandı." },
      { text: judgeReply(false, reason) },
    ]);

    const body = await (await post(`/api/suggestions/${suggestion.id}/probe`)).json();
    expect(body.suggestion).toMatchObject({
      status: "pending",
      probeStatus: "rejected",
      probeReason: reason,
    });
    expect(existsSync(join(work, "sonuc.txt"))).toBe(false);
    expect(app!.jobs.listJobs()).toHaveLength(1);
    const lessons = (await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons;
    expect(lessons).toHaveLength(0);
  });

  test("deneme sürerken ikinci deneme başlatılamaz (409) ve tekrar çalışmaz", async () => {
    initGitRepo(work);
    start();
    const suggestion = seedSuggestion();
    mock.setTurns([
      { text: "sonuc.txt oluşturuldu, tamamlandı.", delayMs: 250 },
      { text: judgeReply(false, "Denemede kanıt yok.") },
    ]);

    const firstPromise = post(`/api/suggestions/${suggestion.id}/probe`);
    // İlk istek işlenip probe_status='running' olana kadar bekle.
    let running = false;
    for (let i = 0; i < 100; i++) {
      await Bun.sleep(10);
      const list = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
      if (list[0]?.probeStatus === "running") {
        running = true;
        break;
      }
    }
    expect(running).toBe(true);

    const second = await post(`/api/suggestions/${suggestion.id}/probe`);
    expect(second.status).toBe(409);
    expect((await second.json()).error).toContain("deneniyor");

    const first = await firstPromise;
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body.suggestion.probeStatus).toBe("rejected");
    // İkinci deneme hiç başlamadı: sadece 1 ajan + 1 yargıç çağrısı.
    expect(mock.requests).toHaveLength(2);
  });

  test("worktree kurulamazsa kart açık kalır, sebep yazılır ve öneri yine kabul edilebilir", async () => {
    // work bir git deposu değil.
    start();
    const suggestion = seedSuggestion();
    const res = await post(`/api/suggestions/${suggestion.id}/probe`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestion).toMatchObject({
      id: suggestion.id,
      status: "pending",
      probeStatus: "error",
    });
    expect(body.suggestion.probeReason).toContain("git deposu değil");
    expect(mock.requests).toHaveLength(0);

    const pending = (await (await fetch(url + "/api/suggestions")).json()).suggestions;
    expect(pending).toHaveLength(1);
    expect(pending[0].probeStatus).toBe("error");

    // Akış kilitlenmedi: kabul hâlâ çalışıyor.
    const accepted = await post(`/api/suggestions/${suggestion.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(app!.suggestions.listAdditions("kodcu")).toHaveLength(1);
  });
});
