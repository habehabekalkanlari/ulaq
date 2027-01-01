import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDef, ToolResult } from "../types";

const NOTES_PATH = path.join(os.homedir(), "ulaq-notes.md");

function ensureFile() {
  const dir = path.dirname(NOTES_PATH);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(NOTES_PATH)) writeFileSync(NOTES_PATH, "# Ulaq Notları\n\n", "utf8");
}

function nowStamp(): string {
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date());
}

export const quickNoteTool: ToolDef = {
  name: "quick_note",
  consequential: true,
  description:
    "Yerel Markdown dosyasına (~/ulaq-notes.md) tarih/saat damgalı hızlı not ekler, kayıtlı notları okur veya tüm notları temizler.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        description: "Yapılacak işlem: add (not ekle), list (notları oku), clear (tüm notları sil).",
      },
      text: {
        type: "string",
        description: "action='add' olduğunda kaydedilecek not metni.",
      },
      limit: {
        type: "number",
        description: "action='list' olduğunda döndürülecek son not sayısı (varsayılan: 10).",
      },
    },
    required: ["action"],
  },
  async execute(args): Promise<ToolResult> {
    const action = String(args.action ?? "").trim();
    try {
      ensureFile();

      if (action === "add") {
        const text = String(args.text ?? "").trim();
        if (!text) {
          return { output: "Eklenecek not metni boş.", isError: true, summary: "boş not" };
        }
        const entry = `- [${nowStamp()}] ${text}\n`;
        appendFileSync(NOTES_PATH, entry, "utf8");
        return { output: `Not kaydedildi: ${text}`, summary: `not eklendi` };
      }

      if (action === "list") {
        const content = readFileSync(NOTES_PATH, "utf8");
        const lines = content
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- "));
        if (lines.length === 0) {
          return { output: "Henüz kayıtlı bir not yok.", summary: "0 not" };
        }
        const rawLimit = Number(args.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 10;
        const recent = lines.slice(-limit).reverse().join("\n");
        return {
          output: `Son ${Math.min(limit, lines.length)} not:\n${recent}`,
          summary: `${lines.length} not`,
        };
      }

      if (action === "clear") {
        writeFileSync(NOTES_PATH, "# Ulaq Notları\n\n", "utf8");
        return { output: "Tüm notlar temizlendi.", summary: "notlar temizlendi" };
      }

      return {
        output: `Geçersiz işlem: ${action}. Geçerli işlemler: add, list, clear.`,
        isError: true,
        summary: "geçersiz işlem",
      };
    } catch (err) {
      return {
        output: `Not işlemi başarısız: ${(err as Error).message}`,
        isError: true,
        summary: "not hatası",
      };
    }
  },
};
