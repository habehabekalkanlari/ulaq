import type { ToolDef, ToolResult } from "../types";

export const timeTool: ToolDef = {
  name: "get_time",
  readOnly: true,
  description:
    "İstanbul (Europe/Istanbul) saat dilimine göre güncel tarih, gün ve saat bilgisini Türkçe olarak döndürür.",
  parameters: {
    type: "object",
    properties: {
      timezone: {
        type: "string",
        description: "İsteğe bağlı IANA saat dilimi (varsayılan: Europe/Istanbul).",
      },
    },
    required: [],
  },
  async execute(args): Promise<ToolResult> {
    const tz = String(args.timezone ?? "").trim() || "Europe/Istanbul";
    try {
      const now = new Date();
      const formatted = new Intl.DateTimeFormat("tr-TR", {
        timeZone: tz,
        dateStyle: "full",
        timeStyle: "medium",
      }).format(now);
      const output = `${formatted} (${tz})`;
      return { output, summary: formatted };
    } catch (err) {
      return {
        output: `Saat bilgisi alınamadı: ${(err as Error).message}`,
        isError: true,
        summary: "saat hatası",
      };
    }
  },
};
