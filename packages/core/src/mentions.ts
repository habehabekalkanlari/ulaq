/**
 * Grup sohbeti mention ayrıştırma yardımcıları.
 *
 * Bir mesajda `@kodcu`, `@elestirmen`, `@hata-avcisi` gibi bot id'leri
 * geçebilir. E-posta adreslerindeki `@` (ör. `ali@example.com`) mention
 * sayılmaz; yalnızca başlangıçta veya harf/rakam/`_.%+-` dışı bir karakterden
 * sonra gelen `@id` biçimleri yakalanır.
 */
const MENTION_RE = /(^|[^\p{L}\p{N}_.%+-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})/gu;

/** Metindeki benzersiz bot id'lerini ilk geçiş sırasına göre döndürür. */
export function parseBotMentions(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const mentions: string[] = [];
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const id = match[2].toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      mentions.push(id);
    }
  }
  return mentions;
}
