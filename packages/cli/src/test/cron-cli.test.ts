import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CronStore, cronFilePath } from "@ulaq/core";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { parseCronAddArgs, runCronCli, CRON_HELP } from "../cron-cli";
import type { UlaqConfig } from "@ulaq/core";

let home: string;
let cleanup: () => void;
let config: UlaqConfig;

beforeEach(() => {
  const t = tempDir("ulaq-home-");
  home = t.dir;
  cleanup = t.cleanup;
  config = testConfig(home, home);
});
afterEach(() => cleanup());

describe("parseCronAddArgs", () => {
  test("konumsal zamanlama + prompt", () => {
    expect(parseCronAddArgs(["her gun 09:00", "Sabah", "özeti", "hazırla", "--name", "sabah"])).toEqual({
      schedule: "her gun 09:00",
      prompt: "Sabah özeti hazırla",
      name: "sabah",
    });
  });

  test("bayraklarla --schedule / --prompt / --script", () => {
    expect(parseCronAddArgs(["--schedule", "30dk", "--prompt", "Kontrol et", "--model", "m1"])).toEqual({
      schedule: "30dk",
      prompt: "Kontrol et",
      model: "m1",
    });
    expect(parseCronAddArgs(["30dk", "--script", "echo hi", "--name=ping"])).toEqual({
      schedule: "30dk",
      script: "echo hi",
      name: "ping",
    });
    expect(parseCronAddArgs(["--schedule=*/5 * * * *", "Kısa", "prompt"])).toEqual({
      schedule: "*/5 * * * *",
      prompt: "Kısa prompt",
    });
  });

  test("hatalı kullanımlar error döner", () => {
    expect(parseCronAddArgs(["--script"]).error).toContain("değer bekliyor");
    expect(parseCronAddArgs(["--zart", "x"]).error).toContain("Bilinmeyen seçenek");
    expect(parseCronAddArgs(["30dk", "--prompt", "x", "fazla"]).error).toContain("Beklenmeyen argüman");
    expect(parseCronAddArgs(["30dk"]).schedule).toBe("30dk");
    expect(parseCronAddArgs(["30dk"]).prompt).toBeUndefined();
  });
});

describe("runCronCli", () => {
  function run(rest: string[]) {
    const out: string[] = [];
    const errs: string[] = [];
    return runCronCli(
      config,
      rest,
      (s) => out.push(s),
      (s) => errs.push(s),
    ).then((code) => ({ code, out: out.join("\n"), err: errs.join("\n") }));
  }

  test("list boşken bilgi verir, help metni yazar", async () => {
    const res = await run(["list"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("görev yok");
    const help = await runCronCli(config, ["help"], () => {}, () => {});
    expect(help).toBe(0);
    expect(CRON_HELP).toContain("ulaq cron add");
  });

  test("add prompt ve script görevlerini kaydeder; list ve remove çalışır", async () => {
    const added = await run(["add", "her gun 09:00", "Sabah özeti çıkar", "--name", "sabah"]);
    expect(added.code).toBe(0);
    expect(added.out).toContain("Eklendi:");
    expect(added.out).toContain("her gun 09:00");

    const scripted = await run(["add", "30dk", "--script", "echo durum", "--name", "durum"]);
    expect(scripted.code).toBe(0);
    expect(scripted.out).toContain("script");

    const file = cronFilePath(config);
    const jobs = JSON.parse(readFileSync(file, "utf8"));
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      schedule: "her gun 09:00",
      prompt: "Sabah özeti çıkar",
      name: "sabah",
      enabled: true,
    });
    expect(jobs[1]).toMatchObject({ schedule: "30dk", script: "echo durum", name: "durum" });

    const listed = await run(["list"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("sabah");
    expect(listed.out).toContain("durum");

    const removed = await run(["remove", jobs[0].id.slice(0, 7)]);
    expect(removed.code).toBe(0);
    expect(removed.out).toContain("Kaldırıldı");
    expect(new CronStore(file).list()).toHaveLength(1);

    const missing = await run(["remove", "cron_yok"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("bulunamadı");
  });

  test("geçersiz zamanlama, eksik argüman ve bilinmeyen alt komut hata kodu döner", async () => {
    const bad = await run(["add", "ne zaman", "x"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Hata:");
    const noTask = await run(["add", "30dk"]);
    expect(noTask.code).toBe(1);
    expect(noTask.err).toContain("prompt veya script");
    const missingId = await run(["remove"]);
    expect(missingId.code).toBe(1);
    const unknown = await run(["zart"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("Bilinmeyen cron komutu");
  });
});
