import { probeMcpServers, type UlaqConfig } from "@ulaq/core";

export const MCP_HELP = `ulaq mcp — MCP sunucuları (stdio, JSON-RPC)

Kullanım:
  ulaq mcp listele           Yapılandırılmış sunucuları ve araç sayılarını listele
  ulaq mcp test <sunucu>     Sunucuya bağlan ve araçlarını bas

Yapılandırma (~/.ulaq/config.yaml):
  mcp:
    auto_approve: [sunucu-adi]   # ask onayı istemeyen sunucular
    servers:
      context7:
        command: npx
        args: ["-y", "@upstash/context7-mcp"]
        enabled: false   # varsayılan örnek kapalı`;

export interface McpCliOptions {
  timeoutMs?: number;
}

export async function runMcpCli(
  config: UlaqConfig,
  rest: string[],
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
  opts: McpCliOptions = {},
): Promise<number> {
  const sub = rest[0] ?? "listele";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    log(MCP_HELP);
    return 0;
  }
  if (sub === "listele" || sub === "list" || sub === "liste") {
    const rows = await probeMcpServers(config.mcpServers, { timeoutMs: opts.timeoutMs ?? 5000 });
    if (rows.length === 0) {
      log("Kayıtlı MCP sunucusu yok.");
      return 0;
    }
    log(
      rows
        .map((row) => {
          if (!row.enabled) return `- ${row.name}: devre dışı (0 araç)`;
          if (!row.ok) return `- ${row.name}: bağlanamadı (0 araç) — ${row.error ?? "bilinmeyen hata"}`;
          return `- ${row.name}: ${row.toolCount} araç`;
        })
        .join("\n"),
    );
    return 0;
  }
  if (sub === "test") {
    const name = rest[1]?.trim();
    if (!name) {
      err("Kullanım: ulaq mcp test <sunucu>");
      return 1;
    }
    const cfg = config.mcpServers.find((s) => s.name === name);
    if (!cfg) {
      err(`Hata: MCP sunucusu bulunamadı: ${name}`);
      return 1;
    }
    const [row] = await probeMcpServers([{ ...cfg, enabled: true }], {
      timeoutMs: opts.timeoutMs ?? 10_000,
    });
    if (!row.ok) {
      err(`Hata: ${row.error ?? "bağlanamadı"}`);
      return 1;
    }
    log(`${row.name}: ${row.toolCount} araç`);
    for (const tool of row.tools) {
      log(`- ${tool.name}${tool.description ? `: ${tool.description}` : ""}`);
    }
    return 0;
  }
  err(`Bilinmeyen mcp komutu: ${sub}. Alt komutlar: listele, test`);
  return 1;
}
