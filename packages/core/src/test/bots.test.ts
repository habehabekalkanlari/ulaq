import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import {
  BOT_AVATAR_TYPES,
  DEFAULT_BOT_ID,
  botDir,
  botMemoryDir,
  botMemoryStore,
  botProfilePath,
  createBot,
  deleteBot,
  getBot,
  listBots,
  slugifyBotId,
  updateBot,
} from "../bots";
import type { UlaqConfig } from "../config";
import { buildFallbackChain, resolveModel } from "../config";
import { SessionStore } from "../sessions";
import { profileToRole, runSubagent } from "../subagent";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;
let store: SessionStore;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work, {
    model: "model-a",
    models: [
      { id: "model-a", base_url: "http://localhost:1/v1", model: "a" },
      { id: "model-b", base_url: "http://localhost:1/v1", model: "b" },
      { id: "model-c", base_url: "http://localhost:1/v1", model: "c" },
    ],
  });
  store = new SessionStore(":memory:");
});

afterEach(() => {
  store.close();
  cleanup();
});

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

async function collectAgent(
  turns: ScriptTurn[],
  opts: {
    config?: UlaqConfig;
    memory?: ReturnType<typeof botMemoryStore>;
    model?: string;
    fallback?: string[];
    extraSystemPrompt?: string;
  } = {},
) {
  const scripted = scriptedProvider(turns);
  const session = store.createSession({ title: "Yeni sohbet" });
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    config: opts.config ?? config,
    store,
    sessionId: session.id,
    userMessage: { role: "user", content: "görev" },
    model: opts.model,
    fallback: opts.fallback,
    memory: opts.memory,
    extraSystemPrompt: opts.extraSystemPrompt,
    provider: scripted.provider,
  })) {
    events.push(ev);
  }
  return { events, requests: scripted.requests, sessionId: session.id };
}

describe("bot profilleri", () => {
  test("ilk açılışta 6 varsayılan profil oluşur; rol promptları ve tool'ları migrate edilir", () => {
    const bots = listBots(config);
    expect(bots.map((b) => b.id)).toEqual([
      "ulaq",
      "kodcu",
      "elestirmen",
      "arastirmaci",
      "testci",
      "hata-avcisi",
    ]);
    expect(bots.map((b) => b.avatar)).toEqual([
      "droid",
      "mech",
      "alien",
      "cat",
      "hexagon",
      "ghost",
    ]);
    expect(bots.map((b) => b.shading)).toEqual([
      "plastic",
      "plastic",
      "fabric",
      "fabric",
      "crisp",
      "fabric",
    ]);
    for (const bot of bots) {
      expect(existsSync(botProfilePath(home, bot.id))).toBe(true);
      expect(existsSync(botDir(home, bot.id))).toBe(true);
      expect(bot.enabled).toBe(true);
      expect(bot.model).toBeNull();
      expect(bot.fallback).toEqual([]);
      expect(bot.approvalMode).toBeNull();
    }

    const kodcu = bots.find((b) => b.id === "kodcu")!;
    expect(kodcu.systemPrompt).toContain('Ulaq\'ın "kodcu" alt agentısın');
    expect(kodcu.tools).toEqual(
      expect.arrayContaining(["read_file", "write_file", "list_files", "terminal", "skill_view", "memory"]),
    );

    const elestirmen = bots.find((b) => b.id === "elestirmen")!;
    expect(elestirmen.systemPrompt).toContain("Yalnızca okursun");
    expect(elestirmen.tools).not.toContain("write_file");
    expect(elestirmen.tools).not.toContain("terminal");
    expect(elestirmen.tools).toContain("memory");

    const ulaq = bots.find((b) => b.id === DEFAULT_BOT_ID)!;
    expect(ulaq.name).toBe("Ulaq");
    expect(ulaq.systemPrompt).toContain("main assistant");

    // Rol dosyaları geriye dönük uyumluluk için yerinde kalır.
    expect(existsSync(join(work, "skills", "roles"))).toBe(false);
    expect(BOT_AVATAR_TYPES).toContain("droid");
    expect(BOT_AVATAR_TYPES).toContain("puddle");
    expect(BOT_AVATAR_TYPES).toHaveLength(18);
  });

  test("profil CRUD, doğrulama, aktif/pasif ve varsayılan ulaq silme koruması", () => {
    expect(slugifyBotId("Fikir Avcısı!")).toBe("fikir-avcisi");
    const created = createBot(config, {
      name: "Fikir Botu",
      avatar: "cat",
      shading: "plastic",
      color: "#112233",
      systemPrompt: "Sen fikir botusun.",
      model: "model-b",
      fallback: ["model-c"],
      approvalMode: "auto",
      enabled: true,
    });
    expect(created.id).toBe("fikir-botu");
    expect(created).toMatchObject({
      name: "Fikir Botu",
      avatar: "cat",
      shading: "plastic",
      color: "#112233",
      systemPrompt: "Sen fikir botusun.",
      model: "model-b",
      fallback: ["model-c"],
      approvalMode: "auto",
      enabled: true,
    });
    expect(getBot(config, "fikir-botu")).toEqual(created);
    expect(readFileSync(botProfilePath(home, "fikir-botu"), "utf8")).toContain("Sen fikir botusun.");

    const updated = updateBot(config, "fikir-botu", {
      name: "Fikir Botu 2",
      shading: "smooth",
      model: "model-c",
      fallback: ["model-a"],
      approvalMode: "deny",
      enabled: false,
      systemPrompt: "Güncel prompt.",
    });
    expect(updated).toMatchObject({
      id: "fikir-botu",
      name: "Fikir Botu 2",
      avatar: "cat",
      shading: "smooth",
      model: "model-c",
      fallback: ["model-a"],
      approvalMode: "deny",
      enabled: false,
      systemPrompt: "Güncel prompt.",
    });
    expect(listBots(config).find((b) => b.id === "fikir-botu")).toEqual(updated);

    expect(() => createBot(config, { id: "fikir-botu", name: "Kopya" })).toThrow("zaten var");
    expect(() => createBot(config, { name: "Kötü", avatar: "robot" })).toThrow("Geçersiz avatar");
    expect(() => createBot(config, { name: "Kötü", shading: "metal" })).toThrow("Geçersiz yüzey");
    expect(() => createBot(config, { name: "Kötü", color: "kırmızı" })).toThrow("Renk");
    expect(() => createBot(config, { name: "" })).toThrow("adı boş");
    expect(() => updateBot(config, "yok", { name: "X" })).toThrow("bulunamadı");
    expect(() => deleteBot(config, "ulaq")).toThrow("silinemez");

    expect(deleteBot(config, "fikir-botu")).toBe(true);
    expect(getBot(config, "fikir-botu")).toBeUndefined();
    expect(deleteBot(config, "fikir-botu")).toBe(false);
    expect(listBots(config).some((b) => b.id === "fikir-botu")).toBe(false);

    // Silinen varsayılan profil, ilk açılış işaretçisi sayesinde geri gelmez.
    expect(deleteBot(config, "kodcu")).toBe(true);
    expect(listBots(config).some((b) => b.id === "kodcu")).toBe(false);
  });

  test("hafıza dizinleri izoledir: ulaq ~/.ulaq/MEMORY.md kullanır, diğer botlar kendi klasörü", () => {
    expect(botMemoryDir(home, "ulaq")).toBe(home);
    expect(botMemoryDir(home, "kodcu")).toBe(join(home, "bots", "kodcu"));
    expect(() => botMemoryDir(home, "../kacis")).toThrow();

    const main = botMemoryStore(home, "ulaq");
    main.write("memory", "ana hafıza notu");
    const kodcu = botMemoryStore(home, "kodcu");
    expect(kodcu.read("memory")).toBe("");
    kodcu.write("memory", "kodcu hafıza notu");

    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).toContain("ana hafıza notu");
    expect(readFileSync(join(home, "bots", "kodcu", "MEMORY.md"), "utf8")).toContain(
      "kodcu hafıza notu",
    );
    expect(main.read("memory")).not.toContain("kodcu hafıza notu");
    expect(kodcu.read("memory")).not.toContain("ana hafıza notu");
    expect(existsSync(join(home, "MEMORY.md"))).toBe(true);

    // Eski ana hafıza dosyası kaybolmadan ulaq profiliyle okunur.
    expect(botMemoryStore(home, "ulaq").read("memory")).toContain("ana hafıza notu");
  });

  test("bot chat'inde memory tool yalnızca kendi MEMORY.md dosyasına yazar/okur", async () => {
    botMemoryStore(home, "ulaq").write("memory", "ANA-GIZLI");
    botMemoryStore(home, "kodcu").write("memory", "KODCU-GIZLI");

    const kodcuRun = await collectAgent(
      [
        {
          toolCalls: [
            {
              name: "memory",
              arguments: { action: "add", target: "memory", content: "KODCU-YENI" },
            },
          ],
        },
        { text: "kaydettim" },
      ],
      { memory: botMemoryStore(home, "kodcu"), extraSystemPrompt: "kodcu profili" },
    );
    expect(kodcuRun.events.some((e) => e.type === "tool_result" && !e.isError)).toBe(true);
    expect(readFileSync(join(home, "bots", "kodcu", "MEMORY.md"), "utf8")).toContain("KODCU-YENI");
    expect(readFileSync(join(home, "MEMORY.md"), "utf8")).not.toContain("KODCU-YENI");

    const arastirmaciRun = await collectAgent(
      [
        {
          toolCalls: [{ name: "memory", arguments: { action: "read", target: "memory" } }],
        },
        { text: "okudum" },
      ],
      { memory: botMemoryStore(home, "arastirmaci"), extraSystemPrompt: "arastirmaci profili" },
    );
    const memoryResult = arastirmaciRun.events.find(
      (e) => e.type === "tool_result" && e.name === "memory",
    ) as Extract<AgentEvent, { type: "tool_result" }>;
    expect(memoryResult.output).toContain("boş");
    expect(memoryResult.output).not.toContain("KODCU-GIZLI");
    expect(memoryResult.output).not.toContain("ANA-GIZLI");

    const mainRun = await collectAgent(
      [{ text: "selam" }],
      { memory: botMemoryStore(home, "ulaq") },
    );
    const system = String(mainRun.requests[0].messages[0].content);
    expect(system).toContain("ANA-GIZLI");
    expect(system).not.toContain("KODCU-GIZLI");
  });

  test("profil modeli ve fallback zinciri çözülür; boşsa genel değerler kullanılır", () => {
    const profile = createBot(config, {
      name: "Model Bot",
      model: "model-b",
      fallback: ["model-c"],
      systemPrompt: "Profil promptu.",
    });
    expect(buildFallbackChain(config, profile.model ?? undefined, profile.fallback).map((m) => m.id)).toEqual([
      "model-b",
      "model-c",
    ]);
    expect(resolveModel(config, profile.model ?? undefined).id).toBe("model-b");

    const fallbackless = createBot(config, { name: "Varsayilan Bot" });
    expect(fallbackless.model).toBeNull();
    expect(
      buildFallbackChain(
        config,
        fallbackless.model ?? undefined,
        fallbackless.fallback.length ? fallbackless.fallback : undefined,
      ).map((m) => m.id),
    ).toEqual(["model-a"]);

    const chainFromGlobal = buildFallbackChain(
      config,
      fallbackless.model ?? undefined,
      fallbackless.fallback.length ? fallbackless.fallback : config.fallback,
    );
    expect(chainFromGlobal.map((m) => m.id)).toEqual(["model-a"]);
  });

  test("delegate_task rol adını profile çözer, profil modelini/promptunu/memory'sini izole uygular", async () => {
    createBot(config, {
      id: "ozel",
      name: "Özel Bot",
      avatar: "ghost",
      systemPrompt: "OZEL-PROMPT",
      model: "model-b",
      fallback: ["model-c"],
    });

    const scripted = scriptedProvider([
      {
        toolCalls: [
          {
            id: "d1",
            name: "delegate_task",
            arguments: { role: "ozel", task: "hafızaya not yaz" },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "memory",
            arguments: { action: "add", target: "memory", content: "OZEL-NOT" },
          },
        ],
      },
      { text: "alt agent bitti" },
      { text: "ana agent bitti" },
    ]);
    const session = store.createSession({ title: "Yeni sohbet" });
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "özel bota devret" },
      provider: scripted.provider,
    })) {
      events.push(ev);
    }

    expect(ofType(events, "subagent_done")[0]).toMatchObject({ role: "ozel", ok: true });
    expect(scripted.requests).toHaveLength(4);
    const subReq = scripted.requests[1];
    expect(subReq.model).toBe("b");
    expect(String(subReq.messages[0].content)).toContain("OZEL-PROMPT");
    const toolNames = (subReq.tools as any[]).map((t) => t.name);
    expect(toolNames).toContain("memory");
    expect(toolNames).not.toContain("delegate_task");
    expect(readFileSync(join(home, "bots", "ozel", "MEMORY.md"), "utf8")).toContain("OZEL-NOT");
    expect(existsSync(join(home, "MEMORY.md"))).toBe(false);
  });

  test("pasif bot delegate_task'ta reddedilir; bilinmeyen rol hata verir", async () => {
    createBot(config, { id: "pasif-bot", name: "Pasif Bot", enabled: false });
    const disabled = await collectAgent(
      [
        {
          toolCalls: [
            {
              id: "d1",
              name: "delegate_task",
              arguments: { role: "pasif-bot", task: "çalışma" },
            },
          ],
        },
        { text: "tamam" },
      ],
    );
    const result = ofType(disabled.events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Pasif bot");

    const unknown = await collectAgent(
      [
        {
          toolCalls: [
            { id: "d2", name: "delegate_task", arguments: { role: "yok-boyle", task: "x" } },
          ],
        },
        { text: "tamam" },
      ],
    );
    const unknownResult = ofType(unknown.events, "tool_result").find(
      (r) => r.name === "delegate_task",
    )!;
    expect(unknownResult.isError).toBe(true);
    expect(unknownResult.output).toContain("Bilinmeyen rol: yok-boyle");
    expect(unknownResult.output).toContain("pasif-bot");
  });

  test("runSubagent profil modeliyle çalışır ve fallback zincirini kullanır", async () => {
    const profile = createBot(config, {
      name: "Yedek Bot",
      model: "model-b",
      fallback: ["model-c"],
      systemPrompt: "YEDEK-PROMPT",
    });
    const scripted = scriptedProvider([{ error: "ana patladı" }, { text: "yedekten cevap" }]);
    const result = await runSubagent({
      role: profileToRole(profile),
      profile,
      task: "dene",
      config,
      cwd: work,
      model: profile.model ?? undefined,
      fallback: profile.fallback,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("yedekten cevap");
    expect(scripted.requests.map((r) => r.model)).toEqual(["b", "c"]);
    expect(String(scripted.requests[0].messages[0].content)).toContain("YEDEK-PROMPT");
  });
});
