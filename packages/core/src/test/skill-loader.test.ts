import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { executeSkillTool, buildSkillsSystemPrompt } from "../skills/skillTools";
import {
  loadIndex,
  loadSkill,
  probeSkill,
  searchSkills,
  setSkillsDir,
  type UlaqSkillEvent,
} from "../skills/skillLoader";
import {
  isSkillDisabled,
  resetSkillState,
  setDisabledSkills,
  skillRuntimeState,
} from "../skills/skillState";
import { tempDir } from "./helpers";

const defaultSkillsDir = resolve(process.cwd(), "skills");
let root: string;
let cleanup: () => void;

function writeIndex(ids: string[]) {
  mkdirSync(join(root, "skills"), { recursive: true });
  writeFileSync(
    join(root, "skills", "index.json"),
    JSON.stringify({
      skills: ids.map((id) => ({
        id,
        name: id.toUpperCase(),
        description: `${id} aciklamasi`,
        triggers: [id],
      })),
    }),
  );
}

function writeSkill(id: string, body = `# ${id}\ntalimatlar`) {
  mkdirSync(join(root, "skills", id), { recursive: true });
  writeFileSync(join(root, "skills", id, "SKILL.md"), `---\nname: ${id}\n---\n${body}\n`);
}

beforeEach(() => {
  const tmp = tempDir("ulaq-skill-loader-");
  root = tmp.dir;
  cleanup = tmp.cleanup;
  writeIndex(["alfa", "beta", "gama"]);
  writeSkill("alfa");
  writeSkill("beta");
  setSkillsDir(join(root, "skills"));
  resetSkillState();
});

afterEach(() => {
  resetSkillState();
  setSkillsDir(defaultSkillsDir);
  cleanup();
});

describe("skillLoader: kapali skill", () => {
  test("kapali skill index'e, aramaya ve sistem promptuna girmez; skill_load reddeder", async () => {
    setDisabledSkills(["beta"]);

    expect((await loadIndex()).skills.map((s) => s.id)).toEqual(["alfa", "gama"]);
    expect((await searchSkills("beta")).map((s) => s.id)).toEqual([]);

    const prompt = await buildSkillsSystemPrompt();
    expect(prompt).toContain("- alfa:");
    expect(prompt).toContain("- gama:");
    expect(prompt).not.toContain("beta");

    await expect(loadSkill("beta")).rejects.toThrow(/devre disi/);
    const res = await executeSkillTool("skill_load", { id: "beta" });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.output)).toEqual({ error: expect.stringContaining("devre disi") });
    expect(skillRuntimeState("beta")).toEqual({ loaded: false, error: null });

    // Ac/kapat arayuzu kapaliyi gormek zorunda (tekrar acmak icin).
    expect((await loadIndex(false, { includeDisabled: true })).skills.map((s) => s.id)).toEqual([
      "alfa",
      "beta",
      "gama",
    ]);
  });

  test("index onbellegekte olsa da kapatma/acma aninda uygulanir", async () => {
    await loadIndex();
    setDisabledSkills(["gama"]);
    expect((await loadIndex()).skills.map((s) => s.id)).toEqual(["alfa", "beta"]);
    await expect(loadSkill("gama")).rejects.toThrow(/devre disi/);

    setDisabledSkills([]);
    expect((await loadIndex()).skills.map((s) => s.id)).toEqual(["alfa", "beta", "gama"]);
    expect(isSkillDisabled("gama")).toBe(false);
  });
});

describe("skillLoader: path traversal", () => {
  const traversalIds = [
    "../etc/passwd",
    "../../etc/passwd",
    "..%2Fetc%2Fpasswd",
    "/etc/passwd",
    "alfa/../../etc/passwd",
    "..\\etc\\passwd",
    "..",
    ".",
  ];

  test.each(traversalIds)('loadSkill("%s") reddedilir ve dosya okunmaz', async (id) => {
    await expect(loadSkill(id)).rejects.toThrow(/gecersiz skill id|path traversal/);
    const res = await executeSkillTool("skill_load", { id });
    expect(res.isError).toBe(true);
    expect(res.output).not.toContain("SECRET_");
    expect(probeSkill(id).error).toMatch(/gecersiz skill id|path traversal/);
  });

  test("skill dizini disindaki dosyaya hicbir id ile ulasilamaz", async () => {
    writeFileSync(join(root, "SKILL.md"), "SECRET_DISARDA");
    mkdirSync(join(root, "skills", "gama", "alt"), { recursive: true });
    writeFileSync(join(root, "skills", "gama", "alt", "SKILL.md"), "SECRET_ALT");

    for (const id of ["gama/alt", "gama.alt", "gama-alt", "gama_alt", "GAMA..alt"]) {
      const res = await executeSkillTool("skill_load", { id });
      expect(res.isError).toBe(true);
      expect(res.output).not.toContain("SECRET_");
    }
  });

  test("index'e sızan traversal id ve kapatma islemi kontrolleri bozmaz", async () => {
    writeIndex(["alfa", "beta", "gama", "../../../etc"]);
    setDisabledSkills(["alfa"]);

    await expect(loadSkill("../../../etc")).rejects.toThrow(/gecersiz skill id/);
    for (const id of traversalIds) {
      await expect(loadSkill(id)).rejects.toThrow();
    }
    // Kapatma sadece kendi id'sini etkiler; digerleri normal yuklenir.
    await expect(loadSkill("alfa")).rejects.toThrow(/devre disi/);
    expect((await loadSkill("beta")).id).toBe("beta");
  });
});

describe("skillLoader: lazy yukleme takibi ve satir hatasi", () => {
  test("basarili yukleme yuklu isaretler ve olay uretir", async () => {
    expect(skillRuntimeState("alfa")).toEqual({ loaded: false, error: null });

    const events: UlaqSkillEvent[] = [];
    const loaded = await loadSkill("alfa", (e) => events.push(e));

    expect(loaded.content).toContain("talimatlar");
    expect(events.map((e) => e.type)).toEqual(["skill_loaded"]);
    const state = skillRuntimeState("alfa");
    expect(state.loaded).toBe(true);
    expect(state.error).toBeNull();
    expect(typeof state.loadedAt).toBe("string");
    // Diger skill bekliyor durumunda kalir.
    expect(skillRuntimeState("beta").loaded).toBe(false);
  });

  test("yuklenemeyen skill hata kaydeder; hata giderilince temizlenir", async () => {
    // gama index'te var ama SKILL.md yok.
    await expect(loadSkill("gama")).rejects.toThrow();
    const failed = skillRuntimeState("gama");
    expect(failed.loaded).toBe(false);
    expect(failed.error?.length).toBeGreaterThan(0);

    const res = await executeSkillTool("skill_load", { id: "gama" });
    expect(res.isError).toBe(true);

    writeSkill("gama");
    await loadSkill("gama");
    expect(skillRuntimeState("gama")).toMatchObject({ loaded: true, error: null });
  });

  test("probeSkill okumadan yuklenebilirligi soyler", async () => {
    expect(probeSkill("alfa")).toEqual({
      path: join(root, "skills", "alfa", "SKILL.md"),
      error: null,
    });
    expect(probeSkill("gama")).toEqual({
      path: join(root, "skills", "gama", "SKILL.md"),
      error: "SKILL.md bulunamadi",
    });

    writeSkill("beta", "x".repeat(256 * 1024 + 1));
    expect(probeSkill("beta").error).toContain("cok buyuk");
    await expect(loadSkill("beta")).rejects.toThrow(/cok buyuk/);
  });

  test("bozuk index.json hata firlatir (sessizce bos donmez)", async () => {
    writeFileSync(join(root, "skills", "index.json"), "{ skills: \"degil\" }");
    await expect(loadIndex(true)).rejects.toThrow();

    writeFileSync(join(root, "skills", "index.json"), JSON.stringify({ skills: "degil" }));
    await expect(loadIndex(true)).rejects.toThrow(/gecersiz format/);

    writeFileSync(join(root, "skills", "index.json"), JSON.stringify({ skills: [{ id: "x" }] }));
    await expect(loadIndex(true)).rejects.toThrow(/name\/description eksik/);
  });
});
