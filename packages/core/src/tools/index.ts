import { createMemoryTool, type MemoryStore } from "../memory";
import { createBrowserTools } from "../browser";
import { createCronTool } from "../cron";
import { createSettingsTool } from "./settings";
import { createSkillViewTool, type SkillEntry } from "../skills";
import type { ToolDef } from "../types";
import { fileTools } from "./files";
import { terminalTool } from "./terminal";
import { webSearchTool } from "./web-search";

export interface ToolRegistryOptions {
  memory: MemoryStore;
  skills: SkillEntry[];
  config?: import("../config").UlaqConfig;
  /** skill_view başarıyla çağrıldığında kullanım sayacı için tetiklenir. */
  onSkillUse?: (skill: SkillEntry) => void;
}

/** Agent'ın kullanabileceği tüm tool'ları döndürür. */
export function createToolRegistry(opts: ToolRegistryOptions): ToolDef[] {
  const list: ToolDef[] = [
    ...fileTools(),
    terminalTool,
    webSearchTool,
    createMemoryTool(opts.memory),
    createSkillViewTool(opts.skills, opts.onSkillUse),
    createCronTool(),
    createSettingsTool(),
  ];
  // Tarayıcı backend'i seçili değilse tool'lar registry'ye hiç eklenmez.
  if (opts.config?.browser === "cloakbrowser") {
    list.push(...createBrowserTools());
  }
  return list;
}

export { fileTools, writeFileTool } from "./files";
export { terminalTool } from "./terminal";
export { webSearchTool, parseDuckDuckGoHtml } from "./web-search";
export { createSettingsTool } from "./settings";
export {
  createBrowserTools,
  BrowserManager,
  getBrowserManager,
  browserContextKey,
  browserLicenseKey,
} from "../browser";

/** Bot profilinin izin verdiği tool listesine göre süzer; "*" tüm tool'ları açar. */
export function filterToolsForProfile(tools: ToolDef[], allowed: string[]): ToolDef[] {
  if (allowed.includes("*")) return tools;
  const set = new Set(allowed);
  return tools.filter((t) => set.has(t.name));
}
