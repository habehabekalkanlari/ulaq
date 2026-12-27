import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import { createBot, listBots, updateBot } from "../bots";
import { loadConfig } from "../config";
import { McpClient, McpManager, mcpToolDefs, type McpServerConfig } from "../mcp";
import { SessionStore } from "../sessions";
import { startServer, type UlaqServer } from "../server";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import type { UlaqConfig } from "../config";

const MOCK_MCP_SCRIPT = `
const fs = require("fs");
const startLog = process.env.MCP_START_LOG;
if (startLog) fs.appendFileSync(startLog, "start\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      respond(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "0.1.0" } });
    } else if (msg.method === "notifications/initialized") {
    } else if (msg.method === "tools/list") {
      respond(msg.id, { tools: [
        { name: "echo", description: "Metni geri yansıtır", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
        { name: "topla", description: "İki sayıyı toplar", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
        { name: "cokert", description: "Süreci çökertir", inputSchema: { type: "object", properties: {} } }
      ]});
    } else if (msg.method === "tools/call") {
      const p = msg.params || {};
      const args = p.arguments || {};
      if (p.name === "echo") respond(msg.id, { content: [{ type: "text", text: "echo:" + (args.text == null ? "" : String(args.text)) }] });
      else if (p.name === "topla") respond(msg.id, { content: [{ type: "text", text: String((args.a || 0) + (args.b || 0)) }] });
      else if (p.name === "cokert") { process.exit(1); }
      else respondError(msg.id, -32602, "bilinmeyen tool");
    } else if (msg.id !== undefined) {
      respondError(msg.id, -32601, "metot yok");
    }
  }
});
function respond(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"); }
function respondError(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n"); }
`;

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;
let store: SessionStore;
let mockScript: string;
let startLog: string;
const openClients: McpClient[] = [];
const openManagers: McpManager[] = [];
const openServers: UlaqServer[] = [];

beforeEach(() => {
  const a = tempDir("ulaq-mcpl-home-");
  const b = tempDir("ulaq-mcpl-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work);
  store = new SessionStore(":memory:");
  mockScript = join(work, "mock-mcp.js");
  startLog = join(work, "starts.log");
  writeFileSync(mockScript, MOCK_MCP_SCRIPT);
});

afterEach(() => {
  for (const s of openServers.splice(0)) {
    try {
      s.stop();
    } catch {
      /* yoksay */
    }
  }
  for (const c of openClients.splice(0)) {
    try {
      c.close();
    } catch {
      /* yoksay */
    }
  }
  for (const m of openManagers.splice(0)) {
    try {
      m.close();
    } catch {
      /* yoksay */
    }
  }
  store.close();
  cleanup();
});

function serverConfig(name = "mock"): McpServerConfig {
  return { name, command: process.execPath, args: [mockScript], env: { MCP_START_LOG: startLog } };
}

function startCount(): number {
  if (!existsSync(startLog)) return 0;
  return readFileSync(startLog, "utf8").split("\n").filter(Boolean).length;
}

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

describe("McpClient lazy başlatma, boşta kapanma ve çökme sonrası yeniden başlatma", () => {
  test("süreç ilk ihtiyaçta başlar (lazy); boşta kalınca kapanır; sonraki çağrı yeniden başlatır", async () => {
    const client = new McpClient(serverConfig(), { idleTimeoutMs: 40 });
    openClients.push(client);
    expect(startCount()).toBe(0);
    await Bun.sleep(60);
    expect(startCount()).toBe(0);

    const first = await client.callTool("echo", { text: "lazy" });
    expect(first).toEqual({ output: "echo:lazy", isError: false });
    expect(startCount()).toBe(1);

    // boşta 40ms sonra süreç kapanır; sonraki çağrı yeniden başlatır
    await Bun.sleep(140);
    const again = await client.callTool("echo", { text: "tekrar" });
    expect(again.output).toBe("echo:tekrar");
    expect(startCount()).toBe(2);
  });

  test("çöken sunucu bir kez yeniden başlatılır; sonraki çağrı toparlanır", async () => {
    const client = new McpClient(serverConfig(), { idleTimeoutMs: 0 });
    openClients.push(client);
    await client.connect(5000);
    expect(startCount()).toBe(1);

    await expect(client.callTool("cokert", {})).rejects.toThrow();
    // ilk çökme + tek yeniden başlatma denemesi (retry de çöktü)
    expect(startCount()).toBe(2);

    const recovered = await client.callTool("echo", { text: "kurtarma" });
    expect(recovered.output).toBe("echo:kurtarma");
    expect(startCount()).toBe(3);
  });

  test("açıkça kapatılan istemci yeniden bağlanmaz (kapalı hatası)", async () => {
    const client = new McpClient(serverConfig(), { idleTimeoutMs: 0 });
    openClients.push(client);
    await client.callTool("echo", { text: "ilk" });
    client.close();
    await expect(client.callTool("echo", { text: "ikinci" })).rejects.toThrow(/kapalı/);
    expect(startCount()).toBe(1);
  });
});

describe("MCP araç adlandırma ve sandbox onay kapısı", () => {
  test("keşfedilen araçlar mcp_<sunucu>_<araç> adıyla gelir; sandbox ask döner", async () => {
    const manager = new McpManager([serverConfig()], { idleTimeoutMs: 0 });
    openManagers.push(manager);
    const statuses = await manager.connectAll(5000);
    expect(statuses[0]).toMatchObject({ name: "mock", ok: true, toolCount: 3 });
    const defs = manager.toolDefs();
    expect(defs.map((d) => d.name)).toEqual([
      "mcp_mock_echo",
      "mcp_mock_topla",
      "mcp_mock_cokert",
    ]);
    const echo = defs[0];
    const ctx: any = {
      cwd: work,
      sessionId: "s",
      config,
      requestApproval: async () => ({ approved: false }),
    };
    const verdict = echo.sandbox!({ text: "x" }, ctx);
    expect(verdict?.verdict).toBe("ask");
    expect(verdict?.reason).toContain("dış kod");
    expect(verdict?.reason).toContain("mock");
  });

  test("mcp.auto_approve listesindeki sunucu ask onayından muaftır", async () => {
    const manager = new McpManager([serverConfig()], {
      idleTimeoutMs: 0,
      autoApprove: ["mock"],
    });
    openManagers.push(manager);
    await manager.connectAll(5000);
    const echo = manager.toolDefs()[0];
    const ctx: any = {
      cwd: work,
      sessionId: "s",
      config,
      requestApproval: async () => ({ approved: false }),
    };
    expect(echo.sandbox!({}, ctx)).toBeNull();
  });

  test("agent döngüsü: MCP aracı onaysız çalışmaz (ask), onaylanınca çalışır", async () => {
    const manager = new McpManager([serverConfig()], { idleTimeoutMs: 0 });
    openManagers.push(manager);
    await manager.connectAll(5000);

    const deniedScripted = scriptedProvider([
      { toolCalls: [{ id: "m1", name: "mcp_mock_echo", arguments: { text: "red" } }] },
      { text: "reddedildi" },
    ]);
    const s1 = store.createSession({ title: "Yeni sohbet" });
    const deniedEvents: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: s1.id,
      userMessage: { role: "user", content: "mcp dene" },
      provider: deniedScripted.provider,
      extraTools: manager.toolDefs(),
      onApproval: async () => ({ approved: false }),
    })) {
      deniedEvents.push(ev);
    }
    expect(ofType(deniedEvents, "tool_call_start")[0].requiresApproval).toBe(true);
    expect(ofType(deniedEvents, "approval_request")).toHaveLength(1);
    const result1 = ofType(deniedEvents, "tool_result")[0];
    expect(result1.isError).toBe(true);
    expect(result1.output).toContain("reddetti");

    const okScripted = scriptedProvider([
      { toolCalls: [{ id: "m2", name: "mcp_mock_echo", arguments: { text: "onay" } }] },
      { text: "tamam" },
    ]);
    const s2 = store.createSession({ title: "Yeni sohbet" });
    const okEvents: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: s2.id,
      userMessage: { role: "user", content: "mcp dene" },
      provider: okScripted.provider,
      extraTools: manager.toolDefs(),
      onApproval: async () => ({ approved: true }),
    })) {
      okEvents.push(ev);
    }
    const result2 = ofType(okEvents, "tool_result")[0];
    expect(result2.isError).toBe(false);
    expect(result2.output).toBe("echo:onay");
  });

  test("autoApprove sunucusunda agent onay istemeden MCP aracını çağırır", async () => {
    const manager = new McpManager([serverConfig()], {
      idleTimeoutMs: 0,
      autoApprove: ["mock"],
    });
    openManagers.push(manager);
    await manager.connectAll(5000);
    const scripted = scriptedProvider([
      { toolCalls: [{ id: "m3", name: "mcp_mock_echo", arguments: { text: "auto" } }] },
      { text: "tamam" },
    ]);
    const session = store.createSession({ title: "Yeni sohbet" });
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "mcp dene" },
      provider: scripted.provider,
      extraTools: manager.toolDefs(),
    })) {
      events.push(ev);
    }
    expect(ofType(events, "approval_request")).toHaveLength(0);
    expect(ofType(events, "tool_call_start")[0].requiresApproval).toBe(false);
    expect(ofType(events, "tool_result")[0].output).toBe("echo:auto");
  });
});

describe("MCP lazy sunucu başlatma, config ve bot seçimi", () => {
  test("server başlarken MCP süreci başlamaz; ilk kullanımda (mcpReady) başlar", async () => {
    const cfg = testConfig(home, work, {
      mcpServers: [serverConfig()],
      mcpAutoApprove: ["mock"],
    });
    const app = startServer({
      config: cfg,
      port: 0,
      uiDistDir: join(work, "yok"),
      cron: false,
    });
    openServers.push(app);
    expect(startCount()).toBe(0);
    await Bun.sleep(80);
    expect(startCount()).toBe(0);

    const before = await (await fetch(app.url + "/api/config")).json();
    expect(before.mcp.some((s: any) => s.name === "mock")).toBe(true);

    const statuses = await app.mcpReady;
    expect(statuses[0]).toMatchObject({ name: "mock", ok: true, toolCount: 3 });
    expect(startCount()).toBe(1);
  });

  test("config: mcp.servers haritası + enabled + mcp.auto_approve; context7 yorumda ve kapalı", () => {
    const prevHome = process.env.ULAQ_HOME;
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "mcp:",
        "  auto_approve: [mock]",
        "  servers:",
        "    mock:",
        `      command: ${JSON.stringify(process.execPath)}`,
        `      args: [${JSON.stringify(mockScript)}]`,
        "      enabled: true",
        "    context7:",
        "      command: npx",
        '      args: ["-y", "@upstash/context7-mcp"]',
        "      enabled: false",
        "",
      ].join("\n"),
    );
    process.env.ULAQ_HOME = home;
    try {
      const loaded = loadConfig({ cwd: work });
      expect(loaded.mcpAutoApprove).toEqual(["mock"]);
      expect(loaded.mcpServers.find((s) => s.name === "mock")).toMatchObject({
        name: "mock",
        command: process.execPath,
        enabled: true,
      });
      expect(loaded.mcpServers.find((s) => s.name === "context7")).toMatchObject({
        name: "context7",
        command: "npx",
        enabled: false,
      });

      const freshHome = tempDir("ulaq-mcpl-cfg-");
      try {
        process.env.ULAQ_HOME = freshHome.dir;
        loadConfig({ cwd: work });
        const text = readFileSync(join(freshHome.dir, "config.yaml"), "utf8");
        expect(text).toContain("context7");
        expect(text).toContain("enabled: false");
        expect(loadConfig({ cwd: work }).mcpServers).toEqual([]);
        expect(loadConfig({ cwd: work }).mcpAutoApprove).toEqual([]);
      } finally {
        freshHome.cleanup();
      }
    } finally {
      if (prevHome === undefined) delete process.env.ULAQ_HOME;
      else process.env.ULAQ_HOME = prevHome;
    }
  });

  test("bot profillerine mcp araç adı yazılabilir; varsayılanlarda yalnızca kodcu context7 araçları vardır", () => {
    const bots = listBots(config);
    for (const bot of bots) {
      const mcpTools = bot.tools.filter((t) => t.startsWith("mcp_"));
      if (bot.id === "kodcu") {
        expect(mcpTools).toEqual([
          "mcp_context7_resolve-library-id",
          "mcp_context7_query-docs",
        ]);
      } else {
        expect(mcpTools).toEqual([]);
      }
    }
    const created = createBot(config, {
      id: "mcp-bot",
      name: "MCP Bot",
      tools: ["read_file", "mcp_mock_echo"],
    });
    expect(created.tools).toContain("mcp_mock_echo");
    const updated = updateBot(config, "mcp-bot", { tools: ["read_file", "mcp_mock_topla"] });
    expect(updated.tools).toContain("mcp_mock_topla");
    expect(() =>
      createBot(config, { id: "kotu-bot", name: "K", tools: ["bilinmeyen_tool"] }),
    ).toThrow(/Bilinmeyen tool/);
  });
});
