import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkWritePath, sandboxEnabled } from "../sandbox";
import type { ToolDef, ToolResult } from "../types";

const readOnlyTools: ToolDef[] = [
  {
    name: "read_file",
    readOnly: true,
    description:
      "Read a text file. Paths are relative to the working directory unless absolute. Use offset/limit (1-indexed lines) for large files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Dosya yolu" },
        offset: { type: "integer", description: "Başlangıç satırı (1-indexed)" },
        limit: { type: "integer", description: "Okunacak satır sayısı" },
      },
      required: ["path"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      const target = resolve(ctx.cwd, String(args.path));
      if (!existsSync(target)) {
        return { output: `Dosya bulunamadı: ${target}`, isError: true };
      }
      const stat = statSync(target);
      if (stat.isDirectory()) {
        return { output: `${target} bir klasör; list_files kullanın.`, isError: true };
      }
      const raw = readFileSync(target, "utf8");
      const lines = raw.split("\n");
      const offset = Math.max(1, Number(args.offset ?? 1) || 1);
      const limit = Math.max(1, Number(args.limit ?? 400) || 400);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      let out = slice.join("\n");
      const truncated = offset - 1 + slice.length < lines.length;
      if (out.length > 40000) {
        out = out.slice(0, 40000) + "\n… (kısaltıldı)";
      }
      if (truncated) {
        out += `\n… (${lines.length} satırın ${offset}-${offset + slice.length - 1} aralığı; devamı için offset=${offset + slice.length})`;
      }
      return { output: out, summary: `${String(args.path)} (${slice.length} satır)` };
    },
  },
];

export const writeFileTool: ToolDef = {
  name: "write_file",
  consequential: true,
  description:
    "Create or overwrite a text file (parent directories are created). Paths are relative to the working directory unless absolute.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Dosya yolu" },
      content: { type: "string", description: "Dosyanın tam içeriği" },
    },
    required: ["path", "content"],
  },
  sandbox(args, ctx) {
    if (!sandboxEnabled(ctx.config)) return null;
    const target = resolve(ctx.cwd, String(args.path ?? ""));
    return checkWritePath(target, {
      cwd: ctx.cwd,
      projectRoot: ctx.config.cwd ?? ctx.cwd,
      home: ctx.config.home,
      mode: ctx.config.sandbox?.mode ?? "normal",
    });
  },
  async execute(args, ctx): Promise<ToolResult> {
    const target = resolve(ctx.cwd, String(args.path));
    const content = String(args.content ?? "");
    if (ctx.config && sandboxEnabled(ctx.config)) {
      const check = checkWritePath(target, {
        cwd: ctx.cwd,
        projectRoot: ctx.config.cwd ?? ctx.cwd,
        home: ctx.config.home,
        mode: ctx.config.sandbox?.mode ?? "normal",
      });
      if (check.verdict === "deny") {
        return {
          output: `Sandbox yazmayı engelledi: ${check.reason}`,
          isError: true,
          summary: "sandbox engelledi",
        };
      }
      if (check.verdict === "ask" && ctx.sandboxApproved !== true) {
        return {
          output: `Sandbox onayı gerekli: ${check.reason}. Dosya yazılmadı.`,
          isError: true,
          summary: "sandbox onayı gerekli",
        };
      }
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return {
      output: `Wrote ${content.length} bytes to ${target}`,
      summary: `${args.path} yazıldı (${content.length} bayt)`,
      artifact: { path: target, content, kind: "file" },
    };
  },
};

const listFilesTool: ToolDef = {
  name: "list_files",
  readOnly: true,
  description:
    "List files and directories under a path (relative to working directory unless absolute). Skips node_modules and .git.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Klasör yolu (varsayılan '.')" },
      depth: { type: "integer", description: "Kaç seviye altı listelenecek (varsayılan 1, en fazla 3)" },
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const root = resolve(ctx.cwd, String(args.path ?? "."));
    if (!existsSync(root)) return { output: `Klasör bulunamadı: ${root}`, isError: true };
    if (!statSync(root).isDirectory()) return { output: `${root} bir klasör değil.`, isError: true };
    const maxDepth = Math.min(3, Math.max(1, Number(args.depth ?? 1) || 1));
    const out: string[] = [];

    const walk = (dir: string, prefix: string, level: number) => {
      if (out.length >= 500) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out.push(`${rel}/`);
          if (level < maxDepth) walk(resolve(dir, e.name), rel, level + 1);
        } else {
          out.push(rel);
        }
        if (out.length >= 500) {
          out.push("… (500 giriş sınırı)");
          return;
        }
      }
    };

    walk(root, "", 1);
    if (out.length === 0) return { output: `${root} boş.`, summary: "boş klasör" };
    return { output: out.join("\n"), summary: `${out.length} giriş` };
  },
};

export function fileTools(): ToolDef[] {
  return [...readOnlyTools, writeFileTool, listFilesTool];
}
