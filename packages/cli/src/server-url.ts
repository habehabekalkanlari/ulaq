import type { UlaqConfig } from "@ulaq/core";

export interface ServerAddressFlags {
  server?: string;
  port?: number;
}

/**
 * Uzak sunucu adresini çözer: --server, yoksa ULAQ_URL, yoksa --port,
 * yoksa core `serve` varsayılanı olan http://127.0.0.1:${config.port}.
 */
export function resolveServerAddress(
  config: Pick<UlaqConfig, "port">,
  flags: ServerAddressFlags = {},
  env: Record<string, string | undefined> = process.env,
): string {
  if (flags.server?.trim()) return flags.server.trim().replace(/\/+$/, "");
  const envUrl = env.ULAQ_URL?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, "");
  const port = flags.port ?? config.port;
  return `http://127.0.0.1:${port}`;
}
