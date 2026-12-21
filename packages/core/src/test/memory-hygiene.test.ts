import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyReviewActions,
  buildReviewPrompt,
  inferMemoryKind,
  isEphemeralMemoryNote,
  isSimilarMemoryEntry,
} from "../learning";
import { MEMORY_LIMIT, MemoryStore, USER_LIMIT } from "../memory";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;

beforeEach(() => {
  const a = tempDir("ulaq-hygiene-home-");
  const b = tempDir("ulaq-hygiene-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
});

afterEach(() => cleanup());

function entries(content: string): string[] {
  return content
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

describe("hafıza hijyeni", () => {
  test("geçici iş notları reddedilir, kalıcı bilgiler kabul edilir", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);

    const ephemeral = [
      "henüz commit edilmedi",
      "src/server.ts dosyası değişti",
      "Test sayısı 544",
      "18 Aralık 2025 ilerleme notu",
      "Şu an build çalışıyor",
      "bugün 3 dosya güncellendi",
      "şimdilik bu şekilde bırakıldı",
    ];
    for (const note of ephemeral) {
      expect(isEphemeralMemoryNote(note)).toBe(true);
    }
    for (const note of [
      "Kullanıcı Türkçe konuşuyor",
      "Proje bun+sqlite kullanıyor",
      "API portu 4317",
      "Kullanıcı koyu temayı tercih ediyor",
    ]) {
      expect(isEphemeralMemoryNote(note)).toBe(false);
    }

    const res = applyReviewActions(
      [
        ...ephemeral.map((content) => ({ type: "memory_add" as const, content })),
        { type: "memory_add", content: "Proje bun+sqlite kullanıyor" },
        { type: "memory_add", content: "API portu 4317" },
        { type: "memory_add", content: "Kullanıcı Türkçe konuşuyor" },
      ],
      { config, memory },
    );

    expect(res.errors).toEqual([]);
    expect(res.applied).toContain("memory_add:memory");
    expect(res.applied).toContain("memory_add:user");
    const mem = memory.read("memory");
    expect(mem).toContain("Proje bun+sqlite kullanıyor");
    expect(mem).toContain("API portu 4317");
    expect(mem).not.toContain("henüz commit edilmedi");
    expect(mem).not.toContain("dosyası değişti");
    expect(mem).not.toContain("Test sayısı");
    expect(mem).not.toContain("Aralık 2025");
    expect(mem).not.toContain("Şu an");
    expect(memory.read("user")).toContain("Kullanıcı Türkçe konuşuyor");
  });

  test("USER.md ve MEMORY.md ayrımı içeriğe göre yapılır", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);

    expect(inferMemoryKind("Kullanıcı koyu temayı tercih ediyor", "memory")).toBe("user");
    expect(inferMemoryKind("Kullanıcı Türkçe konuşuyor", "memory")).toBe("user");
    expect(inferMemoryKind("Proje API portu 4317", "user")).toBe("memory");
    expect(inferMemoryKind("Proje bun+sqlite kullanıyor", "user")).toBe("memory");
    expect(inferMemoryKind("Adı Emrah", "memory")).toBe("user");

    const res = applyReviewActions(
      [
        { type: "memory_add", content: "Kullanıcı koyu temayı tercih ediyor" },
        { type: "user_add", content: "Proje API portu 4317" },
        { type: "user_add", content: "Adı Emrah" },
      ],
      { config, memory },
    );
    expect(res.errors).toEqual([]);

    const mem = memory.read("memory");
    const user = memory.read("user");
    expect(mem).toContain("Proje API portu 4317");
    expect(mem).not.toContain("koyu temayı tercih ediyor");
    expect(mem).not.toContain("Adı Emrah");
    expect(user).toContain("Kullanıcı koyu temayı tercih ediyor");
    expect(user).toContain("Adı Emrah");
    expect(user).not.toContain("API portu");
  });

  test("aynı veya benzer bilgi tekrar yazılmaz; benzer satır güncellenir", () => {
    expect(
      isSimilarMemoryEntry("Proje API portu 4317", "proje api portu 4317!"),
    ).toBe(true);
    expect(
      isSimilarMemoryEntry("Proje API portu 4317", "Kullanıcı Türkçe konuşuyor"),
    ).toBe(false);

    const config = testConfig(home, work);
    const memory = new MemoryStore(home);
    const res = applyReviewActions(
      [
        { type: "memory_add", content: "Proje API portu 4317" },
        { type: "memory_add", content: "  proje API portu 4317! " },
        { type: "memory_add", content: "Kullanıcı koyu temayı tercih ediyor" },
        { type: "memory_add", content: "Kullanıcı koyu temayı kesinlikle tercih ediyor" },
      ],
      { config, memory },
    );
    expect(res.errors).toEqual([]);
    const memEntries = entries(memory.read("memory"));
    expect(memEntries.filter((l) => /api portu/i.test(l))).toHaveLength(1);
    const userEntries = entries(memory.read("user"));
    expect(userEntries).toHaveLength(1);
    expect(userEntries[0]).toContain("kesinlikle");
  });

  test("sınır dolunca en eski/en az önemli satırlar ayıklanır, dosya sınırı aşmaz ve log yazılır", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);

    const oldLines = Array.from(
      { length: 16 },
      (_, i) => `Eski proje notu ${i + 1}: ${"a".repeat(100)}`,
    );
    const seeded = [...oldLines, "henüz commit edilmedi"].join("\n\n");
    expect(seeded.length).toBeLessThan(MEMORY_LIMIT);
    expect(memory.write("memory", seeded).ok).toBe(true);

    const newInfo = `Yeni proje kuralı: ${"b".repeat(280)}`;
    expect(newInfo.length).toBeLessThan(MEMORY_LIMIT);
    expect(seeded.length + newInfo.length + 2).toBeGreaterThan(MEMORY_LIMIT);

    const res = applyReviewActions([{ type: "memory_add", content: newInfo }], {
      config,
      memory,
    });
    expect(res.errors).toEqual([]);
    expect(res.applied).toContain("memory_add:memory");

    const after = memory.read("memory");
    expect(after.trimEnd().length).toBeLessThanOrEqual(MEMORY_LIMIT);
    expect(after).toContain(newInfo);
    expect(after).not.toContain("henüz commit edilmedi");
    expect(after).not.toContain("Eski proje notu 1:");
    expect(after).toContain("Eski proje notu 16:");

    const logFile = join(home, "logs", "ulaq.log");
    expect(existsSync(logFile)).toBe(true);
    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("ayıklanan satırlar");
    expect(log).toContain("henüz commit edilmedi");
    expect(log).toContain("Eski proje notu 1");
  });

  test("çok büyük tek bilgi sığmıyorsa reddedilir ve mevcut dosya korunur", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);
    memory.write("memory", "Proje bun+sqlite kullanıyor");
    const before = memory.read("memory");
    const res = applyReviewActions(
      [{ type: "memory_add", content: `Dev ${"x".repeat(MEMORY_LIMIT + 10)}` }],
      { config, memory },
    );
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain("sınırını");
    expect(memory.read("memory")).toBe(before);
  });

  test("review promptu kalıcı/geçici ayrımını ve USER/MEMORY sınıflamasını anlatır", () => {
    const { system } = buildReviewPrompt({
      transcript: "User: test",
      memory: "",
      user: "",
      skills: [],
    });
    expect(system).toContain("ephemeral work notes");
    expect(system).toContain("henüz commit edilmedi");
    expect(system).toContain("USER.md");
    expect(system).toContain("MEMORY.md");
    expect(system).toContain("duplicate");
    expect(USER_LIMIT).toBeGreaterThan(0);
  });
});
