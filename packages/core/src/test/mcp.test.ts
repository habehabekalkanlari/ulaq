import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import {
  McpClient,
  McpManager,
  mcpToolDefs,
  type McpServerConfig,
  type McpServerStatus,
} from "../mcp";
import { SessionStore } from "../sessions";
import { startServer } from "../server";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";
import type { UlaqConfig } from "../config";

const MOCK_MCP_SCRIPT = `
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
      respond(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-mcp", version: "0.1.0" } });
    } else if (msg.method === "notifications/initialized") {
      // bildirim: cevap yok
    } else if (msg.method === "tools/list") {
      respond(msg.id, { tools: [
        { name: "echo", description: "Metni geri yansıtır", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
        { name: "topla", description: "İki sayıyı toplar", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
        { name: "patlat", description: "Hata döner", inputSchema: { type: "object", properties: {} } },
        { name: "kapali", description: "JSON-RPC hatası", inputSchema: { type: "object", properties: {} } }
      ]});
    } else if (msg.method === "tools/call") {
      const p = msg.params || {};
      const name = p.name;
      const args = p.arguments || {};
      if (name === "echo") respond(msg.id, { content: [{ type: "text", text: "echo:" + (args.text == null ? "" : String(args.text)) }] });
      else if (name === "topla") respond(msg.id, { content: [{ type: "text", text: String((args.a || 0) + (args.b || 0)) }], structuredContent: { toplam: (args.a || 0) + (args.b || 0) } });
      else if (name === "patlat") respond(msg.id, { content: [{ type: "text", text: "hata detayı" }], isError: true });
      else if (name === "kapali") respondError(msg.id, -32601, "tool yok");
      else respondError(msg.id, -32602, "bilinmeyen tool");
    } else if (msg.id !== undefined) {
      respondError(msg.id, -32601, "metot yok");
    }
  }
});
function respond(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"); }
function respondError(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n"); }
`;

const HANG_SCRIPT = `process.stdin.resume(); setInterval(() => {}, 1000);`;
const FAIL_SCRIPT = `process.stderr.write("başlatılamadı: kasıtlı hata"); process.exit(1);`;

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;
let store: SessionStore;
let mockScript: string;
let hangScript: string;
let failScript: string;
const openClients: McpClient[] = [];
const openManagers: McpManager[] = [];
let mockProvider: MockProvider | null = null;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work);
  store = new SessionStore(":memory:");
  mockScript = join(work, "mock-mcp.js");
  hangScript = join(work, "hang-mcp.js");
  failScript = join(work, "fail-mcp.js");
  writeFileSync(mockScript, MOCK_MCP_SCRIPT);
  writeFileSync(hangScript, HANG_SCRIPT);
  writeFileSync(failScript, FAIL_SCRIPT);
});

afterEach(() => {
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
  mockProvider?.stop();
  mockProvider = null;
  store.close();
  cleanup();
});

function goodServer(name = "mock"): McpServerConfig {
  return { name, command: process.execPath, args: [mockScript] };
}

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

describe("McpClient (stdio JSON-RPC)", () => {
  test("bağlanır, tool listesini alır ve tool çağırır", async () => {
    const client = new McpClient(goodServer());
    openClients.push(client);
    await client.connect(5000);
    expect(client.name).toBe("mock");
    expect(client.tools.map((t) => t.name)).toEqual(["echo", "topla", "patlat", "kapali"]);
    expect(client.tools[0].description).toContain("geri yansıtır");
    expect(client.tools[0].inputSchema).toMatchObject({ type: "object" });

    expect(await client.callTool("echo", { text: "merhaba" })).toEqual({
      output: "echo:merhaba",
      isError: false,
    });
    const sum = await client.callTool("topla", { a: 2, b: 3 });
    expect(sum.isError).toBe(false);
    expect(sum.output).toBe("5");

    const failed = await client.callTool("patlat", {});
    expect(failed.isError).toBe(true);
    expect(failed.output).toBe("hata detayı");

    await expect(client.callTool("kapali", {})).rejects.toThrow(/MCP hatası.*tool yok/);
    await expect(client.request("bilinmeyen/metot", {})).rejects.toThrow(/MCP hatası.*metot yok/);
  });

  test("kapatınca bekleyen ve sonraki istekler hata verir", async () => {
    const client = new McpClient(goodServer());
    openClients.push(client);
    await client.connect(5000);
    client.close();
    await expect(client.callTool("echo", { text: "x" })).rejects.toThrow(/kapalı/);
  });

  test("cevap vermeyen sunucu zaman aşımına uğrar ve kapatılır", async () => {
    const client = new McpClient({ name: "sessiz", command: process.execPath, args: [hangScript] });
    openClients.push(client);
    const started = Date.now();
    await expect(client.connect(150)).rejects.toThrow(/zaman aşımı/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("hemen çıkan sunucu stderr'iyle birlikte bağlantı hatası verir", async () => {
    const client = new McpClient({ name: "bozuk", command: process.execPath, args: [failScript] });
    openClients.push(client);
    await expect(client.connect(3000)).rejects.toThrow(/MCP/);
  });
});

describe("McpManager", () => {
  test("iyi sunucuyu bağlar, bozuk sunucuları loglayıp atlar", async () => {
    const logs: string[] = [];
    const manager = new McpManager(
      [
        { name: "bozuk", command: process.execPath, args: [failScript] },
        goodServer(),
        { name: "yok", command: join(work, "olmayan-mcp-komutu"), args: [] },
      ],
      { home, log: (l) => logs.push(l) },
    );
    openManagers.push(manager);
    const statuses: McpServerStatus[] = await manager.connectAll(3000);
    expect(statuses).toHaveLength(3);
    expect(statuses[0]).toMatchObject({ name: "bozuk", ok: false, toolCount: 0 });
    expect(statuses[0].error).toBeTruthy();
    expect(statuses[1]).toMatchObject({ name: "mock", ok: true, toolCount: 4 });
    expect(statuses[2]).toMatchObject({ name: "yok", ok: false, toolCount: 0 });
    expect(statuses[2].error).toBeTruthy();

    expect(logs.length).toBe(2);
    expect(logs.some((l) => l.includes("bozuk"))).toBe(true);
    expect(logs.some((l) => l.includes("yok"))).toBe(true);

    const logFile = join(home, "logs", "ulaq.log");
    expect(existsSync(logFile)).toBe(true);
    const logText = readFileSync(logFile, "utf8");
    expect(logText).toContain("[mcp]");
    expect(logText).toContain("bozuk");

    const names = manager.toolDefs().map((d) => d.name);
    expect(names).toEqual([
      "mcp_mock_echo",
      "mcp_mock_topla",
      "mcp_mock_patlat",
      "mcp_mock_kapali",
    ]);
  });

  test("toolDefs MCP tool'larını Ulaq tool'larına çevirir; hatalar ToolResult döner", async () => {
    const manager = new McpManager([goodServer()]);
    openManagers.push(manager);
    await manager.connectAll(3000);
    const defs = manager.toolDefs();
    const echo = defs.find((d) => d.name === "mcp_mock_echo")!;
    expect(echo.description).toContain("[MCP:mock]");
    expect(echo.parameters).toMatchObject({ type: "object" });
    const ctx: any = { cwd: work, sessionId: "s", config, requestApproval: async () => ({ approved: false }) };

    const ok = await echo.execute({ text: "ulaq" }, ctx);
    expect(ok).toMatchObject({ output: "echo:ulaq", isError: false });
    expect(ok.summary).toContain("mcp:");

    const patlat = defs.find((d) => d.name === "mcp_mock_patlat")!;
    const bad = await patlat.execute({}, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.output).toBe("hata detayı");

    const kapali = defs.find((d) => d.name === "mcp_mock_kapali")!;
    const rpcErr = await kapali.execute({}, ctx);
    expect(rpcErr.isError).toBe(true);
    expect(rpcErr.output).toContain("MCP tool hatası");
    expect(rpcErr.output).toContain("tool yok");

    manager.close();
    const afterClose = await echo.execute({ text: "x" }, ctx);
    expect(afterClose.isError).toBe(true);
    expect(afterClose.output).toContain("MCP tool hatası");
  });

  test("mcpToolDefs adları güvenli biçimde sunucu adıyla önekler", () => {
    const fake = {
      name: "benim sunucum/1",
      tools: [{ name: "oku.dosya", description: "", inputSchema: undefined }],
      callTool: async () => ({ output: "ok", isError: false }),
    } as unknown as McpClient;
    const defs = mcpToolDefs(fake);
    expect(defs[0].name).toBe("mcp_benim_sunucum_1_oku_dosya");
    expect(defs[0].parameters).toEqual({ type: "object", properties: {} });
  });
});

describe("agent + MCP tool'ları", () => {
  test("runAgent extraTools ile MCP tool'unu çağırır ve sonucu modele geri verir", async () => {
    const manager = new McpManager([goodServer()]);
    openManagers.push(manager);
    await manager.connectAll(3000);
    const scripted = scriptedProvider([
      { toolCalls: [{ id: "m1", name: "mcp_mock_echo", arguments: { text: "agent" } }] },
      { text: "MCP tamam" },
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
      onApproval: async () => ({ approved: true }),
    })) {
      events.push(ev);
    }

    const toolNames = (scripted.requests[0].tools as any[]).map((t) => t.name);
    expect(toolNames).toContain("mcp_mock_echo");
    expect(toolNames).toContain("terminal");
    // MCP aracı dış kod çalıştırır: sandbox ask onayına düşer.
    expect(ofType(events, "approval_request")).toHaveLength(1);
    const start = ofType(events, "tool_call_start").find((e) => e.name === "mcp_mock_echo")!;
    expect(start.requiresApproval).toBe(true);
    const result = ofType(events, "tool_result").find((e) => e.name === "mcp_mock_echo")!;
    expect(result).toMatchObject({ output: "echo:agent", isError: false });
    expect(ofType(events, "done")[0]).toMatchObject({ text: "MCP tamam", stopReason: "complete" });
    expect(
      scripted.requests[1].messages.some(
        (m) => m.role === "tool" && String(m.content).includes("echo:agent"),
      ),
    ).toBe(true);
  });
});

describe("server MCP entegrasyonu", () => {
  test("sunucu başlangıçta MCP sunucusuna bağlanır, chat MCP tool'unu kullanabilir", async () => {
    const cfg = testConfig(home, work, {
      mcpServers: [goodServer()],
      mcpAutoApprove: ["mock"],
    });
    mockProvider = startMockProvider([
      { toolCalls: [{ id: "c1", name: "mcp_mock_echo", arguments: { text: "sunucu" } }] },
      { text: "MCP cevabı işlendi" },
    ]);
    cfg.base_url = mockProvider.url;
    cfg.models = [{ id: cfg.model, label: "Test", base_url: mockProvider.url, model: "test-model" }];
    const app = startServer({ config: cfg, port: 0, uiDistDir: join(work, "yok"), cron: false });
    try {
      const statuses = await app.mcpReady;
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ name: "mock", ok: true, toolCount: 4 });

      const res = await fetch(`${app.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "mcp testi" }),
      });
      const events = await readSse(res);
      const start = events.find((e) => e.type === "tool_call_start" && e.name === "mcp_mock_echo");
      expect(start).toBeTruthy();
      const result = events.find((e) => e.type === "tool_result" && e.name === "mcp_mock_echo");
      expect(result.output).toBe("echo:sunucu");
      expect(result.isError).toBe(false);
      expect(events.some((e) => e.type === "done" && e.text === "MCP cevabı işlendi")).toBe(true);
      expect(mockProvider.requests[0].tools.map((t: any) => t.function?.name ?? t.name)).toContain(
        "mcp_mock_echo",
      );

      const configRes = await (await fetch(`${app.url}/api/config`)).json();
      expect(configRes.mcp).toEqual(statuses);
    } finally {
      app.stop();
    }
  });

  test("bağlanamayan MCP sunucusu agent'ı düşürmez; hata loglanır ve chat çalışır", async () => {
    const cfg = testConfig(home, work, {
      mcpServers: [{ name: "bozuk", command: process.execPath, args: [failScript] }],
    });
    mockProvider = startMockProvider([{ text: "MCP olmadan cevap" }]);
    cfg.base_url = mockProvider.url;
    cfg.models = [{ id: cfg.model, label: "Test", base_url: mockProvider.url, model: "test-model" }];
    const app = startServer({ config: cfg, port: 0, uiDistDir: join(work, "yok"), cron: false });
    try {
      const statuses = await app.mcpReady;
      expect(statuses[0]).toMatchObject({ name: "bozuk", ok: false, toolCount: 0 });
      expect(statuses[0].error).toBeTruthy();
      expect(app.mcp.toolDefs()).toEqual([]);

      const res = await fetch(`${app.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "merhaba" }),
      });
      const events = await readSse(res);
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.some((e) => e.type === "done" && e.text === "MCP olmadan cevap")).toBe(true);

      const logText = readFileSync(join(home, "logs", "ulaq.log"), "utf8");
      expect(logText).toContain("[mcp]");
      expect(logText).toContain("bozuk");
    } finally {
      app.stop();
    }
  });
});
