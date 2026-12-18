import { existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { runAgent, type AgentEvent } from "./agent";
import { loadConfig, publicModels, saveConfigSettings, ulaqHome, type UlaqConfig } from "./config";
import { CronScheduler } from "./cron";
import { SkillUsageStore, runCurator } from "./curator";
import { errorMessage, logError } from "./log";
import { McpManager, type McpServerStatus } from "./mcp";
import { MEMORY_LIMIT, MemoryStore, USER_LIMIT } from "./memory";
import { SessionStore, contentToText, titleFromText } from "./sessions";
import { scanSkills } from "./skills";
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

export function startServer(opts: ServerOptions = {}): UlaqServer {
  const config = opts.config ?? loadConfig();
  const store = opts.store ?? new SessionStore(join(config.home, "ulaq.db"));
  const memory = new MemoryStore(config.home);
  const uiDistDir = opts.uiDistDir ?? resolve(import.meta.dir, "../../ui/dist");
  const pendingApprovals = new Map<string, PendingApproval>();
  const sessionAllowlists = new Map<string, Set<string>>();

  // MCP sunucularına bağlan (uyumsuz/başlamayan sunucular loglanır ve atlanır)
  const mcp = new McpManager(opts.mcp === false ? [] : config.mcpServers, { home: config.home });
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

  const configPayload = () => ({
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
    apiKeyConfigured: Boolean(config.api_key),
    mcp: mcp.statuses,
  });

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
    try {
      saveConfigSettings(config, body);
    } catch (err) {
      return errorJson((err as Error).message, 400);
    }
    return json(configPayload());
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

    let session = typeof body.sessionId === "string" ? store.getSession(body.sessionId) : null;
    if (!session) {
      session = store.createSession({
        title: titleFromText(text || "Görsel"),
        model: body.model ?? config.model,
      });
    } else if (session.title === "Yeni sohbet" && text) {
      store.renameSession(session.id, titleFromText(text));
    }
    const sessionId = session.id;
    const model = typeof body.model === "string" && body.model ? body.model : undefined;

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

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (ev: AgentEvent | Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
          } catch {
            /* istemci kapanmış */
          }
        };
        try {
          await mcpReady;
          for await (const ev of runAgent({
            config,
            store,
            sessionId,
            userMessage: { role: "user", content },
            model,
            signal: abortController.signal,
            autoApprove: body.autoApprove === true,
            approvedTools: allowedForSession(sessionId),
            extraTools: mcp.toolDefs(),
            approvalTimeoutMs: opts.approvalTimeoutMs,
            onApproval: (approval) =>
              new Promise<ApprovalDecision>((resolveDecision) => {
                localPending.set(approval.id, resolveDecision);
                pendingApprovals.set(approval.id, {
                  sessionId,
                  resolve: (d) => {
                    localPending.delete(approval.id);
                    resolveDecision(d);
                  },
                });
              }),
          })) {
            send(ev);
          }
        } catch (err) {
          send({ type: "error", message: (err as Error).message ?? String(err) });
        } finally {
          denyAllLocal();
          try {
            controller.close();
          } catch {
            /* zaten kapalı */
          }
        }
      },
      cancel() {
        abortController.abort();
        denyAllLocal();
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

  const fetchHandler = async (req: Request): Promise<Response> => {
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

    if (path === "/api/models" && req.method === "GET") {
      return json({ defaultModel: config.model, models: publicModels(config) });
    }

    if (path === "/api/sessions" && req.method === "GET") {
      return json({ sessions: store.listSessions() });
    }

    if (path === "/api/sessions" && req.method === "POST") {
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        /* boş gövde */
      }
      const session = store.createSession({
        title: typeof body.title === "string" ? body.title : undefined,
        model: typeof body.model === "string" ? body.model : config.model,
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
        return json({ ok: true });
      }
    }

    if (path === "/api/search" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
      return json({ query: q, results: store.search(q, limit) });
    }

    if (path === "/api/chat" && req.method === "POST") {
      return handleChat(req);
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

    if (path.startsWith("/api/")) {
      return errorJson("Bulunamadı", 404);
    }

    return serveStatic(req, path);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? config.port,
    idleTimeout: 255,
    fetch: fetchHandler,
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
