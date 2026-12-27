import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MemoryFactStore, type UlaqConfig } from "@ulaq/core";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { MEMORY_HELP, runMemoryCli } from "../memory-cli";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);

let home: string;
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
  const t = tempDir("ulaq-mem-cli-");
  home = t.dir;
  cleanup = t.cleanup;
  config = testConfig(home, home);
});
afterEach(() => cleanup());

describe("ulaq hafiza CLI", () => {
  test("listele: kayıtlı bilgileri kimlik, durum ve içerikle listeler", async () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const active = store.addFact(
      { subject: "kullanıcı", predicate: "adı", object: "Emrah", source: "chat" },
      T0,
    );
    const old = store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "İstanbul" }, T0);
    store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "Ankara" }, T0 + 1000);
    store.close();

    const io = collect();
    expect(await runMemoryCli(config, ["listele"], io.log, io.fail)).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain(active.fact!.id);
    expect(text).toContain("active");
    expect(text).toContain("Emrah");
    expect(text).toContain("Ankara");
    expect(text).toContain("superseded");
    expect(text).toContain("İstanbul");
    expect(text).not.toContain(old.fact!.id + " · active");
    expect(io.err).toHaveLength(0);
  });

  test("listele boş kuyrukta anlaşılır çıktı verir", async () => {
    const io = collect();
    expect(await runMemoryCli(config, ["list"], io.log, io.fail)).toBe(0);
    expect(io.out.join("\n")).toContain("bilgi yok");
  });

  test("ara: kelime eşleşmesiyle sadece active bilgileri getirir", async () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    store.addFact({ subject: "kullanıcı", predicate: "adı", object: "Emrah" }, T0);
    store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "İstanbul" }, T0);
    store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "Ankara" }, T0 + 1000);
    store.close();

    const io = collect();
    expect(await runMemoryCli(config, ["ara", "kullanıcı"], io.log, io.fail)).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("Emrah");
    expect(text).toContain("Ankara");
    expect(text).not.toContain("İstanbul");

    const io2 = collect();
    expect(await runMemoryCli(config, ["ara"], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("Kullanım");

    const io3 = collect();
    expect(await runMemoryCli(config, ["ara", "alakasız"], io3.log, io3.fail)).toBe(0);
    expect(io3.out.join("\n")).toContain("Eşleşen bilgi yok");
  });

  test("unut: kaydı silmeden superseded yapar; bilinmeyen id hata döner", async () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const r = store.addFact({ subject: "kullanıcı", predicate: "adı", object: "Emrah" }, T0);
    store.close();

    const io = collect();
    expect(await runMemoryCli(config, ["unut", r.fact!.id], io.log, io.fail)).toBe(0);
    expect(io.out.join("\n")).toContain("superseded");
    expect(io.out.join("\n")).not.toContain("silindi");

    const check = new MemoryFactStore(join(home, "ulaq.db"));
    expect(check.getFact(r.fact!.id)?.status).toBe("superseded");
    expect(check.getFact(r.fact!.id)?.object).toBe("Emrah");
    expect(check.listFacts().length).toBe(1);
    check.close();

    const io2 = collect();
    expect(await runMemoryCli(config, ["unut"], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("Kullanım");

    const io3 = collect();
    expect(await runMemoryCli(config, ["unut", "yok"], io3.log, io3.fail)).toBe(1);
    expect(io3.err.join("\n")).toContain("bulunamadı");

    const io4 = collect();
    expect(await runMemoryCli(config, ["zart"], io4.log, io4.fail)).toBe(1);
    expect(io4.err.join("\n")).toContain("Bilinmeyen");

    const ioHelp = collect();
    expect(await runMemoryCli(config, ["help"], ioHelp.log, ioHelp.fail)).toBe(0);
    expect(ioHelp.out.join("\n")).toBe(MEMORY_HELP);
  });
});
