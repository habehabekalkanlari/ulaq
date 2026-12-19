import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CRON_SCRIPT_TIMEOUT_MS,
  CronScheduler,
  CronStore,
  createCronTool,
  cronFilePath,
  formatCronList,
  isJobDue,
  nextRunAt,
  nextRunForJob,
  parseSchedule,
  type CronJob,
} from "../cron";
import { SessionStore } from "../sessions";
import { startServer } from "../server";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";
import type { UlaqConfig } from "../config";

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work);
});
afterEach(() => cleanup());

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("parseSchedule", () => {
  test("aralık ifadeleri: dk, saat, gün, saniye", () => {
    expect(parseSchedule("30dk")).toMatchObject({ kind: "interval", intervalMs: 30 * 60_000 });
    expect(parseSchedule("45 dk")).toMatchObject({ kind: "interval", intervalMs: 45 * 60_000 });
    expect(parseSchedule("30m")).toMatchObject({ kind: "interval", intervalMs: 30 * 60_000 });
    expect(parseSchedule("2s")).toMatchObject({ kind: "interval", intervalMs: 2000 });
    expect(parseSchedule("2sn")).toMatchObject({ kind: "interval", intervalMs: 2000 });
    expect(parseSchedule("1sa")).toMatchObject({ kind: "interval", intervalMs: 3_600_000 });
    expect(parseSchedule("2 saat")).toMatchObject({ kind: "interval", intervalMs: 2 * HOUR });
    expect(parseSchedule("1g")).toMatchObject({ kind: "interval", intervalMs: DAY });
    expect(parseSchedule("1 gün")).toMatchObject({ kind: "interval", intervalMs: DAY });
  });

  test("günlük ifadeler: 'her gun 09:00' ve varyantları", () => {
    expect(parseSchedule("her gun 09:00")).toMatchObject({ kind: "daily", hour: 9, minute: 0 });
    expect(parseSchedule("her gün 09:30")).toMatchObject({ kind: "daily", hour: 9, minute: 30 });
    expect(parseSchedule("hergun 23:59")).toMatchObject({ kind: "daily", hour: 23, minute: 59 });
    expect(parseSchedule("her gün saat 7:05")).toMatchObject({ kind: "daily", hour: 7, minute: 5 });
    expect(parseSchedule("günlük 00.00")).toMatchObject({ kind: "daily", hour: 0, minute: 0 });
  });

  test("5 alanlı cron ifadeleri: yıldız, adım, aralık, liste", () => {
    const a = parseSchedule("*/15 * * * *");
    expect(a.kind).toBe("cron");
    if (a.kind === "cron") {
      expect([...a.fields.minute].sort((x, y) => x - y)).toEqual([0, 15, 30, 45]);
      expect(a.fields.hour.size).toBe(24);
      expect(a.fields.domAny).toBe(true);
      expect(a.fields.dowAny).toBe(true);
    }
    const b = parseSchedule("0 9 * * 1");
    if (b.kind === "cron") {
      expect([...b.fields.minute]).toEqual([0]);
      expect([...b.fields.hour]).toEqual([9]);
      expect([...b.fields.dow]).toEqual([1]);
      expect(b.fields.dowAny).toBe(false);
    }
    const c = parseSchedule("5,10 1-3 * * 1-5");
    if (c.kind === "cron") {
      expect([...c.fields.minute].sort((x, y) => x - y)).toEqual([5, 10]);
      expect([...c.fields.hour].sort((x, y) => x - y)).toEqual([1, 2, 3]);
      expect([...c.fields.dow].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    }
    const d = parseSchedule("0 0 * * 7");
    if (d.kind === "cron") expect([...d.fields.dow]).toEqual([0]); // 7 = pazar
  });

  test("geçersiz ifadeler hata fırlatır", () => {
    for (const bad of [
      "",
      "   ",
      "0dk",
      "abc",
      "30dk sonra",
      "her gun 25:00",
      "her gun 09:60",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 32 * *",
      "* * * 13 *",
      "* * * * 8",
      "*/0 * * * *",
      "5-2 * * * *",
      "a * * * *",
    ]) {
      expect(() => parseSchedule(bad)).toThrow();
    }
  });
});

describe("nextRunAt / isJobDue", () => {
  test("aralık: from + interval", () => {
    expect(nextRunAt("30dk", 1000)).toBe(1000 + 30 * 60_000);
    expect(nextRunAt("2s", 500)).toBe(2500);
  });

  test("günlük: aynı gün, tam saatte sonraki gün, geçince sonraki gün", () => {
    const at = (h: number, m = 0) => new Date(2026, 0, 10, h, m, 0, 0).getTime();
    const target = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m, 0, 0).getTime();
    expect(nextRunAt("her gun 09:00", at(8))).toBe(target(10, 9));
    expect(nextRunAt("her gun 09:00", at(9))).toBe(target(11, 9)); // tam saatte: ertesi gün
    expect(nextRunAt("her gun 09:00", at(10))).toBe(target(11, 9));
    expect(nextRunAt("her gun 23:30", at(23, 0))).toBe(target(10, 23, 30));
  });

  test("cron: adım ifadesi sonraki çeyrek saati bulur", () => {
    const at = (h: number, m: number) => new Date(2026, 0, 10, h, m, 0, 0).getTime();
    expect(nextRunAt("*/15 * * * *", at(10, 7))).toBe(at(10, 15));
    expect(nextRunAt("*/15 * * * *", at(10, 15))).toBe(at(10, 30));
    expect(nextRunAt("*/15 * * * *", new Date(2026, 0, 10, 10, 59, 30).getTime())).toBe(
      new Date(2026, 0, 10, 11, 0, 0).getTime(),
    );
  });

  test("cron: haftalık pazartesi 09:00 ve yıllık 1 Ocak", () => {
    const monday = new Date(2026, 0, 5, 9, 0, 0, 0);
    expect(monday.getDay()).toBe(1);
    const next = nextRunAt("0 9 * * 1", monday.getTime());
    expect(next).toBe(new Date(2026, 0, 12, 9, 0, 0, 0).getTime());

    const jan1 = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
    expect(nextRunAt("0 0 1 1 *", jan1)).toBe(new Date(2027, 0, 1, 0, 0, 0, 0).getTime());
  });

  test("nextRunForJob ve isJobDue aralık/günlük job'larda doğru", () => {
    const now = new Date(2026, 0, 10, 10, 0, 0).getTime();
    const intervalJob: CronJob = {
      id: "a",
      schedule: "30dk",
      prompt: "x",
      enabled: true,
      created_at: now - HOUR,
      next_run: 0,
    };
    // son çalışma yok: created_at + 30dk = now - 30dk → vadesi geçmiş
    expect(nextRunForJob(intervalJob)).toBe(now - HOUR + 30 * 60_000);
    expect(isJobDue(intervalJob, now)).toBe(true);
    expect(isJobDue({ ...intervalJob, last_run: now - 5 * 60_000 }, now)).toBe(false);
    expect(isJobDue({ ...intervalJob, enabled: false }, now)).toBe(false);

    const dailyJob: CronJob = {
      id: "b",
      schedule: "her gun 09:00",
      prompt: "x",
      enabled: true,
      created_at: new Date(2026, 0, 10, 8, 0).getTime(),
      next_run: 0,
    };
    expect(isJobDue(dailyJob, new Date(2026, 0, 10, 8, 30).getTime())).toBe(false);
    expect(isJobDue(dailyJob, new Date(2026, 0, 10, 9, 1).getTime())).toBe(true);
    expect(isJobDue({ ...dailyJob, last_run: new Date(2026, 0, 10, 9, 5).getTime() }, new Date(2026, 0, 10, 12, 0).getTime())).toBe(false);
  });
});

describe("CronStore (~/.ulaq/cron.json)", () => {
  test("job ekler, listeler, günceller, id önekiyle kaldırır ve diske yazar", () => {
    const file = join(home, "cron.json");
    const store = new CronStore(file);
    expect(store.list()).toEqual([]);

    const job = store.add({ schedule: "her gun 09:00", prompt: "Günaydın özeti", name: "sabah" });
    expect(job.id).toMatch(/^cron_/);
    expect(job.enabled).toBe(true);
    expect(job.prompt).toBe("Günaydın özeti");
    expect(job.script).toBeUndefined();
    expect(job.next_run).toBeGreaterThan(job.created_at);

    const scriptJob = store.add({ schedule: "30dk", script: "echo hi", name: "ping" });
    expect(scriptJob.script).toBe("echo hi");
    expect(scriptJob.prompt).toBeUndefined();

    const fresh = new CronStore(file);
    expect(fresh.list()).toHaveLength(2);
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw[0].name).toBe("sabah");

    const updated = fresh.update(job.id, { last_status: "ok", last_run: 123, enabled: false });
    expect(updated).toMatchObject({ id: job.id, last_status: "ok", last_run: 123, enabled: false });

    const removed = fresh.remove(scriptJob.id.slice(0, 7));
    expect(removed?.id).toBe(scriptJob.id);
    expect(fresh.list()).toHaveLength(1);
    expect(fresh.remove("yok")).toBeNull();
    expect(fresh.update("yok", { enabled: false })).toBeNull();
  });

  test("geçersiz job eklemez: prompt/script kuralları ve zamanlama doğrulanır", () => {
    const store = new CronStore(join(home, "cron.json"));
    expect(() => store.add({ schedule: "30dk" })).toThrow(/prompt veya script/);
    expect(() => store.add({ schedule: "30dk", prompt: "a", script: "b" })).toThrow(/ikisi birden olamaz/);
    expect(() => store.add({ schedule: "bozuk", prompt: "a" })).toThrow();
    expect(store.list()).toEqual([]);
  });

  test("bozuk json dosyası boş liste döner; sonraki ekleme üzerine yazar", () => {
    const file = join(home, "cron.json");
    writeFileSync(file, "{bozuk json");
    const store = new CronStore(file);
    expect(store.list()).toEqual([]);
    const job = store.add({ schedule: "1sa", prompt: "kontrol" });
    expect(store.list().map((j) => j.id)).toEqual([job.id]);
  });

  test("formatCronList boş ve dolu listeyi okunur biçimde yazar", () => {
    expect(formatCronList([])).toContain("görev yok");
    const store = new CronStore(join(home, "cron.json"));
    const job = store.add({ schedule: "30dk", prompt: "Kontrol et", name: "kontrol" });
    const text = formatCronList(store.list(), job.created_at + 1000);
    expect(text).toContain(job.id);
    expect(text).toContain("30dk");
    expect(text).toContain("kontrol");
  });
});

describe("cron tool", () => {
  const ctx = () =>
    ({
      cwd: work,
      sessionId: "s1",
      config,
      requestApproval: async () => ({ approved: false }),
    }) as any;

  test("add / list / remove akışı", async () => {
    const tool = createCronTool();
    expect(tool.name).toBe("cron");
    const empty = await tool.execute({ action: "list" }, ctx());
    expect(empty.output).toContain("görev yok");

    const added = await tool.execute(
      { action: "add", schedule: "her gun 09:00", prompt: "Sabah brifingi hazırla", name: "brifing" },
      ctx(),
    );
    expect(added.isError).toBeFalsy();
    expect(added.output).toContain("her gun 09:00");
    expect(added.summary).toContain("cron add");
    const scripted = await tool.execute(
      { action: "add", schedule: "30dk", script: "echo durum", name: "durum" },
      ctx(),
    );
    expect(scripted.isError).toBeFalsy();

    const jobs = new CronStore(cronFilePath(config)).list();
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.name).sort()).toEqual(["brifing", "durum"]);

    const listed = await tool.execute({ action: "list" }, ctx());
    expect(listed.output).toContain("brifing");
    expect(listed.output).toContain("durum");
    expect(listed.summary).toContain("2 zamanlanmış");

    const removed = await tool.execute({ action: "remove", id: jobs[0].id.slice(0, 8) }, ctx());
    expect(removed.isError).toBeFalsy();
    expect(new CronStore(cronFilePath(config)).list()).toHaveLength(1);
  });

  test("geçersiz ekleme ve bilinmeyen id hata döner", async () => {
    const tool = createCronTool();
    const badSchedule = await tool.execute({ action: "add", schedule: "ne zaman", prompt: "x" }, ctx());
    expect(badSchedule.isError).toBe(true);
    expect(badSchedule.output).toContain("Geçersiz");
    const both = await tool.execute(
      { action: "add", schedule: "30dk", prompt: "x", script: "y" },
      ctx(),
    );
    expect(both.isError).toBe(true);
    const missing = await tool.execute({ action: "remove" }, ctx());
    expect(missing.isError).toBe(true);
    const unknown = await tool.execute({ action: "remove", id: "cron_yok" }, ctx());
    expect(unknown.isError).toBe(true);
    const badAction = await tool.execute({ action: "patlat" }, ctx());
    expect(badAction.isError).toBe(true);
  });
});

describe("CronScheduler", () => {
  let store: SessionStore;
  beforeEach(() => {
    store = new SessionStore(":memory:");
  });
  afterEach(() => {
    store.close();
  });

  function schedulerWith(turns: ScriptTurn[]) {
    const scripted = scriptedProvider(turns);
    const scheduler = new CronScheduler({
      config,
      store,
      provider: scripted.provider,
      intervalMs: 3_600_000,
    });
    return { scheduler, scripted };
  }

  test("vadesi gelen prompt görevi aynı agent döngüsünden geçer ve oturum olarak kaydedilir", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "30dk", prompt: "Günaydın, kısa bir özet ver", name: "sabah" },
      now - 2 * HOUR,
    );
    const { scheduler, scripted } = schedulerWith([{ text: "Günaydın! Özet hazır." }]);

    const results = await scheduler.tick(now);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ jobId: job.id, ok: true });
    expect(results[0].sessionId).toBeTruthy();
    expect(results[0].output).toContain("Özet hazır");

    expect(scripted.requests).toHaveLength(1);
    const req = scripted.requests[0];
    expect(req.messages[0].role).toBe("system");
    expect(req.messages.at(-1)).toEqual({
      role: "user",
      content: "Günaydın, kısa bir özet ver",
    });

    const session = store.getSession(results[0].sessionId!);
    expect(session?.title).toBe("Cron: sabah");
    const msgs = store.getMessages(session!.id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[0].content).toBe("Günaydın, kısa bir özet ver");
    expect(msgs[1].content).toContain("Özet hazır");

    const updated = new CronStore(cronFilePath(config)).find(job.id)!;
    expect(updated.last_run).toBe(now);
    expect(updated.last_status).toBe("ok");
    expect(updated.session_id).toBe(results[0].sessionId);
    expect(updated.next_run).toBe(now + 30 * 60_000);

    // ikinci tick: henüz vadesi gelmedi → tekrar çalışmaz
    const again = await scheduler.tick(now + 1000);
    expect(again).toEqual([]);
    expect(scripted.requests).toHaveLength(1);

    // 30dk sonra tekrar çalışır
    const later = await scheduler.tick(now + 30 * 60_000 + 1);
    expect(later).toHaveLength(1);
    expect(scripted.requests).toHaveLength(2);
  });

  test("vadesi gelmeyen ve kapalı görevler çalışmaz", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    cronStore.add({ schedule: "30dk", prompt: "yeni", name: "yeni" }, now); // vade: now+30dk
    const disabled = cronStore.add({ schedule: "30dk", prompt: "kapalı", name: "kapali" }, now - 2 * HOUR);
    cronStore.update(disabled.id, { enabled: false });
    const { scheduler, scripted } = schedulerWith([{ text: "x" }]);
    const results = await scheduler.tick(now);
    expect(results).toEqual([]);
    expect(scripted.requests).toHaveLength(0);
  });

  test("script modu tokensızdır: provider çağrılmaz, komut çıktısı oturuma kaydedilir", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "30dk", script: "echo cron-script-ok", name: "komut" },
      now - 2 * HOUR,
    );
    const { scheduler, scripted } = schedulerWith([{ text: "çağrılmamalı" }]);

    const results = await scheduler.tick(now);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    expect(scripted.requests).toHaveLength(0);

    const msgs = store.getMessages(results[0].sessionId!);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(String(msgs[0].content)).toContain("echo cron-script-ok");
    expect(String(msgs[1].content)).toContain("exit_code: 0");
    expect(String(msgs[1].content)).toContain("cron-script-ok");

    const updated = cronStore.find(job.id)!;
    expect(updated.last_status).toBe("ok");
    expect(updated.session_id).toBe(results[0].sessionId);
  });

  test("başarısız script hata olarak kaydedilir", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "30dk", script: "echo hata >&2; exit 3", name: "bozuk" },
      now - 2 * HOUR,
    );
    const { scheduler } = schedulerWith([{ text: "x" }]);
    const results = await scheduler.tick(now);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("3");
    expect(String(store.getMessages(results[0].sessionId!)[1].content)).toContain("exit_code: 3");
    const updated = cronStore.find(job.id)!;
    expect(updated.last_status).toBe("error");
    expect(updated.last_error).toContain("3");
  });

  test("prompt görevi provider hatasında last_status=error olur, oturum ve hata korunur", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add({ schedule: "30dk", prompt: "dene", name: "hata" }, now - 2 * HOUR);
    const { scheduler } = schedulerWith([{ error: "cron modeli uyudu" }]);
    const results = await scheduler.tick(now);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("cron modeli uyudu");
    expect(results[0].sessionId).toBeTruthy();
    const updated = cronStore.find(job.id)!;
    expect(updated.last_status).toBe("error");
    expect(updated.last_error).toContain("cron modeli uyudu");
  });

  test("çalışan görev tekrar tick'te ikinci kez başlatılmaz (running guard)", async () => {
    const now = Date.now();
    new CronStore(cronFilePath(config)).add(
      { schedule: "30dk", prompt: "yavaş", name: "yavas" },
      now - 2 * HOUR,
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const provider = async function* () {
      calls += 1;
      await gate;
      yield { type: "text_delta" as const, text: "bitti" };
      yield { type: "finish" as const, finishReason: "stop" };
    };
    const scheduler = new CronScheduler({ config, store, provider, intervalMs: 3_600_000 });
    const p1 = scheduler.tick(now);
    await new Promise((r) => setTimeout(r, 10));
    const p2 = scheduler.tick(now);
    expect(scheduler.isRunning(scheduler ? new CronStore(cronFilePath(config)).list()[0].id : "")).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual([]);
  });

  test("runJobById belirli bir görevi hemen çalıştırır; bilinmeyen id null", async () => {
    const now = Date.now();
    const job = new CronStore(cronFilePath(config)).add(
      { schedule: "her gun 09:00", script: "echo elle", name: "elle" },
      now,
    );
    const { scheduler, scripted } = schedulerWith([{ text: "x" }]);
    expect(await scheduler.runJobById("yok")).toBeNull();
    const result = await scheduler.runJobById(job.id, now);
    expect(result?.ok).toBe(true);
    expect(scripted.requests).toHaveLength(0);
    expect(String(store.getMessages(result!.sessionId!)[1].content)).toContain("elle");
  });

  test("çalıştırma geçmişi zaman, durum, özet ve hatayla kalıcı olarak birikir", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "her gun 09:00", script: "echo ilk-cikti", name: "gecmis" },
      now - HOUR,
    );
    const { scheduler } = schedulerWith([{ text: "x" }]);
    const first = await scheduler.runJobById(job.id, now);
    expect(first?.ok).toBe(true);
    let updated = new CronStore(cronFilePath(config)).find(job.id)!;
    expect(updated.history).toHaveLength(1);
    expect(updated.history![0]).toMatchObject({
      at: now,
      status: "ok",
      summary: "ilk-cikti",
      sessionId: first!.sessionId,
    });
    expect(updated.history![0].error).toBeUndefined();

    // aynı görevi başarısız bir script ile güncelle ve tekrar çalıştır
    new CronStore(cronFilePath(config)).update(job.id, {
      script: "echo hata-ciktisi >&2; exit 4",
    });
    const second = await scheduler.runJobById(job.id, now + 60_000);
    expect(second?.ok).toBe(false);
    updated = new CronStore(cronFilePath(config)).find(job.id)!;
    expect(updated.history).toHaveLength(2);
    expect(updated.history![0]).toMatchObject({
      at: now + 60_000,
      status: "error",
      summary: "hata-ciktisi",
    });
    expect(updated.history![0].error).toContain("4");
    expect(updated.history![1]).toMatchObject({ at: now, status: "ok", summary: "ilk-cikti" });
    expect(updated.last_run).toBe(now + 60_000);
    expect(updated.last_status).toBe("error");
  });
});

describe("sunucu entegrasyonu", () => {
  test("POST /api/cron/:id/run görevi hemen çalıştırır, geçmişi döner ve GET /api/cron'da görünür", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "her gun 09:00", script: "echo api-run-cikti", name: "api-gorev" },
      now,
    );
    const app = startServer({ config, port: 0, uiDistDir: join(work, "yok"), cron: false });
    try {
      const missing = await fetch(`${app.url}/api/cron/yok/run`, { method: "POST" });
      expect(missing.status).toBe(404);

      const res = await fetch(`${app.url}/api/cron/${job.id}/run`, { method: "POST" });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.result).toMatchObject({ jobId: job.id, ok: true });
      expect(body.result.output).toContain("api-run-cikti");
      expect(body.job.history).toHaveLength(1);
      expect(body.job.history[0]).toMatchObject({ status: "ok", summary: "api-run-cikti" });
      expect(body.job.last_status).toBe("ok");
      expect(body.job.last_run).toBeTruthy();

      const list = await (await fetch(`${app.url}/api/cron`)).json();
      const listed = list.jobs.find((j: CronJob) => j.id === job.id);
      expect(listed.history).toHaveLength(1);
      expect(listed.history[0].summary).toBe("api-run-cikti");
      expect(listed.session_id).toBe(body.result.sessionId);
    } finally {
      app.stop();
    }
  });

  test("startServer zamanlayıcıyı başlatır ve vadesi gelen script görevini çalıştırır", async () => {
    const now = Date.now();
    const cronStore = new CronStore(cronFilePath(config));
    const job = cronStore.add(
      { schedule: "30dk", script: "echo server-cron-ok", name: "sunucu" },
      now - 2 * HOUR,
    );
    const app = startServer({
      config,
      port: 0,
      uiDistDir: join(work, "yok"),
      cronTickMs: 25,
    });
    try {
      const deadline = Date.now() + 5000;
      let updated: CronJob | undefined;
      while (Date.now() < deadline) {
        updated = new CronStore(cronFilePath(config)).find(job.id);
        if (updated?.last_status === "ok") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(updated?.last_status).toBe("ok");
      expect(updated?.session_id).toBeTruthy();
      const sessions = app.store.listSessions();
      expect(sessions.some((s) => s.title === "Cron: sunucu")).toBe(true);
      const msgs = app.store.getMessages(updated!.session_id!);
      expect(String(msgs[1].content)).toContain("server-cron-ok");
    } finally {
      app.stop();
    }
  }, 10000);
});

// sabitlerin dışa aktarıldığını doğrula
const _timeout = CRON_SCRIPT_TIMEOUT_MS;
void _timeout;
