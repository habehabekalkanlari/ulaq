import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDef, ToolResult } from "./types";

export const MEMORY_LIMIT = 2200;
export const USER_LIMIT = 1375;

export type MemoryKind = "memory" | "user";

export function memoryFileName(kind: MemoryKind): string {
  return kind === "user" ? "USER.md" : "MEMORY.md";
}

export function memoryLimit(kind: MemoryKind): number {
  return kind === "user" ? USER_LIMIT : MEMORY_LIMIT;
}

export interface MemoryWriteResult {
  ok: boolean;
  kind: MemoryKind;
  length: number;
  limit: number;
  error?: string;
}

export class MemoryStore {
  constructor(public readonly dir: string) {}

  file(kind: MemoryKind): string {
    return join(this.dir, memoryFileName(kind));
  }

  read(kind: MemoryKind): string {
    const f = this.file(kind);
    if (!existsSync(f)) return "";
    return readFileSync(f, "utf8");
  }

  /** İçeriği yazar; karakter sınırı aşılırsa yazmaz ve hata döner. */
  write(kind: MemoryKind, content: string): MemoryWriteResult {
    const limit = memoryLimit(kind);
    const clean = content.replace(/\s+$/, "");
    const length = clean.length;
    if (length > limit) {
      return {
        ok: false,
        kind,
        length,
        limit,
        error: `${memoryFileName(kind)} ${length}/${limit} karakter sınırını aşıyor (${length - limit} fazla). İçeriği özetleyip kısaltın, sonra action="rewrite" ile yazın.`,
      };
    }
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file(kind), clean ? clean + "\n" : "");
    return { ok: true, kind, length, limit };
  }

  add(kind: MemoryKind, content: string): MemoryWriteResult {
    const existing = this.read(kind).trim();
    const next = existing ? `${existing}\n\n${content.trim()}` : content.trim();
    return this.write(kind, next);
  }

  replace(kind: MemoryKind, oldText: string, content: string): MemoryWriteResult {
    const existing = this.read(kind);
    const idx = existing.indexOf(oldText);
    if (!oldText || idx < 0) {
      return {
        ok: false,
        kind,
        length: existing.length,
        limit: memoryLimit(kind),
        error: `"${oldText}" ${memoryFileName(kind)} içinde bulunamadı. Önce action="read" ile içeriği okuyun.`,
      };
    }
    return this.write(kind, existing.slice(0, idx) + content + existing.slice(idx + oldText.length));
  }

  remove(kind: MemoryKind, oldText: string): MemoryWriteResult {
    const existing = this.read(kind);
    const blocks = existing.split(/\n\s*\n/).filter((b) => b.trim().length > 0);
    const kept = blocks.filter((b) => !b.includes(oldText));
    if (!oldText || kept.length === blocks.length) {
      return {
        ok: false,
        kind,
        length: existing.length,
        limit: memoryLimit(kind),
        error: `"${oldText}" içeren kayıt ${memoryFileName(kind)} içinde bulunamadı.`,
      };
    }
    return this.write(kind, kept.join("\n\n"));
  }
}

/** memory tool: MEMORY.md ve USER.md dosyalarını okur/güncelller. */
export function createMemoryTool(store: MemoryStore): ToolDef {
  return {
    name: "memory",
    // Okuma hariç her işlem hafızayı değiştirir (sesli mod onayıyla aynı ayrım).
    consequential: (args) => {
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      return action !== "" && action !== "read";
    },
    description:
      `Kalıcı hafıza dosyalarını yönet. target="memory" → MEMORY.md (${MEMORY_LIMIT} karakter), ` +
      `target="user" → USER.md (${USER_LIMIT} karakter). Sınır aşılırsa yazma reddedilir; ` +
      `içeriği özetleyip action="rewrite" ile sıkıştırın. Kalıcı gerçekler için add, düzeltme için replace, ` +
      `silme için remove, tam sıkıştırma için rewrite kullanın.`,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["read", "add", "replace", "remove", "rewrite"],
          description: "Yapılacak işlem",
        },
        target: {
          type: "string",
          enum: ["memory", "user"],
          description: "memory=MEMORY.md, user=USER.md",
        },
        content: { type: "string", description: "Eklenecek/yeni içerik (add, replace, rewrite)" },
        old_text: { type: "string", description: "Değiştirilecek/silinecek metin (replace, remove)" },
      },
      required: ["action", "target"],
    },
    async execute(args): Promise<ToolResult> {
      const kind = (args.target === "user" ? "user" : "memory") as MemoryKind;
      const action = String(args.action ?? "");
      const name = memoryFileName(kind);
      const limit = memoryLimit(kind);

      if (action === "read") {
        const content = store.read(kind).trim();
        return {
          output: content
            ? `${name} (${content.length}/${limit}):\n${content}`
            : `${name} boş (0/${limit}).`,
          summary: `${name} okundu`,
        };
      }

      let result: MemoryWriteResult;
      if (action === "add") {
        if (!args.content) return { output: "add için content gerekli.", isError: true };
        result = store.add(kind, String(args.content));
      } else if (action === "replace") {
        if (!args.old_text || args.content === undefined) {
          return { output: "replace için old_text ve content gerekli.", isError: true };
        }
        result = store.replace(kind, String(args.old_text), String(args.content));
      } else if (action === "remove") {
        if (!args.old_text) return { output: "remove için old_text gerekli.", isError: true };
        result = store.remove(kind, String(args.old_text));
      } else if (action === "rewrite") {
        if (args.content === undefined) return { output: "rewrite için content gerekli.", isError: true };
        result = store.write(kind, String(args.content));
      } else {
        return { output: `Bilinmeyen action: ${action}`, isError: true };
      }

      if (!result.ok) {
        return {
          output: result.error ?? "Hafıza güncellenemedi.",
          isError: true,
          summary: `${name} güncellenemedi`,
        };
      }
      return {
        output: `${name} güncellendi (${result.length}/${result.limit} karakter).`,
        summary: `${name} güncellendi`,
      };
    },
  };
}
