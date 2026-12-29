import { timingSafeEqual } from "node:crypto";

/**
 * Bearer token kontrolü. Token koda gömülmez; .env'den (ULAQ_MCP_TOKEN) okunur.
 * Karşılaştırma sabit zamanlıdır.
 */
export function checkBearer(
  authorizationHeader: string | null | undefined,
  expected: string,
): { ok: true } | { ok: false; reason: string } {
  if (!expected) {
    return { ok: false, reason: "Sunucuda ULAQ_MCP_TOKEN tanımlı değil." };
  }
  const raw = String(authorizationHeader ?? "").trim();
  if (!raw) return { ok: false, reason: "Authorization başlığı yok." };
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  if (!match) return { ok: false, reason: "Authorization şeması Bearer değil." };

  const given = Buffer.from(match[1].trim(), "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) return { ok: false, reason: "Token geçersiz." };
  if (!timingSafeEqual(given, want)) return { ok: false, reason: "Token geçersiz." };
  return { ok: true };
}
