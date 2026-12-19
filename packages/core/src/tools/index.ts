import { createMemoryTool, type MemoryStore } from "../memory";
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
  /** skill_view başarıyla çağrıldığında kullanım sayacı için tetiklenir. */
  onSkillUse?: (skill: SkillEntry) => void;
}

/** Agent'ın kullanabileceği tüm tool'ları döndürür. */
export function createToolRegistry(opts: ToolRegistryOptions): ToolDef[] {
  return [
    ...fileTools(),
    terminalTool,
    webSearchTool,
    createMemoryTool(opts.memory),
    createSkillViewTool(opts.skills, opts.onSkillUse),
    createCronTool(),
    createSettingsTool(),
  ];
}

export { fileTools, writeFileTool } from "./files";
export { terminalTool } from "./terminal";
export { webSearchTool, parseDuckDuckGoHtml } from "./web-search";
export { createSettingsTool } from "./settings";
