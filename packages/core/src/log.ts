import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Hata/bilgi satırını ~/.ulaq/logs/ulaq.log dosyasına ekler; yazamazsa sessizce geçer. */
export function logError(home: string, component: string, message: string): void {
  try {
    const dir = join(home, "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "ulaq.log"), `[${new Date().toISOString()}] [${component}] ${message}\n`);
  } catch {
    /* log yazımı asla çağıranı düşürmez */
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
