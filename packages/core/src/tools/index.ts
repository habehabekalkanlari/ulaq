import { createMemoryTool, type MemoryStore } from "../memory";
import { createBrowserTools, createKitesurfBrowserOpenTool } from "../browser";
import { createCronTool } from "../cron";
import { createSettingsTool } from "./settings";
import { createSkillViewTool, type SkillEntry } from "../skills";
import type { ToolDef } from "../types";
import { createCodemodeTool, isCodemodeSafeTool } from "./codemode";
import { fileTools } from "./files";
import { terminalTool } from "./terminal";
import { webSearchTool } from "./web-search";
import { weatherTool } from "./weather";
import { mediaTool } from "./media";
import { currencyTool } from "./currency";
import { timeTool } from "./time";
import { systemStatusTool } from "./system";
import { quickNoteTool } from "./notes";
import { agentReachTool } from "./agent-reach";

/**
 * Sadece belirli bot profillerine atanabilen araçlar: araç adı -> izinli bot id'leri.
 * Bu araçlar "*" wildcard'ına dahil edilmez; profile açıkça yazılmalıdır.
 */
export const PROFILE_ONLY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  agent_reach: ["arastirmaci"],
};

export function isProfileOnlyTool(name: string): boolean {
  return Object.hasOwn(PROFILE_ONLY_TOOLS, name);
}

/** Profil-only araç yalnızca izinli bot id'sine atanabilir; diğer araçlar herkese açıktır. */
export function isToolAllowedForBot(name: string, botId: string): boolean {
  if (!Object.hasOwn(PROFILE_ONLY_TOOLS, name)) return true;
  return PROFILE_ONLY_TOOLS[name].includes(botId);
}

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
    weatherTool,
    mediaTool,
    currencyTool,
    timeTool,
    systemStatusTool,
    quickNoteTool,
    createMemoryTool(opts.memory),
    createSkillViewTool(opts.skills, opts.onSkillUse),
    createCronTool(),
    createSettingsTool(),
    agentReachTool,
  ];
  // Tarayıcı araçları: Playwright (sistem Chrome/Chromium) varsayılan açık (browser.enabled);
  // eski cloakbrowser sağlayıcısı seçiliyse de eklenir. Ekran görüntüsü ayrı izinle kapatılabilir.
  if (opts.config && (opts.config.browserEnabled !== false || opts.config.browser === "cloakbrowser")) {
    list.push(
      ...createBrowserTools(undefined, undefined, {
        screenshotEnabled: opts.config.browserScreenshotEnabled !== false,
      }),
    );
  } else {
    // Kitesurf CDP ile sayfa açma her zaman kullanılabilir; Kitesurf kapalıysa HTTP fetch'e düşer.
    list.push(createKitesurfBrowserOpenTool());
  }
  return list;
}

/** Tüm olası tool isimlerini döndürür (browser tool'ları dahil). */
export function allToolNames(): string[] {
  const base = [
    "read_file",
    "write_file",
    "list_files",
    "terminal",
    "web_search",
    "get_weather",
    "media_control",
    "get_currency",
    "get_time",
    "get_system_status",
    "quick_note",
    "memory",
    "skill_view",
    "cron",
    "settings",
    "delegate_task",
    "agent_reach",
  ];
  // Browser tool'ları da olası tool'lar arasında sayılır (backend kapalı olsa bile profilde seçilebilir).
  const browserTools = [
    "browser_open",
    "browser_read",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_screenshot",
  ];
  return [...base, ...browserTools];
}

export { fileTools, writeFileTool } from "./files";
export { terminalTool } from "./terminal";
export {
  webSearchTool,
  parseDuckDuckGoHtml,
  webSearch,
  webSearchImages,
  parseImageSearchResults,
  httpUrl,
} from "./web-search";
export { weatherTool } from "./weather";
export { mediaTool } from "./media";
export { currencyTool } from "./currency";
export { timeTool } from "./time";
export { systemStatusTool } from "./system";
export { quickNoteTool } from "./notes";
export { createSettingsTool } from "./settings";
export {
  createBrowserTools,
  createKitesurfBrowserOpenTool,
  BrowserManager,
  getBrowserManager,
  browserContextKey,
  browserLicenseKey,
} from "../browser";

/**
 * Bot profilinin izin verdiği tool listesine göre süzer. "*" tüm tool'ları açar;
 * profil-only tool'lar (ör. agent_reach) wildcard'a dahil değildir, açıkça yazılmalıdır.
 */
export function filterToolsForProfile(tools: ToolDef[], allowed: string[]): ToolDef[] {
  if (allowed.includes("*")) return tools.filter((t) => !isProfileOnlyTool(t.name));
  const set = new Set(allowed);
  return tools.filter((t) => set.has(t.name));
}

/**
 * Codemode açık profilde modele giden tool listesi: `exec_code` + kod içinden çağrılamayan
 * tool'lar (onay gerektirenler tek tek kalır). Salt-okunur tool'lar listeden çıkar, yalnızca
 * exec_code içinden çağrılabilir. Kapalıyken liste olduğu gibi döner.
 */
export function applyCodemode(tools: ToolDef[], enabled: boolean): ToolDef[] {
  if (!enabled) return tools;
  return [
    createCodemodeTool(tools.filter((t) => isCodemodeSafeTool(t))),
    ...tools.filter((t) => !isCodemodeSafeTool(t)),
  ];
}

export {
  EXEC_CODE_TOOL,
  createCodemodeTool,
  isCodemodeSafeTool,
  validateToolArgs,
} from "./codemode";
