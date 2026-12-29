/**
 * tools/call istek logu.
 *
 * Kural: her çağrı için TEK satır; zaman, araç adı, süre, başarı/hata.
 * Argümanlar, dosya yolları ve araç çıktısı ASLA loga yazılmaz.
 */

export interface CallLogEntry {
  /** Loglanacak araç adı (yalnızca izinli araçlar; diğerleri "unknown"). */
  tool: string;
  durationMs: number;
  ok: boolean;
  /** Test edilebilirlik için; verilmezse şimdiki zaman. */
  ts?: Date;
}

/**
 * İstekten gelen ham ad yalnızca izinli araç listesindeyse loga yazılır.
 * Aksi hâlde sabit "unknown" — log satırına dışarıdan metin sokulamaz.
 */
export function loggableToolName(name: unknown, allowed: readonly string[]): string {
  return typeof name === "string" && allowed.includes(name) ? name : "unknown";
}

/** Tek satırlık log biçimi. Satır sonu ve kontrol karakteri üretmez. */
export function formatCallLog(entry: CallLogEntry): string {
  const ts = (entry.ts ?? new Date()).toISOString();
  const status = entry.ok ? "ok" : "error";
  const dur = Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : -1;
  return `[ulaq-mcp] call ts=${ts} tool=${entry.tool} dur=${dur}ms status=${status}`;
}

export type LogWriter = (line: string) => void;

/** Logu stderr'e yazar (bridge.sh her ikisini de aynı dosyaya alır). */
export function logToolCall(entry: CallLogEntry, write: LogWriter = (line) => console.error(line)): void {
  write(formatCallLog(entry));
}
