import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UlaqConfig } from "../config";
import {
  EVOLUTION_QUESTION,
  EvolutionStore,
  approveProposal,
  buildEvolutionPrompt,
  evolutionEnabled,
  formatLessonDiff,
  formatProposalList,
  parseEvolutionResponse,
  proposeLessonFromTask,
  rejectProposal,
} from "../evolution";
import { runSubagent } from "../subagent";
import type { RoleDef } from "../roles";
import { startServer } from "../server";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider } from "./mock-provider";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0); // 2026-12-27
const DATE = "2026-12-27";

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;

function writeSkill(root: string, name: string, body: string): string {
  const dir = join(root, "skills");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.md`);
  writeFileSync(path, `---\nname: ${name}\ndescription: Test skill\n---\n\n${body}\n`);
  return path;
}

const role: RoleDef = {
  name: "arastirmaci",
  description: "Araştırmacı",
  tools: ["read_file", "list_files"],
  systemPrompt: "Sen araştırmacısın.",
  path: "",
};

beforeEach(() => {
  const a = tempDir("ulaq-evo-home-");
  const b = tempDir("ulaq-evo-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work, { evolution: { enabled: true } });
});

afterEach(() => cleanup());

describe("EvolutionStore: evolution_proposals tablosu", () => {
  test("ulaq.db içinde tablo oluşturur, migration tekrar çalıştırılabilir, veri korunur", () => {
    const dbPath = join(home, "ulaq.db");
    const store = new EvolutionStore(dbPath);
    const created = store.createProposal(
      {
        botId: "arastirmaci",
        skillPath: join(home, "skills", "veri-cekme.md"),
        diff: formatLessonDiff("Form göndermeden önce alanları doğrula.", T0),
        reason: "Aynı hata iki kez oldu.",
      },
      T0,
    );
    expect(created).toMatchObject({
      botId: "arastirmaci",
      skillPath: join(home, "skills", "veri-cekme.md"),
      status: "pending",
      reason: "Aynı hata iki kez oldu.",
      createdAt: T0,
    });
    expect(created.id.length).toBeGreaterThan(3);
    expect(created.diff).toBe(`+ - ${DATE}: Form göndermeden önce alanları doğrula.`);
    store.close();

    // Aynı dosya üzerinde ikinci açılış: CREATE TABLE IF NOT EXISTS güvenli, veri yerinde.
    const reopened = new EvolutionStore(dbPath);
    const list = reopened.listProposals();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(created.id);

    const tables = (reopened as any).db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='evolution_proposals'")
      .all() as any[];
    expect(tables).toHaveLength(1);
    reopened.close();
  });

  test("durum filtreleme ve setStatus çalışır", () => {
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const a = store.createProposal(
      { botId: "kodcu", skillPath: join(home, "a.md"), diff: formatLessonDiff("A dersi.", T0), reason: "r" },
      T0,
    );
    const b = store.createProposal(
      { botId: "kodcu", skillPath: join(home, "b.md"), diff: formatLessonDiff("B dersi.", T0 + 1000), reason: "r" },
      T0 + 1000,
    );
    expect(store.setStatus(b.id, "rejected")).toBe(true);
    expect(store.setStatus("yok", "approved")).toBe(false);
    expect(store.listProposals("pending").map((p) => p.id)).toEqual([a.id]);
    expect(store.listProposals("rejected").map((p) => p.id)).toEqual([b.id]);
    expect(store.listProposals().map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
    store.close();
  });
});

describe("parseEvolutionResponse & prompt", () => {
  test("soru metni promptta geçer ve mevcut skill'ler listelenir", () => {
    const prompt = buildEvolutionPrompt({
      botId: "arastirmaci",
      botName: "Araştırmacı",
      task: "Repo incele",
      summary: "Özet metni",
      skills: [{ name: "veri-cekme", description: "Veri çekme", path: "/x/veri-cekme.md" }],
    });
    expect(EVOLUTION_QUESTION).toBe("Bu görevden skill'e eklenecek tek ders var mı? Yoksa NONE de.");
    expect(prompt.system).toContain(EVOLUTION_QUESTION);
    expect(prompt.user).toContain("Repo incele");
    expect(prompt.user).toContain("veri-cekme");
  });

  test("NONE cevabı proposal üretmez; yapılandırılmış cevap ders/skill/neden döker", () => {
    expect(parseEvolutionResponse("NONE")).toBeNull();
    expect(parseEvolutionResponse("  none \n")).toBeNull();
    expect(parseEvolutionResponse("   ")).toBeNull();

    const parsed = parseEvolutionResponse(
      "SKILL: veri-cekme\nDERS: Form göndermeden önce alanları doğrula.\nNEDEN: Aynı hata iki kez oldu.",
    );
    expect(parsed).toEqual({
      skillName: "veri-cekme",
      lesson: "Form göndermeden önce alanları doğrula.",
      reason: "Aynı hata iki kez oldu.",
    });

    // Etiketsiz cevapta ilk satır ders olarak alınır.
    const plain = parseEvolutionResponse("Testleri çalıştırmadan önce typecheck al.");
    expect(plain?.lesson).toBe("Testleri çalıştırmadan önce typecheck al.");
  });
});

describe("runSubagent sonrası ders önerisi (self-evolution Faz 1)", () => {
  test("görev bitince tek çağrıyla ders sorulur, proposal oluşur, skill dosyasına dokunulmaz", async () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç ve içeriği oku.");
    const before = readFileSync(skillPath, "utf8");

    const scripted = scriptedProvider([
      { text: "Görev tamamlandı: form alanları doğrulandı." },
      {
        text: "SKILL: veri-cekme\nDERS: Form göndermeden önce alanları doğrula.\nNEDEN: Aynı hata iki kez oldu.",
      },
    ]);
    const result = await runSubagent({
      role,
      task: "Formu doldur",
      config,
      cwd: work,
      provider: scripted.provider,
    });

    expect(result.ok).toBe(true);
    expect(result.text).toContain("Görev tamamlandı");
    // 1 alt agent turu + 1 evrim çağrısı
    expect(scripted.requests).toHaveLength(2);
    const evoReq = scripted.requests[1];
    expect(String(evoReq.messages[0].content)).toContain(EVOLUTION_QUESTION);
    expect(String(evoReq.messages[1].content)).toContain("Formu doldur");

    const store = new EvolutionStore(join(home, "ulaq.db"));
    const pending = store.listProposals("pending");
    expect(pending).toHaveLength(1);
    const p = pending[0];
    expect(p.botId).toBe("arastirmaci");
    expect(p.skillPath).toBe(skillPath);
    expect(p.diff).toContain("Form göndermeden önce alanları doğrula.");
    expect(p.diff.startsWith("+ - ")).toBe(true);
    expect(p.reason).toContain("Aynı hata iki kez oldu");
    store.close();

    // Skill dosyası DEĞİŞMEDİ (onay olmadan dokunulmaz).
    expect(readFileSync(skillPath, "utf8")).toBe(before);
  });

  test("model NONE derse proposal oluşmaz", async () => {
    writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const scripted = scriptedProvider([{ text: "Görev tamam." }, { text: "NONE" }]);
    const result = await runSubagent({
      role,
      task: "Kısa görev",
      config,
      cwd: work,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(scripted.requests).toHaveLength(2);
    const store = new EvolutionStore(join(home, "ulaq.db"));
    expect(store.listProposals()).toHaveLength(0);
    store.close();
  });

  test("evolution.enabled=false ise model çağrısı yapılmaz, proposal oluşmaz", async () => {
    const disabled = testConfig(home, work, { evolution: { enabled: false } });
    expect(evolutionEnabled(disabled)).toBe(false);
    const scripted = scriptedProvider([{ text: "Görev tamam." }]);
    const result = await runSubagent({
      role,
      task: "Kısa görev",
      config: disabled,
      cwd: work,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(scripted.requests).toHaveLength(1);
    expect(existsSync(join(home, "ulaq.db"))).toBe(false);
  });

  test("model çağrısı başarısız olsa bile görev sonucu etkilenmez, throw edilmez", async () => {
    writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const scripted = scriptedProvider([{ text: "Görev tamam." }, { error: "model down" }]);
    const result = await runSubagent({
      role,
      task: "Kısa görev",
      config,
      cwd: work,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Görev tamam.");
    expect(scripted.requests).toHaveLength(2);
    const store = new EvolutionStore(join(home, "ulaq.db"));
    expect(store.listProposals()).toHaveLength(0);
    store.close();
  });

  test("aynı ders için ikinci proposal oluşmaz (tekrar engeli)", async () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const lesson = "Form göndermeden önce alanları doğrula.";
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const first = await proposeLessonFromTask({
      config,
      store,
      botId: "arastirmaci",
      task: "Görev",
      summary: "Özet",
      provider: scriptedProvider([{ text: `SKILL: veri-cekme\nDERS: ${lesson}\nNEDEN: r` }]).provider,
      now: T0,
    });
    expect(first).not.toBeNull();
    expect(first!.skillPath).toBe(skillPath);

    const second = await proposeLessonFromTask({
      config,
      store,
      botId: "arastirmaci",
      task: "Görev",
      summary: "Özet",
      provider: scriptedProvider([{ text: `SKILL: veri-cekme\nDERS: ${lesson}\nNEDEN: r` }]).provider,
      now: T0 + 1000,
    });
    expect(second).toBeNull();
    expect(store.listProposals()).toHaveLength(1);
    store.close();
  });
});

describe("onay kuyruğu: onayla / reddet", () => {
  test("onayda diff, skill dosyasının sonuna '## Dersler' başlığı altına tarihli madde olarak eklenir", () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç ve içeriği oku.");
    const original = readFileSync(skillPath, "utf8");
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

    const res = approveProposal(store, p.id, { now: T0 });
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(true);
    expect(res.status).toBe("approved");
    expect(store.getProposal(p.id)?.status).toBe("approved");

    const content = readFileSync(skillPath, "utf8");
    expect(content.startsWith(original.trimEnd())).toBe(true);
    expect(content).toContain("## Dersler");
    const headingIdx = content.indexOf("## Dersler");
    expect(headingIdx).toBeGreaterThan(original.indexOf("Sayfayı aç"));
    expect(content.slice(headingIdx)).toContain(`- ${DATE}: Form göndermeden önce alanları doğrula.`);

    // İkinci farklı ders aynı başlık altına eklenir; başlık tekrar edilmez.
    const p2 = store.createProposal(
      {
        botId: "arastirmaci",
        skillPath,
        diff: formatLessonDiff("Yanıtı kaydetmeden önce şemayı doğrula.", T0 + 86_400_000),
        reason: "r",
      },
      T0 + 86_400_000,
    );
    const res2 = approveProposal(store, p2.id);
    expect(res2.ok).toBe(true);
    expect(res2.applied).toBe(true);
    const content2 = readFileSync(skillPath, "utf8");
    expect(content2.match(/## Dersler/g)).toHaveLength(1);
    expect(content2).toContain(`- ${DATE}: Form göndermeden önce alanları doğrula.`);
    expect(content2).toContain("- 2026-12-28: Yanıtı kaydetmeden önce şemayı doğrula.");
    store.close();
  });

  test("aynı ders tekrar eklenmez; ikinci onay dosyayı değiştirmez", () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const lesson = "Form göndermeden önce alanları doğrula.";
    const first = store.createProposal(
      { botId: "arastirmaci", skillPath, diff: formatLessonDiff(lesson, T0), reason: "r" },
      T0,
    );
    expect(approveProposal(store, first.id).applied).toBe(true);
    const afterFirst = readFileSync(skillPath, "utf8");

    const dup = store.createProposal(
      { botId: "arastirmaci", skillPath, diff: formatLessonDiff(lesson, T0 + 1000), reason: "r" },
      T0 + 1000,
    );
    const res = approveProposal(store, dup.id);
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(false);
    expect(res.message).toContain("zaten");
    expect(res.status).toBe("rejected");
    expect(store.getProposal(dup.id)?.status).toBe("rejected");
    expect(readFileSync(skillPath, "utf8")).toBe(afterFirst);
    expect(readFileSync(skillPath, "utf8").match(/Form göndermeden önce alanları doğrula/g)).toHaveLength(1);

    // Zaten onaylanmış öneri tekrar onaylanamaz.
    const again = approveProposal(store, first.id);
    expect(again.ok).toBe(false);
    expect(again.message).toContain("approved");
    store.close();
  });

  test("reddetme: durum rejected olur, skill dosyasına dokunulmaz; onaylanamaz", () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const before = readFileSync(skillPath, "utf8");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const p = store.createProposal(
      { botId: "arastirmaci", skillPath, diff: formatLessonDiff("Bir ders.", T0), reason: "r" },
      T0,
    );

    const res = rejectProposal(store, p.id);
    expect(res.ok).toBe(true);
    expect(res.status).toBe("rejected");
    expect(res.applied).toBe(false);
    expect(store.getProposal(p.id)?.status).toBe("rejected");
    expect(readFileSync(skillPath, "utf8")).toBe(before);

    const approveRejected = approveProposal(store, p.id);
    expect(approveRejected.ok).toBe(false);
    expect(readFileSync(skillPath, "utf8")).toBe(before);

    expect(rejectProposal(store, "olmayan").ok).toBe(false);
    expect(rejectProposal(store, p.id).ok).toBe(false);
    store.close();
  });

  test("formatProposalList önerileri kimlik, durum, bot ve ders metniyle listeler", () => {
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const p = store.createProposal(
      { botId: "arastirmaci", skillPath: "/x/veri-cekme.md", diff: formatLessonDiff("Bir ders.", T0), reason: "neden" },
      T0,
    );
    const text = formatProposalList(store.listProposals());
    expect(text).toContain(p.id);
    expect(text).toContain("pending");
    expect(text).toContain("arastirmaci");
    expect(text).toContain("Bir ders.");
    expect(formatProposalList([])).toContain("önerisi yok");
    store.close();
  });
});

describe("görev kimliğiyle tekrar engeli (dedupe) ve migration", () => {
  test("eski şemalı tabloya source_job_id kolonu eklenir; mevcut kayıtlar korunur", () => {
    const dbPath = join(home, "ulaq.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`CREATE TABLE evolution_proposals (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      skill_path TEXT NOT NULL,
      diff TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )`);
    raw
      .query(
        "INSERT INTO evolution_proposals (id, bot_id, skill_path, diff, reason, status, created_at) VALUES ('evo_old', 'kodcu', '/x.md', '+ - 2026-12-27: eski ders', 'r', 'pending', 1)",
      )
      .run();
    raw.close();

    const store = new EvolutionStore(dbPath);
    expect(store.getProposal("evo_old")?.sourceJobId).toBeNull();
    const created = store.createProposal(
      {
        botId: "kodcu",
        skillPath: "/x.md",
        diff: formatLessonDiff("yeni ders.", T0),
        reason: "r",
        sourceJobId: "act_1",
      },
      T0,
    );
    expect(created.sourceJobId).toBe("act_1");
    expect(store.getProposalByJob("act_1")?.id).toBe(created.id);
    store.close();
  });

  test("aynı görev kimliği için ikinci proposal oluşmaz; store seviyesinde de reddedilir", async () => {
    writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const store = new EvolutionStore(join(home, "ulaq.db"));
    const turn = { text: "SKILL: veri-cekme\nDERS: Form göndermeden önce alanları doğrula.\nNEDEN: r" };

    const first = await proposeLessonFromTask({
      config,
      store,
      botId: "arastirmaci",
      task: "Görev",
      summary: "Özet",
      jobId: "act_abc123",
      provider: scriptedProvider([turn]).provider,
      now: T0,
    });
    expect(first?.sourceJobId).toBe("act_abc123");

    const second = await proposeLessonFromTask({
      config,
      store,
      botId: "arastirmaci",
      task: "Görev",
      summary: "Özet",
      jobId: "act_abc123",
      provider: scriptedProvider([turn]).provider,
      now: T0 + 1000,
    });
    expect(second).toBeNull();
    expect(store.listProposals()).toHaveLength(1);
    expect(store.getProposalByJob("act_abc123")?.id).toBe(first!.id);

    // Store seviyesinde de aynı görev kimliğiyle ikinci kayıt açılamaz.
    expect(() =>
      store.createProposal(
        {
          botId: "arastirmaci",
          skillPath: join(home, "skills", "veri-cekme.md"),
          diff: formatLessonDiff("Bambaşka bir ders.", T0 + 5000),
          reason: "r",
          sourceJobId: "act_abc123",
        },
        T0 + 5000,
      ),
    ).toThrow(/zaten/);
    expect(store.listProposals()).toHaveLength(1);
    store.close();
  });
});

describe("direkt bot çalıştırma (ulaq run <bot> / POST /api/chat)", () => {
  function serverFor(mockUrl: string) {
    const serverConfig = testConfig(home, work, {
      evolution: { enabled: true },
      base_url: mockUrl,
      api_key: "test-key",
      model: "test-model",
      models: [{ id: "test-model", label: "Test Model", base_url: mockUrl, model: "mock-a" }],
    });
    return startServer({
      config: serverConfig,
      port: 0,
      uiDistDir: join(work, "ui-dist"),
      approvalTimeoutMs: 5000,
    });
  }

  async function chat(appUrl: string, message: string, botId: string) {
    const res = await fetch(appUrl + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message, botId }),
    });
    expect(res.status).toBe(200);
    return readSse(res);
  }

  test("direkt bot görevi bitince tek çağrıyla proposal oluşur, skill dosyasına dokunulmaz", async () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç ve içeriği oku.");
    const before = readFileSync(skillPath, "utf8");
    const mock = startMockProvider([
      { text: "Görev tamamlandı: form alanları doğrulandı." },
      {
        text: "SKILL: veri-cekme\nDERS: Form göndermeden önce alanları doğrula.\nNEDEN: Aynı hata iki kez oldu.",
      },
    ]);
    const app = serverFor(mock.url);
    try {
      const events = await chat(app.url, "Formu doldur", "arastirmaci");
      expect(events.some((e) => e.type === "done")).toBe(true);
      // 1 bot turu + 1 evrim çağrısı
      expect(mock.requests).toHaveLength(2);

      const store = new EvolutionStore(join(home, "ulaq.db"));
      const pending = store.listProposals("pending");
      expect(pending).toHaveLength(1);
      const p = pending[0];
      expect(p.botId).toBe("arastirmaci");
      expect(p.skillPath).toBe(skillPath);
      expect(p.diff).toContain("Form göndermeden önce alanları doğrula.");
      expect(p.sourceJobId).toMatch(/^act_/);
      store.close();

      expect(readFileSync(skillPath, "utf8")).toBe(before);
    } finally {
      app.stop();
      mock.stop();
    }
  });

  test("delegate_task alt ajanı proposal açsa bile aynı görev için ikinci proposal açılmaz", async () => {
    const skillPath = writeSkill(home, "veri-cekme", "Sayfayı aç.");
    const mock = startMockProvider([
      { toolCalls: [{ name: "delegate_task", arguments: { role: "arastirmaci", task: "alt görev" } }] },
      { text: "Alt görev tamamlandı." },
      { text: "SKILL: veri-cekme\nDERS: Form göndermeden önce alanları doğrula.\nNEDEN: r" },
      { text: "Ana görev tamamlandı." },
    ]);
    const app = serverFor(mock.url);
    try {
      const events = await chat(app.url, "Formu doldur", "ulaq");
      const text = events
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text)
        .join("");
      expect(text).toContain("Ana görev tamamlandı.");

      // Alt ajan turu + ana ajan turu + tek evrim çağrısı; direkt tamamlanmada dedupe model çağırmaz.
      expect(mock.requests).toHaveLength(4);
      const store = new EvolutionStore(join(home, "ulaq.db"));
      const all = store.listProposals();
      expect(all).toHaveLength(1);
      expect(all[0].botId).toBe("arastirmaci");
      expect(all[0].skillPath).toBe(skillPath);
      expect(all[0].sourceJobId).toMatch(/^act_/);
      store.close();
    } finally {
      app.stop();
      mock.stop();
    }
  });
});
