#!/usr/bin/env bun
/**
 * Ulaq × LibreChat MCP köprüsü (Faz 2: salt-okur).
 *
 * - Protokol: MCP Streamable HTTP (@modelcontextprotocol/sdk, alt seviye Server sınıfı)
 * - Bağlanma: yalnızca Docker bridge gateway IP'si (LAN'a kapalı)
 * - Kimlik: Bearer ULAQ_MCP_TOKEN (.env), tokensız istek 401
 *
 * Not: McpServer.registerTool zod şeması istediği için alt seviye Server kullanılıyor;
 * Ulaq'ın JSON Schema tanımları olduğu gibi inputSchema olarak aktarılır.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { checkBearer } from "./src/auth";
import { detectBindIp } from "./src/bind";
import { logToolCall, loggableToolName } from "./src/calllog";
import { detectProjectRoot } from "./src/root";
import { callTool, createBridge, READ_ONLY_TOOLS } from "./src/registry";

const TOKEN = String(process.env.ULAQ_MCP_TOKEN ?? "").trim();
const PORT = Number(process.env.ULAQ_MCP_PORT ?? 4318);

if (!TOKEN) {
  console.error(
    "HATA: ULAQ_MCP_TOKEN tanımlı değil. Token .env dosyasında tutulur.\n" +
      "  integrations/librechat/.env içine ekleyin:  ULAQ_MCP_TOKEN=<rastgele-değer>\n" +
      "Üretmek için:  openssl rand -hex 24",
  );
  process.exit(1);
}

let bindIp: string;
try {
  bindIp = detectBindIp();
} catch (err) {
  console.error(`HATA: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

// Workspace = Ulaq proje kökü. Köprü `integrations/librechat` içinde çalıştığı için
// cwd orayı verirdi; göreli yollar köprü dizinine göre çözülüp ikileniyordu.
// Ayrıca Ulaq kodu (packages/, skills/) ancak kök workspace ile okunabilir.
const projectRoot = detectProjectRoot({ startDir: import.meta.dir });
if (!existsSync(join(projectRoot, "packages", "core"))) {
  console.warn(`[ulaq-mcp] UYARI: proje kökü doğrulanamadı: ${projectRoot}`);
}
const bridge = createBridge({ cwd: projectRoot });
const available = bridge.tools.map((t) => t.name);

console.log(`[ulaq-mcp] workspace: ${bridge.context.cwd}`);
console.log(`[ulaq-mcp] izinli araçlar (${available.length}): ${available.join(", ")}`);
for (const name of READ_ONLY_TOOLS) {
  if (!available.includes(name)) console.warn(`[ulaq-mcp] UYARI: "${name}" Ulaq registry'sinde bulunamadı.`);
}

/** Ulaq ToolDef → MCP Tool: JSON Schema birebir korunur. */
const toolDefs: Tool[] = bridge.tools.map((t) => ({
  name: t.name,
  description: t.description ?? t.name,
  inputSchema: (t.parameters ?? { type: "object", properties: {} }) as Tool["inputSchema"],
}));

function buildServer(): Server {
  const server = new Server(
    { name: "ulaq", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolDefs }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    // Istenen ad yalnizca izinli araclardan biriyse loga yazilir (aksi "unknown").
    const loggedName = loggableToolName(name, available);
    const startedAt = performance.now();

    try {
      const result = await callTool(bridge, name, args);
      const isError = result.isError === true;
      logToolCall({ tool: loggedName, durationMs: performance.now() - startedAt, ok: !isError });
      const payload: CallToolResult = {
        content: [{ type: "text", text: result.output ?? "" }],
        isError,
      };
      return payload;
    } catch (err) {
      // callTool normalde yutuyor; yine de firlatirsa log satiri yine de dussun.
      logToolCall({ tool: loggedName, durationMs: performance.now() - startedAt, ok: false });
      throw err;
    }
  });

  return server;
}

function unauthorized(reason: string): Response {
  // WWW-Authenticate: Bearer KOYMA — LibreChat bunu OAuth challenge sanıyor
  // (detectOAuthRequirement → requiresOAuth:true → tools yüklenmiyor).
  // Token auth JSON-RPC 401 ile kalır; OAuth değil.
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: `Yetkisiz: ${reason}` }, id: null }),
    { status: 401, headers: { "Content-Type": "application/json" } },
  );
}

Bun.serve({
  hostname: bindIp,
  port: PORT,
  idleTimeout: 255,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // Sağlık ucu token'sız (yalnızca süreç ayakta mı bilgisi verir).
    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({ status: "ok", tools: available.length, bind: `${bindIp}:${PORT}` }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    const auth = checkBearer(req.headers.get("authorization"), TOKEN);
    if (!auth.ok) return unauthorized(auth.reason);

    // İstek başına sunucu+transport: oturum durumu taşınmıyor (salt-okur araçlar).
    const server = buildServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(req);
  },
});

console.log(`[ulaq-mcp] dinleniyor: http://${bindIp}:${PORT}/mcp`);
console.log(`[ulaq-mcp] sağlık:     http://${bindIp}:${PORT}/health`);
