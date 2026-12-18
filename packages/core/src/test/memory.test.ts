import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MEMORY_LIMIT,
  MemoryStore,
  USER_LIMIT,
  createMemoryTool,
} from "../memory";
import { tempDir } from "./helpers";

let dir: string;
let cleanup: () => void;

beforeEach(() => {
  const t = tempDir();
  dir = t.dir;
  cleanup = t.cleanup;
});
afterEach(() => cleanup());

describe("MemoryStore", () => {
  test("limit sabitleri doğru", () => {
    expect(MEMORY_LIMIT).toBe(2200);
    expect(USER_LIMIT).toBe(1375);
  });

  test("dosyalar MEMORY.md ve USER.md adıyla tutulur, boşken boş döner", () => {
    const store = new MemoryStore(dir);
    expect(store.read("memory")).toBe("");
    expect(store.read("user")).toBe("");
    expect(store.write("memory", "Merhaba dünya").ok).toBe(true);
    expect(store.write("user", "Kullanıcı Emrah").ok).toBe(true);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8").trim()).toBe("Merhaba dünya");
    expect(readFileSync(join(dir, "USER.md"), "utf8").trim()).toBe("Kullanıcı Emrah");
  });

  test("limitin tam sınırına kadar yazılır, aşınca yazma reddedilir", () => {
    const store = new MemoryStore(dir);
    const exact = "a".repeat(MEMORY_LIMIT);
    expect(store.write("memory", exact).ok).toBe(true);
    const over = store.write("memory", "a".repeat(MEMORY_LIMIT + 1));
    expect(over.ok).toBe(false);
    expect(over.error).toContain("2200");
    expect(over.error).toContain("rewrite");
    // eski içerik değişmedi
    expect(store.read("memory").trimEnd().length).toBe(MEMORY_LIMIT);

    const exactUser = store.write("user", "b".repeat(USER_LIMIT));
    expect(exactUser.ok).toBe(true);
    const overUser = store.write("user", "b".repeat(USER_LIMIT + 1));
    expect(overUser.ok).toBe(false);
    expect(store.read("user").trimEnd().length).toBe(USER_LIMIT);
  });

  test("add / replace / remove / rewrite akışı", () => {
    const store = new MemoryStore(dir);
    expect(store.add("memory", "Birinci gerçek").ok).toBe(true);
    expect(store.add("memory", "İkinci gerçek").ok).toBe(true);
    expect(store.read("memory")).toBe("Birinci gerçek\n\nİkinci gerçek\n");

    const rep = store.replace("memory", "Birinci gerçek", "Güncellenmiş gerçek");
    expect(rep.ok).toBe(true);
    expect(store.read("memory")).toContain("Güncellenmiş gerçek");
    expect(store.read("memory")).not.toContain("Birinci");

    const missing = store.replace("memory", "yok böyle", "x");
    expect(missing.ok).toBe(false);

    const rem = store.remove("memory", "İkinci gerçek");
    expect(rem.ok).toBe(true);
    expect(store.read("memory")).toBe("Güncellenmiş gerçek\n");

    expect(store.remove("memory", "yine yok").ok).toBe(false);
    expect(store.write("memory", "sadece bu").ok).toBe(true);
    expect(store.read("memory")).toBe("sadece bu\n");
  });

  test("add limit aşılırsa mevcut içerik korunur", () => {
    const store = new MemoryStore(dir);
    store.write("memory", "x".repeat(2000));
    const res = store.add("memory", "y".repeat(300));
    expect(res.ok).toBe(false);
    expect(store.read("memory").trim().length).toBe(2000);
  });
});

describe("memory tool", () => {
  test("read boş durumu bildirir, add ve rewrite yapar", async () => {
    const store = new MemoryStore(dir);
    const tool = createMemoryTool(store);
    expect(tool.name).toBe("memory");

    const empty = await tool.execute({ action: "read", target: "memory" }, {} as any);
    expect(empty.isError).toBeFalsy();
    expect(empty.output).toContain("boş");

    const added = await tool.execute(
      { action: "add", target: "user", content: "Kullanıcının adı Emrah" },
      {} as any,
    );
    expect(added.isError).toBeFalsy();
    expect(store.read("user")).toContain("Emrah");
  });

  test("limit aşımında hata döner ve sıkıştırma talimatı verir; rewrite ile düzelir", async () => {
    const store = new MemoryStore(dir);
    const tool = createMemoryTool(store);
    const huge = "k".repeat(MEMORY_LIMIT + 50);
    const failed = await tool.execute(
      { action: "add", target: "memory", content: huge },
      {} as any,
    );
    expect(failed.isError).toBe(true);
    expect(failed.output).toContain("rewrite");
    expect(failed.output).toContain("2200");
    expect(store.read("memory")).toBe("");

    const fixed = await tool.execute(
      { action: "rewrite", target: "memory", content: "kısaltılmış not" },
      {} as any,
    );
    expect(fixed.isError).toBeFalsy();
    expect(store.read("memory").trim()).toBe("kısaltılmış not");
  });

  test("eksik parametre ve bilinmeyen action hata verir", async () => {
    const store = new MemoryStore(dir);
    const tool = createMemoryTool(store);
    const noContent = await tool.execute({ action: "add", target: "memory" }, {} as any);
    expect(noContent.isError).toBe(true);
    const badAction = await tool.execute({ action: "zap", target: "memory" }, {} as any);
    expect(badAction.isError).toBe(true);
    const noOld = await tool.execute({ action: "replace", target: "memory", content: "x" }, {} as any);
    expect(noOld.isError).toBe(true);
    expect(existsSync(join(dir, "MEMORY.md"))).toBe(false);
  });
});
