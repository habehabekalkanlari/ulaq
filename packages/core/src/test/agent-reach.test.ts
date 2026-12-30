import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_REACH_MAX_ITEM_TEXT,
  AGENT_REACH_MAX_RAW_ERROR_CHARS,
  AGENT_REACH_MAX_TOTAL_CHARS,
  AGENT_REACH_TIMEOUT_MS,
  ALLOWED_AGENT_REACH_ACTIONS,
  createAgentReachTool,
  isAllowedAgentReachAction,
  type AgentReachExecRunner,
} from "../tools/agent-reach";
import { allToolNames, createToolRegistry, filterToolsForProfile } from "../tools";
import { listBots } from "../bots";
import { MemoryStore } from "../memory";
import { getRole } from "../roles";
import { profileToRole, runSubagent } from "../subagent";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import type { ToolContext } from "../types";

let home: string;
let work: string;
let cleanup: () => void;
let ctx: ToolContext;

beforeEach(() => {
  const a = tempDir("ulaq-ar-home-");
  const b = tempDir("ulaq-ar-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  ctx = {
    cwd: work,
    sessionId: "s1",
    config: testConfig(home, work),
    requestApproval: async () => ({ approved: false }),
  };
});

afterEach(() => cleanup());

function mockRunner(
  stdout: string,
  opts: { stderr?: string; error?: Error & Record<string, any> } = {},
) {
  const calls: Array<{ bin: string; args: string[]; timeoutMs: number }> = [];
  const run: AgentReachExecRunner = async (bin, args, timeoutMs) => {
    calls.push({ bin, args, timeoutMs });
    if (opts.error) {
      return { stdout, stderr: opts.stderr ?? "", error: opts.error };
    }
    return { stdout, stderr: opts.stderr ?? "" };
  };
  return { run, calls };
}

describe("agent_reach allowlist", () => {
  test("sadece web, github, youtube, reddit ve loginsiz aksiyonlar izinlidir", () => {
    expect(ALLOWED_AGENT_REACH_ACTIONS).toEqual({
      web: ["search", "read"],
      github: ["search", "read"],
      youtube: ["search", "read", "subtitle"],
      reddit: ["search", "read"],
    });

    expect(isAllowedAgentReachAction("web", "search")).toBe(true);
    expect(isAllowedAgentReachAction("web", "read")).toBe(true);
    expect(isAllowedAgentReachAction("github", "search")).toBe(true);
    expect(isAllowedAgentReachAction("github", "read")).toBe(true);
    expect(isAllowedAgentReachAction("youtube", "search")).toBe(true);
    expect(isAllowedAgentReachAction("youtube", "read")).toBe(true);
    expect(isAllowedAgentReachAction("youtube", "subtitle")).toBe(true);
    expect(isAllowedAgentReachAction("reddit", "search")).toBe(true);
    expect(isAllowedAgentReachAction("reddit", "read")).toBe(true);

    // Login / kota / izin dışı aksiyonlar
    expect(isAllowedAgentReachAction("reddit", "subreddit")).toBe(false);
    expect(isAllowedAgentReachAction("youtube", "transcribe")).toBe(false);
    expect(isAllowedAgentReachAction("twitter", "search")).toBe(false);
    expect(isAllowedAgentReachAction("bilibili", "search")).toBe(false);
    expect(isAllowedAgentReachAction("linkedin", "jobs")).toBe(false);
    expect(isAllowedAgentReachAction("v2ex", "hot")).toBe(false);
    expect(isAllowedAgentReachAction("web", "login")).toBe(false);
    expect(isAllowedAgentReachAction("__proto__", "toString")).toBe(false);
    expect(isAllowedAgentReachAction("constructor", "constructor")).toBe(false);
  });

  test("izin verilmeyen kanal veya aksiyon CLI çağrılmadan reddedilir", async () => {
    const { run, calls } = mockRunner("{}");
    const tool = createAgentReachTool({ run });

    const cases = [
      { channel: "twitter", action: "search", target: "bun" },
      { channel: "reddit", action: "subreddit", target: "programming" },
      { channel: "youtube", action: "transcribe", target: "dQw4w9WgXcQ" },
      { channel: "instagram", action: "posts", target: "openai" },
      { channel: "web", action: "delete", target: "https://example.com" },
      { channel: "web", action: "search", target: "   " },
      { channel: "reddit", action: "search", target: "--backend" },
      { channel: "web", action: "read", target: "foo\0bar" },
    ];

    for (const input of cases) {
      const res = await tool.execute(input, ctx);
      expect(res.isError).toBe(true);
      const parsed = JSON.parse(res.output);
      expect(parsed.ok).toBe(false);
      expect(typeof parsed.error).toBe("string");
      expect(parsed.error.length).toBeGreaterThan(0);
    }
    expect(calls).toHaveLength(0);
  });

  test("argümanlar dizi olarak geçilir ve reddit için --backend public-web zorlanır", async () => {
    const { run, calls } = mockRunner(
      JSON.stringify({
        ok: true,
        channel: "reddit",
        action: "search",
        items: [{ title: "T", url: "https://reddit.com/r/ts/1", text: "ok" }],
      }),
    );
    const tool = createAgentReachTool({ bin: "/custom/agent-reach", run });

    const r1 = await tool.execute(
      { channel: "reddit", action: "search", target: "bun runtime", limit: 3, backend: "opencli" },
      ctx,
    );
    expect(r1.isError).toBeFalsy();
    expect(calls[0]).toEqual({
      bin: "/custom/agent-reach",
      args: ["reddit", "search", "bun runtime", "--backend", "public-web", "--limit", "3"],
      timeoutMs: AGENT_REACH_TIMEOUT_MS,
    });

    await tool.execute(
      { channel: "youtube", action: "subtitle", target: "abc123", lang: "tr,en" },
      ctx,
    );
    expect(calls[1].args).toEqual(["youtube", "subtitle", "abc123", "--lang", "tr,en"]);
  });
});

describe("agent_reach çıktı kırpma", () => {
  test("item başına text en fazla 1500 karakter olur, title ve url korunur", async () => {
    const longText = "a".repeat(3200);
    const { run } = mockRunner(
      JSON.stringify({
        ok: true,
        channel: "web",
        action: "read",
        items: [
          {
            title: "Önemli Makale",
            url: "https://example.com/article",
            text: longText,
            extra: "silinmeli",
          },
        ],
      }),
    );
    const tool = createAgentReachTool({ run });
    const res = await tool.execute(
      { channel: "web", action: "read", target: "https://example.com/article" },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(res.output);
    expect(parsed.ok).toBe(true);
    expect(parsed.channel).toBe("web");
    expect(parsed.action).toBe("read");
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].title).toBe("Önemli Makale");
    expect(parsed.items[0].url).toBe("https://example.com/article");
    expect(parsed.items[0].text.length).toBeLessThanOrEqual(AGENT_REACH_MAX_ITEM_TEXT);
    expect(parsed.items[0].extra).toBeUndefined();
  });

  test("toplam çıktı 6000 karakteri aşmaz ve tüm item title+url alanları korunur", async () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      title: `Başlık ${i + 1}`,
      url: `https://example.com/item/${i + 1}`,
      text: `icerik-${i + 1}-`.repeat(250),
    }));
    const { run } = mockRunner(
      JSON.stringify({ ok: true, channel: "github", action: "search", items }),
    );
    const tool = createAgentReachTool({ run });
    const res = await tool.execute(
      { channel: "github", action: "search", target: "bun" },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.output.length).toBeLessThanOrEqual(AGENT_REACH_MAX_TOTAL_CHARS);
    const parsed = JSON.parse(res.output);
    expect(parsed.ok).toBe(true);
    expect(parsed.items).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(parsed.items[i].title).toBe(`Başlık ${i + 1}`);
      expect(parsed.items[i].url).toBe(`https://example.com/item/${i + 1}`);
      expect(parsed.items[i].text.length).toBeLessThanOrEqual(AGENT_REACH_MAX_ITEM_TEXT);
    }
  });
});

describe("agent_reach parse hatası ve timeout", () => {
  test("JSON parse hatasında ham çıktının ilk 2000 karakteri döner ve throw etmez", async () => {
    const raw = "HAM-CIKTI-" + "x".repeat(3000);
    const { run } = mockRunner(raw);
    const tool = createAgentReachTool({ run });

    const res = await tool.execute(
      { channel: "web", action: "search", target: "test" },
      ctx,
    );
    expect(res.isError).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.ok).toBe(false);
    expect(parsed.raw).toBe(raw.slice(0, AGENT_REACH_MAX_RAW_ERROR_CHARS));
    expect(parsed.raw).toHaveLength(2000);
  });

  test("timeout varsayılanı 30sn'dir ve gerçek alt süreç zaman aşımında ok:false döner", async () => {
    expect(AGENT_REACH_TIMEOUT_MS).toBe(30_000);
    const slowScript = join(work, "slow-agent-reach.sh");
    writeFileSync(slowScript, "#!/bin/sh\nsleep 5\n");
    chmodSync(slowScript, 0o755);

    const tool = createAgentReachTool({ bin: slowScript, timeoutMs: 200 });
    const start = Date.now();
    const res = await tool.execute(
      { channel: "web", action: "search", target: "slow" },
      ctx,
    );
    expect(Date.now() - start).toBeLessThan(3000);
    expect(res.isError).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.ok).toBe(false);
    expect(parsed.error.toLowerCase()).toContain("zaman aşımı");
  }, 10_000);

  test("CLI hatası, ENOENT ve ok:false JSON durumunda throw etmeden ok:false döner", async () => {
    const missingTool = createAgentReachTool({ bin: join(work, "olmayan-cli") });
    const missingRes = await missingTool.execute(
      { channel: "github", action: "search", target: "ulaq" },
      ctx,
    );
    expect(missingRes.isError).toBe(true);
    expect(JSON.parse(missingRes.output).ok).toBe(false);

    const apiErr = mockRunner(
      JSON.stringify({
        ok: false,
        channel: "github",
        action: "read",
        items: [],
        error: { code: "NOT_FOUND", message: "Repo bulunamadı" },
      }),
      { error: Object.assign(new Error("exit 1"), { code: 1 }) },
    );
    const apiRes = await createAgentReachTool({ run: apiErr.run }).execute(
      { channel: "github", action: "read", target: "org/none" },
      ctx,
    );
    expect(apiRes.isError).toBe(true);
    const parsed = JSON.parse(apiRes.output);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Repo bulunamadı");

    const throwingTool = createAgentReachTool({
      run: async () => {
        throw new Error("beklenmeyen patlama");
      },
    });
    const thrownRes = await throwingTool.execute(
      { channel: "web", action: "search", target: "x" },
      ctx,
    );
    expect(thrownRes.isError).toBe(true);
    expect(JSON.parse(thrownRes.output)).toMatchObject({
      ok: false,
      error: expect.stringContaining("beklenmeyen patlama"),
    });
  });
});

describe("agent_reach bot profili izolasyonu", () => {
  test("sadece arastirmaci profiline ve promptuna eklenir, ulaq dahil diğer botlara verilmez", () => {
    expect(allToolNames()).toContain("agent_reach");

    const bots = listBots(ctx.config);
    const registry = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: ctx.config,
    });

    const arastirmaci = bots.find((b) => b.id === "arastirmaci")!;
    expect(arastirmaci.tools).toContain("agent_reach");
    expect(arastirmaci.systemPrompt).toContain("agent_reach");
    expect(arastirmaci.systemPrompt).toMatch(/güncel bilgi/i);
    expect(arastirmaci.systemPrompt).toMatch(/repo/i);
    expect(arastirmaci.systemPrompt).toMatch(/video altyazısı/i);
    expect(arastirmaci.systemPrompt).toMatch(/Reddit/i);

    const arastirmaciTools = filterToolsForProfile(registry, arastirmaci.tools).map((t) => t.name);
    expect(arastirmaciTools).toContain("agent_reach");

    for (const bot of bots.filter((b) => b.id !== "arastirmaci")) {
      expect(bot.tools).not.toContain("agent_reach");
      const allowedNames = filterToolsForProfile(registry, bot.tools).map((t) => t.name);
      expect(allowedNames).not.toContain("agent_reach");
    }

    const role = getRole(ctx.config, "arastirmaci")!;
    expect(role.tools).toContain("agent_reach");
    expect(role.systemPrompt).toContain("agent_reach");
  });

  test("runSubagent içinde arastirmaci agent_reach görür, '*' rolü görmez", async () => {
    const bots = listBots(ctx.config);
    const arastirmaci = bots.find((b) => b.id === "arastirmaci")!;
    const scriptedA = scriptedProvider([{ text: "tamam" }]);
    await runSubagent({
      role: profileToRole(arastirmaci),
      profile: arastirmaci,
      task: "araştır",
      config: ctx.config,
      cwd: work,
      provider: scriptedA.provider,
    });
    const arastirmaciNames = (scriptedA.requests[0].tools as any[]).map((t) => t.name);
    expect(arastirmaciNames).toContain("agent_reach");

    const scriptedWild = scriptedProvider([{ text: "tamam" }]);
    await runSubagent({
      role: { name: "genel", description: "genel", tools: ["*"], systemPrompt: "genel", path: "" },
      task: "bak",
      config: ctx.config,
      cwd: work,
      provider: scriptedWild.provider,
    });
    const wildNames = (scriptedWild.requests[0].tools as any[]).map((t) => t.name);
    expect(wildNames).not.toContain("agent_reach");
  });
});
