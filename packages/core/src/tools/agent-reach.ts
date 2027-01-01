import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolDef, ToolResult } from "../types";

export const AGENT_REACH_BIN = join(homedir(), ".local", "bin", "agent-reach");
export const AGENT_REACH_TIMEOUT_MS = 30_000;
export const AGENT_REACH_MAX_ITEM_TEXT = 1500;
export const AGENT_REACH_MAX_TOTAL_CHARS = 6000;
export const AGENT_REACH_MAX_RAW_ERROR_CHARS = 2000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_MSG_CHARS = 300;
const LANG_RE = /^[a-zA-Z0-9,-]{1,64}$/;

/** Login veya ek kota gerektirmeyen izinli kanal + aksiyon listesi. */
export const ALLOWED_AGENT_REACH_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  web: ["search", "read"],
  github: ["search", "read"],
  youtube: ["search", "read", "subtitle"],
  reddit: ["search", "read"],
};

export interface AgentReachItem {
  title: string;
  url: string;
  text: string;
}

export interface AgentReachExecOutput {
  stdout: string;
  stderr: string;
  error?: Error & { code?: string | number; killed?: boolean; signal?: string | null };
}

export type AgentReachExecRunner = (
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<AgentReachExecOutput>;

export interface AgentReachToolOptions {
  bin?: string;
  timeoutMs?: number;
  run?: AgentReachExecRunner;
}

export function isAllowedAgentReachAction(channel: string, action: string): boolean {
  if (!Object.hasOwn(ALLOWED_AGENT_REACH_ACTIONS, channel)) return false;
  return ALLOWED_AGENT_REACH_ACTIONS[channel].includes(action);
}

function defaultExecRunner(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AgentReachExecOutput> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          error: error
            ? (error as Error & { code?: string | number; killed?: boolean; signal?: string | null })
            : undefined,
        });
      },
    );
  });
}

function clipText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return max === 1 ? "…" : text.slice(0, max - 1) + "…";
}

function shortErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "Bilinmeyen hata");
  return clipText(msg.replace(/\s+/g, " ").trim() || "Bilinmeyen hata", MAX_ERROR_MSG_CHARS);
}

function buildErrorResult(
  payload: { channel?: string; action?: string; error: string; raw?: string },
  summary = "agent_reach hatası",
): ToolResult {
  const body: Record<string, unknown> = {
    ok: false,
    ...(payload.channel ? { channel: payload.channel } : {}),
    ...(payload.action ? { action: payload.action } : {}),
    error: payload.error,
    ...(payload.raw !== undefined ? { raw: payload.raw } : {}),
  };
  return {
    output: JSON.stringify(body),
    isError: true,
    summary,
  };
}

function formatTruncatedSuccess(
  channel: string,
  action: string,
  rawItems: unknown[],
): string {
  const items: AgentReachItem[] = rawItems.map((entry) => {
    const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    return {
      title: String(rec.title ?? ""),
      url: String(rec.url ?? ""),
      text: clipText(String(rec.text ?? ""), AGENT_REACH_MAX_ITEM_TEXT),
    };
  });

  const serialize = (list: AgentReachItem[]) =>
    JSON.stringify({ ok: true, channel, action, items: list });

  const initial = serialize(items);
  if (initial.length <= AGENT_REACH_MAX_TOTAL_CHARS) return initial;

  // Tüm title+url alanlarını koruyarak her item'ın text uzunluğuna adil bir üst sınır bul.
  const applyCap = (cap: number) =>
    items.map((it) => ({
      title: it.title,
      url: it.url,
      text: clipText(it.text, cap),
    }));

  const emptyTextList = applyCap(0);
  if (serialize(emptyTextList).length <= AGENT_REACH_MAX_TOTAL_CHARS) {
    let low = 0;
    let high = AGENT_REACH_MAX_ITEM_TEXT;
    let best = emptyTextList;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = applyCap(mid);
      if (serialize(candidate).length <= AGENT_REACH_MAX_TOTAL_CHARS) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return serialize(best);
  }

  // Tüm text'ler boşken bile toplam 6000'i aşıyorsa sondan kırp (en az 1 item tut).
  while (emptyTextList.length > 1 && serialize(emptyTextList).length > AGENT_REACH_MAX_TOTAL_CHARS) {
    emptyTextList.pop();
  }
  return serialize(emptyTextList);
}

function buildCliArgs(
  channel: string,
  action: string,
  target: string,
  args: Record<string, unknown>,
): string[] {
  const cliArgs = [channel, action, target];
  // Reddit'te login/tarayıcı fallback'ini tamamen kapat.
  if (channel === "reddit") {
    cliArgs.push("--backend", "public-web");
  }
  if (action === "search" && args.limit !== undefined && args.limit !== null) {
    const parsedLimit = Number(args.limit);
    if (Number.isFinite(parsedLimit)) {
      const limit = Math.max(1, Math.min(10, Math.trunc(parsedLimit)));
      cliArgs.push("--limit", String(limit));
    }
  }
  if (channel === "youtube" && action === "subtitle" && args.lang !== undefined && args.lang !== null) {
    const lang = String(args.lang).trim();
    if (lang && LANG_RE.test(lang)) {
      cliArgs.push("--lang", lang);
    }
  }
  return cliArgs;
}

function extractRemoteError(parsed: Record<string, unknown>): string {
  const err = parsed.error;
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message ?? (err as Record<string, unknown>).code;
    if (msg) return shortErrorMessage(msg);
  }
  if (typeof err === "string" && err.trim()) return shortErrorMessage(err);
  return "agent-reach başarısız oldu.";
}

export function createAgentReachTool(opts: AgentReachToolOptions = {}): ToolDef {
  const bin = opts.bin ?? AGENT_REACH_BIN;
  const timeoutMs = opts.timeoutMs ?? AGENT_REACH_TIMEOUT_MS;
  const run = opts.run ?? defaultExecRunner;

  return {
    name: "agent_reach",
    // Bilinçli bayraksız: harici agent-reach CLI çalıştırdığı için kod dışı kalır.
    description:
      "agent-reach CLI üzerinden loginsiz web, github, youtube ve reddit arama/okuma/altyazı sonuçlarını JSON olarak getirir.",
    parameters: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          enum: ["web", "github", "youtube", "reddit"],
          description: "Kanal: web, github, youtube veya reddit.",
        },
        action: {
          type: "string",
          enum: ["search", "read", "subtitle"],
          description: "Aksiyon: search, read veya youtube için subtitle.",
        },
        target: {
          type: "string",
          description: "Arama sorgusu (search) veya URL / owner/repo / video id (read, subtitle).",
        },
        limit: {
          type: "integer",
          description: "search aksiyonu için maksimum sonuç sayısı (1-10, varsayılan 5).",
        },
        lang: {
          type: "string",
          description: "youtube subtitle için tercih edilen diller (ör. tr,en).",
        },
      },
      required: ["channel", "action", "target"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const channel = String(args.channel ?? "").trim().toLowerCase();
        const action = String(args.action ?? "").trim().toLowerCase();
        const target = String(args.target ?? args.query ?? "").trim();

        if (!isAllowedAgentReachAction(channel, action)) {
          return buildErrorResult(
            { channel, action, error: `İzin verilmeyen kanal/aksiyon: ${channel} ${action}` },
            "izin verilmeyen aksiyon",
          );
        }
        if (!target || target.includes("\0") || target.startsWith("-")) {
          return buildErrorResult(
            { channel, action, error: "Geçersiz veya boş hedef/sorgu." },
            "geçersiz hedef",
          );
        }
        if (ctx.signal?.aborted) {
          return buildErrorResult({ channel, action, error: "İptal edildi." }, "agent_reach iptal");
        }

        const cliArgs = buildCliArgs(channel, action, target, args);
        const result = await run(bin, cliArgs, timeoutMs, ctx.signal);
        const stdout = result.stdout ?? "";
        const stderr = result.stderr ?? "";

        if (result.error) {
          if (ctx.signal?.aborted) {
            return buildErrorResult({ channel, action, error: "İptal edildi." }, "agent_reach iptal");
          }
          if (result.error.killed || result.error.code === "ETIMEDOUT") {
            const sec = Math.max(1, Math.round(timeoutMs / 1000));
            return buildErrorResult(
              { channel, action, error: `Zaman aşımı (${sec}sn).` },
              "agent_reach zaman aşımı",
            );
          }
          if (result.error.code === "ENOENT") {
            return buildErrorResult(
              { channel, action, error: `agent-reach CLI bulunamadı: ${bin}` },
              "agent_reach bulunamadı",
            );
          }
          if (stdout.trim()) {
            let parsedErr: unknown;
            try {
              parsedErr = JSON.parse(stdout);
            } catch {
              return buildErrorResult(
                {
                  channel,
                  action,
                  error: "JSON parse hatası",
                  raw: stdout.slice(0, AGENT_REACH_MAX_RAW_ERROR_CHARS),
                },
                "agent_reach JSON parse hatası",
              );
            }
            if (parsedErr && typeof parsedErr === "object" && !Array.isArray(parsedErr)) {
              const rec = parsedErr as Record<string, unknown>;
              if (rec.ok === false) {
                return buildErrorResult(
                  { channel, action, error: extractRemoteError(rec) },
                  `agent_reach hatası: ${channel} ${action}`,
                );
              }
            }
          }
          return buildErrorResult(
            {
              channel,
              action,
              error: shortErrorMessage(stderr.trim() || result.error.message),
            },
            `agent_reach hatası: ${channel} ${action}`,
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          return buildErrorResult(
            {
              channel,
              action,
              error: "JSON parse hatası",
              raw: stdout.slice(0, AGENT_REACH_MAX_RAW_ERROR_CHARS),
            },
            "agent_reach JSON parse hatası",
          );
        }

        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return buildErrorResult(
            {
              channel,
              action,
              error: "Geçersiz JSON yanıtı.",
              raw: stdout.slice(0, AGENT_REACH_MAX_RAW_ERROR_CHARS),
            },
            "agent_reach JSON hatası",
          );
        }

        const rec = parsed as Record<string, unknown>;
        if (rec.ok === false) {
          return buildErrorResult(
            { channel, action, error: extractRemoteError(rec) },
            `agent_reach hatası: ${channel} ${action}`,
          );
        }

        const rawItems = Array.isArray(rec.items) ? rec.items : [];
        const output = formatTruncatedSuccess(
          typeof rec.channel === "string" ? rec.channel : channel,
          typeof rec.action === "string" ? rec.action : action,
          rawItems,
        );
        return {
          output,
          summary: `${rawItems.length} sonuç: ${channel} ${action}`,
        };
      } catch (err) {
        return buildErrorResult({ error: shortErrorMessage(err) }, "agent_reach hatası");
      }
    },
  };
}

export const agentReachTool: ToolDef = createAgentReachTool();
