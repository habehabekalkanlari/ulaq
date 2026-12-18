import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";

export interface ModelEntry {
  id: string;
  label?: string;
  base_url: string;
  api_key?: string;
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
  skillsDirs: string[];
  searchUrl?: string;
  /** Tur sonrası arka plan öğrenme incelemesi (hafıza/skill). */
  learning: boolean;
  /** Yaklaşık bağlam penceresi (token tahmini); aşılmaya yaklaşınca eski turlar özetlenir. */
  contextLimit: number;
  /** Sıkıştırma eşiği (0-1): tahmini token > contextLimit * eşik olduğunda tetiklenir. */
  compactionThreshold: number;
  /** Ana model hata/limit verirse sırayla denenecek model id'leri. */
  fallback: string[];
  /** Başlangıçta bağlanılacak MCP sunucuları (stdio). */
  mcpServers: import("./mcp").McpServerConfig[];
  /** Telegram gateway ayarları (token + izinli kullanıcı id'leri). */
  telegram?: import("./telegram").TelegramConfig;
}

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
export const DEFAULT_COMPACTION_THRESHOLD = 0.75;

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
# Tur sonrası arka plan öğrenme incelemesi (hafıza/skill güncelleme)
learning: true
# Bağlam penceresi (yaklaşık token) ve sıkıştırma eşiği
# context_limit: 8192
# compaction_threshold: 0.75
# Ana model hata/limit verirse sırayla denenecek model id'leri:
# fallback:
#   - ollama
#   - gpt-4o-mini
# MCP sunucuları (stdio): başlangıçta bağlanır, tool'ları agent'a eklenir
# mcp_servers:
#   - name: dosyalar
#     command: npx
#     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
# Telegram gateway (ulaq gateway): token + izinli kullanıcı id'leri
# telegram:
#   token: \${ULAQ_TELEGRAM_TOKEN}
#   allowed_users: [123456789]
# search_url: http://localhost:8888   # isteğe bağlı SearXNG adresi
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
        model: m.model ? String(m.model) : undefined,
      });
    }
  }
  if (models.length === 0) {
    models.push({ id: model, base_url: baseUrl, api_key: apiKey, model });
  } else if (!models.some((m) => m.id === model)) {
    models.unshift({ id: model, base_url: baseUrl, api_key: apiKey, model });
  }

  const portEnv = process.env.ULAQ_PORT !== undefined ? Number(process.env.ULAQ_PORT) : NaN;
  const port = Number.isFinite(portEnv) && portEnv >= 0 ? portEnv : Number(raw.port ?? DEFAULT_PORT) || DEFAULT_PORT;

  const skillsDirs = [join(home, "skills")];
  const projectSkills = join(cwd, "skills");
  if (existsSync(projectSkills)) skillsDirs.push(projectSkills);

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
  const mcpServers = parseMcpServers(raw.mcp_servers);

  let telegram: import("./telegram").TelegramConfig | undefined;
  if (raw.telegram && typeof raw.telegram === "object" && !Array.isArray(raw.telegram)) {
    const tg = raw.telegram as Record<string, unknown>;
    const token = typeof tg.token === "string" ? expandEnv(tg.token).trim() : "";
    const allowedRaw = Array.isArray(tg.allowed_users)
      ? tg.allowed_users
      : Array.isArray(tg.allowedUsers)
        ? tg.allowedUsers
        : [];
    const allowedUsers = [
      ...new Set(allowedRaw.map((x: unknown) => String(x ?? "").trim()).filter(Boolean)),
    ];
    if (token) telegram = { token, allowedUsers };
  }

  return {
    home,
    cwd,
    base_url: baseUrl,
    api_key: apiKey,
    model,
    models,
    port,
    maxTurns: MAX_TURNS,
    skillsDirs,
    searchUrl: raw.search_url ? expandEnv(String(raw.search_url)) : undefined,
    learning,
    contextLimit,
    compactionThreshold,
    fallback,
    mcpServers,
    telegram,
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
    out.push({
      name,
      command,
      args,
      env,
      cwd: typeof item.cwd === "string" ? item.cwd : undefined,
    });
  }
  return out;
}

/** İstenen model + config fallback listesini sıraya koyar; bilinmeyen/tekrar edenleri eler. */
export function buildFallbackChain(config: UlaqConfig, modelId?: string): ResolvedModel[] {
  const primary = resolveModel(config, modelId);
  const chain: ResolvedModel[] = [primary];
  for (const id of config.fallback) {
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
 */
export function saveConfigSettings(config: UlaqConfig, patch: Record<string, unknown>): void {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Geçersiz ayar gövdesi");
  }

  const next: {
    model?: string;
    fallback?: string[];
    contextLimit?: number;
    learning?: boolean;
  } = {};

  if ("model" in patch && patch.model !== undefined) {
    if (typeof patch.model !== "string" || !patch.model.trim()) {
      throw new Error("model boş olamaz");
    }
    const id = patch.model.trim();
    if (!config.models.some((m) => m.id === id)) {
      throw new Error(`Bilinmeyen model: ${id}`);
    }
    next.model = id;
  }

  if ("fallback" in patch && patch.fallback !== undefined) {
    if (!Array.isArray(patch.fallback)) {
      throw new Error("fallback bir model id listesi olmalı");
    }
    const list: string[] = [];
    for (const raw of patch.fallback) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new Error("fallback model id'leri boş olamaz");
      }
      const id = raw.trim();
      if (!config.models.some((m) => m.id === id)) {
        throw new Error(`Bilinmeyen model: ${id}`);
      }
      if (!list.includes(id)) list.push(id);
    }
    next.fallback = list;
  }

  const hasLimit = "contextLimit" in patch || "context_limit" in patch;
  if (hasLimit) {
    const raw = "contextLimit" in patch ? patch.contextLimit : patch.context_limit;
    if (raw !== undefined) {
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
  }

  if ("learning" in patch && patch.learning !== undefined) {
    if (typeof patch.learning !== "boolean") {
      throw new Error("learning true/false olmalı");
    }
    next.learning = patch.learning;
  }

  if (Object.keys(next).length === 0) {
    throw new Error("Güncellenecek alan yok");
  }

  const file = configFilePath(config);
  let doc;
  if (existsSync(file)) {
    doc = parseDocument(readFileSync(file, "utf8"));
    if (doc.errors.length > 0) {
      throw new Error("config.yaml ayrıştırılamadı");
    }
  } else {
    doc = parseDocument(defaultConfigText());
  }
  if (next.model !== undefined) doc.set("model", next.model);
  if (next.fallback !== undefined) doc.set("fallback", next.fallback);
  if (next.contextLimit !== undefined) doc.set("context_limit", next.contextLimit);
  if (next.learning !== undefined) doc.set("learning", next.learning);
  writeFileSync(file, doc.toString());

  // Yalnızca dosya başarıyla yazıldıktan sonra canlı config'i güncelle.
  if (next.model !== undefined) config.model = next.model;
  if (next.fallback !== undefined) config.fallback = next.fallback;
  if (next.contextLimit !== undefined) config.contextLimit = next.contextLimit;
  if (next.learning !== undefined) config.learning = next.learning;
}
