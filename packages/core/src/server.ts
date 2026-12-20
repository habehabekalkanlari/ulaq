import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { runAgent, type AgentEvent } from "./agent";
import {
  DEFAULT_BOT_ID,
  botMemoryStore,
  createBot,
  deleteBot,
  getBot,
  isValidBotId,
  listBots,
  updateBot,
  type BotProfile,
} from "./bots";
import { loadConfig, publicModels, resolveModel, saveConfigSettings, ulaqHome, type UlaqConfig } from "./config";
import { getBrowserManager } from "./browser";
import { CronScheduler, CronStore, cronFilePath } from "./cron";
import { SkillUsageStore, runCurator } from "./curator";
import { errorMessage, logError } from "./log";
import { McpManager, type McpServerStatus } from "./mcp";
import { parseBotMentions } from "./mentions";
import { MEMORY_LIMIT, MemoryStore, USER_LIMIT } from "./memory";
import { SessionStore, contentToText, titleFromText } from "./sessions";
import { scanSkills } from "./skills";
import { createDelegateTool } from "./subagent";
import { createToolRegistry, filterToolsForProfile, allToolNames } from "./tools";
import { buildSystemPrompt } from "./prompt";
import { LiveVoiceBridge, resolveGeminiLiveConfig, type GeminiSocket } from "./voice";
import type { ApprovalDecision, MessageContent } from "./types";

export interface ServerOptions {
  config?: UlaqConfig;
  store?: SessionStore;
  port?: number;
  uiDistDir?: string;
  approvalTimeoutMs?: number;
  /** false ise cron zamanlayıcısı başlatılmaz (varsayılan: açık). */
  cron?: boolean;
  cronTickMs?: number;
  /** false ise MCP sunucularına bağlanılmaz (varsayılan: açık). */
  mcp?: boolean;
  /** Chat SSE akışında heartbeat aralığı (ms); varsayılan 15000. */
  heartbeatMs?: number;
  /** Testlerde Gemini Live yerine sahte soket bağlamak için. */
  geminiConnect?: (url: string) => GeminiSocket;
}

export interface UlaqServer {
  server: ReturnType<typeof Bun.serve>;
  url: string;
  port: number;
  store: SessionStore;
  scheduler: CronScheduler;
  mcp: McpManager;
  /** MCP bağlantılarının tamamlanması (başarısız sunucular hata olarak durur). */
  mcpReady: Promise<McpServerStatus[]>;
  stop(): void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function errorJson(message: string, status: number): Response {
  return json({ error: message }, status);
}

interface PendingApproval {
  sessionId: string;
  resolve: (d: ApprovalDecision) => void;
}

export type ActivityStatus = "running" | "done" | "error" | "waiting_approval";

export interface ActivityRecord {
  id: string;
  sessionId: string;
  botId?: string;
  title: string;
  status: ActivityStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  error?: string;
}

const MAX_ACTIVITY_RECORDS = 40;

export function startServer(opts: ServerOptions = {}): UlaqServer {
  const config = opts.config ?? loadConfig();
  const store = opts.store ?? new SessionStore(join(config.home, "ulaq.db"));
  const memory = new MemoryStore(config.home);
  // İlk açılışta varsayılan bot profillerini oluştur.
  listBots(config);
  const uiDistDir = opts.uiDistDir ?? resolve(import.meta.dir, "../../ui/dist");
  const pendingApprovals = new Map<string, PendingApproval>();
  const sessionAllowlists = new Map<string, Set<string>>();
  const browserManager = getBrowserManager(config);
  const activities = new Map<string, ActivityRecord>();
  const voiceBridges = new Set<LiveVoiceBridge>();

  const startActivity = (
    id: string,
    sessionId: string,
    title: string,
    botId?: string,
  ): void => {
    const startedAt = Date.now();
    activities.set(id, {
      id,
      sessionId,
      botId,
      title,
      status: "running",
      startedAt,
      durationMs: 0,
    });
    // Yalnızca bitmiş eski kayıtları buda; çalışanlar her zaman kalır.
    if (activities.size > MAX_ACTIVITY_RECORDS * 2) {
      const finished = [...activities.values()]
        .filter((a) => a.finishedAt !== undefined)
        .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const old of finished.slice(0, Math.max(0, activities.size - MAX_ACTIVITY_RECORDS))) {
        activities.delete(old.id);
      }
    }
  };

  const setActivityStatus = (id: string, status: ActivityStatus, title?: string): void => {
    const rec = activities.get(id);
    if (!rec || rec.finishedAt !== undefined) return;
    rec.status = status;
    if (title) rec.title = title;
  };

  const finishActivity = (
    id: string,
    status: "done" | "error",
    error?: string,
    title?: string,
  ): void => {
    const rec = activities.get(id);
    if (!rec) return;
    if (rec.finishedAt !== undefined) return;
    const now = Date.now();
    rec.status = status;
    rec.finishedAt = now;
    rec.durationMs = Math.max(0, now - rec.startedAt);
    if (error) rec.error = error;
    if (title) rec.title = title;
  };

  const listActivities = (): ActivityRecord[] => {
    const list = [...activities.values()].map((rec) => {
      const liveTitle = store.getSession(rec.sessionId)?.title;
      return {
        ...rec,
        title: liveTitle ?? rec.title,
        durationMs: rec.finishedAt !== undefined ? rec.durationMs ?? 0 : Math.max(0, Date.now() - rec.startedAt),
      };
    });
    const rank = (s: ActivityStatus) => (s === "waiting_approval" ? 0 : s === "running" ? 1 : 2);
    return list.sort((a, b) => {
      const r = rank(a.status) - rank(b.status);
      if (r !== 0) return r;
      if (a.finishedAt !== undefined && b.finishedAt !== undefined) {
        return b.finishedAt - a.finishedAt;
      }
      return b.startedAt - a.startedAt;
    });
  };

  // MCP sunucularına bağlan (uyumsuz/başlamayan sunucular loglanır ve atlanır)
  const mcpEnabled = opts.mcp !== false;
  const mcp = new McpManager(mcpEnabled ? config.mcpServers : [], { home: config.home });
  const mcpReady = mcp.connectAll().catch((err) => {
    logError(config.home, "mcp", `connectAll failed: ${errorMessage(err)}`);
    return mcp.statuses;
  });

  // Başlangıçta eski skill'leri arşivle (30 gündür kullanılmayanlar).
  try {
    runCurator(config.home, new SkillUsageStore(join(config.home, "skill-usage.json")));
  } catch (err) {
    logError(config.home, "curator", `startup curator failed: ${errorMessage(err)}`);
  }

  const allowedForSession = (sessionId: string): Set<string> => {
    let set = sessionAllowlists.get(sessionId);
    if (!set) {
      set = new Set();
      sessionAllowlists.set(sessionId, set);
    }
    return set;
  };

  const resolveApproval = (id: string, decision: ApprovalDecision): boolean => {
    const pending = pendingApprovals.get(id);
    if (!pending) return false;
    pendingApprovals.delete(id);
    pending.resolve(decision);
    return true;
  };

  const configPayload = () => {
    const allowedUsers = config.telegram?.allowedUsers ?? config.telegramAllowedUsers ?? [];
    const tokenConfigured = Boolean(config.telegram?.token);
    return {
      name: "ulaq",
      version: "0.1.0",
      defaultModel: config.model,
      models: publicModels(config),
      cwd: config.cwd,
      memoryLimits: { memory: MEMORY_LIMIT, user: USER_LIMIT },
      learning: config.learning,
      fallback: config.fallback,
      contextLimit: config.contextLimit,
      compactionThreshold: config.compactionThreshold,
      baseUrl: config.base_url,
      port: config.port,
      searchUrl: config.searchUrl ?? "",
      maxTurns: config.maxTurns,
      subagentMaxTurns: config.subagentMaxTurns,
      terminalTimeoutMs: config.terminalTimeoutMs,
      approvalMode: config.approvalMode,
      browser: config.browser,
      browserHeadless: config.browserHeadless,
      browserScreenshotEnabled: config.browserScreenshotEnabled !== false,
      browserLicenseConfigured: Boolean((process.env.CLOAKBROWSER_LICENSE_KEY ?? "").trim()),
      apiKeyConfigured: Boolean(config.api_key),
      apiKeyEnv: config.apiKeyEnv,
      liveModel: config.liveModel,
      geminiApiKeyConfigured: Boolean(config.geminiApiKey),
      geminiApiKeyEnv: config.geminiApiKeyEnv,
      voice: {
        available: Boolean(config.geminiApiKey),
        liveModel: config.liveModel,
      },
      mcpServers: config.mcpServers.map((srv) => ({
        name: srv.name,
        command: srv.command,
        args: srv.args,
        cwd: srv.cwd,
        envKeys: Object.keys(srv.env ?? {}),
      })),
      mcp: mcp.statuses,
      telegram: {
        configured: tokenConfigured && allowedUsers.length > 0,
        tokenConfigured,
        tokenEnv: config.telegramTokenEnv,
        allowedUsers,
        running: false,
      },
    };
  };

  const handleConfigUpdate = async (req: Request): Promise<Response> => {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return errorJson("Geçersiz JSON gövdesi", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson("Geçersiz ayar gövdesi", 400);
    }
    const mcpTouched =
      Object.prototype.hasOwnProperty.call(body, "mcpServers") ||
      Object.prototype.hasOwnProperty.call(body, "mcp_servers");
    try {
      saveConfigSettings(config, body);
    } catch (err) {
      return errorJson((err as Error).message, 400);
    }
    if (mcpEnabled && mcpTouched) {
      try {
        await mcp.reconfigure(config.mcpServers);
      } catch (err) {
        logError(config.home, "mcp", `reconfigure failed: ${errorMessage(err)}`);
      }
    }
    return json(configPayload());
  };

  const handleModelTest = async (req: Request): Promise<Response> => {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return errorJson("Geçersiz JSON gövdesi", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorJson("Geçersiz istek gövdesi", 400);
    }
    let target: { baseUrl: string; apiKey: string; model: string };
    const hasDraftFields =
      typeof body.base_url === "string" && body.base_url.trim().length > 0;
    if (typeof body.id === "string" && body.id.trim() && !hasDraftFields) {
      try {
        const found = resolveModel(config, body.id.trim());
        target = { baseUrl: found.baseUrl, apiKey: found.apiKey, model: found.model };
      } catch (err) {
        return errorJson((err as Error).message, 400);
      }
    } else {
      const baseUrl =
        typeof body.base_url === "string" ? body.base_url.trim().replace(/\/+$/, "") : "";
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        return errorJson("base_url http(s) adresi olmalı", 400);
      }
      const modelName =
        typeof body.model === "string" && body.model.trim()
          ? body.model.trim()
          : typeof body.id === "string" && body.id.trim()
            ? body.id.trim()
            : "";
      if (!modelName) return errorJson("model adı gerekli", 400);
      let apiKey = config.api_key;
      if (typeof body.apiKeyEnv === "string" && body.apiKeyEnv.trim()) {
        const env = body.apiKeyEnv.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) {
          return errorJson("Geçersiz ortam değişkeni adı", 400);
        }
        apiKey = process.env[env] ?? "";
      }
      target = { baseUrl, apiKey, model: modelName };
    }

    const started = Date.now();
    try {
      const res = await fetch(`${target.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: target.model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
          stream: false,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let detail = text;
        try {
          const jsonBody = JSON.parse(text);
          detail = jsonBody?.error?.message ?? jsonBody?.error ?? text;
        } catch {
          /* düz metin */
        }
        return json({
          ok: false,
          latencyMs,
          error: `Sağlayıcı hatası ${res.status}: ${String(detail).slice(0, 300)}`,
        });
      }
      return json({ ok: true, latencyMs, model: target.model, baseUrl: target.baseUrl });
    } catch (err) {
      return json({
        ok: false,
        latencyMs: Date.now() - started,
        error: `Bağlantı kurulamadı: ${(err as Error).message}`,
      });
    }
  };

  const handleChat = async (req: Request): Promise<Response> => {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return errorJson("Geçersiz JSON gövdesi", 400);
    }
    const rawMessage = body?.message;
    if (rawMessage === undefined || rawMessage === null) {
      return errorJson("message alanı gerekli", 400);
    }
    let content: MessageContent;
    if (typeof rawMessage === "string") content = rawMessage;
    else if (Array.isArray(rawMessage)) content = rawMessage as MessageContent;
    else return errorJson("message string veya içerik parçaları dizisi olmalı", 400);

    const text = contentToText(content).trim();
    if (!text && !(Array.isArray(content) && content.some((p) => p.type === "image_url"))) {
      return errorJson("Boş mesaj", 400);
    }

    const requestedBotId =
      typeof body.botId === "string"
        ? body.botId.trim()
        : typeof body.bot_id === "string"
          ? body.bot_id.trim()
          : "";
    let botProfile: BotProfile | undefined;
    if (requestedBotId) {
      if (!isValidBotId(requestedBotId)) {
        return errorJson(`Bilinmeyen bot: ${requestedBotId}`, 400);
      }
      botProfile = getBot(config, requestedBotId);
      if (!botProfile) return errorJson(`Bilinmeyen bot: ${requestedBotId}`, 400);
      if (!botProfile.enabled) return errorJson(`Bot pasif: ${requestedBotId}`, 400);
    }

    let session = typeof body.sessionId === "string" ? store.getSession(body.sessionId) : null;
    if (session) {
      const sessionBotId = session.bot_id || DEFAULT_BOT_ID;
      if (botProfile && botProfile.id !== sessionBotId) {
        return errorJson("Bu oturum farklı bir bota ait", 400);
      }
      if (!botProfile) botProfile = getBot(config, sessionBotId);
      if (botProfile && !botProfile.enabled) {
        return errorJson(`Bot pasif: ${botProfile.id}`, 400);
      }
    } else {
      botProfile = botProfile ?? getBot(config, DEFAULT_BOT_ID);
    }
    // Mention varsa sırayla o profiller cevap verir; yoksa oturumun ana botu cevap verir.
    const mentionedProfiles: BotProfile[] = [];
    for (const mentionedId of parseBotMentions(text)) {
      const mentioned = getBot(config, mentionedId);
      if (!mentioned) return errorJson(`Bilinmeyen bot: ${mentionedId}`, 400);
      if (!mentioned.enabled) return errorJson(`Bot pasif: ${mentionedId}`, 400);
      mentionedProfiles.push(mentioned);
    }

    if (!session) {
      session = store.createSession({
        title: titleFromText(text || "Görsel"),
        model: botProfile?.model || body.model || config.model,
        botId: botProfile?.id ?? DEFAULT_BOT_ID,
      });
    } else if (session.title === "Yeni sohbet" && text) {
      store.renameSession(session.id, titleFromText(text));
    }
    const sessionId = session.id;

    const mainProfile = botProfile ?? getBot(config, DEFAULT_BOT_ID);
    const responders = mentionedProfiles.length > 0
      ? mentionedProfiles
      : mainProfile
        ? [mainProfile]
        : [];
    if (responders.length === 0) return errorJson("Ana bot bulunamadı", 400);
    const skills = scanSkills(config.skillsDirs);
    const skillUsage = new SkillUsageStore(join(config.home, "skill-usage.json"));

    const abortController = new AbortController();
    const localPending = new Map<string, (d: ApprovalDecision) => void>();
    const denyAllLocal = () => {
      for (const [id, resolve] of localPending) {
        pendingApprovals.delete(id);
        resolve({ approved: false });
      }
      localPending.clear();
    };
    req.signal.addEventListener("abort", () => {
      abortController.abort();
      denyAllLocal();
    });

    let activeActivityId: string | undefined;
    const encoder = new TextEncoder();
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (ev: AgentEvent | Record<string, unknown>) => {
          const anyEv = ev as any;
          const recId = activeActivityId;
          if (anyEv.type === "session") {
            if (recId) setActivityStatus(recId, "running", store.getSession(sessionId)?.title);
          } else if (anyEv.type === "approval_request") {
            if (recId) setActivityStatus(recId, "waiting_approval");
          } else if (anyEv.type === "approval_resolved") {
            if (recId) setActivityStatus(recId, "running");
          } else if (anyEv.type === "error") {
            if (recId) finishActivity(recId, "error", String(anyEv.message ?? "hata"));
          } else if (anyEv.type === "done") {
            if (recId) {
              const aborted = anyEv.stopReason === "aborted";
              finishActivity(
                recId,
                aborted ? "error" : "done",
                aborted ? "durduruldu" : undefined,
                store.getSession(sessionId)?.title,
              );
              activeActivityId = undefined;
            }
          }
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
          } catch {
            /* istemci kapanmış */
          }
        };
        const heartbeatMs = opts.heartbeatMs ?? 15_000;
        heartbeatTimer = setInterval(() => {
          send({ type: "heartbeat" });
        }, heartbeatMs);
        try {
          await mcpReady;
          const total = responders.length;
          let lastDone: Extract<AgentEvent, { type: "done" }> | undefined;
          let totalTurns = 0;
          let anyAborted = false;

          for (let index = 0; index < total; index++) {
            if (abortController.signal.aborted) {
              anyAborted = true;
              break;
            }
            const responder = responders[index];
            const rpModel =
              responder.model ||
              (typeof body.model === "string" && body.model ? body.model : undefined);
            const rpFallback = responder.fallback.length > 0 ? responder.fallback : undefined;
            const rpMemory = botMemoryStore(config.home, responder.id);
            const rpApproval = responder.approvalMode ?? config.approvalMode;
            const actId = `act_${randomUUID().slice(0, 8)}`;
            activeActivityId = actId;
            startActivity(
              actId,
              sessionId,
              store.getSession(sessionId)?.title ?? session.title,
              responder.id,
            );
            send({
              type: "bot_start",
              botId: responder.id,
              botName: responder.name,
              botIndex: index,
              botTotal: total,
            });
            const tools = filterToolsForProfile(
              [
                ...createToolRegistry({
                  memory: rpMemory,
                  skills,
                  config,
                  onSkillUse: (skill) => skillUsage.recordUse(skill),
                }),
                createDelegateTool(),
                ...mcp.toolDefs(),
              ],
              responder.tools,
            );

            for await (const ev of runAgent({
              config,
              store,
              sessionId,
              userMessage: index === 0 ? { role: "user", content } : undefined,
              botId: responder.id,
              model: rpModel,
              fallback: rpFallback,
              memory: rpMemory,
              skills,
              tools,
              extraSystemPrompt: responder.systemPrompt,
              signal: abortController.signal,
              autoApprove: body.autoApprove === true || rpApproval === "auto",
              autoDeny: rpApproval === "deny" && body.autoApprove !== true,
              approvedTools: allowedForSession(sessionId),
              approvalTimeoutMs: opts.approvalTimeoutMs,
              onApproval: (approval) => {
                if (rpApproval === "deny" && body.autoApprove !== true) {
                  return Promise.resolve<ApprovalDecision>({ approved: false });
                }
                return new Promise<ApprovalDecision>((resolveDecision) => {
                  localPending.set(approval.id, resolveDecision);
                  pendingApprovals.set(approval.id, {
                    sessionId,
                    resolve: (d) => {
                      localPending.delete(approval.id);
                      resolveDecision(d);
                    },
                  });
                });
              },
            })) {
              if (ev.type === "done") {
                lastDone = ev;
                totalTurns += ev.turns;
                if (ev.stopReason === "aborted") anyAborted = true;
                const aborted = ev.stopReason === "aborted";
                finishActivity(
                  actId,
                  aborted ? "error" : "done",
                  aborted ? "durduruldu" : undefined,
                  store.getSession(sessionId)?.title,
                );
                activeActivityId = undefined;
                if (total === 1) {
                  send(ev);
                } else {
                  send({ ...ev, type: "bot_done", botId: responder.id });
                }
                continue;
              }
              send(ev);
            }
            if (abortController.signal.aborted) {
              anyAborted = true;
              break;
            }
          }

          if (total > 1) {
            send({
              type: "done",
              sessionId,
              text: lastDone?.text ?? "",
              turns: totalTurns,
              stopReason: anyAborted ? "aborted" : (lastDone?.stopReason ?? "complete"),
            });
          }
        } catch (err) {
          const message = (err as Error).message ?? String(err);
          if (activeActivityId) finishActivity(activeActivityId, "error", message);
          send({ type: "error", message });
        } finally {
          stopHeartbeat();
          denyAllLocal();
          if (activeActivityId) {
            const rec = activities.get(activeActivityId);
            if (rec && rec.finishedAt === undefined) {
              finishActivity(activeActivityId, "error", "bağlantı kapandı veya iş durduruldu");
            }
          }
          try {
            controller.close();
          } catch {
            /* zaten kapalı */
          }
        }
      },
      cancel() {
        stopHeartbeat();
        abortController.abort();
        denyAllLocal();
        if (activeActivityId) {
          const rec = activities.get(activeActivityId);
          if (rec && rec.finishedAt === undefined) {
            finishActivity(activeActivityId, "error", "bağlantı kapandı veya iş durduruldu");
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...CORS_HEADERS,
      },
    });
  };

  const serveStatic = async (req: Request, pathname: string): Promise<Response> => {
    if (!existsSync(uiDistDir)) {
      return new Response(
        "Ulaq arayüzü henüz derlenmedi. Proje kökünde `bun run build` çalıştırın veya geliştirme için `bun run dev` kullanın.",
        { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    let rel = decodeURIComponent(pathname);
    if (rel === "/" || rel === "") rel = "/index.html";
    let target = resolve(uiDistDir, "." + rel);
    if (!target.startsWith(resolve(uiDistDir) + sep) && target !== resolve(uiDistDir)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!existsSync(target) || statSync(target).isDirectory()) {
      if (pathname.includes(".")) return new Response("Not found", { status: 404 });
      target = join(uiDistDir, "index.html");
      if (!existsSync(target)) return new Response("Not found", { status: 404 });
    }
    const file = Bun.file(target);
    return new Response(file, {
      headers: { "content-type": MIME[extname(target).toLowerCase()] ?? "application/octet-stream" },
    });
  };

  const validateBotModels = (body: any): string | null => {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return "Geçersiz bot gövdesi";
    }
    const ids = new Set(config.models.map((m) => m.id));
    const knownTools = new Set(allToolNames());
    const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
    if (has("model") && body.model !== undefined && body.model !== null) {
      if (typeof body.model !== "string") return "model metin olmalı";
      const id = body.model.trim();
      if (id && !ids.has(id)) return `Bilinmeyen model: ${id}`;
    }
    if (has("fallback") && body.fallback !== undefined) {
      if (!Array.isArray(body.fallback)) return "fallback bir model id listesi olmalı";
      for (const raw of body.fallback) {
        if (typeof raw !== "string" || !raw.trim()) return "fallback model id'leri boş olamaz";
        const id = raw.trim();
        if (!ids.has(id)) return `Bilinmeyen model: ${id}`;
      }
    }
    if (has("tools") && body.tools !== undefined) {
      if (!Array.isArray(body.tools)) return "tools bir tool adı listesi olmalı";
      for (const raw of body.tools) {
        if (typeof raw !== "string" || !raw.trim()) return "tool adı boş olamaz";
        const toolName = raw.trim();
        if (!knownTools.has(toolName)) return `Bilinmeyen tool: ${toolName}`;
      }
    }
    return null;
  };

  interface VoiceWsData {
    sessionId: string;
    botId: string;
    bridge?: LiveVoiceBridge;
  }
  let server: ReturnType<typeof Bun.serve>;

  const fetchHandler = async (req: Request): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/api/health" && req.method === "GET") {
      return json({ ok: true, name: "ulaq", version: "0.1.0" });
    }

    if (path === "/api/config" && req.method === "GET") {
      return json(configPayload());
    }

    if (path === "/api/config" && (req.method === "PATCH" || req.method === "PUT")) {
      return handleConfigUpdate(req);
    }

    if (
      (path === "/api/config/models/test" || path === "/api/models/test") &&
      req.method === "POST"
    ) {
      return handleModelTest(req);
    }

    if (path === "/api/models" && req.method === "GET") {
      return json({ defaultModel: config.model, models: publicModels(config) });
    }

    if (path === "/api/activity" && req.method === "GET") {
      return json({ activities: listActivities() });
    }

    if (path === "/api/bots" && req.method === "GET") {
      return json({ bots: listBots(config) });
    }

    if (path === "/api/bots" && req.method === "POST") {
      let body: any;
      try {
        body = await req.json();
      } catch {
        return errorJson("Geçersiz JSON gövdesi", 400);
      }
      const invalid = validateBotModels(body);
      if (invalid) return errorJson(invalid, 400);
      try {
        const bot = createBot(config, body);
        return json({ bot }, 201);
      } catch (err) {
        return errorJson((err as Error).message, 400);
      }
    }

    const botMatch = /^\/api\/bots\/([^/]+)$/.exec(path);
    if (botMatch) {
      const id = decodeURIComponent(botMatch[1]);
      if (req.method === "GET") {
        const bot = getBot(config, id);
        if (!bot) return errorJson("Bot bulunamadı", 404);
        return json({ bot });
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        let body: any;
        try {
          body = await req.json();
        } catch {
          return errorJson("Geçersiz JSON gövdesi", 400);
        }
        const invalid = validateBotModels(body);
        if (invalid) return errorJson(invalid, 400);
        try {
          const bot = updateBot(config, id, body);
          return json({ bot });
        } catch (err) {
          const message = (err as Error).message;
          const status = message.includes("bulunamadı") ? 404 : 400;
          return errorJson(message, status);
        }
      }
      if (req.method === "DELETE") {
        try {
          const removed = deleteBot(config, id);
          if (!removed) return errorJson("Bot bulunamadı", 404);
          return json({ ok: true, id });
        } catch (err) {
          return errorJson((err as Error).message, 400);
        }
      }
    }

    if (path === "/api/sessions" && req.method === "GET") {
      const botFilter = (url.searchParams.get("botId") ?? "").trim();
      return json({ sessions: store.listSessions(botFilter || undefined) });
    }

    if (path === "/api/sessions" && req.method === "POST") {
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        /* boş gövde */
      }
      const requestedBotId =
        typeof body.botId === "string"
          ? body.botId.trim()
          : typeof body.bot_id === "string"
            ? body.bot_id.trim()
            : "";
      let botId = DEFAULT_BOT_ID;
      if (requestedBotId) {
        const bot = getBot(config, requestedBotId);
        if (!bot) return errorJson(`Bilinmeyen bot: ${requestedBotId}`, 400);
        if (!bot.enabled) return errorJson(`Bot pasif: ${requestedBotId}`, 400);
        botId = bot.id;
      }
      const session = store.createSession({
        title: typeof body.title === "string" ? body.title : undefined,
        model: typeof body.model === "string" ? body.model : config.model,
        botId,
      });
      return json({ session }, 201);
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      if (req.method === "GET") {
        const session = store.getSession(id);
        if (!session) return errorJson("Oturum bulunamadı", 404);
        return json({ session, messages: store.getMessages(id) });
      }
      if (req.method === "PATCH") {
        let body: any = {};
        try {
          body = await req.json();
        } catch {
          return errorJson("Geçersiz JSON", 400);
        }
        if (typeof body.title !== "string" || !body.title.trim()) {
          return errorJson("title gerekli", 400);
        }
        if (!store.renameSession(id, body.title)) return errorJson("Oturum bulunamadı", 404);
        return json({ session: store.getSession(id) });
      }
      if (req.method === "DELETE") {
        const ok = store.deleteSession(id);
        if (!ok) return errorJson("Oturum bulunamadı", 404);
        sessionAllowlists.delete(id);
        await browserManager.closeSession(id);
        return json({ ok: true });
      }
    }

    if (path === "/api/search" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
      return json({ query: q, results: store.search(q, limit) });
    }

    const screenshotMatch = /^\/api\/screenshots\/([^/]+)$/.exec(path);
    if (screenshotMatch && req.method === "GET") {
      let name = "";
      try {
        name = decodeURIComponent(screenshotMatch[1]);
      } catch {
        return errorJson("Bulunamadı", 404);
      }
      if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) {
        return errorJson("Bulunamadı", 404);
      }
      const file = join(config.home, "screenshots", name);
      if (!existsSync(file) || statSync(file).isDirectory()) {
        return errorJson("Bulunamadı", 404);
      }
      return new Response(Bun.file(file), {
        headers: {
          "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
          "cache-control": "no-store",
          ...CORS_HEADERS,
        },
      });
    }

    if (path === "/api/chat" && req.method === "POST") {
      return handleChat(req);
    }

    if (path === "/api/voice/live" && req.method === "GET") {
      if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
        return errorJson("WebSocket yükseltmesi gerekli", 426);
      }
      try {
        resolveGeminiLiveConfig(config);
      } catch (err) {
        return errorJson((err as Error).message, 400);
      }
      const botIdRaw = (url.searchParams.get("botId") ?? "").trim();
      let botId = DEFAULT_BOT_ID;
      if (botIdRaw) {
        if (!isValidBotId(botIdRaw)) return errorJson(`Bilinmeyen bot: ${botIdRaw}`, 400);
        const bot = getBot(config, botIdRaw);
        if (!bot) return errorJson(`Bilinmeyen bot: ${botIdRaw}`, 400);
        if (!bot.enabled) return errorJson(`Bot pasif: ${botIdRaw}`, 400);
        botId = bot.id;
      }
      const requestedSession = (url.searchParams.get("sessionId") ?? "").trim();
      let session = requestedSession ? store.getSession(requestedSession) : null;
      if (!session && requestedSession) {
        return errorJson("Oturum bulunamadı", 404);
      }
      if (session) {
        const sessionBotId = session.bot_id || DEFAULT_BOT_ID;
        if (botIdRaw && botId !== sessionBotId) {
          return errorJson("Bu oturum farklı bir bota ait", 400);
        }
        botId = sessionBotId;
        const sessionBot = getBot(config, botId);
        if (sessionBot && !sessionBot.enabled) return errorJson(`Bot pasif: ${botId}`, 400);
      } else {
        session = store.createSession({
          title: "Sesli sohbet",
          model: getBot(config, botId)?.model || config.model,
          botId,
        });
      }
      const upgraded = server.upgrade(req, {
        data: { sessionId: session.id, botId } satisfies VoiceWsData,
      });
      if (!upgraded) return errorJson("WebSocket bağlantısı kurulamadı", 500);
      return undefined;
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(path);
    if (approvalMatch && req.method === "POST") {
      const id = decodeURIComponent(approvalMatch[1]);
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        return errorJson("Geçersiz JSON", 400);
      }
      const decision: ApprovalDecision = {
        approved: body.approved === true,
        remember: body.remember === true,
      };
      if (!resolveApproval(id, decision)) {
        return errorJson("Onay isteği bulunamadı (zaman aşımına uğramış olabilir)", 404);
      }
      return json({ ok: true, id, ...decision });
    }

    if (path === "/api/memory" && req.method === "GET") {
      return json({
        memory: memory.read("memory"),
        user: memory.read("user"),
        limits: { memory: MEMORY_LIMIT, user: USER_LIMIT },
      });
    }

    if (path === "/api/memory" && (req.method === "PUT" || req.method === "PATCH")) {
      let body: any;
      try {
        body = await req.json();
      } catch {
        return errorJson("Geçersiz JSON gövdesi", 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorJson("Geçersiz istek gövdesi", 400);
      }
      const writes: Array<["memory" | "user", string]> = [];
      for (const kind of ["memory", "user"] as const) {
        if (!(kind in body) || body[kind] === undefined) continue;
        if (typeof body[kind] !== "string") {
          return errorJson(`${kind} metin olmalı`, 400);
        }
        const content = body[kind] as string;
        const limit = kind === "memory" ? MEMORY_LIMIT : USER_LIMIT;
        const cleanLength = content.replace(/\s+$/, "").length;
        if (cleanLength > limit) {
          return errorJson(
            `${kind === "memory" ? "MEMORY.md" : "USER.md"} ${cleanLength}/${limit} karakter sınırını aşıyor`,
            400,
          );
        }
        writes.push([kind, content]);
      }
      if (writes.length === 0) return errorJson("Güncellenecek alan yok", 400);
      for (const [kind, content] of writes) {
        const result = memory.write(kind, content);
        if (!result.ok) return errorJson(result.error ?? "Hafıza yazılamadı", 400);
      }
      return json({
        memory: memory.read("memory"),
        user: memory.read("user"),
        limits: { memory: MEMORY_LIMIT, user: USER_LIMIT },
      });
    }

    if (path === "/api/skills" && req.method === "GET") {
      const skills = scanSkills(config.skillsDirs).map((s) => {
        let content = "";
        try {
          content = readFileSync(s.path, "utf8");
        } catch {
          /* okunamayan dosya boş içerikle döner */
        }
        return { name: s.name, description: s.description, path: s.path, content };
      });
      return json({ skills });
    }

    const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(path);
    if (skillMatch) {
      const name = decodeURIComponent(skillMatch[1]);
      const skill = scanSkills(config.skillsDirs).find((s) => s.name === name);
      if (!skill) return errorJson("Skill bulunamadı", 404);
      const readSkill = () => {
        const fresh = scanSkills(config.skillsDirs).find((s) => s.name === name) ?? skill;
        let content = "";
        try {
          content = readFileSync(fresh.path, "utf8");
        } catch {
          /* boş */
        }
        return { name: fresh.name, description: fresh.description, path: fresh.path, content };
      };
      if (req.method === "GET") return json({ skill: readSkill() });
      if (req.method === "PUT" || req.method === "PATCH") {
        let body: any;
        try {
          body = await req.json();
        } catch {
          return errorJson("Geçersiz JSON gövdesi", 400);
        }
        if (!body || typeof body !== "object" || typeof body.content !== "string") {
          return errorJson("content metni gerekli", 400);
        }
        writeFileSync(skill.path, body.content);
        return json({ skill: readSkill() });
      }
    }

    if (path === "/api/cron" && req.method === "GET") {
      const cronStore = new CronStore(cronFilePath(config));
      return json({ jobs: cronStore.list() });
    }

    const cronMatch = /^\/api\/cron\/([^/]+)(\/run)?$/.exec(path);
    if (cronMatch && req.method === "DELETE" && !cronMatch[2]) {
      const id = decodeURIComponent(cronMatch[1]);
      const removed = new CronStore(cronFilePath(config)).remove(id);
      if (!removed) return errorJson("Zamanlanmış görev bulunamadı", 404);
      return json({ ok: true, id: removed.id });
    }
    if (cronMatch && cronMatch[2] === "/run" && req.method === "POST") {
      const id = decodeURIComponent(cronMatch[1]);
      const cronStore = new CronStore(cronFilePath(config));
      const job = cronStore.find(id);
      if (!job) return errorJson("Zamanlanmış görev bulunamadı", 404);
      if (scheduler.isRunning(job.id)) {
        return errorJson("Zamanlanmış görev zaten çalışıyor", 409);
      }
      const result = await scheduler.runJobById(job.id);
      if (!result) return errorJson("Zamanlanmış görev bulunamadı", 404);
      const updated = new CronStore(cronFilePath(config)).find(result.jobId) ?? job;
      return json({ job: updated, result });
    }

    if (path.startsWith("/api/")) {
      return errorJson("Bulunamadı", 404);
    }

    return serveStatic(req, path);
  };

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? config.port,
    idleTimeout: 255,
    fetch: fetchHandler,
    websocket: {
      open(ws) {
        const data = ws.data as VoiceWsData;
        try {
          const session = store.getSession(data.sessionId);
          if (!session) {
            try {
              ws.send(JSON.stringify({ type: "error", message: "Oturum bulunamadı" }));
            } catch {
              /* yoksay */
            }
            ws.close();
            return;
          }
          const botProfile = getBot(config, data.botId) ?? getBot(config, DEFAULT_BOT_ID);
          const responder =
            botProfile && botProfile.enabled ? botProfile : getBot(config, DEFAULT_BOT_ID);
          const botId = responder?.id ?? DEFAULT_BOT_ID;
          const botMemory = botMemoryStore(config.home, botId);
          const skills = scanSkills(config.skillsDirs);
          const tools = filterToolsForProfile(
            [
              ...createToolRegistry({ memory: botMemory, skills, config }),
              ...mcp.toolDefs(),
            ],
            responder?.tools ?? ["*"],
          );
          const basePrompt = buildSystemPrompt({
            config,
            memory: botMemory.read("memory"),
            user: botMemory.read("user"),
            skills: skills.map(({ name, description, path }) => ({ name, description, path })),
            cwd: config.cwd,
            maxTurns: config.maxTurns,
          });
          const extraPrompt = responder?.systemPrompt?.trim();
          const systemPrompt = [
            basePrompt,
            extraPrompt ? `## Bot profili\n${extraPrompt}` : "",
            "## Sesli mod\nYou are in a live voice conversation. Speak naturally and concisely. When a tool returns a result, summarize the result briefly in the user's language and say it aloud.",
          ]
            .filter(Boolean)
            .join("\n\n");
          const bridge = new LiveVoiceBridge({
            config,
            sessionId: data.sessionId,
            systemPrompt,
            tools,
            store,
            botId,
            memory: botMemory,
            skills,
            approvedTools: allowedForSession(data.sessionId),
            sendToClient: (payload) => {
              try {
                ws.send(payload as any);
              } catch {
                /* istemci kapanmış */
              }
            },
            connectGemini: opts.geminiConnect,
            approvalTimeoutMs: opts.approvalTimeoutMs,
            onClosed: () => {
              voiceBridges.delete(bridge);
              try {
                ws.close();
              } catch {
                /* zaten kapalı */
              }
            },
          });
          data.bridge = bridge;
          voiceBridges.add(bridge);
          try {
            ws.send(
              JSON.stringify({
                type: "session",
                sessionId: data.sessionId,
                title: session.title,
                botId,
              }),
            );
          } catch {
            /* yoksay */
          }
          bridge.start();
        } catch (err) {
          try {
            ws.send(JSON.stringify({ type: "error", message: errorMessage(err) }));
          } catch {
            /* yoksay */
          }
          try {
            ws.close();
          } catch {
            /* yoksay */
          }
        }
      },
      message(ws, message) {
        const data = ws.data as VoiceWsData;
        const bridge = data.bridge;
        if (!bridge) return;
        if (typeof message === "string") {
          bridge.handleClientText(message);
          return;
        }
        const raw: any = message;
        if (raw instanceof Uint8Array) {
          bridge.handleClientBinary(raw);
        } else if (raw instanceof ArrayBuffer) {
          bridge.handleClientBinary(new Uint8Array(raw));
        }
      },
      close(ws) {
        (ws.data as VoiceWsData).bridge?.close(false);
      },
    },
  });

  const scheduler = new CronScheduler({
    config,
    store,
    intervalMs: opts.cronTickMs,
    extraTools: () => mcp.toolDefs(),
  });
  if (opts.cron !== false) scheduler.start();

  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? opts.port ?? config.port,
    store,
    scheduler,
    mcp,
    mcpReady,
    stop() {
      scheduler.stop();
      mcp.close();
      void browserManager.closeAll();
      for (const bridge of [...voiceBridges]) bridge.close(false);
      voiceBridges.clear();
      for (const p of pendingApprovals.values()) p.resolve({ approved: false });
      pendingApprovals.clear();
      server.stop(true);
      store.close();
    },
  };
}

export function createApp(opts: ServerOptions = {}) {
  return startServer(opts);
}

export { ulaqHome, scanSkills };

if (import.meta.main) {
  const config = loadConfig();
  const s = startServer({ config });
  console.log(`Ulaq core çalışıyor: ${s.url}`);
  console.log(`  Model: ${config.model} (${config.base_url})`);
  console.log(`  Veri: ${config.home}`);
  console.log(`  UI: ${config.cwd} → bun run build ile derleyin`);
}
