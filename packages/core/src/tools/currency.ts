import type { ToolDef, ToolResult } from "../types";

export const currencyTool: ToolDef = {
  name: "get_currency",
  readOnly: true,
  description:
    "Ücretsiz ve anlık döviz kuru bilgisi döndürür (ör. USD/TRY, EUR/TRY, GBP/TRY veya istenen miktarın dönüşümü). Kullanıcıyı siteye yönlendirmeden doğrudan sonucu sesli/yazılı okumak için kullan.",
  parameters: {
    type: "object",
    properties: {
      from: {
        type: "string",
        description: "Kaynak para birimi kodu (ör. USD, EUR, GBP). Varsayılan: USD.",
      },
      to: {
        type: "string",
        description: "Hedef para birimi kodu (ör. TRY, USD, EUR). Varsayılan: TRY.",
      },
      amount: {
        type: "number",
        description: "Çevrilecek miktar. Varsayılan: 1.",
      },
    },
    required: [],
  },
  async execute(args): Promise<ToolResult> {
    const from = String(args.from ?? "USD").trim().toUpperCase();
    const to = String(args.to ?? "TRY").trim().toUpperCase();
    const rawAmount = Number(args.amount);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 1;

    try {
      const url = `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`;
      const res = await fetch(url);
      if (!res.ok) {
        return {
          output: `Döviz kuru alınamadı (HTTP ${res.status}).`,
          isError: true,
          summary: "döviz hatası",
        };
      }
      const data = (await res.json()) as { result?: string; rates?: Record<string, number> };
      const rate = data.rates?.[to];
      if (!rate) {
        return {
          output: `${from} -> ${to} kuru bulunamadı.`,
          isError: true,
          summary: "kur bulunamadı",
        };
      }
      const converted = amount * rate;
      const text = `${amount} ${from} = ${converted.toFixed(2)} ${to} (1 ${from} = ${rate.toFixed(2)} ${to})`;
      return { output: text, summary: text };
    } catch (err) {
      return {
        output: `Döviz kuru sorgulanamadı: ${(err as Error).message}`,
        isError: true,
        summary: "döviz hatası",
      };
    }
  },
};
