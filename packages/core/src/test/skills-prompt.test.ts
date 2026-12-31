import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createSkillViewTool,
  isSkillEntryDisabled,
  parseFrontmatter,
  scanSkills,
  skillIndex,
} from "../skills";
import { resetSkillState, setDisabledSkills } from "../skills/skillState";
import { buildSystemPrompt } from "../prompt";
import { MEMORY_LIMIT, USER_LIMIT } from "../memory";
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

function writeSkill(root: string, rel: string, content: string) {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

describe("parseFrontmatter", () => {
  test("frontmatter alanlarını ve gövdeyi ayırır", () => {
    const { data, body } = parseFrontmatter(
      `---\nname: "kod-inceleme"\ndescription: 'Kod inceleme rehberi'\n---\n\n# Başlık\nAdımlar burada.\n`,
    );
    expect(data.name).toBe("kod-inceleme");
    expect(data.description).toBe("Kod inceleme rehberi");
    expect(body).toBe("# Başlık\nAdımlar burada.");
  });

  test("frontmatter yoksa tüm metin gövdedir", () => {
    const { data, body } = parseFrontmatter("# Sadece markdown\nmetin");
    expect(data).toEqual({});
    expect(body).toBe("# Sadece markdown\nmetin");
  });

  test("kapanmamış frontmatter gövde sayılır", () => {
    const raw = "---\nname: bozuk\nmetin";
    const { data, body } = parseFrontmatter(raw);
    expect(data).toEqual({});
    expect(body).toBe(raw);
  });
});

describe("scanSkills", () => {
  test("klasörleri tarar, frontmatter okur, gizli ve md olmayan dosyaları atlar", () => {
    writeSkill(home, "skills/bir.md", "---\nname: alfabetik\ndescription: İlk skill\n---\nBODY_ALFA");
    writeSkill(home, "skills/ikinci.md", "---\nname: beta\ndescription: İkinci skill\n---\nBODY_BETA");
    writeSkill(home, "skills/alt/ucuncu.md", "---\nname: gama\n---\nBODY_GAMA");
    writeSkill(home, "skills/varsayilan.md", "---\ndescription: İsimsiz\n---\nBODY_VARSAYILAN");
    writeSkill(home, "skills/yoksay.txt", "metin");
    writeSkill(home, "skills/.gizli.md", "---\nname: gizli\ndescription: x\n---\nBODY_GIZLI");

    writeSkill(work, "skills/proje.md", "---\nname: proje\ndescription: Proje skill\n---\nBODY_PROJE");
    writeSkill(work, "skills/alfabetik.md", "---\nname: alfabetik\ndescription: Kopya\n---\nKOPYA");

    const skills = scanSkills([join(home, "skills"), join(work, "skills"), join(home, "yok")]);
    const names = skills.map((s) => s.name);
    expect(names).toEqual(["alfabetik", "beta", "varsayilan", "gama", "proje"]);
    // ilk bulunan kazanır
    expect(skills.find((s) => s.name === "alfabetik")?.description).toBe("İlk skill");
    expect(skills.find((s) => s.name === "gama")?.description).toBe("Açıklama yok");
    expect(skills.find((s) => s.name === "gama")?.body).toBe("BODY_GAMA");

    const idx = skillIndex(skills);
    expect(Object.keys(idx[0])).toEqual(["name", "description", "path"]);
  });

  test("olmayan klasörler sorun çıkarmaz", () => {
    expect(scanSkills([join(home, "yok-boyle")])).toEqual([]);
    expect(scanSkills([])).toEqual([]);
  });
});

describe("skill_view tool", () => {
  test("tam metni açar, bilinmeyen skill için mevcut listesini döner", async () => {
    writeSkill(home, "skills/test.md", "---\nname: test-skill\ndescription: Test açıklaması\n---\nGİZLİ_GÖVDE_123");
    const skills = scanSkills([join(home, "skills")]);
    const tool = createSkillViewTool(skills);

    const ok = await tool.execute({ name: "test-skill" }, {} as any);
    expect(ok.isError).toBeFalsy();
    expect(ok.output).toContain("GİZLİ_GÖVDE_123");
    expect(ok.output).toContain("test-skill");

    const missing = await tool.execute({ name: "yok" }, {} as any);
    expect(missing.isError).toBe(true);
    expect(missing.output).toContain("test-skill");
  });
});

describe("buildSystemPrompt", () => {
  test("hafıza, kullanıcı profili, skill indeksi ve sınırları içerir; skill gövdesi içermez", () => {
    writeSkill(home, "skills/test.md", "---\nname: test-skill\ndescription: Test açıklaması\n---\nGİZLİ_GÖVDE_123");
    const skills = scanSkills([join(home, "skills")]);
    const config = testConfig(home, work);
    const prompt = buildSystemPrompt({
      config,
      memory: "MEMORY_İÇERİK",
      user: "USER_İÇERİK",
      skills: skillIndex(skills),
      date: new Date("2026-12-18T10:00:00Z"),
    });

    expect(prompt).toContain("Ulaq");
    expect(prompt).toContain(work);
    expect(prompt).toContain("2026-12-18");
    expect(prompt).toContain("MEMORY_İÇERİK");
    expect(prompt).toContain("USER_İÇERİK");
    expect(prompt).toContain(`${MEMORY_LIMIT}`);
    expect(prompt).toContain(`${USER_LIMIT}`);
    expect(prompt).toContain("test-skill: Test açıklaması");
    expect(prompt).not.toContain("GİZLİ_GÖVDE_123");
    expect(prompt).toContain("skill_view");
    expect(prompt).toContain("25");
  });

  test("boş hafıza ve skill yoksa uygun bölümler yazılır", () => {
    const config = testConfig(home, work);
    const prompt = buildSystemPrompt({ config, memory: "", user: "", skills: [] });
    expect(prompt).toContain("MEMORY.md (empty)");
    expect(prompt).toContain("USER.md (empty)");
    expect(prompt).toContain("no skills installed");
    expect(prompt).toContain("terminal");
    expect(prompt).toContain("web_search");
  });
});

describe("kapalı skill (skills.disabled)", () => {
  afterEach(() => resetSkillState());

  test("isSkillEntryDisabled adla ve index klasör adıyla eşleşir", () => {
    setDisabledSkills(["kapali", "indexli"]);
    expect(isSkillEntryDisabled({ name: "kapali", path: "/x/skills/kapali.md" })).toBe(true);
    expect(
      isSkillEntryDisabled({ name: "baska-ad", path: "/x/skills/indexli/SKILL.md" }),
    ).toBe(true);
    expect(isSkillEntryDisabled({ name: "acik", path: "/x/skills/acik.md" })).toBe(false);
    expect(isSkillEntryDisabled({ name: "SKILL", path: "/x/skills/SKILL.md" })).toBe(false);
  });

  test("scanSkills kapalıyı dışlar; includeDisabled yönetim listesi için geri getirir", () => {
    writeSkill(home, "skills/acik.md", "---\nname: acik\ndescription: Açık\n---\nBODY_ACIK");
    writeSkill(home, "skills/kapali.md", "---\nname: kapali\ndescription: Kapalı\n---\nBODY_KAPALI");
    writeSkill(home, "skills/indexli/SKILL.md", "---\nname: baska-ad\n---\nBODY_INDEXLI");
    setDisabledSkills(["kapali", "indexli"]);

    const names = scanSkills([join(home, "skills")]).map((s) => s.name);
    expect(names).toEqual(["acik"]);
    expect(scanSkills([join(home, "skills")], { includeDisabled: true }).map((s) => s.name)).toEqual([
      "acik",
      "kapali",
      "baska-ad",
    ]);

    // Kapatma kaldırılınca aynı tarama geri getirir.
    setDisabledSkills([]);
    expect(scanSkills([join(home, "skills")]).map((s) => s.name)).toEqual([
      "acik",
      "kapali",
      "baska-ad",
    ]);
  });

  test("kapalı skill sistem promptu index'ine girmez, skill_view açamaz", async () => {
    writeSkill(home, "skills/acik.md", "---\nname: acik\ndescription: Açık\n---\nBODY_ACIK");
    writeSkill(home, "skills/kapali.md", "---\nname: kapali\ndescription: Kapalı\n---\nBODY_KAPALI");
    setDisabledSkills(["kapali"]);

    const skills = scanSkills([join(home, "skills")]);
    const prompt = buildSystemPrompt({
      config: testConfig(home, work),
      memory: "",
      user: "",
      skills: skillIndex(skills),
    });
    expect(prompt).toContain("acik: Açık");
    expect(prompt).not.toContain("kapali");

    const tool = createSkillViewTool(skills);
    const blocked = await tool.execute({ name: "kapali" }, {} as any);
    expect(blocked.isError).toBe(true);
    expect(blocked.output).not.toContain("BODY_KAPALI");
    const ok = await tool.execute({ name: "acik" }, {} as any);
    expect(ok.output).toContain("BODY_ACIK");
  });
});
