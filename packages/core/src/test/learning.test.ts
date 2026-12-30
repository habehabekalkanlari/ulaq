import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  applyReviewActions,
  buildReviewPrompt,
  parseReviewResponse,
  runLearningReview,
  slugifySkillName,
  type ReviewAction,
} from "../learning";
import { EvolutionStore, approveProposal } from "../evolution";
import { MEMORY_LIMIT, MemoryStore, USER_LIMIT } from "../memory";
import { scanSkills } from "../skills";
import { tempDir, testConfig } from "./helpers";
import type { UlaqConfig } from "../config";
import type { CompletionRequest } from "../provider";
import type { ProviderEvent } from "../types";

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

function writeSkillFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function textProvider(text: string, requests: CompletionRequest[] = []) {
  return async function* (req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    requests.push(req);
    for (const ch of text) {
      yield { type: "text_delta", text: ch };
    }
    yield { type: "finish", finishReason: "stop" };
  };
}

describe("buildReviewPrompt", () => {
  test("transkript, hafıza, kullanıcı profili ve skill indeksi içerir; skill gövdesini içermez", () => {
    const { system, user } = buildReviewPrompt({
      transcript: "User: merhaba\nAssistant: selam, nasıl yardımcı olabilirim?",
      memory: "MEMORY_NOTU",
      user: "USER_NOTU",
      skills: [{ name: "rehber", description: "kısa açıklama", path: "/x.md" }],
      cwd: "/tmp/proje",
    });
    expect(system).toContain("learning reviewer");
    expect(system).toContain("JSON");
    expect(system).toContain("actions");
    expect(system).toContain(String(MEMORY_LIMIT));
    expect(system).toContain(String(USER_LIMIT));
    expect(system).toContain("skill_create");
    expect(system).toContain("skill_update");
    expect(system).toContain("secrets");

    expect(user).toContain("User: merhaba");
    expect(user).toContain("Assistant: selam");
    expect(user).toContain("MEMORY_NOTU");
    expect(user).toContain("USER_NOTU");
    expect(user).toContain("- rehber: kısa açıklama");
    expect(user).toContain("/tmp/proje");
  });

  test("boş hafıza ve skill listesini uygun şekilde gösterir", () => {
    const { user } = buildReviewPrompt({ transcript: "", memory: "", user: "", skills: [] });
    expect(user).toContain("(no skills yet)");
    expect(user).toContain("(empty)");
  });
});

describe("parseReviewResponse", () => {
  test("düz JSON, kod çiti ve ek metin içindeki JSON'u ayrıştırır", () => {
    const actions = parseReviewResponse(
      JSON.stringify({
        actions: [
          { type: "memory_add", content: "Kullanıcı Rust seviyor" },
          { type: "user_add", content: "Adı Emrah" },
        ],
      }),
    );
    expect(actions).toEqual([
      { type: "memory_add", content: "Kullanıcı Rust seviyor" },
      { type: "user_add", content: "Adı Emrah" },
    ]);

    const fenced = parseReviewResponse(
      'İşte sonuç:\n```json\n{"actions":[{"type":"memory_remove","old_text":"eski not"}]}\n```\n',
    );
    expect(fenced).toEqual([{ type: "memory_remove", old_text: "eski not" }]);

    const prose = parseReviewResponse(
      'Sonuç: {"actions":[{"type":"user_rewrite","content":"kısa profil"}]} tamam.',
    );
    expect(prose).toEqual([{ type: "user_rewrite", content: "kısa profil" }]);

    expect(parseReviewResponse('[]')).toEqual([]);
    expect(parseReviewResponse('[{"type":"memory_add","content":"düz dizi"}]')).toEqual([
      { type: "memory_add", content: "düz dizi" },
    ]);
  });

  test("skill_create / skill_update alanlarını normalize eder", () => {
    const actions = parseReviewResponse(
      JSON.stringify({
        actions: [
          {
            type: "skill_create",
            name: "hata-cozme",
            description: "  Hata   çözme yöntemi  ",
            body: "## Adımlar\n1. oku",
          },
          { type: "skill_update", name: "mevcut", body: "yeni gövde" },
          { type: "skill_update", name: "mevcut2", description: "sadece açıklama" },
        ],
      }),
    );
    expect(actions).toEqual([
      { type: "skill_create", name: "hata-cozme", description: "Hata çözme yöntemi", body: "## Adımlar\n1. oku" },
      { type: "skill_update", name: "mevcut", body: "yeni gövde" },
      { type: "skill_update", name: "mevcut2", description: "sadece açıklama" },
    ]);
  });

  test("bozuk, boş veya geçersiz action'ları güvenle eler", () => {
    expect(parseReviewResponse("")).toEqual([]);
    expect(parseReviewResponse("cevap yok")).toEqual([]);
    expect(parseReviewResponse('{"actions":"dizi değil"}')).toEqual([]);
    expect(
      parseReviewResponse(
        JSON.stringify({
          actions: [
            { type: "memory_add" },
            { type: "bilinmeyen", content: "x" },
            { type: "skill_create", name: "", body: "x" },
            { type: "skill_update", name: "x" },
            null,
            { type: "user_replace", old_text: "a" },
            { type: "user_add", content: "  geçerli  " },
          ],
        }),
      ),
    ).toEqual([{ type: "user_add", content: "geçerli" }]);
  });
});

describe("slugifySkillName", () => {
  test("Türkçe karakterleri ve boşlukları güvenli slug'a çevirir", () => {
    expect(slugifySkillName("Hata Çözme")).toBe("hata-cozme");
    expect(slugifySkillName("İçerik   Analizi!")).toBe("icerik-analizi");
    expect(slugifySkillName("../kaçış/denemesi")).toBe("kacis-denemesi");
    expect(slugifySkillName("___")).toBe("");
    expect(slugifySkillName("a".repeat(80)).length).toBe(48);
  });
});

describe("applyReviewActions", () => {
  test("hafıza ekleme, değiştirme, silme ve yeniden yazma işlemlerini uygular", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);
    const actions: ReviewAction[] = [
      { type: "memory_add", content: "Gerçek 1" },
      { type: "user_add", content: "Kullanıcı Türkçe konuşuyor" },
      { type: "memory_add", content: "Gerçek 2" },
      { type: "memory_replace", old_text: "Gerçek 1", content: "Gerçek 1 (düzeltildi)" },
      { type: "user_rewrite", content: "Kullanıcı Türkçe konuşuyor, yerel modeller kullanıyor." },
    ];
    const res = applyReviewActions(actions, { config, memory });
    expect(res.errors).toEqual([]);
    expect(res.applied).toContain("memory_add:memory");
    expect(res.applied).toContain("user_add:user");
    expect(res.applied).toContain("memory_replace:memory");
    expect(res.applied).toContain("user_rewrite:user");
    expect(memory.read("memory")).toContain("Gerçek 1 (düzeltildi)");
    expect(memory.read("memory")).toContain("Gerçek 2");
    expect(memory.read("user").trim()).toBe("Kullanıcı Türkçe konuşuyor, yerel modeller kullanıyor.");

    const removed = applyReviewActions([{ type: "memory_remove", old_text: "Gerçek 2" }], { config, memory });
    expect(removed.errors).toEqual([]);
    expect(memory.read("memory")).not.toContain("Gerçek 2");
  });

  test("limit aşan hafıza eklemesi hata olarak raporlanır ama diğer action'lar uygulanır", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);
    const res = applyReviewActions(
      [
        { type: "memory_add", content: "x".repeat(MEMORY_LIMIT + 10) },
        { type: "user_add", content: "kısa not" },
        { type: "memory_replace", old_text: "yok", content: "yeni" },
      ],
      { config, memory },
    );
    expect(res.applied).toEqual(["user_add:user"]);
    expect(res.errors).toHaveLength(2);
    expect(res.errors[0]).toContain("sınırını");
    expect(memory.read("memory")).toBe("");
    expect(memory.read("user")).toContain("kısa not");
  });

  test("skill_create dosyayı onaysız yazmaz; evolution onay kuyruğuna proposal düşer ve onayla yazılır", () => {
    const config = testConfig(home, work);
    const memory = new MemoryStore(home);
    const res = applyReviewActions(
      [
        {
          type: "skill_create",
          name: "hata-cozme",
          description: "Hata çözme rehberi",
          body: "# Adımlar\n1. Önce oku",
        },
      ],
      { config, memory },
    );
    expect(res.errors).toEqual([]);
    expect(res.applied).toEqual(["skill_create:hata-cozme"]);
    const file = join(home, "skills", "hata-cozme.md");
    expect(existsSync(file)).toBe(false);

    const store = new EvolutionStore(join(home, "ulaq.db"));
    const pending = store.listProposals("pending");
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe("skill_file");
    expect(pending[0].skillPath).toBe(file);
    const approved = approveProposal(store, pending[0].id);
    expect(approved.ok).toBe(true);
    expect(approved.applied).toBe(true);
    store.close();

    expect(existsSync(file)).toBe(true);
    const content = readFileSync(file, "utf8");
    expect(content).toContain("name: hata-cozme");
    expect(content).toContain("description: Hata çözme rehberi");
    expect(content).toContain("# Adımlar");
    const scanned = scanSkills([join(home, "skills")]);
    expect(scanned.find((s) => s.name === "hata-cozme")?.description).toBe("Hata çözme rehberi");

    // aynı isimle create → mevcut dosyayı güncelleyen yeni proposal (kopya oluşturmaz)
    const again = applyReviewActions(
      [{ type: "skill_create", name: "hata-cozme", description: "Yeni açıklama", body: "Yeni gövde" }],
      { config, memory, skills: scanned },
    );
    expect(again.errors).toEqual([]);
    expect(readFileSync(file, "utf8")).not.toContain("Yeni gövde");
    const store2 = new EvolutionStore(join(home, "ulaq.db"));
    const newest = store2.listProposals("pending")[0];
    expect(newest.skillPath).toBe(file);
    expect(approveProposal(store2, newest.id).applied).toBe(true);
    store2.close();
    expect(scanSkills([join(home, "skills")]).filter((s) => s.name === "hata-cozme")).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toContain("Yeni gövde");
  });

  test("skill_update mevcut skill'i onay kuyruğuna alır (eksik alan korunur), olmayanı oluşturur", () => {
    const config = testConfig(home, work, {
      skillsDirs: [join(home, "skills"), join(work, "skills")],
    });
    const memory = new MemoryStore(home);
    const projectFile = writeSkillFile(
      join(work, "skills"),
      "mevcut.md",
      "---\nname: mevcut\ndescription: Eski açıklama\n---\n\nEski gövde\n",
    );
    const before = readFileSync(projectFile, "utf8");
    const skills = scanSkills(config.skillsDirs);
    expect(skills.some((s) => s.name === "mevcut")).toBe(true);

    const res = applyReviewActions(
      [
        { type: "skill_update", name: "mevcut", body: "Yeni gövde metni" },
        { type: "skill_update", name: "yeni-skill", description: "Sıfırdan", body: "Gövde" },
      ],
      { config, memory, skills },
    );
    expect(res.errors).toEqual([]);
    expect(res.applied).toEqual(["skill_update:mevcut", "skill_update:yeni-skill"]);
    // Onaydan önce disk değişmez.
    expect(readFileSync(projectFile, "utf8")).toBe(before);
    const created = join(home, "skills", "yeni-skill.md");
    expect(existsSync(created)).toBe(false);

    const store = new EvolutionStore(join(home, "ulaq.db"));
    const pending = store.listProposals("pending");
    expect(pending).toHaveLength(2);
    for (const p of pending) {
      expect(p.kind).toBe("skill_file");
      expect(approveProposal(store, p.id).applied).toBe(true);
    }
    store.close();

    const updated = readFileSync(projectFile, "utf8");
    expect(updated).toContain("name: mevcut");
    expect(updated).toContain("description: Eski açıklama");
    expect(updated).toContain("Yeni gövde metni");
    expect(updated).not.toContain("Eski gövde");

    expect(existsSync(created)).toBe(true);
    expect(readFileSync(created, "utf8")).toContain("name: yeni-skill");

    // yalnızca açıklama güncellemesi gövdeyi korur
    const descOnly = applyReviewActions(
      [{ type: "skill_update", name: "mevcut", description: "Yeni açıklama" }],
      { config, memory, skills: scanSkills(config.skillsDirs) },
    );
    expect(descOnly.errors).toEqual([]);
    expect(readFileSync(projectFile, "utf8")).toContain("Yeni gövde metni");
    const store2 = new EvolutionStore(join(home, "ulaq.db"));
    const p = store2.listProposals("pending")[0];
    expect(p).toBeTruthy();
    expect(approveProposal(store2, p.id).applied).toBe(true);
    store2.close();
    const after = readFileSync(projectFile, "utf8");
    expect(after).toContain("description: Yeni açıklama");
    expect(after).toContain("Yeni gövde metni");
  });

  test("sandbox checkWritePath: proje/~/.ulaq dışındaki skill yazımı strict'te engellenir, kuyruğa alınmaz", () => {
    const outside = tempDir("ulaq-outside-skills-");
    try {
      const externalFile = writeSkillFile(
        outside.dir,
        "disari.md",
        "---\nname: disari\ndescription: Dışarı\n---\n\nGövde\n",
      );
      const before = readFileSync(externalFile, "utf8");
      const config = testConfig(home, work, {
        skillsDirs: [join(home, "skills"), outside.dir],
        sandbox: { enabled: true, mode: "strict" },
      });
      const memory = new MemoryStore(home);
      const skills = scanSkills(config.skillsDirs);
      const res = applyReviewActions(
        [{ type: "skill_update", name: "disari", body: "Değişmemeli" }],
        { config, memory, skills },
      );
      expect(res.applied).toEqual([]);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]).toContain("Sandbox");
      expect(readFileSync(externalFile, "utf8")).toBe(before);
      const store = new EvolutionStore(join(home, "ulaq.db"));
      expect(store.listProposals()).toHaveLength(0);
      store.close();
    } finally {
      outside.cleanup();
    }
  });

  test("geçersiz skill adı ve boş skill gövdesi hata verir", () => {
    const config = testConfig(home, work);
    const res = applyReviewActions(
      [
        { type: "skill_create", name: "!!!", description: "x", body: "y" },
        { type: "skill_create", name: "bos", description: "x", body: "   " },
      ],
      { config, memory: new MemoryStore(home) },
    );
    expect(res.applied).toEqual([]);
    expect(res.errors).toHaveLength(2);
  });
});

describe("runLearningReview", () => {
  test("kısa toolsuz çağrı yapar, action'ları uygular ve outcome döner", async () => {
    const config = testConfig(home, work, { learning: true });
    const homeSkills = join(home, "skills");
    writeSkillFile(homeSkills, "mevcut.md", "---\nname: mevcut\ndescription: Mevcut skill\n---\n\nGövde\n");

    const requests: CompletionRequest[] = [];
    const response = JSON.stringify({
      actions: [
        { type: "memory_add", content: "Kullanıcı bun+sqlite kullanıyor" },
        { type: "user_add", content: "Kullanıcı Türkçe konuşuyor" },
        { type: "skill_create", name: "bakim", description: "Bakım rehberi", body: "Adım 1" },
        { type: "skill_update", name: "mevcut", body: "Güncel gövde" },
      ],
    });
    const outcome = await runLearningReview({
      config,
      sessionId: "s1",
      cwd: work,
      userText: "bunu hatırla",
      transcript: "User: bunu hatırla\nAssistant: tamam, kaydettim",
      provider: textProvider(response, requests),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.actions).toHaveLength(4);
    expect(outcome.applied).toContain("memory_add:memory");
    expect(outcome.applied).toContain("skill_create:bakim");
    expect(outcome.errors).toEqual([]);

    // provider çağrısı: 2 mesaj, tools boş
    expect(requests).toHaveLength(1);
    expect(requests[0].tools).toEqual([]);
    expect(requests[0].messages).toHaveLength(2);
    expect(requests[0].messages[0].role).toBe("system");
    expect(String(requests[0].messages[0].content)).toContain("learning reviewer");
    expect(String(requests[0].messages[1].content)).toContain("User: bunu hatırla");
    expect(String(requests[0].messages[1].content)).toContain("- mevcut: Mevcut skill");
    expect(requests[0].messages[1].content).not.toContain("Gövde");

    expect(new MemoryStore(home).read("memory")).toContain("bun+sqlite");
    expect(new MemoryStore(home).read("user")).toContain("Türkçe");
    // skill_create/skill_update onaysız diske yazılmaz; onay kuyruğuna düşer.
    expect(existsSync(join(homeSkills, "bakim.md"))).toBe(false);
    expect(readFileSync(join(homeSkills, "mevcut.md"), "utf8")).toContain("Gövde");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const pending = store.listProposals("pending");
    expect(pending).toHaveLength(2);
    expect(pending.every((p) => p.kind === "skill_file")).toBe(true);
    for (const p of pending) expect(approveProposal(store, p.id).applied).toBe(true);
    store.close();
    expect(existsSync(join(homeSkills, "bakim.md"))).toBe(true);
    expect(readFileSync(join(homeSkills, "mevcut.md"), "utf8")).toContain("Güncel gövde");
  });

  test("provider hatasında fırlatmaz, ok=false döner ve log yazar", async () => {
    const config = testConfig(home, work);
    const failing = async function* (): AsyncGenerator<ProviderEvent> {
      throw new Error("model uyudu");
      yield { type: "finish", finishReason: "stop" };
    };
    const outcome = await runLearningReview({
      config,
      transcript: "User: selam",
      provider: failing,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("model uyudu");
    const logFile = join(home, "logs", "ulaq.log");
    expect(existsSync(logFile)).toBe(true);
    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("[learning]");
    expect(log).toContain("model uyudu");
  });

  test("bozuk JSON cevabında ok=true, actions=[] olur; boş cevap hata değildir", async () => {
    const config = testConfig(home, work);
    const outcome = await runLearningReview({
      config,
      transcript: "User: selam",
      provider: textProvider("Bu bir JSON değil, sadece metin."),
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.actions).toEqual([]);
    expect(outcome.applied).toEqual([]);
  });

  test("review sonrası curator eski skill'leri arşivler", async () => {
    const config = testConfig(home, work, { learning: true });
    const homeSkills = join(home, "skills");
    const oldFile = writeSkillFile(
      homeSkills,
      "eski.md",
      "---\nname: eski\ndescription: Eski\n---\n\nGövde\n",
    );
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, oldDate, oldDate);

    const outcome = await runLearningReview({
      config,
      transcript: "User: selam",
      provider: textProvider('{"actions":[]}'),
    });
    expect(outcome.ok).toBe(true);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(join(homeSkills, ".archive", "eski.md"))).toBe(true);
  });
});

describe("learning review fallback zinciri", () => {
  function twoModelLearningConfig(overrides: Partial<UlaqConfig> = {}): UlaqConfig {
    return testConfig(home, work, {
      base_url: "http://ana/v1",
      model: "ana",
      models: [
        { id: "ana", label: "Ana", base_url: "http://ana/v1", model: "ana-wire" },
        { id: "yedek", label: "Yedek", base_url: "http://yedek/v1", model: "yedek-wire" },
      ],
      fallback: ["yedek"],
      ...overrides,
    });
  }

  test("ana model 429 verince review fallback modelle tamamlanır ve action uygulanır", async () => {
    const config = twoModelLearningConfig();
    const calls: string[] = [];
    const response = JSON.stringify({
      actions: [{ type: "user_add", content: "Kullanıcı Türkçe konuşuyor" }],
    });
    const provider = async function* (req: CompletionRequest): AsyncGenerator<ProviderEvent> {
      calls.push(String(req.model));
      if (req.model === "ana-wire") throw new Error("429 rate limit");
      for (const ch of response) yield { type: "text_delta", text: ch };
      yield { type: "finish", finishReason: "stop" };
    };

    const outcome = await runLearningReview({
      config,
      sessionId: "s1",
      cwd: work,
      transcript: "User: selam\nAssistant: merhaba",
      provider,
    });

    expect(outcome.ok).toBe(true);
    expect(calls).toEqual(["ana-wire", "yedek-wire"]);
    expect(outcome.applied).toContain("user_add:user");
    expect(new MemoryStore(home).read("user")).toContain("Kullanıcı Türkçe konuşuyor");
    expect(outcome.errors).toEqual([]);
  });

  test("tüm modeller düşerse review sessizce başarısız olur, hata sonuçta raporlanır", async () => {
    const config = twoModelLearningConfig();
    const calls: string[] = [];
    const provider = async function* (req: CompletionRequest): AsyncGenerator<ProviderEvent> {
      calls.push(String(req.model));
      throw new Error("429 rate limit");
    };

    const outcome = await runLearningReview({
      config,
      sessionId: "s1",
      cwd: work,
      transcript: "User: selam",
      provider,
    });

    expect(outcome.ok).toBe(false);
    expect(calls).toEqual(["ana-wire", "yedek-wire"]);
    expect(outcome.error).toContain("429");
    expect(outcome.applied).toEqual([]);
  });
});
