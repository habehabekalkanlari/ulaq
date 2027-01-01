import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "../types";

/**
 * Codemode: MCP ve dahili araçları modele tek tek vermek yerine tek bir `exec_code` tool'u
 * verir; model JavaScript yazar, araçları kodun içinden çağırır, yalnızca nihai sonucu döndürür.
 * Ara sonuçlar context'e girmez.
 */

export const EXEC_CODE_TOOL = "exec_code";

/** exec_code çıktısının en fazla kaç karakter olabileceği; fazlası kırpılır. */
export const CODEMODE_MAX_OUTPUT = 8000;
export const CODEMODE_TRUNCATED_NOTE = "[kırpıldı]";
/** console çıktısının sonuçla birlikte dönebileceği en fazla karakter. */
export const CODEMODE_MAX_LOGS = 2000;
export const CODEMODE_DEFAULT_TIMEOUT_MS = 30_000;
export const CODEMODE_MIN_TIMEOUT_MS = 1_000;
export const CODEMODE_MAX_TIMEOUT_MS = 120_000;

/** MCP tool'u onay istemiyorsa (sandbox hook'u null/allow dönüyorsa) codemode'a girebilir. */
function mcpAllowsWithoutApproval(tool: ToolDef): boolean {
  if (typeof tool.sandbox !== "function") return true;
  try {
    const verdict = tool.sandbox({}, {} as ToolContext);
    return !verdict || verdict.verdict === "allow";
  } catch {
    return false;
  }
}

/**
 * Tool'un exec_code içinden çağrılıp çağrılamayacağı. Sınıflandırma tool tanımındaki
 * bayraklardan türer, elle liste yoktur:
 * - onaylı (`requiresApproval`) veya yan etkili (`consequential`) → kod dışı
 * - onaysız + salt-okunur (`readOnly`) → kod içi; bayrak yoksa varsayılan kod dışı
 * - `mcp_*` tool'lar yalnızca onay istemeyen (mcp.auto_approve) sunucudan geliyorsa kod içi
 */
export function isCodemodeSafeTool(tool: ToolDef): boolean {
  if (tool.name === EXEC_CODE_TOOL) return false;
  if (tool.requiresApproval || tool.consequential) return false;
  if (tool.name.startsWith("mcp_")) return mcpAllowsWithoutApproval(tool);
  return tool.readOnly === true && typeof tool.sandbox !== "function";
}

// --- Worker protokolü ---

export interface CodemodeRunMessage {
  type: "run";
  runId: string;
  code: string;
  toolNames: string[];
  maxOutput: number;
  maxLogs: number;
}
export interface CodemodeToolCallMessage {
  type: "tool_call";
  callId: string;
  name: string;
  argsJson: string;
}
export interface CodemodeToolResultMessage {
  type: "tool_result";
  callId: string;
  ok: boolean;
  json?: string;
  error?: string;
}
export interface CodemodeDoneMessage {
  type: "done";
  ok: boolean;
  /** ok:true → sonuç JSON'u (console varsa {"result":…,"logs":…} sarmalayıcısı). */
  json?: string;
  error?: string;
  /** Hata durumunda da yakalanan console çıktısı (hata ayıklama için). */
  logs?: string;
}
export type CodemodeToWorker = CodemodeRunMessage | CodemodeToolResultMessage;
export type CodemodeFromWorker = CodemodeToolCallMessage | CodemodeDoneMessage;

// --- Argüman doğrulama ---

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Tek bir alanın JSON şemasına (type/enum/const/items) uymasını denetler; hata metni ya da null. */
function checkSchema(label: string, value: unknown, schema: Record<string, unknown>): string | null {
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) {
    return `${label}: şunlardan biri olmalı: ${schema.enum.map(String).join(", ")}.`;
  }
  if ("const" in schema && schema.const !== value) {
    return `${label}: "${String(schema.const)}" olmalı.`;
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length > 1) {
    // Birleşik tip: en az birine uyması yeterli.
    return types.some((t) => checkSchema(label, value, { ...schema, type: t }) === null)
      ? null
      : `${label}: ${types.join(" | ")} bekleniyor, ${kindOf(value)} geldi.`;
  }
  switch (schema.type) {
    case "string":
      return typeof value === "string" ? null : `${label}: string bekleniyor, ${kindOf(value)} geldi.`;
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
        ? null
        : `${label}: tam sayı bekleniyor, ${kindOf(value)} geldi.`;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? null
        : `${label}: sayı bekleniyor, ${kindOf(value)} geldi.`;
    case "boolean":
      return typeof value === "boolean" ? null : `${label}: boolean bekleniyor, ${kindOf(value)} geldi.`;
    case "array": {
      if (!Array.isArray(value)) return `${label}: dizi bekleniyor, ${kindOf(value)} geldi.`;
      const items = schema.items;
      if (!isPlainObject(items)) return null;
      for (let i = 0; i < value.length; i++) {
        const err = checkSchema(`${label}[${i}]`, value[i], items as Record<string, unknown>);
        if (err) return err;
      }
      return null;
    }
    case "object":
      return isPlainObject(value) ? null : `${label}: obje bekleniyor, ${kindOf(value)} geldi.`;
    case "null":
      return value === null ? null : `${label}: null bekleniyor.`;
    default:
      return null;
  }
}

/**
 * Tool argümanlarını tool'un `parameters` şemasına göre doğrular (zorunlu alanlar, tipler,
 * enum/const, dizi elemanları). Bilinmeyen alanlar mevcut araçlar gibi serbesttir.
 * Uyumsuzsa hata metni, uyumluysa null döner. Agent döngüsü ve exec_code aynı doğrulamayı kullanır.
 */
export function validateToolArgs(tool: ToolDef, args: unknown): string | null {
  if (!isPlainObject(args)) return `Tool "${tool.name}" argümanları bir JSON objesi olmalı.`;
  const schema = isPlainObject(tool.parameters) ? tool.parameters : {};
  const props = isPlainObject(schema.properties) ? schema.properties : {};
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    const value = args[String(key)];
    if (value === undefined || value === null) {
      return `Tool "${tool.name}": zorunlu alan "${String(key)}" eksik.`;
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const prop = props[key];
    if (!isPlainObject(prop)) continue;
    const err = checkSchema(`Tool "${tool.name}" alanı "${key}"`, value, prop);
    if (err) return err;
  }
  return null;
}

// --- Okuma yolu kısıtı ---

/** Codemode'da yol kısıtına tabi tool'lar: yalnızca workspace içi, hassas dosyalar hariç. */
export const CODEMODE_PATH_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_files"]);

/**
 * Hassas dosya adları: workspace içinde olsalar bile koda kapalı.
 * Etiket, modele giden açıklamada birebir kullanılır (tek kaynak).
 */
const SENSITIVE_FILES: ReadonlyArray<{ label: string; test: RegExp }> = [
  { label: ".env*", test: /^\.env(\..*)?$/i },
  { label: "config.yaml/yml", test: /^config\.ya?ml$/i },
  { label: "*.key", test: /\.key$/i },
  { label: "*.pem", test: /\.pem$/i },
  { label: "credentials*", test: /^credentials/i },
  { label: "*.token", test: /\.token$/i },
  { label: "id_rsa*", test: /^id_rsa/i },
  { label: "id_ed25519*", test: /^id_ed25519/i },
  { label: ".npmrc", test: /^\.npmrc$/i },
  { label: ".git-credentials", test: /^\.git-credentials$/i },
];

export function isSensitiveFile(name: string): boolean {
  return SENSITIVE_FILES.some((s) => s.test.test(name));
}

const SENSITIVE_LABELS = SENSITIVE_FILES.map((s) => s.label).join(", ");

function realPath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * exec_code içinden read_file/list_files için yol denetimi. Workspace kökünün dışı
 * (symlink'la dışarı çıkanlar dahil) ve hassas dosyalar reddedilir.
 * Hata metni ya da null (izinli).
 */
export function codemodeReadPathError(pathArg: unknown, opts: { root: string }): string | null {
  const raw = typeof pathArg === "string" ? pathArg.trim() : "";
  const target = resolve(opts.root, raw || ".");
  const realRoot = realPath(opts.root) ?? resolve(opts.root);
  const realTarget = realPath(target) ?? target;
  const rel = relative(realRoot, realTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return `"${raw || "."}" workspace kökünün dışında (${realRoot}); exec_code içinden yalnızca workspace okunabilir.`;
  }
  const base = basename(target);
  const realBase = basename(realTarget);
  if (isSensitiveFile(base) || isSensitiveFile(realBase)) {
    return `"${base}" hassas bir dosya; exec_code içinden okunamaz.`;
  }
  return null;
}

// --- Açıklama ---

function schemaType(prop: unknown): string {
  if (!isPlainObject(prop)) return "any";
  const type = prop.type;
  if (Array.isArray(type)) return type.join(" | ");
  return typeof type === "string" ? type : "any";
}

/** `web_search(query: string, limit?: integer)` biçiminde imza; şemadan türetilir. */
export function describeToolSignature(tool: ToolDef): string {
  const schema = isPlainObject(tool.parameters) ? tool.parameters : {};
  const props = isPlainObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const parts = Object.entries(props).map(
    ([key, prop]) => `${key}${required.has(key) ? "" : "?"}: ${schemaType(prop)}`,
  );
  return `${tool.name}(${parts.join(", ")})`;
}

/** exec_code açıklaması: kullanım kuralları + kullanılabilir tools listesi ve imzaları. */
export function buildCodemodeDescription(tools: ToolDef[]): string {
  const list =
    tools.map((t) => `- ${describeToolSignature(t)}: ${t.description.trim().split("\n")[0]}`).join("\n") ||
    "(yok)";
  const pathTools = tools.filter((t) => CODEMODE_PATH_TOOLS.has(t.name)).map((t) => t.name);
  return [
    "Birden fazla salt-okunur çağrı gerekiyorsa (arama, dosya okuma, listeleme) bunları tek tek yapma; exec_code içinde Promise.all ile paralel çalıştır ve sadece gerekeni döndür. browser_open yalnızca tek bir URL'yi doğrulamak için.",
    "",
    "Tool'ları kod içinden çağırmak için JavaScript çalıştırır. Kod bir Worker'da izole çalışır;",
    "içinde yalnızca `tools` objesi, `console` ve standart JavaScript vardır; fs/process/Bun/require/import/fetch erişimi yoktur.",
    "Nihai sonucu `return` ile döndür: tool çıktıları ve ara sonuçlar context'e girmez, modele yalnızca dönen değer gelir.",
    "",
    "## Kullanılabilir tools",
    list,
    "",
    "## Kurallar",
    "- `await tools.<ad>({...})` → `{ output: string, summary?: string, mode?: string, results?: array }` döner (mode/results arama gibi yapısal sonuçlarda bulunur). Tool hata verirse Promise reject olur; `try/catch` ya da `.catch()` ile yakala.",
    "- Bağımsız çağrıları `Promise.all` ile paralel çalıştır.",
    "- Argümanlar tool'un şemasına uymak zorundadır (zorunlu alanlar ve tipler); uymayan çağrı çalıştırılmaz.",
    ...(pathTools.length
      ? [
          `- ${pathTools.join("/")} yalnızca workspace kökü içindeki yolları okur; workspace dışı ve hassas dosyalar (${SENSITIVE_LABELS}) reddedilir.`,
        ]
      : []),
    `- \`console.log/info/warn/error\` yakalanır ve sonuçla birlikte \`logs\` alanında döner (en fazla ${CODEMODE_MAX_LOGS} karakter).`,
    `- Dönen değer JSON'a serileştirilir ve en fazla ${CODEMODE_MAX_OUTPUT} karakterdir; fazlası "${CODEMODE_TRUNCATED_NOTE}" notıyla kırpılır.`,
    `- Varsayılan zaman aşımı ${CODEMODE_DEFAULT_TIMEOUT_MS / 1000} sn; timeoutMs ile ${CODEMODE_MIN_TIMEOUT_MS / 1000}-${CODEMODE_MAX_TIMEOUT_MS / 1000} sn arası ayarlanır, aşılırsa kod durdurulur.`,
  ].join("\n");
}

// --- Sonuç / zaman aşımı ---

/** Çıktı sınırını uygular; aşan kısmı kırıp not ekler (toplam uzunluk sınırı aşmaz). */
export function truncateOutput(s: string, max: number = CODEMODE_MAX_OUTPUT): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - CODEMODE_TRUNCATED_NOTE.length)) + CODEMODE_TRUNCATED_NOTE;
}

/** timeoutMs argümanını [min, max] aralığına indirger; geçersizse varsayılan. */
export function resolveTimeoutMs(raw: unknown): number {
  if (raw === undefined || raw === null) return CODEMODE_DEFAULT_TIMEOUT_MS;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return CODEMODE_DEFAULT_TIMEOUT_MS;
  return Math.min(CODEMODE_MAX_TIMEOUT_MS, Math.max(CODEMODE_MIN_TIMEOUT_MS, Math.round(n)));
}

function summarizeCalls(calls: Map<string, number>): string {
  if (calls.size === 0) return "tool çağrısı yok";
  return [...calls].map(([name, count]) => `${name}×${count}`).join(", ");
}

function notAllowed(name: string, allowed: string[]): string {
  return `Tool "${name}" exec_code içinden çağrılamaz. İzinli araçlar: ${allowed.join(", ") || "(yok)"}`;
}

function withLogs(text: string, logs: string | undefined): string {
  return logs ? `${text}\nconsole:\n${logs}` : text;
}

// --- Tool tanımı ---

/** Sadece `isCodemodeSafeTool`'dan geçen tool'ları koda açan exec_code tanımı. */
export function createCodemodeTool(tools: ToolDef[]): ToolDef {
  const allowed = new Map<string, ToolDef>();
  for (const tool of tools) {
    if (isCodemodeSafeTool(tool)) allowed.set(tool.name, tool);
  }
  const toolNames = [...allowed.keys()];

  async function execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) return { output: "exec_code: boş kod.", isError: true };
    const timeoutMs = resolveTimeoutMs(args.timeoutMs);
    const aborted: ToolResult = {
      output: "Çağrı iptal edildi (kullanıcı durdurdu); kod çalıştırılmadı.",
      isError: true,
      summary: "iptal edildi",
    };
    if (ctx.signal?.aborted) return aborted;

    const runId = globalThis.crypto.randomUUID().slice(0, 8);
    // Her çağrı için taze Worker: kod yalnızca onun içindeki izole realm'de çalışır, bitince sonlandırılır.
    const worker = new Worker(new URL("./codemode-worker.ts", import.meta.url), { type: "module" });
    const calls = new Map<string, number>();
    // İç tool'lar onay mekanizmasına hiç giremez; kalan bağlam (cwd, config, signal…) aynen geçer.
    const innerCtx: ToolContext = {
      ...ctx,
      requestApproval: async () => ({ approved: false }),
      sandboxApproved: false,
    };

    return new Promise<ToolResult>((resolve) => {
      let settled = false;
      const post = (msg: CodemodeToWorker) => {
        try {
          worker.postMessage(msg);
        } catch {
          /* worker kapanmış; sonuç zaten çözüldü */
        }
      };
      const finish = (result: ToolResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        worker.terminate();
        resolve(result);
      };
      const onAbort = () => finish({ ...aborted, summary: `${aborted.summary}; ${summarizeCalls(calls)}` });
      const timer = setTimeout(() => {
        finish({
          output: `exec_code zaman aşımı: kod ${timeoutMs} ms içinde bitmedi ve durduruldu.`,
          isError: true,
          summary: `zaman aşımı; ${summarizeCalls(calls)}`,
        });
      }, timeoutMs);
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      worker.addEventListener("message", (ev) => {
        if (settled) return;
        const msg = (ev as MessageEvent).data as CodemodeFromWorker;
        if (msg.type === "tool_call") {
          void handleCall(msg);
          return;
        }
        if (msg.type === "done") {
          if (msg.ok) {
            finish({ output: truncateOutput(msg.json ?? "null"), summary: summarizeCalls(calls) });
          } else {
            finish({
              output: withLogs(`exec_code hatası: ${msg.error ?? "bilinmeyen hata"}`, msg.logs),
              isError: true,
              summary: summarizeCalls(calls),
            });
          }
        }
      });
      worker.addEventListener("error", (ev) => {
        finish({
          output: `exec_code worker hatası: ${(ev as ErrorEvent).message}`,
          isError: true,
          summary: summarizeCalls(calls),
        });
      });
      // close: exit koduyla gelir (0 = normal/terminate). Sonuç gelmeden kapandıysa hatadır.
      worker.addEventListener("close", (ev) => {
        finish({
          output: `exec_code worker beklenmedik şekilde kapandı (exit ${(ev as MessageEvent).data}).`,
          isError: true,
          summary: summarizeCalls(calls),
        });
      });
      post({
        type: "run",
        runId,
        code,
        toolNames,
        maxOutput: CODEMODE_MAX_OUTPUT,
        maxLogs: CODEMODE_MAX_LOGS,
      });

      async function handleCall(msg: Extract<CodemodeFromWorker, { type: "tool_call" }>) {
        // Ana process tarafı otoriter: worker'ın istediği ad her zaman burada yeniden denetlenir.
        const tool = allowed.get(msg.name);
        if (!tool) {
          post({ type: "tool_result", callId: msg.callId, ok: false, error: notAllowed(msg.name, toolNames) });
          return;
        }
        calls.set(msg.name, (calls.get(msg.name) ?? 0) + 1);
        const replyError = (error: string) =>
          post({ type: "tool_result", callId: msg.callId, ok: false, error });
        let parsed: unknown;
        try {
          parsed = JSON.parse(msg.argsJson);
        } catch {
          replyError(`Tool "${msg.name}" argümanları geçerli JSON değil.`);
          return;
        }
        const invalid = validateToolArgs(tool, parsed);
        if (invalid) {
          replyError(invalid);
          return;
        }
        // Okuma araçları workspace ile sınırlıdır; model yazdığı kodla hassas dosyalara ulaşamaz.
        if (CODEMODE_PATH_TOOLS.has(msg.name)) {
          const pathError = codemodeReadPathError((parsed as Record<string, unknown>).path, {
            root: ctx.cwd,
          });
          if (pathError) {
            replyError(pathError);
            return;
          }
        }
        try {
          const result = await tool.execute(parsed as Record<string, unknown>, innerCtx);
          if (result.isError) {
            replyError(result.output || `Tool "${msg.name}" hata döndürdü.`);
            return;
          }
          const payload: Record<string, unknown> = { output: result.output };
          if (result.summary !== undefined) payload.summary = result.summary;
          if (result.search !== undefined) {
            payload.mode = result.search.mode;
            payload.results = result.search.results;
          }
          post({ type: "tool_result", callId: msg.callId, ok: true, json: JSON.stringify(payload) });
        } catch (err) {
          replyError(err instanceof Error ? err.message : String(err));
        }
      }
    });
  }

  return {
    name: EXEC_CODE_TOOL,
    description: buildCodemodeDescription([...allowed.values()]),
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Çalışacak JavaScript kodu. Nihai sonucu `return` ile döndür.",
        },
        timeoutMs: {
          type: "integer",
          description: `Zaman aşımı (ms, ${CODEMODE_MIN_TIMEOUT_MS}-${CODEMODE_MAX_TIMEOUT_MS}; varsayılan ${CODEMODE_DEFAULT_TIMEOUT_MS}).`,
        },
      },
      required: ["code"],
    },
    execute,
  };
}
