import type { ToolDef, ToolResult } from "../types";

export const weatherTool: ToolDef = {
  name: "get_weather",
  readOnly: true,
  description:
    "Verilen şehir için anlık hava durumu bilgisini Türkçe ve sade metin olarak döndürür. Kullanıcıyı siteye yönlendirmeden doğrudan sonucu sesli/yazılı okumak için kullan.",
  parameters: {
    type: "object",
    properties: {
      city: {
        type: "string",
        description: "Şehir adı (ör. Istanbul, Ankara, Izmir).",
      },
    },
    required: ["city"],
  },
  async execute(args): Promise<ToolResult> {
    const city = String(args.city ?? "").trim() || "Istanbul";
    try {
      const url = `https://wttr.in/${encodeURIComponent(city)}?format=3&lang=tr`;
      const res = await fetch(url);
      if (!res.ok) {
        return {
          output: `Hava durumu alınamadı (HTTP ${res.status}).`,
          isError: true,
          summary: "hava durumu hatası",
        };
      }
      const text = (await res.text()).trim();
      return { output: text, summary: text };
    } catch (err) {
      return {
        output: `Hava durumu sorgulanamadı: ${(err as Error).message}`,
        isError: true,
        summary: "hava durumu hatası",
      };
    }
  },
};
