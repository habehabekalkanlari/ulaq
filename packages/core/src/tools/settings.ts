import { publicModels, saveConfigSettings, type ApprovalMode, type BrowserProvider, type UlaqConfig } from "../config";
import type { ToolContext, ToolDef, ToolResult } from "../types";

type SettingKey =
  | "model"
  | "fallback"
  | "contextLimit"
  | "compactionThreshold"
  | "learning"
  | "approvalMode"
  | "maxTurns"
  | "subagentMaxTurns"
  | "terminalTimeoutMs"
  | "baseUrl"
  | "port"
  | "searchUrl"
  | "browser"
  | "browserHeadless"
  | "browserScreenshotEnabled";

const FIELD_ALIASES: Record<string, SettingKey> = {
  model: "model",
  fallback: "fallback",
  contextLimit: "contextLimit",
  context_limit: "contextLimit",
  compactionThreshold: "compactionThreshold",
  compaction_threshold: "compactionThreshold",
  learning: "learning",
  approvalMode: "approvalMode",
  approval_mode: "approvalMode",
  maxTurns: "maxTurns",
  max_turns: "maxTurns",
  subagentMaxTurns: "subagentMaxTurns",
  subagent_max_turns: "subagentMaxTurns",
  terminalTimeoutMs: "terminalTimeoutMs",
  terminal_timeout_ms: "terminalTimeoutMs",
  baseUrl: "baseUrl",
  base_url: "baseUrl",
  port: "port",
  searchUrl: "searchUrl",
  search_url: "searchUrl",
  browser: "browser",
  browserHeadless: "browserHeadless",
  browser_headless: "browserHeadless",
  browserScreenshotEnabled: "browserScreenshotEnabled",
  browser_screenshot_enabled: "browserScreenshotEnabled",
};

const FIELD_LABELS: Record<SettingKey, { key: string; label: string }> = {
  model: { key: "model", label: "varsayılan model" },
  fallback: { key: "fallback", label: "yedek modeller" },
  contextLimit: { key: "context_limit", label: "bağlam sınırı" },
  compactionThreshold: { key: "compaction_threshold", label: "sıkıştırma eşiği" },
  learning: { key: "learning", label: "öğrenme döngüsü" },
  approvalMode: { key: "approval_mode", label: "onay modu" },
  maxTurns: { key: "max_turns", label: "maksimum tur" },
  subagentMaxTurns: { key: "subagent_max_turns", label: "alt agent tur bütçesi" },
  terminalTimeoutMs: { key: "terminal_timeout_ms", label: "terminal zaman aşımı (ms)" },
  baseUrl: { key: "base_url", label: "sağlayıcı adresi" },
  port: { key: "port", label: "port" },
  searchUrl: { key: "search_url", label: "arama adresi" },
  browser: { key: "browser", label: "tarayıcı" },
  browserHeadless: { key: "browser_headless", label: "tarayıcı headless" },
  browserScreenshotEnabled: { key: "browser_screenshot_enabled", label: "tarayıcı ekran görüntüsü" },
};

const FIELD_ORDER: SettingKey[] = [
  "model",
  "fallback",
  "contextLimit",
  "compactionThreshold",
  "learning",
  "approvalMode",
  "maxTurns",
  "subagentMaxTurns",
  "terminalTimeoutMs",
  "baseUrl",
  "port",
  "searchUrl",
  "browser",
  "browserHeadless",
  "browserScreenshotEnabled",
];

const SECRET_FIELD_RE = /(api[_-]?key|token|secret|password|passwd|credential|telegram|mcp|env|models)/i;

interface SafeSettings {
  model: string;
  fallback: string[];
  contextLimit: number;
  compactionThreshold: number;
  learning: boolean;
  approvalMode: ApprovalMode;
  maxTurns: number;
  subagentMaxTurns: number;
  terminalTimeoutMs: number;
  baseUrl: string;
  port: number;
  searchUrl: string;
  browser: BrowserProvider;
  browserHeadless: boolean;
  browserScreenshotEnabled: boolean;
}

function safeSettings(config: UlaqConfig): SafeSettings {
  return {
    model: config.model,
    fallback: [...(config.fallback ?? [])],
    contextLimit: config.contextLimit,
    compactionThreshold: config.compactionThreshold,
    learning: config.learning,
    approvalMode: config.approvalMode,
    maxTurns: config.maxTurns,
    subagentMaxTurns: config.subagentMaxTurns,
    terminalTimeoutMs: config.terminalTimeoutMs,
    baseUrl: config.base_url,
    port: config.port,
    searchUrl: config.searchUrl ?? "",
    browser: config.browser,
    browserHeadless: config.browserHeadless,
    browserScreenshotEnabled: config.browserScreenshotEnabled,
  };
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : "(boş)";
  }
  if (typeof value === "string") return value === "" ? "(boş)" : value;
  return String(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function currentSettingsText(config: UlaqConfig): string {
  const safe = safeSettings(config);
  const lines = ["Mevcut ayarlar:"];
  for (const key of FIELD_ORDER) {
    const meta = FIELD_LABELS[key];
    const value = safe[key];
    let rendered = formatValue(value);
    if (key === "model") {
      const ids = publicModels(config).map((m) => m.id);
      rendered += ids.length > 0 ? ` (modeller: ${ids.join(", ")})` : "";
    }
    lines.push(`- ${meta.key} (${meta.label}): ${rendered}`);
  }
  return lines.join("\n");
}

function forbidSecret(key: string): string {
  return `${key} alanı güvenlik nedeniyle bu araçla okunamaz veya değiştirilemez.`;
}

/**
 * Agent'ın güvenli yapılandırma alanlarını YAML yorumlarını ve ${ENV}
 * referanslarını koruyarak güncellemesini sağlar. API anahtarı/token değerleri
 * okunamaz ve değiştirilemez.
 */
export function createSettingsTool(): ToolDef {
  return {
    name: "settings",
    // get hariç her işlem ayarları değiştirir.
    consequential: (args) => {
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      return action !== "" && action !== "get";
    },
    description:
      "Read or update safe Ulaq settings stored in config.yaml (same validation/write path as PATCH /api/config, preserving comments and ${ENV} references). " +
      "Use action=\"get\" to read current values without secrets, or action=\"update\" with one or more fields. " +
      "Handles requests like \"modeli freepi yap\" (model), \"öğrenmeyi kapat\" (learning=false), \"context limitini 100000 yap\" (contextLimit=100000), and \"onay modunu sor yap\" (approvalMode=\"ask\"). " +
      "API key and token values cannot be read or changed with this tool; to change a model or add MCP/Telegram secrets use the settings UI/API.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["get", "update"],
          description: "get: mevcut güvenli ayarları oku; update: verilen alanları güncelle",
        },
        model: { type: "string", description: "Varsayılan model id'si (mevcut modellerden biri)" },
        fallback: {
          type: "array",
          items: { type: "string" },
          description: "Yedek model id'leri (sırayla denenecek)",
        },
        contextLimit: {
          type: "number",
          description: "Bağlam sınırı (context_limit), pozitif tam sayı",
        },
        compactionThreshold: {
          type: "number",
          description: "Sıkıştırma eşiği (compaction_threshold), 0 ile 1 arası",
        },
        learning: {
          type: "boolean",
          description: "Tur sonrası arka plan öğrenme döngüsü (true/false)",
        },
        approvalMode: {
          type: "string",
          enum: ["ask", "auto", "deny"],
          description: "Onay modu (approval_mode): ask=sor, auto=otomatik onayla, deny=reddet",
        },
        maxTurns: { type: "number", description: "Maksimum model turu (max_turns)" },
        subagentMaxTurns: {
          type: "number",
          description: "Alt agent tur bütçesi (subagent_max_turns)",
        },
        terminalTimeoutMs: {
          type: "number",
          description: "Terminal zaman aşımı ms (terminal_timeout_ms)",
        },
        baseUrl: { type: "string", description: "Sağlayıcı base_url adresi (http/https)" },
        port: { type: "number", description: "Sunucu portu (0-65535)" },
        searchUrl: { type: "string", description: "SearXNG arama adresi; boş metin temizler" },
        browser: {
          type: "string",
          enum: ["none", "cloakbrowser"],
          description: "Tarayıcı backend'i (browser): none veya cloakbrowser",
        },
        browserHeadless: {
          type: "boolean",
          description: "Tarayıcıyı headless aç (browser_headless, varsayılan false)",
        },
        browserScreenshotEnabled: {
          type: "boolean",
          description: "browser_screenshot tool'u açık mı (browser_screenshot_enabled, varsayılan true)",
        },
      },
    },
    async execute(args, ctx: ToolContext): Promise<ToolResult> {
      const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      const rawAction = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
      const getAliases = new Set(["get", "list", "show", "read", ""]);
      const updateAliases = new Set(["update", "set", "change", "apply"]);

      const patch: Record<string, unknown> = {};
      for (const [rawKey, value] of Object.entries(input)) {
        if (rawKey === "action") continue;
        const canonical = FIELD_ALIASES[rawKey];
        if (!canonical) {
          const message = SECRET_FIELD_RE.test(rawKey)
            ? forbidSecret(rawKey)
            : `İzin verilmeyen ayar alanı: ${rawKey}. İzin verilen alanlar: ${FIELD_ORDER.map((k) => FIELD_LABELS[k].key).join(", ")}.`;
          return { output: message, isError: true, summary: "settings: izin verilmeyen alan" };
        }
        if (value === undefined) continue;
        patch[canonical] = value;
      }

      const wantsUpdate = updateAliases.has(rawAction);
      if (rawAction && !getAliases.has(rawAction) && !wantsUpdate) {
        return {
          output: `Bilinmeyen settings action: ${rawAction}. Desteklenen: get, update.`,
          isError: true,
          summary: "settings: bilinmeyen action",
        };
      }
      if (wantsUpdate) {
        if (Object.keys(patch).length === 0) {
          return {
            output: "Güncellenecek ayar alanı gerekli (ör. contextLimit, learning, model).",
            isError: true,
            summary: "settings: alan yok",
          };
        }
        const before = safeSettings(ctx.config);
        try {
          saveConfigSettings(ctx.config, patch);
        } catch (err) {
          return {
            output: `Ayar güncellenemedi: ${(err as Error).message ?? String(err)}`,
            isError: true,
            summary: "settings: doğrulama hatası",
          };
        }
        const after = safeSettings(ctx.config);
        const requested = FIELD_ORDER.filter((key) => Object.prototype.hasOwnProperty.call(patch, key));
        const lines = ["Ayar güncellendi (config.yaml):"];
        const changed: SettingKey[] = [];
        for (const key of requested) {
          const meta = FIELD_LABELS[key];
          const changedKey = !sameValue(before[key], after[key]);
          if (changedKey) changed.push(key);
          lines.push(
            changedKey
              ? `- ${meta.key} (${meta.label}): ${formatValue(before[key])} → ${formatValue(after[key])}`
              : `- ${meta.key} (${meta.label}): ${formatValue(after[key])} (değişmedi)`,
          );
        }
        const summary =
          changed.length > 0
            ? `settings: güncellendi (${changed.map((k) => FIELD_LABELS[k].key).join(", ")})`
            : "settings: değişiklik yok";
        return { output: lines.join("\n"), summary };
      }

      if (Object.keys(patch).length > 0) {
        return {
          output: "Ayar güncellemek için action=\"update\" kullanın.",
          isError: true,
          summary: "settings: update gerekli",
        };
      }
      return {
        output: currentSettingsText(ctx.config),
        summary: `settings: ${ctx.config.model}`,
      };
    },
  };
}
