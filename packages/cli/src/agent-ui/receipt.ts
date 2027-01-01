/** Agent fişi: görev bitince bot, süre, tool dökümü, alt agent, tur, token ve durum. */

export interface ReceiptUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ReceiptStats {
  bot: string;
  durationMs: number;
  /** tool adı → çağrı sayısı (sonuçtan sayılır, hatalılar dahil). */
  tools: Record<string, number>;
  toolErrors?: number;
  subagents?: Array<{ role: string; ok: boolean | null }>;
  turns: number;
  stopReason: string;
  usage?: ReceiptUsage;
}

/** 42sn · 1dk 05sn · 1sa 2dk */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}sa ${minutes}dk`;
  if (minutes > 0) return `${minutes}dk ${String(seconds).padStart(2, "0")}sn`;
  return `${seconds}sn`;
}

/** 999 · 12.3k · 2.0M; tanımsızsa boş. */
export function formatTokens(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const STOP_LABELS: Record<string, string> = {
  complete: "tamamlandı",
  max_turns: "tur bütçesi doldu",
  aborted: "iptal edildi",
};

export function formatReceipt(s: ReceiptStats): string {
  const lines = [`Bot: ${s.bot}`, `Süre: ${formatDuration(s.durationMs)}`];
  const entries = Object.entries(s.tools).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const breakdown = entries.map(([name, count]) => `${name} ×${count}`).join(", ");
  const errorNote = s.toolErrors ? `; ${s.toolErrors} hata` : "";
  lines.push(`Tool: ${total}${breakdown || errorNote ? ` (${breakdown}${errorNote})` : ""}`);
  const subagents = s.subagents ?? [];
  if (subagents.length > 0) {
    const marks = subagents
      .map((a) => `${a.role} ${a.ok === true ? "✓" : a.ok === false ? "✗" : "…"}`)
      .join(", ");
    lines.push(`Alt agent: ${subagents.length} (${marks})`);
  }
  lines.push(`Tur: ${s.turns}`);
  if (s.usage) {
    lines.push(
      `Token: ${formatTokens(s.usage.totalTokens)} (girdi ${formatTokens(s.usage.promptTokens)} · çıktı ${formatTokens(s.usage.completionTokens)})`,
    );
  }
  lines.push(`Durum: ${STOP_LABELS[s.stopReason] ?? s.stopReason}`);
  const width = Math.max("Ulaq fişi ".length, ...lines.map((l) => l.length));
  return [`┌─ Ulaq fişi ${"─".repeat(width - "Ulaq fişi ".length)}`, ...lines.map((l) => `│ ${l}`), `└${"─".repeat(width + 2)}`].join("\n");
}
