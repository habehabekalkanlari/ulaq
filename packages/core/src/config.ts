import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";
import { setDisabledSkills } from "./skills/skillState";

export interface ModelEntry {
  id: string;
  label?: string;
  base_url: string;
  api_key?: string;
  /** config.yaml'daki api_key ${ENV} referansının ortam değişkeni adı (değer değil). */
  apiKeyEnv?: string;
  model?: string;
}

export interface UlaqConfig {
  home: string;
  cwd: string;
  base_url: string;
  api_key: string;
  model: string;
  models: ModelEntry[];
  port: number;
  maxTurns: number;
  subagentMaxTurns: number;
  terminalTimeoutMs: number;
  approvalMode: ApprovalMode;
  apiKeyEnv?: string;
  skillsDirs: string[];
  /** Arayüzden kapatılmış skill id'leri (config: skills.disabled); index'e girmez, yüklenmez. */
  skillsDisabled: string[];
  searchUrl?: string;
  /** Tur sonrası arka plan öğrenme incelemesi (hafıza/skill). */
  learning: boolean;
  /** Self-evolution: görev sonrası ders önerisi + onay kuyruğu (varsayılan açık). */
  evolution: EvolutionConfig;
  /** Zamanlı hafıza: görev/sohbet sonrası bilgi çıkarımı (varsayılan açık). */
  memory: MemoryConfig;
  /** Komut güvenliği / sandbox (varsayılan enabled=true, mode=normal). */
  sandbox: SandboxConfig;
  /** Yaklaşık bağlam penceresi (token tahmini); aşılmaya yaklaşınca eski turlar özetlenir. */
  contextLimit: number;
  /** Sıkıştırma eşiği (0-1): tahmini token > contextLimit * eşik olduğunda tetiklenir. */
  compactionThreshold: number;
  /** Ana model hata/limit verirse sırayla denenecek model id'leri. */
  fallback: string[];
  /** Başlangıçta bağlanılacak MCP sunucuları (stdio). */
  mcpServers: import("./mcp").McpServerConfig[];
  /** Sandbox ask onayından muaf MCP sunucu adları (config: mcp.auto_approve). */
  mcpAutoApprove: string[];
  /** Opsiyonel tarayıcı backend'i; varsayılan "none" (tool'lar görünmez). */
  browser: BrowserProvider;
  /** Playwright tarayıcı araçları açık mı (browser.enabled; varsayılan true). */
  browserEnabled: boolean;
  /** Tarayıcı headless modda açılsın mı (browser.headless; varsayılan true). */
  browserHeadless: boolean;
  /** browser_screenshot tool'u açık mı (varsayılan true). */
  browserScreenshotEnabled: boolean;
  /** Gemini Live sesli konuşma modeli (varsayılan: gemini-3.8-live). */
  liveModel: string;
  /** Gemini Live API anahtarı (ortam değişkeninden genişletilir, koda gömülmez). */
  geminiApiKey: string;
  geminiApiKeyEnv?: string;
  /** Telegram gateway ayarları (token + izinli kullanıcı id'leri). */
  telegram?: import("./telegram").TelegramConfig;
  telegramTokenEnv?: string;
  telegramAllowedUsers?: string[];
}

export type ApprovalMode = "ask" | "auto" | "deny";

/** Self-evolution ayarları (Faz 1: ders çıkarma + onay kuyruğu). */
export interface EvolutionConfig {
  /** Görev bitince modele ders sorulup öneri kuyruğuna yazılsın mı (varsayılan true). */
  enabled: boolean;
}

/** Zamanlı hafıza ayarları (memory_facts: görev/sohbet sonrası bilgi çıkarımı). */
export interface MemoryConfig {
  /** Görev/sohbet bitince modelden bilgi çıkarılsın mı (varsayılan true). */
  enabled: boolean;
}

export type SandboxMode = "strict" | "normal";

/** Komut güvenliği / sandbox ayarları (terminal taraması + yazma sınırı). */
export interface SandboxConfig {
  /** Tarama ve yazma sınırı açık mı (varsayılan true). */
  enabled: boolean;
  /** normal: ask kalıpları onaya düşer; strict: ask kalıpları da deny olur (varsayılan normal). */
  mode: SandboxMode;
}

export type BrowserProvider = "none" | "cloakbrowser";

export interface ResolvedModel {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

const DEFAULT_BASE_URL = "http://localhost:8080/v1";
const DEFAULT_MODEL = "local";
const DEFAULT_PORT = 4317;
export const MAX_TURNS = 25;
export const DEFAULT_CONTEXT_LIMIT = 8192;
export const DEFAULT_COMPACTION_THRESHOLD = 0.7;
export const DEFAULT_SUBAGENT_MAX_TURNS = 15;
export const DEFAULT_TERMINAL_TIMEOUT_MS = 30_000;
export const MAX_TERMINAL_TIMEOUT_MS = 120_000;
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask";
export const DEFAULT_BROWSER: BrowserProvider = "none";
export const DEFAULT_BROWSER_ENABLED = true;
export const DEFAULT_BROWSER_HEADLESS = true;
export const DEFAULT_BROWSER_SCREENSHOT_ENABLED = true;
export const DEFAULT_LIVE_MODEL = "gemini-3.8-live";
export const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function envRefName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^\s*\$\{([A-Za-z_][A-Za-z0-9_]*)\}\s*$/.exec(value);
  return m?.[1];
}

function parsePositiveInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function parseApprovalMode(value: unknown): ApprovalMode {
  if (value === "auto" || value === "deny" || value === "ask") return value;
  return DEFAULT_APPROVAL_MODE;
}

function parseBrowserProvider(value: unknown): BrowserProvider {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (v === "cloakbrowser" || v === "cloak") return "cloakbrowser";
  return DEFAULT_BROWSER;
}

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["true", "1", "yes", "on", "evet"].includes(v)) return true;
    if (["false", "0", "no", "off", "hayir", "hayır"].includes(v)) return false;
  }
  return fallback;
}

/** Proje kökündeki .env dosyasını (varsa) mevcut ortam değişkenlerini ezmeden yükler. */
export function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function expandEnv(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) =>
    process.env[name] ?? "",
  );
}

export function ulaqHome(): string {
  return process.env.ULAQ_HOME
    ? resolve(process.env.ULAQ_HOME)
    : join(homedir(), ".ulaq");
}

export function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, "skills"), { recursive: true });
}

export function defaultConfigText(): string {
  return `# Ulaq yapılandırması — OpenAI uyumlu her sağlayıcı çalışır.
# Yerel llama-server / Ollama / LM Studio veya BYOK (OpenAI, OpenRouter, ...).
base_url: http://localhost:8080/v1
model: local
# API anahtarı .env dosyasından gelir; burada ${"${ULAQ_API_KEY}"} olarak genişletilir.
api_key: \${ULAQ_API_KEY}

# Birden fazla model tanımlamak isterseniz (UI/CLI model seçicide görünür):
# models:
#   - id: local
#     label: Yerel llama-server
#     base_url: http://localhost:8080/v1
#     model: qwen3-8b
#   - id: gpt-4o-mini
#     label: OpenAI gpt-4o-mini
#     base_url: https://api.openai.com/v1
#     api_key: \${OPENAI_API_KEY}
#     model: gpt-4o-mini

port: ${DEFAULT_PORT}
# Arayüzden (Ayarlar > Skill'ler) kapatılan skill'ler; restart sonrası korunur.
# Kapalı skill ajanın index'ine girmez ve yüklenmez.
# skills:
#   disabled: []
# Tur sonrası arka plan öğrenme incelemesi (hafıza/skill güncelleme)
learning: true
# Self-evolution: görev sonrası ders önerisi onay kuyruğu (skill dosyasına onaysız dokunulmaz)
evolution:
  enabled: true
# Zamanlı hafıza: görev/sohbet sonrası bilgi çıkarımı (memory_facts)
memory:
  enabled: true
# Komut güvenliği / sandbox: tehlikeli komutları engeller, proje dışına yazmayı onaya düşürür
# mode: normal (ask kalıpları onay ister) | strict (ask kalıpları da engellenir)
sandbox:
  enabled: true
  mode: normal
# Agent tur bütçeleri, terminal zaman aşımı ve onay modu (ask | auto | deny)
# max_turns: 25
# subagent_max_turns: 15
# terminal_timeout_ms: 30000
# approval_mode: ask
# Bağlam penceresi (yaklaşık token) ve sıkıştırma eşiği
# context_limit: 8192
# compaction_threshold: 0.75
# Ana model hata/limit verirse sırayla denenecek model id'leri:
# fallback:
#   - ollama
#   - gpt-4o-mini
# MCP sunucuları (stdio, JSON-RPC). Süreçler lazy başlar; boşta 5 dk sonra kapanır,
# çökerse bir kez yeniden başlatılır. Araçlar mcp_<sunucu>_<araç> adıyla görünür ve
# sandbox ask onayına düşer; mcp.auto_approve onay istemeyecek sunucuları listeler.
# mcp:
#   auto_approve: []
#   servers:
#     context7:
#       command: npx
#       args: ["-y", "@upstash/context7-mcp"]
#       enabled: false
# Eski biçim (mcp_servers listesi) da desteklenir:
# mcp_servers:
#   - name: dosyalar
#     command: npx
#     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
# Gemini Live sesli konuşma (WebSocket). Anahtar \${GEMINI_API_KEY} olarak genişletilir.
# API anahtarını buraya yazmayın; .env veya ortam değişkeninden gelir.
# live_model: gemini-3.8-live
# gemini_api_key: \${GEMINI_API_KEY}
# Telegram gateway (ulaq gateway): token + izinli kullanıcı id'leri
# telegram:
#   token: \${ULAQ_TELEGRAM_TOKEN}
#   allowed_users: [123456789]
# search_url: http://localhost:8888   # isteğe bağlı SearXNG adresi
# Tarayıcı araçları (Playwright + sistemde kurulu Chrome/Chromium; tarayıcı indirilmez)
# browser.enabled: araçlar modele görünür mü (varsayılan true)
# browser.headless: görünmez pencere (varsayılan true)
# browser: none   # isteğe bağlı sağlayıcı: cloakbrowser (lisans) | none
# Lisans anahtarı CLOAKBROWSER_LICENSE_KEY ortam değişkeninden okunur, dosyaya yazılmaz.
# browser:
#   enabled: true
#   headless: true
# browser_headless: true
# browser_screenshot_enabled: true
`;
}

/** ~/.ulaq/config.yaml dosyasını okur; yoksa varsayılanı yazar. */
export function loadConfig(opts: { cwd?: string; writeDefault?: boolean } = {}): UlaqConfig {
  const cwd = resolve(opts.cwd ?? process.cwd());
  loadDotEnv(join(cwd, ".env"));
  const home = ulaqHome();
  ensureHome(home);
  const configFile = process.env.ULAQ_CONFIG
    ? resolve(process.env.ULAQ_CONFIG)
    : join(home, "config.yaml");

  if (!existsSync(configFile) && opts.writeDefault !== false) {
    writeFileSync(configFile, defaultConfigText());
  }

  let raw: Record<string, any> = {};
  if (existsSync(configFile)) {
    const parsed = parseYaml(readFileSync(configFile, "utf8"));
    if (parsed && typeof parsed === "object") raw = parsed as Record<string, any>;
  }

  const rawApiKeyEnv = envRefName(raw.api_key);
  const baseUrl = expandEnv(String(raw.base_url ?? DEFAULT_BASE_URL)).replace(/\/+$/, "");
  const apiKey =
    expandEnv(raw.api_key !== undefined ? String(raw.api_key) : "") ||
    process.env.ULAQ_API_KEY ||
    process.env.OPENAI_API_KEY ||
    "";
  const model = String(raw.model ?? DEFAULT_MODEL);

  const models: ModelEntry[] = [];
  if (Array.isArray(raw.models)) {
    for (const m of raw.models) {
      if (!m || typeof m !== "object" || !m.id) continue;
      models.push({
        id: String(m.id),
        label: m.label ? String(m.label) : undefined,
        base_url: expandEnv(String(m.base_url ?? baseUrl)).replace(/\/+$/, ""),
        api_key: m.api_key !== undefined ? expandEnv(String(m.api_key)) : undefined,
        apiKeyEnv: envRefName(m.api_key),
        model: m.model ? String(m.model) : undefined,
      });
    }
  }
  if (models.length === 0) {
    models.push({ id: model, base_url: baseUrl, api_key: apiKey, apiKeyEnv: rawApiKeyEnv, model });
  } else if (!models.some((m) => m.id === model)) {
    models.unshift({ id: model, base_url: baseUrl, api_key: apiKey, apiKeyEnv: rawApiKeyEnv, model });
  }

  const portEnv = process.env.ULAQ_PORT !== undefined ? Number(process.env.ULAQ_PORT) : NaN;
  const port = Number.isFinite(portEnv) && portEnv >= 0 ? portEnv : Number(raw.port ?? DEFAULT_PORT) || DEFAULT_PORT;

  const skillsDirs = [join(home, "skills")];
  const projectSkills = join(cwd, "skills");
  if (existsSync(projectSkills)) skillsDirs.push(projectSkills);

  const rawSkills =
    raw.skills && typeof raw.skills === "object" && !Array.isArray(raw.skills)
      ? (raw.skills as Record<string, unknown>)
      : {};
  const rawSkillsDisabled = Array.isArray(rawSkills.disabled)
    ? rawSkills.disabled
    : Array.isArray(raw.skills_disabled)
      ? raw.skills_disabled
      : [];
  const skillsDisabled = [
    ...new Set(rawSkillsDisabled.map((x: unknown) => String(x ?? "").trim()).filter(Boolean)),
  ];
  // Kapalı liste config'in parçası: yüklenir yüklenmez statik tarama ve dinamik index uygular.
  setDisabledSkills(skillsDisabled);

  const rawLearning = raw.learning;
  const learning =
    rawLearning === undefined
      ? true
      : !(
          rawLearning === false ||
          rawLearning === 0 ||
          rawLearning === "0" ||
          rawLearning === "false" ||
          rawLearning === "no" ||
          rawLearning === "off" ||
          rawLearning === "hayir"
        );

  const evolutionEnabledRaw =
    raw.evolution && typeof raw.evolution === "object" && !Array.isArray(raw.evolution)
      ? (raw.evolution as Record<string, unknown>).enabled
      : undefined;
  const evolution: EvolutionConfig = {
    enabled: parseBool(evolutionEnabledRaw ?? raw.evolution_enabled, true),
  };
  const memoryEnabledRaw =
    raw.memory && typeof raw.memory === "object" && !Array.isArray(raw.memory)
      ? (raw.memory as Record<string, unknown>).enabled
      : undefined;
  const memory: MemoryConfig = {
    enabled: parseBool(memoryEnabledRaw ?? raw.memory_enabled, true),
  };
  const sandboxModeRaw =
    raw.sandbox && typeof raw.sandbox === "object" && !Array.isArray(raw.sandbox)
      ? (raw.sandbox as Record<string, unknown>).mode
      : raw.sandbox_mode;
  const sandboxModeValue = String(sandboxModeRaw ?? "").trim().toLowerCase();
  const sandbox: SandboxConfig = {
    enabled: parseBool(
      raw.sandbox && typeof raw.sandbox === "object" && !Array.isArray(raw.sandbox)
        ? (raw.sandbox as Record<string, unknown>).enabled
        : raw.sandbox_enabled,
      true,
    ),
    mode: sandboxModeValue === "strict" ? "strict" : "normal",
  };

  const contextLimitNum = Number(raw.context_limit ?? DEFAULT_CONTEXT_LIMIT);
  const contextLimit =
    Number.isFinite(contextLimitNum) && contextLimitNum > 0
      ? Math.floor(contextLimitNum)
      : DEFAULT_CONTEXT_LIMIT;
  const thresholdNum = Number(raw.compaction_threshold ?? DEFAULT_COMPACTION_THRESHOLD);
  const compactionThreshold =
    Number.isFinite(thresholdNum) && thresholdNum > 0 && thresholdNum < 1
      ? thresholdNum
      : DEFAULT_COMPACTION_THRESHOLD;
  const fallback: string[] = Array.isArray(raw.fallback)
    ? raw.fallback.map((x: any) => String(x ?? "").trim()).filter(Boolean)
    : [];
  const rawMcp = raw.mcp && typeof raw.mcp === "object" && !Array.isArray(raw.mcp)
    ? (raw.mcp as Record<string, unknown>)
    : {};
  const legacyMcp = parseMcpServers(raw.mcp_servers);
  const mapMcp = parseMcpServers(rawMcp.servers);
  // Yeni mcp.servers haritası aynı adlı eski kaydı ezer; sıra korunur.
  const mergedMcp = [...legacyMcp];
  for (const srv of mapMcp) {
    const idx = mergedMcp.findIndex((s) => s.name === srv.name);
    if (idx >= 0) mergedMcp[idx] = srv;
    else mergedMcp.push(srv);
  }
  const mcpServers = mergedMcp;
  const mcpAutoApproveRaw = Array.isArray(rawMcp.auto_approve)
    ? rawMcp.auto_approve
    : Array.isArray(raw.mcp_auto_approve)
      ? raw.mcp_auto_approve
      : [];
  const mcpAutoApprove = [
    ...new Set(
      mcpAutoApproveRaw.map((x: unknown) => String(x ?? "").trim()).filter(Boolean),
    ),
  ];
  const rawGeminiKeyEnv = envRefName(raw.gemini_api_key);
  const geminiApiKey =
    expandEnv(raw.gemini_api_key !== undefined ? String(raw.gemini_api_key) : "").trim() ||
    (process.env.GEMINI_API_KEY ?? "").trim() ||
    (process.env.GOOGLE_API_KEY ?? "").trim();
  const geminiApiKeyEnv =
    rawGeminiKeyEnv ??
    (process.env.GEMINI_API_KEY ? "GEMINI_API_KEY" : process.env.GOOGLE_API_KEY ? "GOOGLE_API_KEY" : undefined);
  const liveModelRaw = String(raw.live_model ?? raw.gemini_live_model ?? "").trim();
  const liveModel = liveModelRaw || DEFAULT_LIVE_MODEL;
  const rawBrowser = raw.browser;
  const browserRawIsMap = Boolean(
    rawBrowser && typeof rawBrowser === "object" && !Array.isArray(rawBrowser),
  );
  const browser = parseBrowserProvider(
    browserRawIsMap ? (rawBrowser as Record<string, unknown>).provider : rawBrowser,
  );
  const browserEnabledRaw = browserRawIsMap
    ? (rawBrowser as Record<string, unknown>).enabled
    : raw.browser_enabled;
  const browserEnabled = parseBool(browserEnabledRaw, DEFAULT_BROWSER_ENABLED);
  const nestedHeadless = browserRawIsMap
    ? (rawBrowser as Record<string, unknown>).headless
    : undefined;
  const browserHeadless = parseBool(
    nestedHeadless ?? raw.browser_headless,
    DEFAULT_BROWSER_HEADLESS,
  );
  const browserScreenshotEnabled = parseBool(
    raw.browser_screenshot_enabled,
    DEFAULT_BROWSER_SCREENSHOT_ENABLED,
  );

  let telegram: import("./telegram").TelegramConfig | undefined;
  let telegramTokenEnv: string | undefined;
  let telegramAllowedUsers: string[] = [];
  if (raw.telegram && typeof raw.telegram === "object" && !Array.isArray(raw.telegram)) {
    const tg = raw.telegram as Record<string, unknown>;
    telegramTokenEnv = envRefName(tg.token);
    const token = typeof tg.token === "string" ? expandEnv(tg.token).trim() : "";
    const allowedRaw = Array.isArray(tg.allowed_users)
      ? tg.allowed_users
      : Array.isArray(tg.allowedUsers)
        ? tg.allowedUsers
        : [];
    telegramAllowedUsers = [
      ...new Set(allowedRaw.map((x: unknown) => String(x ?? "").trim()).filter(Boolean)),
    ];
    if (token) telegram = { token, allowedUsers: telegramAllowedUsers };
  }

  return {
    home,
    cwd,
    base_url: baseUrl,
    api_key: apiKey,
    apiKeyEnv: rawApiKeyEnv,
    model,
    models,
    port,
    maxTurns: parsePositiveInt(raw.max_turns, MAX_TURNS, 1, 1000),
    subagentMaxTurns: parsePositiveInt(
      raw.subagent_max_turns,
      DEFAULT_SUBAGENT_MAX_TURNS,
      1,
      1000,
    ),
    terminalTimeoutMs: parsePositiveInt(
      raw.terminal_timeout_ms,
      DEFAULT_TERMINAL_TIMEOUT_MS,
      1000,
      MAX_TERMINAL_TIMEOUT_MS,
    ),
    approvalMode: parseApprovalMode(raw.approval_mode),
    skillsDirs,
    skillsDisabled,
    searchUrl: raw.search_url ? expandEnv(String(raw.search_url)) : undefined,
    learning,
    evolution,
    memory,
    sandbox,
    contextLimit,
    compactionThreshold,
    fallback,
    mcpServers,
    mcpAutoApprove,
    browser,
    browserEnabled,
    browserHeadless,
    browserScreenshotEnabled,
    liveModel,
    geminiApiKey,
    geminiApiKeyEnv,
    telegram,
    telegramTokenEnv,
    telegramAllowedUsers,
  };
}

/** config'deki mcp_servers listesini (veya ad→tanım eşlemesini) doğrular. */
export function parseMcpServers(raw: unknown): import("./mcp").McpServerConfig[] {
  const out: import("./mcp").McpServerConfig[] = [];
  if (!raw) return out;
  let entries: any[] = [];
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (typeof raw === "object") {
    entries = Object.entries(raw as Record<string, unknown>).flatMap(([name, value]) => {
      if (typeof value === "string") return [{ name, command: value }];
      if (value && typeof value === "object") return [{ name, ...(value as Record<string, unknown>) }];
      return [];
    });
  }
  let index = 0;
  const usedNames = new Map<string, number>();
  for (const item of entries) {
    index += 1;
    if (!item || typeof item !== "object") continue;
    const command = typeof item.command === "string" ? item.command.trim() : "";
    if (!command) continue;
    let name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : basename(command) || `mcp-${index}`;
    const seenCount = usedNames.get(name) ?? 0;
    usedNames.set(name, seenCount + 1);
    if (seenCount > 0) name = `${name}-${seenCount + 1}`;
    const args = Array.isArray(item.args) ? item.args.map((a: unknown) => String(a)) : [];
    let env: Record<string, string> | undefined;
    if (item.env && typeof item.env === "object" && !Array.isArray(item.env)) {
      env = {};
      for (const [k, v] of Object.entries(item.env as Record<string, unknown>)) {
        env[k] = String(v);
      }
    }
    const entryOut: import("./mcp").McpServerConfig = {
      name,
      command,
      args,
      env,
      cwd: typeof item.cwd === "string" ? item.cwd : undefined,
    };
    if (typeof item.enabled === "boolean") entryOut.enabled = item.enabled;
    out.push(entryOut);
  }
  return out;
}

/** İstenen model + fallback listesini (verilmezse config fallback) sıraya koyar. */
export function buildFallbackChain(
  config: UlaqConfig,
  modelId?: string,
  fallbackIds?: string[],
): ResolvedModel[] {
  const primary = resolveModel(config, modelId);
  const chain: ResolvedModel[] = [primary];
  for (const id of fallbackIds ?? config.fallback) {
    if (!id) continue;
    if (id === primary.id) continue;
    try {
      const candidate = resolveModel(config, id);
      const duplicate = chain.some(
        (c) =>
          c.id === candidate.id ||
          (c.baseUrl === candidate.baseUrl && c.model === candidate.model),
      );
      if (!duplicate) chain.push(candidate);
    } catch {
      /* bilinmeyen fallback id'si yok sayılır */
    }
  }
  return chain;
}

export function resolveModel(config: UlaqConfig, id?: string): ResolvedModel {
  const wanted = id || config.model;
  const entry = config.models.find((m) => m.id === wanted);
  if (entry) {
    return {
      id: entry.id,
      label: entry.label ?? entry.id,
      baseUrl: entry.base_url,
      apiKey: entry.api_key ?? config.api_key,
      model: entry.model ?? entry.id,
    };
  }
  if (config.models.length === 1 && config.models[0].id === config.model) {
    // tek model tanımlıysa bilinmeyen id'yi aynı uç noktaya yönlendir
    return {
      id: wanted,
      label: wanted,
      baseUrl: config.base_url,
      apiKey: config.api_key,
      model: wanted,
    };
  }
  throw new Error(`Bilinmeyen model: ${wanted}. Tanımlı modeller: ${config.models.map((m) => m.id).join(", ")}`);
}

export function publicModels(config: UlaqConfig) {
  return config.models.map((m) => ({
    id: m.id,
    label: m.label ?? m.id,
    base_url: m.base_url,
    model: m.model ?? m.id,
    apiKeyEnv: m.apiKeyEnv,
    apiKeyConfigured: Boolean(m.api_key || config.api_key),
  }));
}

/** Config dosyasının yolu (ULAQ_CONFIG ortam değişkeni varsa onu kullanır). */
export function configFilePath(config: UlaqConfig): string {
  return process.env.ULAQ_CONFIG
    ? resolve(process.env.ULAQ_CONFIG)
    : join(config.home, "config.yaml");
}

/**
 * Arayüzden gelen ayarları doğrular, ~/.ulaq/config.yaml dosyasına yazar ve
 * çalışan config nesnesini yerinde günceller (sunucu yeniden başlatılmaz).
 * Bilinmeyen alanlar yok sayılır; en az bir geçerli alan gerekir.
 * API anahtarları yalnızca ${ENV} referansı olarak yazılır; değerleri dosyaya
 * veya yanıtlara asla konmaz.
 */
export function saveConfigSettings(config: UlaqConfig, patch: Record<string, unknown>): void {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Geçersiz ayar gövdesi");
  }

  const file = configFilePath(config);
  const doc = existsSync(file)
    ? parseDocument(readFileSync(file, "utf8"))
    : parseDocument(defaultConfigText());
  if (doc.errors.length > 0) {
    throw new Error("config.yaml ayrıştırılamadı");
  }
  const currentRaw = ((doc.toJS() ?? {}) as Record<string, any>) || {};
  const oldBaseUrl = config.base_url;

  const next: {
    model?: string;
    models?: import("./config").ModelEntry[];
    rawModels?: Record<string, unknown>[];
    fallback?: string[];
    contextLimit?: number;
    compactionThreshold?: number;
    learning?: boolean;
    evolution?: EvolutionConfig;
    memory?: MemoryConfig;
    sandbox?: SandboxConfig;
    baseUrl?: string;
    port?: number;
    searchUrl?: string | null;
    maxTurns?: number;
    subagentMaxTurns?: number;
    terminalTimeoutMs?: number;
    approvalMode?: ApprovalMode;
    apiKeyEnv?: string | null;
    mcpServers?: import("./mcp").McpServerConfig[];
    rawMcpServers?: Record<string, unknown>[];
    skillsDisabled?: string[];
    telegram?: import("./telegram").TelegramConfig | null;
    telegramTokenEnv?: string | null;
    telegramAllowedUsers?: string[];
    rawTelegram?: Record<string, unknown> | null;
    browser?: BrowserProvider;
    browserEnabled?: boolean;
    browserHeadless?: boolean;
    browserScreenshotEnabled?: boolean;
    liveModel?: string;
    geminiApiKeyEnv?: string | null;
  } = {};

  const hasOwn = (obj: Record<string, unknown>, key: string) =>
    Object.prototype.hasOwnProperty.call(obj, key);
  const pick = (...keys: string[]): { found: boolean; value: unknown } => {
    for (const k of keys) {
      if (hasOwn(patch, k) && patch[k] !== undefined) return { found: true, value: patch[k] };
    }
    return { found: false, value: undefined };
  };

  // ---- models (ekleme/silme/güncelleme) ----
  if (hasOwn(patch, "models") && patch.models !== undefined) {
    if (!Array.isArray(patch.models) || patch.models.length === 0) {
      throw new Error("models en az bir model içermeli");
    }
    const existingRaw = Array.isArray(currentRaw.models) ? currentRaw.models : [];
    const seen = new Set<string>();
    const rawModels: Record<string, unknown>[] = [];
    const liveModels: ModelEntry[] = [];
    for (const item of patch.models) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Her model bir nesne olmalı");
      }
      const rawItem = item as Record<string, unknown>;
      const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
      if (!id) throw new Error("Model id boş olamaz");
      if (seen.has(id)) throw new Error(`Tekrarlanan model id: ${id}`);
      seen.add(id);
      const baseUrlRaw = typeof rawItem.base_url === "string" ? rawItem.base_url.trim() : "";
      if (!baseUrlRaw) throw new Error(`Model base_url gerekli: ${id}`);
      if (!/^https?:\/\//i.test(baseUrlRaw)) {
        throw new Error(`Model base_url http(s) adresi olmalı: ${id}`);
      }
      const baseUrl = baseUrlRaw.replace(/\/+$/, "");
      const label = typeof rawItem.label === "string" && rawItem.label.trim()
        ? rawItem.label.trim()
        : undefined;
      const modelName = typeof rawItem.model === "string" && rawItem.model.trim()
        ? rawItem.model.trim()
        : undefined;
      if (hasOwn(rawItem, "model") && rawItem.model !== undefined && !modelName) {
        throw new Error(`Model adı boş olamaz: ${id}`);
      }
      if (hasOwn(rawItem, "label") && rawItem.label !== undefined && typeof rawItem.label !== "string") {
        throw new Error(`Model etiketi metin olmalı: ${id}`);
      }

      const oldRaw = existingRaw.find(
        (m: any) => m && typeof m === "object" && String(m.id) === id,
      ) as Record<string, unknown> | undefined;
      const oldLive = config.models.find((m) => m.id === id);

      let rawApiKey: string | undefined;
      let liveEnv: string | undefined;
      let explicitEnv: string | null | undefined;
      if (hasOwn(rawItem, "apiKeyEnv")) {
        const val = rawItem.apiKeyEnv;
        if (val === null || val === "") {
          explicitEnv = null;
        } else if (typeof val === "string" && ENV_NAME_RE.test(val.trim())) {
          explicitEnv = val.trim();
        } else {
          throw new Error(`Geçersiz ortam değişkeni adı (${id}): ${String(val)}`);
        }
      }

      if (explicitEnv === null) {
        rawApiKey = undefined;
        liveEnv = undefined;
      } else if (typeof explicitEnv === "string") {
        rawApiKey = `\${${explicitEnv}}`;
        liveEnv = explicitEnv;
      } else if (oldRaw && oldRaw.api_key !== undefined) {
        rawApiKey = String(oldRaw.api_key);
        liveEnv = envRefName(rawApiKey);
      } else if (oldLive?.apiKeyEnv && oldRaw) {
        rawApiKey = `\${${oldLive.apiKeyEnv}}`;
        liveEnv = oldLive.apiKeyEnv;
      } else {
        rawApiKey = undefined;
        liveEnv = undefined;
      }

      const rawEntry: Record<string, unknown> = {
        id,
        ...(label ? { label } : {}),
        base_url: baseUrl,
        ...(rawApiKey !== undefined ? { api_key: rawApiKey } : {}),
        ...(modelName ? { model: modelName } : {}),
      };
      rawModels.push(rawEntry);

      const liveApiKey =
        rawApiKey !== undefined
          ? expandEnv(rawApiKey)
          : explicitEnv === null
            ? ""
            : oldLive?.api_key;
      liveModels.push({
        id,
        label,
        base_url: baseUrl,
        api_key: liveApiKey,
        apiKeyEnv: liveEnv,
        model: modelName,
      });
    }
    next.models = liveModels;
    next.rawModels = rawModels;
  }

  const modelIds = (next.models ?? config.models).map((m) => m.id);
  if (next.models && !hasOwn(patch, "model")) {
    if (!modelIds.includes(config.model)) {
      next.model = modelIds[0];
    } else if (String(currentRaw.model ?? "") !== config.model) {
      // Programatik test/başlangıç config'i dosyadaki modelden farklıysa dosyayı canlıyla hizala.
      next.model = config.model;
    }
  }
  if (next.models && !hasOwn(patch, "fallback")) {
    const filtered = config.fallback.filter((id) => modelIds.includes(id));
    if (filtered.length !== config.fallback.length) next.fallback = filtered;
  }

  if (hasOwn(patch, "model") && patch.model !== undefined) {
    if (typeof patch.model !== "string" || !patch.model.trim()) {
      throw new Error("model boş olamaz");
    }
    const id = patch.model.trim();
    if (!modelIds.includes(id)) {
      throw new Error(`Bilinmeyen model: ${id}`);
    }
    next.model = id;
  }

  if (hasOwn(patch, "fallback") && patch.fallback !== undefined) {
    if (!Array.isArray(patch.fallback)) {
      throw new Error("fallback bir model id listesi olmalı");
    }
    const list: string[] = [];
    for (const raw of patch.fallback) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("fallback model id'leri boş olamaz");
      }
      const id = raw.trim();
      if (!modelIds.includes(id)) {
        throw new Error(`Bilinmeyen model: ${id}`);
      }
      if (!list.includes(id)) list.push(id);
    }
    next.fallback = list;
  }

  const limitPick = pick("contextLimit", "context_limit");
  if (limitPick.found) {
    const raw = limitPick.value;
    const n =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : NaN;
    if (!Number.isFinite(n) || n < 1) {
      throw new Error("context_limit pozitif bir sayı olmalı");
    }
    next.contextLimit = Math.floor(n);
  }

  const thresholdPick = pick("compactionThreshold", "compaction_threshold");
  if (thresholdPick.found) {
    const raw = thresholdPick.value;
    const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
    if (!Number.isFinite(n) || n <= 0 || n >= 1) {
      throw new Error("compaction_threshold 0 ile 1 arasında bir sayı olmalı");
    }
    next.compactionThreshold = n;
  }

  if (hasOwn(patch, "learning") && patch.learning !== undefined) {
    if (typeof patch.learning !== "boolean") {
      throw new Error("learning true/false olmalı");
    }
    next.learning = patch.learning;
  }

  const evolutionPick = pick("evolution", "evolutionEnabled", "evolution_enabled");
  if (evolutionPick.found) {
    let rawEvo = evolutionPick.value;
    if (rawEvo && typeof rawEvo === "object" && !Array.isArray(rawEvo)) {
      rawEvo = (rawEvo as Record<string, unknown>).enabled;
    }
    if (typeof rawEvo !== "boolean") {
      throw new Error("evolution.enabled true/false olmalı");
    }
    next.evolution = { enabled: rawEvo };
  }

  const memoryPick = pick("memory", "memoryEnabled", "memory_enabled");
  if (memoryPick.found) {
    let rawMem = memoryPick.value;
    if (rawMem && typeof rawMem === "object" && !Array.isArray(rawMem)) {
      rawMem = (rawMem as Record<string, unknown>).enabled;
    }
    if (typeof rawMem !== "boolean") {
      throw new Error("memory.enabled true/false olmalı");
    }
    next.memory = { enabled: rawMem };
  }

  const sandboxPick = pick("sandbox", "sandboxEnabled", "sandbox_enabled");
  const sandboxModePick = pick("sandboxMode", "sandbox_mode");
  if (sandboxPick.found || sandboxModePick.found) {
    let rawSb = sandboxPick.value;
    let rawSbMode: unknown;
    if (rawSb && typeof rawSb === "object" && !Array.isArray(rawSb)) {
      rawSbMode = (rawSb as Record<string, unknown>).mode;
      rawSb = (rawSb as Record<string, unknown>).enabled;
    }
    if (sandboxModePick.found) rawSbMode = sandboxModePick.value;
    const current: SandboxConfig = config.sandbox ?? { enabled: true, mode: "normal" };
    let enabled = current.enabled;
    let mode = current.mode;
    if (sandboxPick.found) {
      if (typeof rawSb !== "boolean") throw new Error("sandbox.enabled true/false olmalı");
      enabled = rawSb;
    }
    if (rawSbMode !== undefined) {
      const m = String(rawSbMode ?? "").trim().toLowerCase();
      if (m !== "strict" && m !== "normal") throw new Error("sandbox.mode strict veya normal olmalı");
      mode = m;
    }
    next.sandbox = { enabled, mode };
  }

  const baseUrlPick = pick("baseUrl", "base_url");
  if (baseUrlPick.found) {
    if (typeof baseUrlPick.value !== "string" || !baseUrlPick.value.trim()) {
      throw new Error("base_url boş olamaz");
    }
    const value = baseUrlPick.value.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(value)) {
      throw new Error("base_url http(s) adresi olmalı");
    }
    next.baseUrl = value;
  }

  if (hasOwn(patch, "port") && patch.port !== undefined) {
    const raw = patch.port;
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new Error("port 0-65535 arası bir tam sayı olmalı");
    }
    next.port = n;
  }

  const searchPick = pick("searchUrl", "search_url");
  if (searchPick.found) {
    if (searchPick.value === null || searchPick.value === "") {
      next.searchUrl = null;
    } else if (typeof searchPick.value !== "string" || !/^https?:\/\//i.test(searchPick.value.trim())) {
      throw new Error("search_url http(s) adresi olmalı");
    } else {
      next.searchUrl = searchPick.value.trim().replace(/\/+$/, "");
    }
  }

  const maxTurnsPick = pick("maxTurns", "max_turns");
  if (maxTurnsPick.found) {
    const n = Number(maxTurnsPick.value);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new Error("max_turns 1-1000 arası bir tam sayı olmalı");
    }
    next.maxTurns = n;
  }

  const subPick = pick("subagentMaxTurns", "subagent_max_turns");
  if (subPick.found) {
    const n = Number(subPick.value);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new Error("subagent_max_turns 1-1000 arası bir tam sayı olmalı");
    }
    next.subagentMaxTurns = n;
  }

  const termPick = pick("terminalTimeoutMs", "terminal_timeout_ms");
  if (termPick.found) {
    const n = Number(termPick.value);
    if (!Number.isInteger(n) || n < 1000 || n > MAX_TERMINAL_TIMEOUT_MS) {
      throw new Error(`terminal_timeout_ms 1000-${MAX_TERMINAL_TIMEOUT_MS} arası bir tam sayı olmalı`);
    }
    next.terminalTimeoutMs = n;
  }

  const approvalPick = pick("approvalMode", "approval_mode");
  if (approvalPick.found) {
    if (approvalPick.value !== "ask" && approvalPick.value !== "auto" && approvalPick.value !== "deny") {
      throw new Error("approval_mode ask, auto veya deny olmalı");
    }
    next.approvalMode = approvalPick.value;
  }

  const liveModelPick = pick("liveModel", "live_model");
  if (liveModelPick.found) {
    if (typeof liveModelPick.value !== "string" || !liveModelPick.value.trim()) {
      throw new Error("live_model boş olamaz");
    }
    next.liveModel = liveModelPick.value.trim();
  }

  const geminiEnvPick = pick("geminiApiKeyEnv", "gemini_api_key_env");
  if (geminiEnvPick.found) {
    if (geminiEnvPick.value === null || geminiEnvPick.value === "") {
      next.geminiApiKeyEnv = null;
    } else if (
      typeof geminiEnvPick.value !== "string" ||
      !ENV_NAME_RE.test(geminiEnvPick.value.trim())
    ) {
      throw new Error("Geçersiz Gemini ortam değişkeni adı");
    } else {
      next.geminiApiKeyEnv = geminiEnvPick.value.trim();
    }
  }

  const apiEnvPick = pick("apiKeyEnv", "api_key_env");
  if (apiEnvPick.found) {
    if (apiEnvPick.value === null || apiEnvPick.value === "") {
      next.apiKeyEnv = null;
    } else if (typeof apiEnvPick.value !== "string" || !ENV_NAME_RE.test(apiEnvPick.value.trim())) {
      throw new Error("Geçersiz ortam değişkeni adı");
    } else {
      next.apiKeyEnv = apiEnvPick.value.trim();
    }
  }

  // ---- mcp_servers ----
  const mcpPick = pick("mcpServers", "mcp_servers");
  if (mcpPick.found) {
    if (!Array.isArray(mcpPick.value)) {
      throw new Error("mcp_servers bir liste olmalı");
    }
    const rawList: Record<string, unknown>[] = [];
    for (const item of mcpPick.value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Her MCP sunucusu bir nesne olmalı");
      }
      const entry = item as Record<string, unknown>;
      const command = typeof entry.command === "string" ? entry.command.trim() : "";
      if (!command) throw new Error("MCP sunucusu için command gerekli");
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : basename(command);
      if (hasOwn(entry, "args") && entry.args !== undefined && !Array.isArray(entry.args)) {
        throw new Error(`MCP args listesi olmalı: ${name}`);
      }
      const args = Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [];
      let env: Record<string, string> | undefined;
      if (entry.env !== undefined) {
        if (!entry.env || typeof entry.env !== "object" || Array.isArray(entry.env)) {
          throw new Error(`MCP env nesnesi olmalı: ${name}`);
        }
        env = {};
        for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
          env[k] = String(v);
        }
      } else {
        // Arayüz env değerlerini görmez; mevcut sunucunun env'i korunur.
        const old = config.mcpServers.find((s) => s.name === name);
        if (old?.env) env = old.env;
      }
      const cwd = typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : undefined;
      const rawEntry: Record<string, unknown> = {
        name,
        command,
        args,
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
        ...(cwd ? { cwd } : {}),
      };
      rawList.push(rawEntry);
    }
    const parsed = parseMcpServers(rawList);
    next.mcpServers = parsed;
    next.rawMcpServers = rawList;
  }

  const browserPick = pick("browser");
  if (browserPick.found) {
    const val = browserPick.value;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      if (rec.enabled !== undefined) {
        if (typeof rec.enabled !== "boolean") throw new Error("browser.enabled true/false olmalı");
        next.browserEnabled = rec.enabled;
      }
      if (rec.headless !== undefined) {
        if (typeof rec.headless !== "boolean") throw new Error("browser_headless true/false olmalı");
        next.browserHeadless = rec.headless;
      }
      if (rec.provider !== undefined) {
        if (rec.provider !== "none" && rec.provider !== "cloakbrowser") {
          throw new Error("browser none veya cloakbrowser olmalı");
        }
        next.browser = rec.provider;
      }
    } else {
      if (val !== "none" && val !== "cloakbrowser") {
        throw new Error("browser none veya cloakbrowser olmalı");
      }
      next.browser = val;
    }
  }

  const browserEnabledPick = pick("browserEnabled", "browser_enabled");
  if (browserEnabledPick.found) {
    if (typeof browserEnabledPick.value !== "boolean") {
      throw new Error("browser.enabled true/false olmalı");
    }
    next.browserEnabled = browserEnabledPick.value;
  }

  const browserHeadlessPick = pick("browserHeadless", "browser_headless");
  if (browserHeadlessPick.found) {
    if (typeof browserHeadlessPick.value !== "boolean") {
      throw new Error("browser_headless true/false olmalı");
    }
    next.browserHeadless = browserHeadlessPick.value;
  }

  const browserScreenshotPick = pick("browserScreenshotEnabled", "browser_screenshot_enabled");
  if (browserScreenshotPick.found) {
    if (typeof browserScreenshotPick.value !== "boolean") {
      throw new Error("browser_screenshot_enabled true/false olmalı");
    }
    next.browserScreenshotEnabled = browserScreenshotPick.value;
  }

  // ---- skills.disabled ----
  const skillsDisabledPick = pick("skillsDisabled", "skills_disabled");
  if (skillsDisabledPick.found) {
    if (!Array.isArray(skillsDisabledPick.value)) {
      throw new Error("skills.disabled bir liste olmalı");
    }
    const list: string[] = [];
    for (const raw of skillsDisabledPick.value) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("skills.disabled id'leri boş olamaz");
      }
      const id = raw.trim();
      if (!list.includes(id)) list.push(id);
    }
    next.skillsDisabled = list;
  }

  // ---- telegram ----
  if (hasOwn(patch, "telegram") && patch.telegram !== undefined) {
    if (!patch.telegram || typeof patch.telegram !== "object" || Array.isArray(patch.telegram)) {
      throw new Error("telegram bir nesne olmalı");
    }
    const input = patch.telegram as Record<string, unknown>;
    const oldRawTg =
      currentRaw.telegram && typeof currentRaw.telegram === "object" && !Array.isArray(currentRaw.telegram)
        ? (currentRaw.telegram as Record<string, unknown>)
        : {};
    const rawTg: Record<string, unknown> = { ...oldRawTg };
    const existingAllowed = Array.isArray(oldRawTg.allowed_users)
      ? oldRawTg.allowed_users
      : Array.isArray(oldRawTg.allowedUsers)
        ? oldRawTg.allowedUsers
        : config.telegramAllowedUsers ?? [];

    let tokenEnv: string | undefined;
    let tokenEnvChanged = false;
    const tokenEnvRaw = hasOwn(input, "tokenEnv") ? input.tokenEnv : hasOwn(input, "token_env") ? input.token_env : undefined;
    if (hasOwn(input, "tokenEnv") || hasOwn(input, "token_env")) {
      tokenEnvChanged = true;
      if (tokenEnvRaw === null || tokenEnvRaw === "") {
        delete rawTg.token;
        tokenEnv = undefined;
      } else if (typeof tokenEnvRaw === "string" && ENV_NAME_RE.test(tokenEnvRaw.trim())) {
        tokenEnv = tokenEnvRaw.trim();
        rawTg.token = `\${${tokenEnv}}`;
      } else {
        throw new Error("Geçersiz Telegram token ortam değişkeni adı");
      }
    } else {
      tokenEnv = envRefName(rawTg.token) ?? config.telegramTokenEnv;
    }

    let allowedUsers: string[] = existingAllowed.map((x: unknown) => String(x ?? "").trim()).filter(Boolean);
    if (hasOwn(input, "allowedUsers") || hasOwn(input, "allowed_users")) {
      const rawAllowed = hasOwn(input, "allowedUsers") ? input.allowedUsers : input.allowed_users;
      if (!Array.isArray(rawAllowed)) {
        throw new Error("telegram.allowed_users bir liste olmalı");
      }
      allowedUsers = [];
      for (const v of rawAllowed) {
        if (typeof v !== "string" && typeof v !== "number") {
          throw new Error("Telegram kullanıcı id'leri metin veya sayı olmalı");
        }
        const id = String(v).trim();
        if (!id) throw new Error("Telegram kullanıcı id'si boş olamaz");
        if (!/^-?\d+$/.test(id)) throw new Error(`Geçersiz Telegram kullanıcı id'si: ${id}`);
        if (!allowedUsers.includes(id)) allowedUsers.push(id);
      }
    }
    const uniqueAllowed = [...new Set(allowedUsers)];
    if (uniqueAllowed.length > 0) rawTg.allowed_users = uniqueAllowed;
    else delete rawTg.allowed_users;

    const tokenValue = typeof rawTg.token === "string" ? expandEnv(rawTg.token).trim() : "";
    const rawTokenRef = envRefName(rawTg.token);
    const finalTokenEnv = tokenEnvChanged ? tokenEnv : rawTokenRef ?? config.telegramTokenEnv;
    const hasAny = Object.keys(rawTg).length > 0;
    next.rawTelegram = hasAny ? rawTg : null;
    next.telegramTokenEnv = finalTokenEnv ?? null;
    next.telegramAllowedUsers = uniqueAllowed;
    next.telegram = tokenValue ? { token: tokenValue, allowedUsers: uniqueAllowed } : null;
  }

  if (Object.keys(next).length === 0) {
    throw new Error("Güncellenecek alan yok");
  }

  // ---- YAML belgesine yaz ----
  if (next.baseUrl !== undefined) doc.set("base_url", next.baseUrl);
  if (next.model !== undefined) doc.set("model", next.model);
  if (next.rawModels !== undefined) doc.set("models", next.rawModels);
  if (next.fallback !== undefined) doc.set("fallback", next.fallback);
  if (next.contextLimit !== undefined) doc.set("context_limit", next.contextLimit);
  if (next.compactionThreshold !== undefined) doc.set("compaction_threshold", next.compactionThreshold);
  if (next.learning !== undefined) doc.set("learning", next.learning);
  if (next.evolution !== undefined) doc.set("evolution", { enabled: next.evolution.enabled });
  if (next.memory !== undefined) doc.set("memory", { enabled: next.memory.enabled });
  if (next.sandbox !== undefined) {
    doc.set("sandbox", { enabled: next.sandbox.enabled, mode: next.sandbox.mode });
  }
  if (next.port !== undefined) doc.set("port", next.port);
  if (next.searchUrl === null) doc.delete("search_url");
  else if (typeof next.searchUrl === "string") doc.set("search_url", next.searchUrl);
  if (next.maxTurns !== undefined) doc.set("max_turns", next.maxTurns);
  if (next.subagentMaxTurns !== undefined) doc.set("subagent_max_turns", next.subagentMaxTurns);
  if (next.terminalTimeoutMs !== undefined) doc.set("terminal_timeout_ms", next.terminalTimeoutMs);
  if (next.approvalMode !== undefined) doc.set("approval_mode", next.approvalMode);
  if (next.apiKeyEnv !== undefined) {
    if (next.apiKeyEnv === null) doc.delete("api_key");
    else doc.set("api_key", `\${${next.apiKeyEnv}}`);
  }
  if (next.rawMcpServers !== undefined) doc.set("mcp_servers", next.rawMcpServers);
  if (next.browser !== undefined) doc.set("browser", next.browser);
  if (next.browserEnabled !== undefined || next.browserHeadless !== undefined) {
    const nestedBrowserPatch =
      hasOwn(patch, "browser") &&
      Boolean(patch.browser) &&
      typeof patch.browser === "object" &&
      !Array.isArray(patch.browser);
    if (nestedBrowserPatch) {
      doc.set("browser", {
        enabled: next.browserEnabled ?? config.browserEnabled,
        headless: next.browserHeadless ?? config.browserHeadless,
        ...(next.browser !== undefined ? { provider: next.browser } : {}),
      });
    } else {
      if (next.browserEnabled !== undefined) doc.set("browser_enabled", next.browserEnabled);
      if (next.browserHeadless !== undefined) doc.set("browser_headless", next.browserHeadless);
    }
  }
  if (next.browserScreenshotEnabled !== undefined) {
    doc.set("browser_screenshot_enabled", next.browserScreenshotEnabled);
  }
  if (next.skillsDisabled !== undefined) {
    doc.setIn(["skills", "disabled"], next.skillsDisabled);
  }
  if (next.liveModel !== undefined) doc.set("live_model", next.liveModel);
  if (next.geminiApiKeyEnv !== undefined) {
    if (next.geminiApiKeyEnv === null) doc.delete("gemini_api_key");
    else doc.set("gemini_api_key", `\${${next.geminiApiKeyEnv}}`);
  }
  if (next.rawTelegram !== undefined) {
    if (next.rawTelegram === null) doc.delete("telegram");
    else doc.set("telegram", next.rawTelegram);
  }

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, doc.toString());

  // ---- Yalnızca dosya başarıyla yazıldıktan sonra canlı config'i güncelle ----
  if (next.baseUrl !== undefined) {
    config.base_url = next.baseUrl;
    if (!next.models && !Array.isArray(currentRaw.models)) {
      for (const m of config.models) {
        if (m.base_url === oldBaseUrl) m.base_url = next.baseUrl;
      }
    }
  }
  if (next.model !== undefined) config.model = next.model;
  if (next.models !== undefined) config.models = next.models;
  if (next.fallback !== undefined) config.fallback = next.fallback;
  if (next.contextLimit !== undefined) config.contextLimit = next.contextLimit;
  if (next.compactionThreshold !== undefined) config.compactionThreshold = next.compactionThreshold;
  if (next.learning !== undefined) config.learning = next.learning;
  if (next.evolution !== undefined) config.evolution = { enabled: next.evolution.enabled };
  if (next.memory !== undefined) config.memory = { enabled: next.memory.enabled };
  if (next.sandbox !== undefined) config.sandbox = { ...next.sandbox };
  if (next.port !== undefined) config.port = next.port;
  if (next.searchUrl !== undefined) config.searchUrl = next.searchUrl ?? undefined;
  if (next.maxTurns !== undefined) config.maxTurns = next.maxTurns;
  if (next.subagentMaxTurns !== undefined) config.subagentMaxTurns = next.subagentMaxTurns;
  if (next.terminalTimeoutMs !== undefined) config.terminalTimeoutMs = next.terminalTimeoutMs;
  if (next.approvalMode !== undefined) config.approvalMode = next.approvalMode;
  if (next.apiKeyEnv !== undefined) {
    config.apiKeyEnv = next.apiKeyEnv ?? undefined;
    config.api_key = next.apiKeyEnv ? (process.env[next.apiKeyEnv] ?? "") : "";
    if (!next.models && !Array.isArray(currentRaw.models) && config.models.length === 1) {
      config.models[0].api_key = config.api_key;
      config.models[0].apiKeyEnv = config.apiKeyEnv;
    }
  }
  if (next.mcpServers !== undefined) config.mcpServers = next.mcpServers;
  if (next.skillsDisabled !== undefined) {
    config.skillsDisabled = next.skillsDisabled;
    setDisabledSkills(next.skillsDisabled);
  }
  if (next.browser !== undefined) config.browser = next.browser;
  if (next.browserEnabled !== undefined) config.browserEnabled = next.browserEnabled;
  if (next.browserHeadless !== undefined) config.browserHeadless = next.browserHeadless;
  if (next.browserScreenshotEnabled !== undefined) {
    config.browserScreenshotEnabled = next.browserScreenshotEnabled;
  }
  if (next.liveModel !== undefined) config.liveModel = next.liveModel;
  if (next.geminiApiKeyEnv !== undefined) {
    config.geminiApiKeyEnv = next.geminiApiKeyEnv ?? undefined;
    config.geminiApiKey = next.geminiApiKeyEnv
      ? (process.env[next.geminiApiKeyEnv] ?? "").trim()
      : "";
  }
  if (next.telegram !== undefined) {
    config.telegram = next.telegram ?? undefined;
    config.telegramTokenEnv = next.telegramTokenEnv ?? undefined;
    config.telegramAllowedUsers = next.telegramAllowedUsers ?? [];
  }
}
