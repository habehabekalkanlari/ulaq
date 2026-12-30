import { contentToText } from "./sessions";
import type { ChatMessage } from "./types";

export const DEFAULT_KEEP_RECENT = 6;

/** Özet mesajının bağlama ekleniş biçimi; kalıcı compaction kaydı da aynı biçimi kullanır. */
export function compactionInsertText(summary: string): string {
  return `[Önceki konuşmanın özeti — eski turlar bağlam için sıkıştırıldı]\n${summary}`;
}

export interface CompactionOptions {
  /** Yaklaşık token sınırı. */
  contextLimit: number;
  /** 0-1 arası eşik; tahmini token > contextLimit * threshold olunca sıkıştırılır. */
  threshold?: number;
  /** Sıkıştırmadan sonra korunacak en yeni mesaj sayısı (varsayılan 6). */
  keepRecent?: number;
}

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
  removedCount: number;
  keptCount: number;
  tokensBefore: number;
  tokensAfter: number;
  summarized: boolean;
  summary?: string;
  summaryError?: string;
  /** Bağlamdan çıkarılan mesajlar (kalıcı id işaretleme için). */
  removedIds: ChatMessage[];
  /** Bağlama eklenen özet/not mesajı. */
  inserted?: ChatMessage;
}

/** Kaba token tahmini: ~4 karakter = 1 token + mesaj başına 4 token ek yük. */
export function estimateMessageTokens(message: ChatMessage): number {
  let chars = contentToText(message.content).length;
  if (message.reasoning) chars += message.reasoning.length;
  if (message.tool_calls) chars += JSON.stringify(message.tool_calls).length;
  if (message.tool_call_id) chars += message.tool_call_id.length;
  if (message.name) chars += message.name.length;
  return Math.ceil(chars / 4) + 4;
}

export function estimateTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/**
 * Bağlam sınırına yaklaşıldıysa eski turları özetleyip yer açar.
 * Sistem mesajı (prompt + hafıza) olduğu gibi korunur; son mesajlar tutulur.
 * Özet üretilemezse eski turlar özetsiz çıkarılır (sistem ve son mesajlar yine korunur).
 */
export async function compactMessages(params: {
  messages: ChatMessage[];
  summarize: (oldMessages: ChatMessage[]) => Promise<string>;
  options: CompactionOptions;
  /** Önceki sıkıştırmadan kalan özet mesajı; sadece o varsa yeniden özetleme yapılmaz. */
  previousSummary?: ChatMessage;
}): Promise<CompactionResult> {
  const { messages, summarize, options } = params;
  const tokensBefore = estimateTokens(messages);
  const threshold = options.threshold ?? 0.75;
  const unchanged: CompactionResult = {
    messages,
    compacted: false,
    removedCount: 0,
    keptCount: messages.length,
    tokensBefore,
    tokensAfter: tokensBefore,
    summarized: false,
    removedIds: [],
  };

  if (messages.length < 4) return unchanged;
  if (tokensBefore <= options.contextLimit * threshold) return unchanged;

  const hasSystem = messages[0]?.role === "system";
  const systemMessage = hasSystem ? messages[0] : null;
  const conversation = hasSystem ? messages.slice(1) : messages;
  const keepRecent = Math.max(1, options.keepRecent ?? DEFAULT_KEEP_RECENT);

  let cut = Math.max(0, conversation.length - keepRecent);
  // Kesim noktası bir tool sonucunun ortasında kalmasın: ilgili assistant tool_calls mesajını da koru.
  while (cut > 0 && conversation[cut]?.role === "tool") cut -= 1;
  if (cut <= 0) return unchanged;

  const old = conversation.slice(0, cut);
  const keep = conversation.slice(cut);

  // Sadece önceki özet kesime takıldıysa yeni özetlenecek mesaj yoktur:
  // aynı içerik tekrar tekrar summarize çağrısına gönderilmez.
  const meaningfulCount = params.previousSummary
    ? old.filter((m) => m !== params.previousSummary).length
    : old.length;
  if (meaningfulCount === 0) return unchanged;

  let summary = "";
  let summaryError: string | undefined;
  let summarized = false;
  try {
    summary = (await summarize(old)).trim();
    if (!summary) throw new Error("Özet boş döndü");
    summarized = true;
  } catch (err) {
    summaryError = (err as Error)?.message ?? String(err);
  }

  const head: ChatMessage[] = systemMessage ? [systemMessage] : [];
  const inserted: ChatMessage = summarized
    ? {
        role: "user",
        content: compactionInsertText(summary),
      }
    : {
        role: "user",
        content: `[Önceki ${meaningfulCount} mesaj bağlam sınırı nedeniyle çıkarıldı; özet üretilemedi.]`,
      };

  const nextMessages: ChatMessage[] = [...head, inserted, ...keep];
  return {
    messages: nextMessages,
    compacted: true,
    removedCount: meaningfulCount,
    keptCount: keep.length,
    tokensBefore,
    tokensAfter: estimateTokens(nextMessages),
    summarized,
    summary: summarized ? summary : undefined,
    summaryError,
    removedIds: old,
    inserted,
  };
}
