import { networkInterfaces } from "node:os";

/**
 * Docker bridge gateway IP'sini tespit eder.
 *
 * Sıra:
 *  1. ULAQ_MCP_BIND_IP tanımlıysa onu kullan (tespit yapılmaz).
 *  2. `br-*` arayüzü tek adetse onun IPv4 adresini kullan.
 *  3. Hiç ya da birden fazla `br-*` varsa hata ver ve çözümü yaz.
 *
 * Port LAN'a değil, yalnızca Docker ağına bağlanır.
 */
export function detectBindIp(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.ULAQ_MCP_BIND_IP ?? "").trim();
  if (explicit) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(explicit)) {
      throw new Error(
        `ULAQ_MCP_BIND_IP geçersiz IPv4 adresi: "${explicit}". Örnek: ULAQ_MCP_BIND_IP=172.18.0.1`,
      );
    }
    return explicit;
  }

  const bridges: { name: string; address: string }[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (!name.startsWith("br-")) continue;
    for (const a of addrs ?? []) {
      const family = typeof a.family === "string" ? a.family : String(a.family);
      if (family === "IPv4" || family === "4") {
        bridges.push({ name, address: a.address });
      }
    }
  }

  if (bridges.length === 1) return bridges[0].address;

  if (bridges.length === 0) {
    throw new Error(
      [
        "Docker bridge arayüzü (br-*) bulunamadı, MCP sunucusu başlatılmadı.",
        "Çözüm: LibreChat konteynerini başlatın (docker compose up -d), ya da",
        "adresi elle verin:  ULAQ_MCP_BIND_IP=172.18.0.1 bun run mcp-server.ts",
        "Arayüzünüzün IP'sini görmek için:  ip -4 -o addr show | grep br-",
      ].join("\n"),
    );
  }

  const list = bridges.map((b) => `  ${b.name} → ${b.address}`).join("\n");
  throw new Error(
    [
      `Birden fazla Docker bridge arayüzü var, hangisinin kullanılacağı belirsiz:`,
      list,
      "Çözüm: birini açıkça seçin.",
      "  ULAQ_MCP_BIND_IP=172.18.0.1 bun run mcp-server.ts",
    ].join("\n"),
  );
}
