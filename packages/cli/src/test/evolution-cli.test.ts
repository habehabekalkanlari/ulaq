import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EvolutionStore,
  formatLessonDiff,
  type UlaqConfig,
} from "@ulaq/core";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { EVOLUTION_HELP, runEvolutionCli } from "../evolution-cli";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);

let home: string;
let cleanup: () => void;
let config: UlaqConfig;

function writeSkill(name: string, body: string): string {
  mkdirSync(join(home, "skills"), { recursive: true });
  const path = join(home, "skills", `${name}.md`);
  writeFileSync(path, `---\nname: ${name}\ndescription: Test skill\n---\n\n${body}\n`);
  return path;
}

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
  const t = tempDir("ulaq-evo-cli-");
  home = t.dir;
  cleanup = t.cleanup;
  config = testConfig(home, home);
});
afterEach(() => cleanup());

describe("ulaq evrim CLI", () => {
  test("listele: bekleyen öneriyi kimlik, durum ve ders metniyle gösterir", async () => {
    const skillPath = writeSkill("veri-cekme", "Sayfayı aç.");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const p = store.createProposal(
      {
        botId: "arastirmaci",
        skillPath,
        diff: formatLessonDiff("Form göndermeden önce alanları doğrula.", T0),
        reason: "Aynı hata iki kez oldu.",
      },
      T0,
    );
    store.close();

    const io = collect();
    expect(await runEvolutionCli(config, ["listele"], io.log, io.fail)).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain(p.id);
    expect(text).toContain("pending");
    expect(text).toContain("arastirmaci");
    expect(text).toContain("Form göndermeden önce alanları doğrula.");
    expect(io.err).toHaveLength(0);

    // "list" takma adı da çalışır; boş kuyrukta anlaşılır çıktı.
    const emptyIo = collect();
    const fresh = tempDir("ulaq-evo-cli2-");
    try {
      const freshConfig = testConfig(fresh.dir, fresh.dir);
      expect(await runEvolutionCli(freshConfig, ["list"], emptyIo.log, emptyIo.fail)).toBe(0);
      expect(emptyIo.out.join("\n")).toContain("önerisi yok");
    } finally {
      fresh.cleanup();
    }
  });

  test("onayla: ders skill dosyasına '## Dersler' altına tarihli madde olarak eklenir", async () => {
    const skillPath = writeSkill("veri-cekme", "Sayfayı aç.");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const p = store.createProposal(
      {
        botId: "arastirmaci",
        skillPath,
        diff: formatLessonDiff("Form göndermeden önce alanları doğrula.", T0),
        reason: "r",
      },
      T0,
    );
    store.close();

    const io = collect();
    expect(await runEvolutionCli(config, ["onayla", p.id], io.log, io.fail)).toBe(0);
    expect(io.out.join("\n")).toContain("onaylandı");
    const content = readFileSync(skillPath, "utf8");
    expect(content).toContain("## Dersler");
    expect(content).toContain("- 2026-12-27: Form göndermeden önce alanları doğrula.");

    const store2 = new EvolutionStore(join(home, "ulaq.db"));
    expect(store2.getProposal(p.id)?.status).toBe("approved");
    store2.close();

    // Aynı öneri tekrar onaylanamaz.
    const io2 = collect();
    expect(await runEvolutionCli(config, ["onayla", p.id], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("approved");
  });

  test("reddet: durum rejected olur, dosyaya dokunulmaz", async () => {
    const skillPath = writeSkill("veri-cekme", "Sayfayı aç.");
    const before = readFileSync(skillPath, "utf8");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const p = store.createProposal(
      { botId: "arastirmaci", skillPath, diff: formatLessonDiff("Bir ders.", T0), reason: "r" },
      T0,
    );
    store.close();

    const io = collect();
    expect(await runEvolutionCli(config, ["reddet", p.id], io.log, io.fail)).toBe(0);
    expect(io.out.join("\n")).toContain("reddedildi");
    expect(readFileSync(skillPath, "utf8")).toBe(before);
    const store2 = new EvolutionStore(join(home, "ulaq.db"));
    expect(store2.getProposal(p.id)?.status).toBe("rejected");
    store2.close();
  });

  test("eksik/olmayan id ve bilinmeyen alt komut hata döner", async () => {
    const io = collect();
    expect(await runEvolutionCli(config, ["onayla"], io.log, io.fail)).toBe(1);
    expect(io.err.join("\n")).toContain("Kullanım");

    const io2 = collect();
    expect(await runEvolutionCli(config, ["reddet", "yok"], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("bulunamadı");

    const io3 = collect();
    expect(await runEvolutionCli(config, ["zart"], io3.log, io3.fail)).toBe(1);
    expect(io3.err.join("\n")).toContain("Bilinmeyen");

    const ioHelp = collect();
    expect(await runEvolutionCli(config, ["help"], ioHelp.log, ioHelp.fail)).toBe(0);
    expect(ioHelp.out.join("\n")).toBe(EVOLUTION_HELP);
  });
});
