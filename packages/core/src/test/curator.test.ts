import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SkillUsageStore,
  runCurator,
  runCuratorSync,
} from "../curator";
import { runAgent } from "../agent";
import { SessionStore } from "../sessions";
import { scanSkills } from "../skills";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import type { UlaqConfig } from "../config";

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

function writeSkill(root: string, rel: string, name: string, description = "desc", body = "body") {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
  return full;
}

const DAY = 24 * 60 * 60 * 1000;

describe("SkillUsageStore", () => {
  test("recordUse sayaç ve son kullanım zamanını kalıcı olarak tutar", () => {
    const file = join(home, "skill-usage.json");
    const usage = new SkillUsageStore(file);
    expect(usage.get("/x/a.md")).toBeUndefined();

    const first = usage.recordUse({ path: "/x/a.md", name: "a" }, 1000);
    expect(first).toEqual({ count: 1, lastUsed: 1000 });
    const second = usage.recordUse({ path: "/x/a.md", name: "a" }, 2000);
    expect(second).toEqual({ count: 2, lastUsed: 2000 });
    usage.recordUse({ path: "/x/b.md", name: "b" }, 3000);

    expect(existsSync(file)).toBe(true);
    const fresh = new SkillUsageStore(file);
    expect(fresh.get("/x/a.md")).toEqual({ count: 2, lastUsed: 2000 });
    expect(fresh.get("/x/b.md")).toEqual({ count: 1, lastUsed: 3000 });
    expect(Object.keys(fresh.snapshot()).sort()).toEqual(["/x/a.md", "/x/b.md"]);
  });

  test("bozuk veya olmayan dosya boş sözlük gibi davranır", () => {
    const file = join(home, "bozuk.json");
    writeFileSync(file, "{bozuk");
    const usage = new SkillUsageStore(file);
    expect(usage.snapshot()).toEqual({});
    usage.recordUse({ path: "/p", name: "p" }, 5);
    expect(usage.get("/p")?.count).toBe(1);
  });
});

describe("runCurator", () => {
  test("30 gündür kullanılmayan skill'leri .archive/ altına taşır, kullanılanları ve yeni düzenlenenleri korur", () => {
    const skillsRoot = join(home, "skills");
    const now = 1_800_000_000_000;
    const old = now - 40 * DAY;

    const eski = writeSkill(skillsRoot, "eski.md", "eski");
    const kullanilan = writeSkill(skillsRoot, "kullanilan.md", "kullanilan");
    const yeni = writeSkill(skillsRoot, "yeni.md", "yeni");
    const altEski = writeSkill(skillsRoot, "alt/eski-alt.md", "eski-alt");
    const yenidenDuzenlenen = writeSkill(skillsRoot, "duzenlenen.md", "duzenlenen");
    // .archive içindeki eski dosyalar taranmamalı
    const zatenArsiv = writeSkill(skillsRoot, ".archive/zaten.md", "zaten");

    // dosya mtime'larını ayarla
    const past = new Date(old);
    utimesSync(eski, past, past);
    utimesSync(kullanilan, past, past);
    utimesSync(altEski, past, past);
    // yenidenDuzenlenen: dosya yeni düzenlenmiş (mtime şimdi), kullanım kaydı eski

    const usage = new SkillUsageStore(join(home, "skill-usage.json"));
    usage.recordUse({ path: kullanilan, name: "kullanilan" }, now - 2 * DAY);
    usage.recordUse({ path: yenidenDuzenlenen, name: "duzenlenen" }, old);

    const res = runCurator(home, usage, { now });
    const archivedNames = res.archived.map((a) => a.name).sort();
    expect(archivedNames).toEqual(["eski", "eski-alt"]);

    expect(existsSync(eski)).toBe(false);
    expect(existsSync(join(skillsRoot, ".archive/eski.md"))).toBe(true);
    expect(existsSync(altEski)).toBe(false);
    expect(existsSync(join(skillsRoot, ".archive/alt/eski-alt.md"))).toBe(true);
    expect(existsSync(kullanilan)).toBe(true);
    expect(existsSync(yeni)).toBe(true);
    expect(existsSync(yenidenDuzenlenen)).toBe(true); // mtime yeni olduğu için korunur (kayıt eski olsa da)
    expect(existsSync(zatenArsiv)).toBe(true);

    // arşivlenenler artık skill listesinde yok
    const names = scanSkills([skillsRoot]).map((s) => s.name);
    expect(names).not.toContain("eski");
    expect(names).not.toContain("eski-alt");
    expect(names).toContain("kullanilan");
  });

  test("tam 30 gün sınırında arşivlemez, 1ms fazlasında arşivler", () => {
    const skillsRoot = join(home, "skills");
    const now = 1_800_000_000_000;
    const a = writeSkill(skillsRoot, "a.md", "a");
    const b = writeSkill(skillsRoot, "b.md", "b");
    utimesSync(a, new Date(now - 30 * DAY), new Date(now - 30 * DAY));
    utimesSync(b, new Date(now - 30 * DAY - 1), new Date(now - 30 * DAY - 1));
    const res = runCurator(home, new SkillUsageStore(join(home, "u.json")), { now });
    expect(res.archived.map((x) => x.name)).toEqual(["b"]);
    expect(existsSync(a)).toBe(true);
  });

  test("skills klasörü yoksa boş sonuç döner; runCuratorSync özel klasörle çalışır", () => {
    expect(runCurator(home, new SkillUsageStore(join(home, "u.json")), { now: Date.now() }).archived).toEqual([]);
    const custom = join(work, "custom-skills");
    const f = writeSkill(custom, "x.md", "x");
    const now = 1_800_000_000_000;
    utimesSync(f, new Date(now - 31 * DAY), new Date(now - 31 * DAY));
    const res = runCuratorSync(home, custom, new SkillUsageStore(join(home, "u.json")), { now, maxIdleDays: 30 });
    expect(res.archived).toHaveLength(1);
    expect(existsSync(join(custom, ".archive/x.md"))).toBe(true);
  });
});

describe("skill_view kullanım sayacı entegrasyonu", () => {
  test("agent skill_view çağırınca ~/.ulaq/skill-usage.json sayacı artar", async () => {
    const skillsRoot = join(home, "skills");
    const skillFile = writeSkill(skillsRoot, "rehber.md", "rehber", "Rehber skill", "ADIMLAR");
    const config: UlaqConfig = testConfig(home, work);
    const store = new SessionStore(":memory:");
    try {
      const session = store.createSession({ title: "t" });
      const scripted = scriptedProvider([
        { toolCalls: [{ id: "s1", name: "skill_view", arguments: { name: "rehber" } }] },
        { text: "okudum" },
      ]);
      const events: any[] = [];
      for await (const ev of runAgent({
        config,
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "rehberi aç" },
        provider: scripted.provider,
      })) {
        events.push(ev);
      }
      const usage = new SkillUsageStore(join(home, "skill-usage.json"));
      const rec = usage.get(skillFile);
      expect(rec?.count).toBe(1);
      expect(rec?.lastUsed).toBeGreaterThan(0);

      // ikinci kullanım sayacı 2 yapar
      const scripted2 = scriptedProvider([
        { toolCalls: [{ id: "s2", name: "skill_view", arguments: { name: "rehber" } }] },
        { text: "tekrar okudum" },
      ]);
      for await (const _ of runAgent({
        config,
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "tekrar aç" },
        provider: scripted2.provider,
      })) {
        /* tüket */
      }
      expect(usage.get(skillFile)?.count).toBe(2);

      // başarısız skill_view sayacı artırmaz
      const scripted3 = scriptedProvider([
        { toolCalls: [{ id: "s3", name: "skill_view", arguments: { name: "yok" } }] },
        { text: "bulamadım" },
      ]);
      for await (const _ of runAgent({
        config,
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "yok" },
        provider: scripted3.provider,
      })) {
        /* tüket */
      }
      expect(usage.get(skillFile)?.count).toBe(2);
      expect(readFileSync(join(home, "skill-usage.json"), "utf8")).toContain("rehber.md");
    } finally {
      store.close();
    }
  });
});
