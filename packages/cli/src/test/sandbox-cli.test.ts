import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { SANDBOX_HELP, runSandboxCli } from "../sandbox-cli";
import type { UlaqConfig } from "@ulaq/core";

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;

function collect() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (s: string) => out.push(s),
    fail: (s: string) => err.push(s),
  };
}

beforeEach(() => {
  const a = tempDir("ulaq-sbx-cli-home-");
  const b = tempDir("ulaq-sbx-cli-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work, { sandbox: { enabled: true, mode: "normal" } });
});
afterEach(() => cleanup());

describe("ulaq sandbox CLI", () => {
  test("deny/ask/allow verdict ve sebep basar, komutu çalıştırmaz", async () => {
    const marker = join(work, "calismamali.txt");

    const denyIo = collect();
    expect(await runSandboxCli(config, ["test", "rm -rf /"], denyIo.log, denyIo.fail)).toBe(0);
    expect(denyIo.out.join("\n")).toContain("deny");
    expect(denyIo.out.join("\n")).toContain("Sebep:");

    const askIo = collect();
    expect(
      await runSandboxCli(config, ["test", "npm install -g typescript"], askIo.log, askIo.fail),
    ).toBe(0);
    expect(askIo.out.join("\n")).toContain("ask");
    expect(askIo.out.join("\n")).toContain("paket");

    const allowIo = collect();
    expect(
      await runSandboxCli(config, ["test", `touch ${marker}`], allowIo.log, allowIo.fail),
    ).toBe(0);
    expect(allowIo.out.join("\n")).toContain("allow");
    // Sadece test eder, komutu çalıştırmaz.
    expect(existsSync(marker)).toBe(false);
  });

  test("strict modda ask kalıbı deny raporlanır", async () => {
    const strict = testConfig(home, work, { sandbox: { enabled: true, mode: "strict" } });
    const io = collect();
    expect(
      await runSandboxCli(strict, ["test", "git push --force origin main"], io.log, io.fail),
    ).toBe(0);
    expect(io.out.join("\n")).toContain("deny");
    expect(io.out.join("\n")).toContain("strict");
  });

  test("eksik komut ve bilinmeyen alt komut hata döner; help çalışır", async () => {
    const io = collect();
    expect(await runSandboxCli(config, ["test"], io.log, io.fail)).toBe(1);
    expect(io.err.join("\n")).toContain("Kullanım");

    const io2 = collect();
    expect(await runSandboxCli(config, ["zart"], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("Bilinmeyen");

    const ioHelp = collect();
    expect(await runSandboxCli(config, ["help"], ioHelp.log, ioHelp.fail)).toBe(0);
    expect(ioHelp.out.join("\n")).toBe(SANDBOX_HELP);
  });
});
