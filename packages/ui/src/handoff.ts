export const HANDOFF_MAX_CHARS = 4000;

export type HandoffKind = "file" | "output" | "message";

export interface TruncatedContent {
  text: string;
  originalLength: number;
  keptLength: number;
  truncatedChars: number;
}

/** İçeriği en fazla maxChars karaktere indirir; kırpılanın miktarını döndürür. */
export function truncateForHandoff(
  content: string,
  maxChars: number = HANDOFF_MAX_CHARS,
): TruncatedContent {
  const originalLength = content.length;
  if (originalLength <= maxChars) {
    return { text: content, originalLength, keptLength: originalLength, truncatedChars: 0 };
  }
  const text = content.slice(0, Math.max(0, maxChars));
  return {
    text,
    originalLength,
    keptLength: text.length,
    truncatedChars: originalLength - text.length,
  };
}

export interface HandoffMessageInput {
  kind: HandoffKind;
  /** Dosya yolu, komut veya mesaj kaynağı (bot adı vb.). */
  source: string;
  content: string;
  maxChars?: number;
}

/**
 * "Bota gönder" için mesaj kutusuna hazırlanacak metni üretir.
 * Uzun içerik kırpılır ve kaç karakter kırpıldığı açıkça belirtilir.
 */
export function buildHandoffMessage(input: HandoffMessageInput): string {
  const maxChars = input.maxChars ?? HANDOFF_MAX_CHARS;
  const truncated = truncateForHandoff(input.content, maxChars);
  const source = input.source.trim();
  let header: string;
  if (input.kind === "file") {
    header = `Dosya: ${source || "bilinmeyen"}\n\nİçerik özeti:\n`;
  } else if (input.kind === "output") {
    header = `Komut çıktısı: ${source || "bilinmeyen"}\n\nİçerik özeti:\n`;
  } else {
    header = source ? `Sohbet mesajı (${source}):\n` : "Sohbet mesajı:\n";
  }
  const body = truncated.text;
  if (truncated.truncatedChars === 0) return `${header}${body}`;
  return (
    `${header}${body}\n\n` +
    `(İçerik özeti ${maxChars} karakterde kısaltıldı; ${truncated.truncatedChars} karakter kırpıldı. ` +
    `Toplam ${truncated.originalLength} karakter.)`
  );
}
