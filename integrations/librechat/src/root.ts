import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Ulaq proje kökünü bulur.
 *
 * Neden gerekli: köprü `integrations/librechat` içinde çalıştığı için
 * `process.cwd()` orayı verir; göreli yollar o zaman köprü dizinine göre
 * çözülür ve `integrations/librechat` gibi yollar ikilenir
 * (…/librechat/integrations/librechat). Workspace proje kökü olmalı.
 *
 * Sıra:
 *  1. ULAQ_PROJECT_ROOT tanımlıysa onu kullan.
 *  2. Başlangıç dizininden yukarı yürü, `packages/core` + `package.json`
 *     ikisini birden içeren ilk dizini kök kabul et.
 *  3. Bulunamazsa iki seviye yukarı (mcp-server.ts → integrations/librechat → kök).
 */
export function detectProjectRoot(
  opts: { env?: NodeJS.ProcessEnv; startDir?: string; maxLevels?: number } = {},
): string {
  const env = opts.env ?? process.env;
  const explicit = String(env.ULAQ_PROJECT_ROOT ?? "").trim();
  if (explicit) return resolve(explicit);

  const start = resolve(opts.startDir ?? process.cwd());
  const maxLevels = opts.maxLevels ?? 6;
  let dir = start;
  for (let i = 0; i <= maxLevels; i++) {
    if (existsSync(join(dir, "packages", "core")) && existsSync(join(dir, "package.json"))) {
      return dir;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start, "..", "..");
}
