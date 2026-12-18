import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createSkillViewTool,
  parseFrontmatter,
  scanSkills,
  skillIndex,
} from "../skills";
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
