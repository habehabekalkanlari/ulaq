import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  JobStore,
  canTransitionJobStatus,
  deriveBotStatus,
  type JobStatus,
} from "../jobs";
import { tempDir } from "./helpers";

describe("JobStore (SQLite kalıcı işler)", () => {
  test("iş oluşturur, durum geçişlerini uygular ve geçersiz geçişleri engeller", () => {
    const { dir, cleanup } = tempDir("ulaq-jobs-");
    try {
      const store = new JobStore(join(dir, "ulaq.db"));
      const job = store.createJob({
        id: "j1",
        bot: "kodcu",
        sessionId: "s1",
        task: "testleri çalıştır",
        startedAt: 1000,
      });
      expect(job).toMatchObject({
        id: "j1",
        bot: "kodcu",
        sessionId: "s1",
        task: "testleri çalıştır",
        status: "calisiyor",
        startedAt: 1000,
        finishedAt: null,
      });
      expect(store.botStatus("kodcu")).toBe("calisiyor");

      const waiting = store.setStatus("j1", "onay_bekliyor");
      expect(waiting?.status).toBe("onay_bekliyor");
      expect(waiting?.finishedAt).toBeNull();
      expect(store.botStatus("kodcu")).toBe("onay_bekliyor");

      const runningAgain = store.setStatus("j1", "calisiyor");
      expect(runningAgain?.status).toBe("calisiyor");

      const done = store.setStatus("j1", "bitti", { outputSummary: "tamam", finishedAt: 2000 });
      expect(done).toMatchObject({
        status: "bitti",
        finishedAt: 2000,
        outputSummary: "tamam",
      });
      expect(store.botStatus("kodcu")).toBe("bitti");

      // Biten iş tekrar açılamaz / başka terminal duruma geçemez.
      expect(canTransitionJobStatus("bitti", "calisiyor")).toBe(false);
      expect(store.setStatus("j1", "calisiyor")).toBeNull();
      expect(store.setStatus("j1", "hata")).toBeNull();
      expect(store.getJob("j1")?.status).toBe("bitti");

      expect(canTransitionJobStatus("calisiyor", "onay_bekliyor")).toBe(true);
      expect(canTransitionJobStatus("onay_bekliyor", "calisiyor")).toBe(true);
      expect(canTransitionJobStatus("hata", "bitti")).toBe(false);
      expect(canTransitionJobStatus("yarim_kaldi", "calisiyor")).toBe(false);
      store.close();
    } finally {
      cleanup();
    }
  });

  test("işler ve çıktılar aynı SQLite dosyasından yeniden açılınca geri gelir", () => {
    const { dir, cleanup } = tempDir("ulaq-jobs-");
    const dbPath = join(dir, "ulaq.db");
    try {
      const first = new JobStore(dbPath);
      first.createJob({
        id: "j-persist",
        bot: "testci",
        sessionId: "s2",
        task: "kalıcılık testi",
        startedAt: 500,
      });
      first.setStatus("j-persist", "bitti", { outputSummary: "çıktı özeti", finishedAt: 900 });
      first.addOutput({
        jobId: "j-persist",
        bot: "testci",
        sessionId: "s2",
        tool: "terminal",
        command: "echo merhaba",
        output: "exit_code: 0\nstdout:\nmerhaba",
      });
      first.close();

      const second = new JobStore(dbPath);
      const job = second.getJob("j-persist");
      expect(job).toMatchObject({
        id: "j-persist",
        bot: "testci",
        task: "kalıcılık testi",
        status: "bitti",
        outputSummary: "çıktı özeti",
        startedAt: 500,
        finishedAt: 900,
      });
      const outputs = second.listOutputs({ bot: "testci" });
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toMatchObject({
        jobId: "j-persist",
        command: "echo merhaba",
        output: "exit_code: 0\nstdout:\nmerhaba",
        isError: false,
      });
      expect(second.botStatus("ulaq")).toBe("bosta");
      second.close();
    } finally {
      cleanup();
    }
  });

  test("recoverInterrupted calisiyor ve onay_bekliyor işlerini yarim_kaldi yapar; bitmişlere dokunmaz", () => {
    const { dir, cleanup } = tempDir("ulaq-jobs-");
    try {
      const store = new JobStore(join(dir, "ulaq.db"));
      store.createJob({ id: "run", bot: "ulaq", task: "çalışan iş", startedAt: 100 });
      store.createJob({
        id: "wait",
        bot: "ulaq",
        task: "onay bekleyen iş",
        status: "onay_bekliyor",
        startedAt: 200,
      });
      store.createJob({
        id: "done",
        bot: "kodcu",
        task: "bitmiş iş",
        status: "bitti",
        startedAt: 300,
        outputSummary: "eski özet",
      });
      store.createJob({
        id: "err",
        bot: "testci",
        task: "hatalı iş",
        status: "hata",
        startedAt: 400,
      });

      const changed = store.recoverInterrupted(5000);
      expect(changed).toBe(2);

      const run = store.getJob("run")!;
      expect(run.status).toBe("yarim_kaldi");
      expect(run.finishedAt).toBe(5000);
      expect(run.error).toContain("yeniden başlatıldı");
      expect(run.outputSummary).toContain("yarım kaldı");

      const wait = store.getJob("wait")!;
      expect(wait.status).toBe("yarim_kaldi");
      expect(wait.finishedAt).toBe(5000);

      expect(store.getJob("done")!.status).toBe("bitti");
      expect(store.getJob("done")!.outputSummary).toBe("eski özet");
      expect(store.getJob("err")!.status).toBe("hata");
      // yarim_kaldi terminaldir, otomatik devam etmez.
      expect(store.setStatus("run", "calisiyor")).toBeNull();
      expect(store.botStatus("ulaq")).toBe("yarim_kaldi");

      // İkinci açılışta tekrar işaretleme yapılmaz.
      expect(store.recoverInterrupted(6000)).toBe(0);
      store.close();
    } finally {
      cleanup();
    }
  });

  test("deriveBotStatus öncelik sırası: onay_bekliyor > calisiyor > son biten iş", () => {
    expect(deriveBotStatus([])).toBe("bosta");
    expect(
      deriveBotStatus([
        { status: "bitti", startedAt: 10 },
        { status: "calisiyor", startedAt: 20 },
        { status: "onay_bekliyor", startedAt: 30 },
      ]),
    ).toBe("onay_bekliyor");
    expect(
      deriveBotStatus([
        { status: "bitti", startedAt: 10 },
        { status: "calisiyor", startedAt: 20 },
      ]),
    ).toBe("calisiyor");
    expect(
      deriveBotStatus([
        { status: "hata", startedAt: 10 },
        { status: "bitti", startedAt: 20 },
      ]),
    ).toBe("bitti");
    expect(deriveBotStatus([{ status: "yarim_kaldi", startedAt: 10 }])).toBe("yarim_kaldi");
  });
});
