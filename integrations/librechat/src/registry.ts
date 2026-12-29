import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { loadConfig, ulaqHome, type UlaqConfig } from "../../../packages/core/src/config";
import { MemoryStore } from "../../../packages/core/src/memory";
import { scanSkills, type SkillEntry } from "../../../packages/core/src/skills";
import { createToolRegistry } from "../../../packages/core/src/tools/index";
import type { ToolContext, ToolDef, ToolResult } from "../../../packages/core/src/types";
import { filterListing, isSensitivePath } from "./readguard";

/**
 * Faz 2 salt-okur yüzey. Ulaq'ın kendi tool registry'sinden seçilir;
 * araçlar burada yeniden yazılmaz.
 */
export const READ_ONLY_TOOLS = [
  "get_time",
  "get_weather",
  "get_currency",
  "get_system_status",
  "web_search",
  "list_files",
  "read_file",
  "memory",
  "skill_view",
  "cron",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOLS)[number];

/** Ulaq tool'larının yıkıcı eylemleri; MCP yüzeyinde kapatılır. */
const ALLOWED_ACTIONS: Record<string, string[] | undefined> = {
  memory: ["read"],
  cron: ["list"],
};

export interface Bridge {
  config: UlaqConfig;
  tools: ToolDef[];
  context: ToolContext;
}

/** Workspace sınırı: proje kökü ve ~/.ulaq dışına çıkılamaz. */
export function isInsideWorkspace(target: string, roots: string[]): boolean {
  let abs = resolve(target);
  // Gerçek yolu çöz (symlink kaçışını engelle); dosya yoksa mevcut en yakın ata üzerinden çöz.
  try {
    abs = existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    /* erişilemeyen yol: ham hâliyle devam */
  }
  return roots.some((root) => {
    let realRoot = root;
    try {
      realRoot = existsSync(root) ? realpathSync(root) : root;
    } catch {
      /* yut */
    }
    const r = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    return abs === realRoot || abs.startsWith(r);
  });
}

export function workspaceRoots(config: UlaqConfig): string[] {
  const roots = new Set<string>();
  roots.add(config.cwd ?? process.cwd());
  roots.add(ulaqHome());
  return [...roots];
}

export function createBridge(overrides: { cwd?: string } = {}): Bridge {
  const config = loadConfig({ cwd: overrides.cwd ?? process.cwd(), writeDefault: false });
  const workspace = overrides.cwd ?? config.cwd ?? process.cwd();
  const home = ulaqHome();
  const memory = new MemoryStore(home);
  const skills: SkillEntry[] = scanSkills(config.skillsDirs ?? []);

  // Ulaq'ın kendi registry'si: ikinci kez tool yazılmıyor.
  const all = createToolRegistry({ memory, skills, config });
  const tools = all.filter((t) => (READ_ONLY_TOOLS as readonly string[]).includes(t.name));

  const context: ToolContext = {
    cwd: workspace,
    sessionId: "librechat-mcp",
    botId: "ulaq",
    config,
    skills,
    memory,
    autoApprove: false,
    // Salt-okur yüzeyde onay akışı yok: hiçbir istek onaylanmaz.
    async requestApproval() {
      return { approved: false };
    },
  };

  return { config, tools, context };
}

/** Sır dosyası reddi: yol sızdırmayan sabit metin. */
export const SENSITIVE_REFUSAL =
  "Reddedildi: bu dosya/dizin gizli bilgi içerebileceği için köprüde okumaya kapalı " +
  "(.env, config.yaml, anahtar/parola dosyaları, .ssh vb.).";

/** Ulaq tool'unu güvenlik kurallarıyla çalıştırır. */
export async function callTool(
  bridge: Bridge,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = bridge.tools.find((t) => t.name === name);
  if (!tool) {
    return { output: `Bilinmeyen ya da izin verilmeyen araç: ${name}`, isError: true };
  }

  const allowed = ALLOWED_ACTIONS[name];
  if (allowed) {
    const action = String((args as Record<string, unknown>).action ?? "");
    if (!allowed.includes(action)) {
      return {
        output: `${name}: bu köprüde yalnızca ${allowed.join(", ")} eylemi açık (istenen: ${action || "yok"}).`,
        isError: true,
      };
    }
  }

  if (name === "read_file" || name === "list_files") {
    const roots = workspaceRoots(bridge.config);
    const raw = String(args.path ?? (name === "list_files" ? "." : ""));
    const target = resolve(bridge.context.cwd, raw || ".");
    if (!isInsideWorkspace(target, roots)) {
      return {
        output: `Workspace dışına erişim reddedildi: ${target}\nİzinli kökler: ${roots.join(", ")}`,
        isError: true,
      };
    }
    // Sır taşıyan dosyalar/dizinler: yol hiç araç katmanına ulaşmaz.
    if (isSensitivePath(target)) {
      return { output: SENSITIVE_REFUSAL, isError: true };
    }
  }

  try {
    const result = await tool.execute(args, bridge.context);
    // list_files çıktısında da sır dosyaları görünmesin.
    if (name === "list_files" && typeof result.output === "string") {
      const { output, hidden } = filterListing(result.output);
      if (hidden > 0) {
        const note = `(${hidden} hassas giriş gizlendi)`;
        return {
          ...result,
          output: output ? `${output}\n${note}` : note,
          summary: result.summary ? `${result.summary}, ${hidden} gizlendi` : result.summary,
        };
      }
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { output: `${name} çalıştırılamadı: ${message}`, isError: true };
  }
}
