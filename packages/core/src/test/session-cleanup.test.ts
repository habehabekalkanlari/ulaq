import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CronStore } from "../cron";
import { JobStore } from "../jobs";
import { SessionCleanup } from "../session-cleanup";
import { SessionStore } from "../sessions";
import { startServer, type UlaqServer } from "../server";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
});
afterEach(() => cleanup());

/** Paylaşılan SQLite + geçici cron.json + sahte iptal kaydı ile ortam. */
function setup() {
  const store = new SessionStore(":memory:");
  const jobs = new JobStore(store.db, { ownsDb: false });
  const dir = tempDir("ulaq-cron-");
  const cron = new CronStore(join(dir.dir, "cron.json"));
  const other = store.createSession({ title: "baska" });
  const aborted: string[] = [];
  const logs: string[] = [];
  const cleanupModule = new SessionCleanup({
    store,
    jobs,
    cron,
    abortRun: (id) => {
      aborted.push(id);
    },
    log: (m) => logs.push(m),
  });
  return {
    store,
    jobs,
    cron,
    cleanupModule,
    aborted,
    logs,
    otherId: other.id,
    close: () => dir.cleanup(),
  };
}

/** Bir oturumu işler, çıktı ve cron referanslarıyla donatır; cron geçmişinde başka bir oturuma da yer vardır. */
function seed(
  cleanupModule: SessionCleanup,
  store: SessionStore,
  jobs: JobStore,
  cron: CronStore,
  title: string,
  otherId: string,
) {
  const s = store.createSession({ title });
  store.appendMessage(s.id, { role: "user", content: `${title} görev` });
  store.appendMessage(s.id, { role: "assistant", content: `${title} cevap` });
  jobs.createJob({ id: `j-${title}-1`, bot: "ulaq", sessionId: s.id, task: `${title} 1`, status: "calisiyor" });
  jobs.createJob({ id: `j-${title}-2`, bot: "kodcu", sessionId: s.id, task: `${title} 2`, status: "bitti" });
  jobs.addOutput({ jobId: `j-${title}-1`, bot: "ulaq", sessionId: s.id, tool: "terminal", output: `ls ${title}` });
  cron.add({ id: `c-${title}`, schedule: "30dk", prompt: `${title} görevi` });
  cron.update(`c-${title}`, {
    session_id: s.id,
    history: [
      { at: 1, status: "ok", summary: `${title} son`, sessionId: s.id },
      { at: 2, status: "ok", summary: "başka", sessionId: otherId },
    ],
  });
  return s;
}

describe("SessionCleanup: oturum silme temizliği", () => {
  test("oturum silinince bağlı alt iş, çıktı ve cron referansı kalmıyor; canlı koşu iptal edilir", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, aborted, otherId } = env;
      const s = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      const deleted: string[] = [];
      cleanupModule.onDeleted((id) => {
        deleted.push(id);
      });
      const res = await cleanupModule.deleteSession(s.id);
      // cronRefs: görevin session_id'si + geçmişteki bir kayıt = 2 referans
      expect(res).toEqual({ ok: true, jobs: 2, outputs: 1, cronRefs: 2 });
      expect(store.getSession(s.id)).toBeNull();
      expect(store.getMessages(s.id)).toEqual([]);
      expect(jobs.listJobs()).toEqual([]);
      expect(jobs.searchOutputs("ls ana")).toEqual([]);
      const cj = cron.find("c-ana")!;
      expect(cj).toBeDefined(); // görevin kendisi kalır, yalnız referans temizlenir
      expect(cj.session_id).toBeUndefined();
      // geçmiş kaydı kalır (işin koşu geçmişi), yalnız oturum bağlantısı temizlenir
      expect(cj.history!.map((h) => h.sessionId)).toEqual([undefined, otherId]);
      expect(aborted).toEqual([s.id]);
      expect(deleted).toEqual([s.id]);
    } finally {
      env.close();
    }
  });

  test("başka oturumun işi silmeden etkilenmiyor", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, otherId } = env;
      const a = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      const b = seed(cleanupModule, store, jobs, cron, "diger", otherId);
      await cleanupModule.deleteSession(a.id);
      expect(store.getSession(b.id)).not.toBeNull();
      expect(store.getMessages(b.id)).toHaveLength(2);
      expect(jobs.listJobs().map((j) => j.id).sort()).toEqual(["j-diger-1", "j-diger-2"]);
      expect(jobs.searchOutputs("ls diger").map((h) => h.output.sessionId)).toEqual([b.id]);
      expect(cron.find("c-diger")!.session_id).toBe(b.id);
      expect(cron.find("c-diger")!.history).toHaveLength(2);
    } finally {
      env.close();
    }
  });

  test("olmayan oturumu silmek net hata verir; hiçbir yan etki olmaz", async () => {
    const env = setup();
    try {
      const { cleanupModule, aborted } = env;
      const deleted: string[] = [];
      cleanupModule.onDeleted((id) => {
        deleted.push(id);
      });
      const res = await cleanupModule.deleteSession("yok-oturum");
      expect(res.ok).toBe(false);
      expect(aborted).toEqual([]);
      expect(deleted).toEqual([]);
    } finally {
      env.close();
    }
  });

  test("yarıda kalırsa tutarlı durum: cron yazımı başarısızsa hiçbir şey silinmez", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, otherId } = env;
      const s = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      const failing = new SessionCleanup({
        store,
        jobs,
        cron: {
          forgetSession: () => {
            throw new Error("disk dolu");
          },
          referencedSessionIds: () => [],
        } as unknown as CronStore,
      });
      await expect(failing.deleteSession(s.id)).rejects.toThrow("disk dolu");
      expect(store.getSession(s.id)).not.toBeNull();
      expect(store.getMessages(s.id)).toHaveLength(2);
      expect(jobs.listJobs()).toHaveLength(2);
      expect(cron.find("c-ana")!.session_id).toBe(s.id);
    } finally {
      env.close();
    }
  });

  test("yarıda kalırsa tutarlı durum: iş tablosu başarısızsa oturum ve mesajlar yerinde kalır (işlem geri alınır)", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, otherId } = env;
      const s = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      const failing = new SessionCleanup({
        store,
        jobs: {
          deleteSessionJobs: () => {
            throw new Error("jobs kilitli");
          },
        } as unknown as JobStore,
        cron,
      });
      await expect(failing.deleteSession(s.id)).rejects.toThrow("jobs kilitli");
      expect(store.getSession(s.id)).not.toBeNull();
      expect(store.getMessages(s.id)).toHaveLength(2);
      expect(jobs.listJobs()).toHaveLength(2);
      expect(jobs.searchOutputs("ls ana")).toHaveLength(1);
    } finally {
      env.close();
    }
  });

  test("reconcile: sarkan iş ve cron referanslarını düzeltir, diğer oturumlara dokunmaz", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, otherId } = env;
      const a = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      seed(cleanupModule, store, jobs, cron, "diger", otherId);
      // Temizlik atlanarak silinmiş gibi (eski sürümden kalan / çökme arası)
      store.deleteSession(a.id);
      const res = await cleanupModule.reconcile();
      expect(res).toEqual({ jobs: 2, cronRefs: 2 });
      expect(jobs.listJobs().map((j) => j.id).sort()).toEqual(["j-diger-1", "j-diger-2"]);
      expect(cron.find("c-ana")!.session_id).toBeUndefined();
      expect(cron.find("c-ana")!.history!.map((h) => h.sessionId)).toEqual([undefined, otherId]);
      expect(cron.find("c-diger")!.session_id).toBeDefined();
      // ikinci kez çalıştırmak bir şey değiştirmez
      expect(await cleanupModule.reconcile()).toEqual({ jobs: 0, cronRefs: 0 });
    } finally {
      env.close();
    }
  });

  test("onDeleted dinleyici hatası silmeyi bozmaz, günlüğe düşer", async () => {
    const env = setup();
    try {
      const { store, jobs, cron, cleanupModule, logs, otherId } = env;
      const s = seed(cleanupModule, store, jobs, cron, "ana", otherId);
      cleanupModule.onDeleted(() => {
        throw new Error("tarayıcı kapanamadı");
      });
      const res = await cleanupModule.deleteSession(s.id);
      expect(res.ok).toBe(true);
      expect(logs.some((l) => l.includes("tarayıcı kapanamadı"))).toBe(true);
    } finally {
      env.close();
    }
  });
});

describe("DELETE /api/sessions/:id temizlikle", () => {
  test("oturumu işleriyle siler; ikinci silme 404 verir", async () => {
    const store = new SessionStore(":memory:");
    const jobs = new JobStore(store.db, { ownsDb: false });
    const app: UlaqServer = startServer({
      config: testConfig(home, work),
      port: 0,
      uiDistDir: join(work, "ui-dist"),
      store,
      jobs,
    });
    try {
      const s = store.createSession({ title: "sil" });
      store.appendMessage(s.id, { role: "user", content: "x" });
      jobs.createJob({ id: "j1", bot: "ulaq", sessionId: s.id, task: "t", status: "calisiyor" });
      jobs.addOutput({ jobId: "j1", bot: "ulaq", sessionId: s.id, tool: "terminal", output: "o" });

      const del = await fetch(`${app.url}/api/sessions/${s.id}`, { method: "DELETE" });
      expect(del.status).toBe(200);
      expect(await del.json()).toMatchObject({ ok: true });
      expect(store.getSession(s.id)).toBeNull();
      expect(jobs.listJobs()).toEqual([]);
      expect(jobs.searchOutputs("o")).toEqual([]);

      const again = await fetch(`${app.url}/api/sessions/${s.id}`, { method: "DELETE" });
      expect(again.status).toBe(404);
      expect((await again.json()).error).toContain("Oturum bulunamadı");

      const missing = await fetch(`${app.url}/api/sessions/yok`, { method: "DELETE" });
      expect(missing.status).toBe(404);
    } finally {
      app.stop();
    }
  });
});
