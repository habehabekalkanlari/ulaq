/*
 * Kaynak notu: DELETE /api/sessions/:id üzerindeki oturum silme temizliği
 * deepseek-harness'ten uyarlandı (packages/schedule/schedule/src/index.ts →
 * 'workspace/session-deleted' → forgetDeletedSessions). Ayrıntı: session-cleanup.ts.
 * /api/files route'ları workspace-files writeBytes'inin (too-large / not-regular-file /
 * conflict eşlemesi) HTTP karşılığıdır; ayrıntı: file-editor.ts.
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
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
import {
  JobStore,
  agentStateFromBotStatus,
  type BotStatus,
  type JobRecord,
  type JobOutputRecord,
  type JobStatus,
} from "./jobs";
import { Inbox } from "./inbox";
import { LessonStore, isLikelyCorrection, learnFromJob } from "./lessons";
import { EvolutionStore, evolutionEnabled, proposeLessonFromTask } from "./evolution";
import {
  MemoryFactStore,
  extractFactsFromTask,
  formatKnownFacts,
  memoryEnabled,
  recallFacts,
} from "./memory-facts";
import { judgeJob, shouldJudgeJob, type ToolEvidence } from "./judge";
import {
  MAX_BOT_ADDITIONS,
  SuggestionStore,
  classifyFailure,
  formatAdditionsPrompt,
  maybePropose,
} from "./proposer";
import { runSuggestionProbe } from "./probe";
import { errorMessage, logError } from "./log";
import { McpManager, type McpServerStatus } from "./mcp";
import { parseBotMentions } from "./mentions";
import { MEMORY_LIMIT, MemoryStore, USER_LIMIT } from "./memory";
import { searchAll } from "./search";
import { FileEditError, fileEditStatus, readEditableFile, saveEditableFile } from "./file-editor";
import { SessionCleanup } from "./session-cleanup";
import { SessionStore, contentToText, titleFromText } from "./sessions";
import { isSkillEntryDisabled, scanSkills } from "./skills";
import { loadIndex, probeSkill, type SkillIndexEntry } from "./skills/skillLoader";
import {
  isSkillDisabled,
  recordSkillLoaded,
  setDisabledSkills,
  skillRuntimeState,
  type SkillRuntimeState,
} from "./skills/skillState";
import { createDelegateTool } from "./subagent";
import { applyCodemode, createToolRegistry, filterToolsForProfile, allToolNames } from "./tools";
import { buildSystemPrompt } from "./prompt";
import { LiveVoiceBridge, resolveGeminiLiveConfig, type GeminiSocket } from "./voice";
import type { ApprovalDecision, MessageContent } from "./types";

export interface ServerOptions {
  config?: UlaqConfig;
  store?: SessionStore;
  jobs?: JobStore;
  lessons?: LessonStore;
  suggestions?: SuggestionStore;
  inbox?: Inbox;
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
  jobs: JobStore;
  lessons: LessonStore;
  suggestions: SuggestionStore;
  inbox: Inbox;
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

/** Dosya okuma/kaydetme reddini mesaj + HTTP durumuyla döner; çakışmada güncel hâli de ekler. */
function fileEditError(err: unknown): Response {
  if (err instanceof FileEditError) {
    const body = err.current ? { error: err.message, current: err.current } : { error: err.message };
    return json(body, fileEditStatus(err.code));
  }
  return errorJson((err as Error)?.message ?? String(err), 500);
}

/** Çalışma klasöründeki izlenen dosya değişikliklerini düz git diff olarak döndürür. */
export function collectGitDiff(cwd: string): string {
  try {
    const res = spawnSync(
      "git",
      ["-C", cwd, "diff", "--no-color", "--no-ext-diff"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 2_000_000 },
    );
    if (res.status !== 0) return "";
    return res.stdout ?? "";
  } catch {
    return "";
  }
}

export type PendingApprovalInfo = {
  id: string;
  sessionId: string;
  botId?: string;
  botName?: string;
  jobId?: string;
  tool: string;
  args: Record<string, unknown>;
  description: string;
  title?: string;
  createdAt: number;
};

interface PendingApproval extends PendingApprovalInfo {
  resolve: (d: ApprovalDecision) => void;
}

export type ActivityStatus = "running" | "done" | "error" | "waiting_approval";

export type { BotStatus, JobStatus } from "./jobs";

export interface ActivityRecord {
  id: string;
  sessionId: string;
  botId?: string;
  title: string;
  task?: string;
  status: ActivityStatus;
  /** Türkçe iş/bot durumu (yeni arayüz ve kalıcı kayıtlar için). */
  jobStatus?: BotStatus;
  botStatus?: BotStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  error?: string;
  outputSummary?: string;
  judgeStatus?: "onaylandi" | "reddedildi";
  judgeReason?: string;
  fallbackFrom?: string;
  fallbackTo?: string;
  fallbackReason?: string;
  fallbackPaid?: boolean;
}

/** Skill'in kaynağı: dinamik index (skills/index.json), ~/.ulaq/skills ya da proje skills klasörü. */
export type SkillSource = "index" | "home" | "project";

export interface SkillListItem {
  /** Kalıcı anahtar: index'teki id ya da dosya adından türetilen skill adı. */
  id: string;
  /** Görünen ad: index'teki name, yoksa skill adı. */
  name: string;
  description: string;
  source: SkillSource;
  path: string;
  /** Bu sunucu sürecinde lazy yüklendi mi (skill_view / skill_load). */
  loaded: boolean;
  loadedAt?: string;
  /** Kapalı skill index'e girmez ve yüklenmez; config'de kalıcıdır. */
  enabled: boolean;
  /** Yüklenemezse nedeni; yoksa null. */
  error: string | null;
  /** Yalnız index'teki skill'lerde. */
  triggers?: string[];
  /** Settings editörü için tam metin (okunamıyorsa boş). */
  content: string;
}

export function startServer(opts: ServerOptions = {}): UlaqServer {
  const config = opts.config ?? loadConfig();
  // Enjekte edilen config'de de (testler, kütüphane kullanımı) kapalı liste core'a bildirilir.
  setDisabledSkills(config.skillsDisabled ?? []);
  const dbPath = join(config.home, "ulaq.db");
  const store = opts.store ?? new SessionStore(dbPath);
  const sharedDb = (store as any).db;
  const jobs =
    opts.jobs ??
    (sharedDb ? new JobStore(sharedDb, { ownsDb: false }) : new JobStore(dbPath, { ownsDb: true }));
  const lessonStore =
    opts.lessons ??
    (sharedDb
      ? new LessonStore(sharedDb, { ownsDb: false })
      : new LessonStore(dbPath, { ownsDb: true }));
  const suggestionStore =
    opts.suggestions ??
    (sharedDb
      ? new SuggestionStore(sharedDb, { ownsDb: false })
      : new SuggestionStore(dbPath, { ownsDb: true }));
  const memoryFacts =
    sharedDb
      ? new MemoryFactStore(sharedDb, { ownsDb: false })
      : new MemoryFactStore(dbPath, { ownsDb: true });
  // Önceki çalışmadan yarıda kalan işler yarim_kaldi olarak işaretlenir; otomatik başlatılmaz.
  jobs.recoverInterrupted();
  const memory = new MemoryStore(config.home);
  // İlk açılışta varsayılan bot profillerini oluştur.
  listBots(config);
  const uiDistDir = opts.uiDistDir ?? resolve(import.meta.dir, "../../ui/dist");
  const inbox = opts.inbox ?? new Inbox();
  const pendingApprovals = new Map<string, PendingApproval>();
  const sessionAllowlists = new Map<string, Set<string>>();
  const browserManager = getBrowserManager(config);
  // Oturum silme temizliği: oturumun işleri, cron referansları ve canlı koşusu; başka oturuma dokunmaz.
  const activeRuns = new Map<string, Set<AbortController>>();
  const trackRun = (sessionId: string, controller: AbortController): void => {
    let runs = activeRuns.get(sessionId);
    if (!runs) activeRuns.set(sessionId, (runs = new Set()));
    runs.add(controller);
  };
  const untrackRun = (sessionId: string, controller: AbortController): void => {
    const runs = activeRuns.get(sessionId);
    if (!runs) return;
    runs.delete(controller);
    if (runs.size === 0) activeRuns.delete(sessionId);
  };
  const sessionCleanup = new SessionCleanup({
    store,
    jobs,
    cron: new CronStore(cronFilePath(config)),
    abortRun: (sessionId) => {
      for (const controller of activeRuns.get(sessionId) ?? []) controller.abort();
    },
    log: (message) => logError(config.home, "session", message),
  });
  sessionCleanup.onDeleted((sessionId) => {
    sessionAllowlists.delete(sessionId);
    // Oturumun bekleyen onayları reddedilir; koşu kilitten çıkar ve biter.
    for (const pending of [...pendingApprovals.values()]) {
      if (pending.sessionId === sessionId) {
        removePendingApproval(pending.id)?.resolve({ approved: false });
      }
    }
    return browserManager.closeSession(sessionId);
  });
  // Önceki çalışmadan kalan sarkan iş/cron referansları düzeltilir; başlangıcı engellemez.
  try {
    sessionCleanup.reconcile();
  } catch (err) {
    logError(config.home, "session", `reconcile başarısız: ${errorMessage(err)}`);
  }
  const voiceBridges = new Set<LiveVoiceBridge>();
  const eventClients = new Map<
    ReadableStreamDefaultController<Uint8Array>,
    ReturnType<typeof setInterval> | undefined
  >();
  const sseEncoder = new TextEncoder();

  const sendEventTo = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    payload: Record<string, unknown>,
  ): void => {
    try {
      controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
    } catch {
      eventClients.delete(controller);
    }
  };

  const broadcast = (payload: Record<string, unknown>): void => {
    for (const controller of [...eventClients.keys()]) {
      sendEventTo(controller, payload);
    }
  };

  inbox.subscribe((ev) => broadcast(ev));

  const activityStatusFromJob = (status: JobStatus): ActivityStatus => {
    switch (status) {
      case "calisiyor":
        return "running";
      case "onay_bekliyor":
        return "waiting_approval";
      case "bitti":
        return "done";
      case "hata":
      case "yarim_kaldi":
        return "error";
    }
  };

  const jobStatusFromActivity = (status: ActivityStatus): JobStatus => {
    switch (status) {
      case "running":
        return "calisiyor";
      case "waiting_approval":
        return "onay_bekliyor";
      case "done":
        return "bitti";
      case "error":
        return "hata";
    }
  };

  const toActivityRecord = (job: JobRecord): ActivityRecord => {
    const liveTitle = (job.sessionId ? store.getSession(job.sessionId)?.title : undefined) ?? job.task;
    const legacyStatus = activityStatusFromJob(job.status);
    const finishedAt = job.finishedAt ?? undefined;
    return {
      id: job.id,
      sessionId: job.sessionId ?? "",
      botId: job.bot,
      title: liveTitle,
      task: job.task,
      status: legacyStatus,
      jobStatus: job.status,
      botStatus: job.status,
      startedAt: job.startedAt,
      finishedAt,
      durationMs:
        finishedAt !== undefined ? Math.max(0, finishedAt - job.startedAt) : Math.max(0, Date.now() - job.startedAt),
      error:
        job.error ??
        (job.status === "yarim_kaldi" ? "Sunucu yeniden başlatıldığı için iş yarım kaldı" : undefined),
      outputSummary: job.outputSummary ?? undefined,
      judgeStatus: job.judgeStatus ?? undefined,
      judgeReason: job.judgeReason ?? undefined,
      fallbackFrom: job.fallbackFrom ?? undefined,
      fallbackTo: job.fallbackTo ?? undefined,
      fallbackReason: job.fallbackReason ?? undefined,
      fallbackPaid: job.fallbackPaid || undefined,
    };
  };

  const listActivities = (): ActivityRecord[] => {
    const list = jobs.listJobs(100).map(toActivityRecord);
    const rank = (s: ActivityStatus) =>
      s === "waiting_approval" ? 0 : s === "running" ? 1 : 2;
    return list.sort((a, b) => {
      const r = rank(a.status) - rank(b.status);
      if (r !== 0) return r;
      if (a.finishedAt !== undefined && b.finishedAt !== undefined) {
        return b.finishedAt - a.finishedAt;
      }
      return b.startedAt - a.startedAt;
    });
  };

  const botStatusFor = (botId: string): BotStatus => jobs.botStatus(botId);

  const botStatusMap = (): Record<string, BotStatus> => {
    const ids = listBots(config).map((b) => b.id);
    for (const rec of jobs.listJobs(500)) {
      if (!ids.includes(rec.bot)) ids.push(rec.bot);
    }
    return jobs.botStatuses(ids);
  };

  const notifyJob = (job: JobRecord): void => {
    const activity = toActivityRecord(job);
    broadcast({ type: "job_update", job: activity });
    const status = jobs.botStatus(job.bot);
    broadcast({
      type: "bot_status",
      botId: job.bot,
      status,
      state: agentStateFromBotStatus(status),
      job: activity,
    });
  };

  const listPendingSuggestions = () =>
    suggestionStore.listPendingSuggestions().map((s) => {
      const bot = getBot(config, s.botId);
      const additionsCount = suggestionStore.countAdditions(s.botId);
      return {
        ...s,
        botName: bot?.name ?? s.botId,
        additionsCount,
        maxAdditions: MAX_BOT_ADDITIONS,
        additionsFull: additionsCount >= MAX_BOT_ADDITIONS,
      };
    });

  const listPendingApprovals = (): PendingApprovalInfo[] =>
    [...pendingApprovals.values()]
      .map(({ resolve: _resolve, ...info }) => info)
      .sort((a, b) => a.createdAt - b.createdAt);

  const removePendingApproval = (id: string): PendingApproval | undefined => {
    const pending = pendingApprovals.get(id);
    if (!pending) return undefined;
    pendingApprovals.delete(id);
    broadcast({ type: "approval_removed", id });
    return pending;
  };

  const startActivity = (
    id: string,
    sessionId: string,
    title: string,
    botId?: string,
    task?: string,
  ): void => {
    const job = jobs.createJob({
      id,
      bot: botId ?? DEFAULT_BOT_ID,
      sessionId,
      task: task ?? title,
      status: "calisiyor",
      startedAt: Date.now(),
    });
    notifyJob(job);
  };

  const setActivityStatus = (id: string, status: ActivityStatus, _title?: string): void => {
    const current = jobs.getJob(id);
    if (!current) return;
    const next = jobStatusFromActivity(status);
    if (current.status === next) return;
    const updated = jobs.setStatus(id, next);
    if (updated) notifyJob(updated);
  };

  const finishActivity = (
    id: string,
    status: "done" | "error",
    error?: string,
    _title?: string,
    outputSummary?: string,
  ): void => {
    const current = jobs.getJob(id);
    if (!current || current.finishedAt !== null) return;
    const updated = jobs.setStatus(id, status === "done" ? "bitti" : "hata", {
      error: error ?? null,
      outputSummary: outputSummary ?? current.outputSummary,
      finishedAt: Date.now(),
    });
    if (updated) notifyJob(updated);
  };

  // MCP sunucuları lazy başlar: süreçler ilk ihtiyaçta (await mcpReady) aktive edilir.
  const mcpEnabled = opts.mcp !== false;
  const mcp = new McpManager(mcpEnabled ? config.mcpServers : [], {
    home: config.home,
    autoApprove: config.mcpAutoApprove,
  });
  const startMcp = () =>
    mcp.ensureAll().catch((err) => {
      logError(config.home, "mcp", `connectAll failed: ${errorMessage(err)}`);
      return mcp.statuses;
    });
  let mcpStarted: Promise<McpServerStatus[]> | null = null;
  const mcpReady = {
    then: (onFulfilled?: any, onRejected?: any) => {
      mcpStarted ??= startMcp();
      return mcpStarted.then(onFulfilled, onRejected);
    },
    catch: (onRejected?: any) => {
      mcpStarted ??= startMcp();
      return mcpStarted.catch(onRejected);
    },
    finally: (onFinally?: any) => {
      mcpStarted ??= startMcp();
      return mcpStarted.finally(onFinally);
    },
    [Symbol.toStringTag]: "Promise",
  } as unknown as Promise<McpServerStatus[]>;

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
    const pending = removePendingApproval(id);
    if (!pending) return false;
    // Inbox satırı da düşsün (cevap inbox üzerinden verilmişse zaten düşmüştür).
    inbox.answer(id, decision.approved ? "Onayla" : "Reddet");
    pending.resolve(decision);
    return true;
  };

  const readSkillText = (path: string): { content: string; error: string | null } => {
    try {
      return { content: readFileSync(path, "utf8"), error: null };
    } catch (err) {
      return { content: "", error: errorMessage(err) };
    }
  };

  /**
   * Arayüz için skill listesi: statik tarayıcı (~/.ulaq/skills, proje skills) ve dinamik
   * index'in (skills/index.json) birleşimi. Kapalı skill'ler dahil döner; aç/kapat onlara ulaşır.
   * Tek satır hatası satır bazlı döner, index dosyasının kendisi bozuksa indexError'a gider.
   */
  const listSkillItems = async (): Promise<{ skills: SkillListItem[]; indexError: string | null }> => {
    const scanned = scanSkills(config.skillsDirs, { includeDisabled: true });
    let indexed: SkillIndexEntry[] = [];
    let indexError: string | null = null;
    try {
      // Her listelemede diskten yeniden okunur; arayüzdeki yenile butonu yeni skill'leri getirir.
      indexed = (await loadIndex(true, { includeDisabled: true })).skills;
    } catch (err) {
      // index.json hiç yoksa dinamik sistem kurulmamıştır (hata değil); bozuk dosya loglanır.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        indexError = errorMessage(err);
        logError(config.home, "skills", `index.json okunamadı: ${indexError}`);
      }
    }

    const homeSkillsDir = join(config.home, "skills") + sep;
    const usedPaths = new Set<string>();
    const items: SkillListItem[] = [];
    // Index'teki skill'in görünen adı, dosyadaki frontmatter adından farklı olabilir.
    const runtimeOf = (id: string, altName?: string): SkillRuntimeState => {
      const state = skillRuntimeState(id);
      return state.loaded || !altName || altName === id ? state : skillRuntimeState(altName);
    };

    // 1) Dinamik index: <skills>/<id>/SKILL.md dosyasıyla eşleştirilir.
    for (const entry of indexed) {
      const scannedEntry = scanned.find(
        (s) => basename(s.path) === "SKILL.md" && basename(dirname(s.path)) === entry.id,
      );
      const probe = scannedEntry ? null : probeSkill(entry.id);
      const path = scannedEntry?.path ?? probe?.path ?? "";
      const file = path ? readSkillText(path) : { content: "", error: null };
      const runtime = runtimeOf(entry.id, scannedEntry?.name);
      items.push({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        source: "index",
        path,
        loaded: runtime.loaded,
        loadedAt: runtime.loadedAt,
        enabled: !isSkillEntryDisabled({ name: scannedEntry?.name ?? entry.id, path }),
        error: runtime.error ?? probe?.error ?? file.error,
        triggers: entry.triggers,
        content: file.content,
      });
      if (scannedEntry) usedPaths.add(scannedEntry.path);
    }

    // 2) Statik dosyalar (index'te olmayanlar).
    for (const s of scanned) {
      if (usedPaths.has(s.path)) continue;
      const file = readSkillText(s.path);
      const runtime = runtimeOf(s.name);
      items.push({
        id: s.name,
        name: s.name,
        description: s.description,
        source: s.path.startsWith(homeSkillsDir) ? "home" : "project",
        path: s.path,
        loaded: runtime.loaded,
        loadedAt: runtime.loadedAt,
        enabled: !isSkillEntryDisabled(s),
        error: runtime.error ?? file.error,
        content: file.content,
      });
    }

    items.sort((a, b) => a.id.localeCompare(b.id));
    return { skills: items, indexError };
  };

  /** id, görünen ad ya da skill adıyla arar (editör adıyla kaydeder, arayüz id ile aç/kapat yapar). */
  const findSkillByKey = async (key: string): Promise<SkillListItem | null> => {
    const { skills } = await listSkillItems();
    return skills.find((s) => s.id === key) ?? skills.find((s) => s.name === key) ?? null;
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
      browserEnabled: config.browserEnabled,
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
        mcpStarted = mcp.reconfigure(config.mcpServers).catch((err) => {
          logError(config.home, "mcp", `reconfigure failed: ${errorMessage(err)}`);
          return mcp.statuses;
        });
        await mcpStarted;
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
    trackRun(sessionId, abortController);
    const localPending = new Map<string, (d: ApprovalDecision) => void>();
    const denyAllLocal = () => {
      for (const [id, resolve] of localPending) {
        removePendingApproval(id);
        resolve({ approved: false });
      }
      localPending.clear();
    };
    req.signal.addEventListener("abort", () => {
      abortController.abort();
      denyAllLocal();
    });

    let activeActivityId: string | undefined;
    const toolCallMeta = new Map<string, { name: string; args: Record<string, unknown> }>();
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
          if (anyEv.type === "tool_call_start") {
            const callId = typeof anyEv.id === "string" ? anyEv.id : "";
            if (callId) {
              toolCallMeta.set(callId, {
                name: typeof anyEv.name === "string" ? anyEv.name : "",
                args:
                  anyEv.args && typeof anyEv.args === "object" && !Array.isArray(anyEv.args)
                    ? (anyEv.args as Record<string, unknown>)
                    : {},
              });
            }
          } else if (anyEv.type === "tool_result") {
            const callId = typeof anyEv.id === "string" ? anyEv.id : "";
            const meta = toolCallMeta.get(callId);
            const toolName = String(anyEv.name ?? meta?.name ?? "");
            if (recId && toolName === "terminal") {
              const job = jobs.getJob(recId);
              if (job) {
                const command =
                  typeof meta?.args?.command === "string" ? meta.args.command : null;
                const record = jobs.addOutput({
                  jobId: recId,
                  bot: job.bot,
                  sessionId: job.sessionId,
                  tool: toolName,
                  command,
                  output: typeof anyEv.output === "string" ? anyEv.output : String(anyEv.output ?? ""),
                  isError: Boolean(anyEv.isError),
                  createdAt: Date.now(),
                });
                broadcast({ type: "output_added", output: record, botId: job.bot });
              }
            }
            if (recId && (toolName === "terminal" || toolName === "write_file")) {
              const diff = collectGitDiff(config.cwd);
              if (diff) anyEv.diff = diff;
            }
          } else if (anyEv.type === "session") {
            if (recId) setActivityStatus(recId, "running", store.getSession(sessionId)?.title);
          } else if (anyEv.type === "approval_request") {
            if (recId) setActivityStatus(recId, "waiting_approval");
          } else if (anyEv.type === "approval_resolved") {
            if (typeof anyEv.id === "string") {
              removePendingApproval(anyEv.id);
              inbox.answer(anyEv.id, anyEv.approved === true ? "Onayla" : "Reddet");
            }
            if (recId) setActivityStatus(recId, "running");
          } else if (anyEv.type === "error") {
            if (recId) finishActivity(recId, "error", String(anyEv.message ?? "hata"));
          } else if (anyEv.type === "done") {
            if (recId) {
              const aborted = anyEv.stopReason === "aborted";
              const summary =
                typeof anyEv.text === "string" && anyEv.text.trim()
                  ? anyEv.text.trim().slice(0, 500)
                  : aborted
                    ? "durduruldu"
                    : undefined;
              finishActivity(
                recId,
                aborted ? "error" : "done",
                aborted ? "durduruldu" : undefined,
                store.getSession(sessionId)?.title,
                summary,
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
            const previousJob = jobs.latestJobForSession(responder.id, sessionId);
            const correction =
              isLikelyCorrection(text) && previousJob
                ? { text, job: previousJob }
                : null;
            const botLessons = lessonStore
              .recentLessons(responder.id, 10)
              .map((l) => l.lesson);
            const additionsPrompt = formatAdditionsPrompt(
              suggestionStore.listAdditions(responder.id),
            );
            const actId = `act_${randomUUID().slice(0, 8)}`;
            activeActivityId = actId;
            startActivity(
              actId,
              sessionId,
              store.getSession(sessionId)?.title ?? session.title,
              responder.id,
              text || store.getSession(sessionId)?.title || session.title,
            );
            send({
              type: "bot_start",
              botId: responder.id,
              botName: responder.name,
              botIndex: index,
              botTotal: total,
            });
            // Codemode açık profilde salt-okunur tool'lar exec_code arkasında toplanır.
            const tools = applyCodemode(
              filterToolsForProfile(
                [
                  ...createToolRegistry({
                    memory: rpMemory,
                    skills,
                    config,
                    onSkillUse: (skill) => {
                      skillUsage.recordUse(skill);
                      recordSkillLoaded(skill.name);
                    },
                  }),
                  createDelegateTool({ jobId: actId }),
                  ...mcp.toolDefs(),
                ],
                responder.tools,
              ),
              responder.codemode,
            );

            const jobTask = text || store.getSession(sessionId)?.title || session.title;
            const allCalls: ToolEvidence[] = [];
            let finalDone: Extract<AgentEvent, { type: "done" }> | undefined;
            let runError: string | undefined;
            let finalJudge: { approved: boolean; reason: string } | undefined;
            let retryFeedback: string | undefined;
            let judgeRequired: boolean | undefined;
            let attempt = 0;

            while (attempt < 2) {
              const attemptCalls: ToolEvidence[] = [];
              const callById = new Map<string, ToolEvidence>();
              let doneEv: Extract<AgentEvent, { type: "done" }> | undefined;
              let errMsg: string | undefined;

              const extraPrompt = [
                responder.systemPrompt,
                additionsPrompt,
                memoryEnabled(config) ? formatKnownFacts(recallFacts(memoryFacts, text, 10)) : "",
                attempt > 0 && retryFeedback
                  ? `## Yargıç reddi\n${retryFeedback}`
                  : "",
              ]
                .filter(Boolean)
                .join("\n\n");

              for await (const ev of runAgent({
                config,
                store,
                sessionId,
                userMessage: index === 0 && attempt === 0 ? { role: "user", content } : undefined,
                botId: responder.id,
                model: rpModel,
                fallback: rpFallback,
                memory: rpMemory,
                skills,
                tools,
                extraSystemPrompt: extraPrompt,
                lessons: botLessons,
                retryFeedback: attempt > 0 ? retryFeedback : undefined,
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
                    const info: PendingApprovalInfo = {
                      id: approval.id,
                      sessionId,
                      botId: responder.id,
                      botName: responder.name,
                      jobId: actId,
                      tool: approval.tool,
                      args: approval.args,
                      description: approval.description,
                      title: text || store.getSession(sessionId)?.title || session.title,
                      createdAt: Date.now(),
                    };
                    localPending.set(approval.id, resolveDecision);
                    pendingApprovals.set(approval.id, {
                      ...info,
                      resolve: (d) => {
                        localPending.delete(approval.id);
                        resolveDecision(d);
                      },
                    });
                    broadcast({ type: "approval_added", approval: info });
                    // Inbox satırı: cevap gelince onay kararına dönüşür.
                    void inbox
                      .approval(responder.id, approval.description || approval.tool, {
                        id: approval.id,
                      })
                      .then((answer) => {
                        resolveApproval(approval.id, { approved: answer === "Onayla" });
                      });
                  });
                },
              })) {
                if (ev.type === "done") {
                  doneEv = ev;
                  continue;
                }
                if (ev.type === "error") {
                  errMsg = ev.message;
                  send(ev);
                  continue;
                }
                if (ev.type === "model_fallback") {
                  const updated = jobs.setFallback(actId, {
                    from: ev.from,
                    to: ev.to,
                    reason: ev.reason,
                  });
                  if (updated) notifyJob(updated);
                }
                if (ev.type === "tool_call_start") {
                  const item: ToolEvidence = {
                    name: ev.name,
                    args: ev.args ?? {},
                    output: "",
                    isError: false,
                  };
                  callById.set(ev.id, item);
                  attemptCalls.push(item);
                } else if (ev.type === "tool_result") {
                  let item = callById.get(ev.id);
                  if (!item) {
                    item = { name: ev.name, args: {}, output: "", isError: false };
                    callById.set(ev.id, item);
                    attemptCalls.push(item);
                  }
                  item.output = typeof ev.output === "string" ? ev.output : String(ev.output ?? "");
                  item.isError = Boolean(ev.isError);
                }
                send(ev);
              }

              allCalls.push(...attemptCalls);
              if (doneEv) totalTurns += doneEv.turns;

              if (abortController.signal.aborted) {
                anyAborted = true;
                finalDone = doneEv;
                break;
              }
              if (errMsg || !doneEv) {
                runError = errMsg ?? "model yanıtı tamamlanmadı";
                finalDone = undefined;
                break;
              }

              finalDone = doneEv;
              if (doneEv.stopReason === "aborted") {
                anyAborted = true;
                break;
              }

              const claim = typeof doneEv.text === "string" ? doneEv.text : "";
              if (judgeRequired === undefined) {
                judgeRequired = shouldJudgeJob({
                  task: jobTask,
                  calls: attemptCalls,
                  claim,
                  cwd: config.cwd,
                });
              }
              if (!judgeRequired) break;

              const judgment = await judgeJob({
                config,
                task: jobTask,
                claim,
                cwd: config.cwd,
                calls: allCalls,
                model: rpModel,
                fallback: rpFallback,
              });
              finalJudge = { approved: judgment.approved, reason: judgment.reason };
              const judged = jobs.setJudgeDecision(
                actId,
                judgment.approved ? "onaylandi" : "reddedildi",
                judgment.reason,
              );
              if (judged) notifyJob(judged);

              if (judgment.approved) break;
              if (attempt === 0) {
                send({
                  type: "judge_result",
                  approved: false,
                  reason: judgment.reason,
                  attempt: 1,
                  final: false,
                  botId: responder.id,
                });
                retryFeedback = judgment.reason;
                attempt += 1;
                continue;
              }
              break;
            }

            if (abortController.signal.aborted) {
              anyAborted = true;
              break;
            }

            const unfinishedCollect = jobs.getJob(actId);
            if (!unfinishedCollect) {
              /* iş kaydı silinmişse akış devam eder */
            }
            const rejected = Boolean(finalJudge && !finalJudge.approved);
            if (rejected) {
              const updated = jobs.setStatus(actId, "yarim_kaldi", {
                error: finalJudge!.reason,
                outputSummary:
                  typeof finalDone?.text === "string" && finalDone.text.trim()
                    ? finalDone.text.trim().slice(0, 500)
                    : unfinishedCollect?.outputSummary,
                finishedAt: Date.now(),
              });
              if (updated) notifyJob(updated);
            } else if (finalDone) {
              const aborted = finalDone.stopReason === "aborted";
              const summary =
                typeof finalDone.text === "string" && finalDone.text.trim()
                  ? finalDone.text.trim().slice(0, 500)
                  : aborted
                    ? "durduruldu"
                    : undefined;
              finishActivity(
                actId,
                aborted ? "error" : "done",
                aborted ? "durduruldu" : undefined,
                store.getSession(sessionId)?.title,
                summary,
              );
            } else if (!runError) {
              finishActivity(actId, "error", "model yanıtı tamamlanmadı");
            }
            activeActivityId = undefined;

            if (rejected) {
              inbox.error(
                responder.id,
                `Yargıç reddetti: ${finalJudge!.reason || "gerekçe yok"}`,
              );
            } else if (finalDone) {
              if (finalDone.stopReason === "aborted") {
                inbox.error(responder.id, "İş durduruldu");
              } else {
                const doneTitle =
                  typeof finalDone.text === "string" && finalDone.text.trim()
                    ? finalDone.text.trim().slice(0, 160)
                    : store.getSession(sessionId)?.title || text || "İş tamamlandı";
                inbox.done(responder.id, doneTitle);
              }
            } else if (runError) {
              inbox.error(responder.id, runError);
            }

            if (finalDone) {
              lastDone = finalDone;
              if (total === 1) {
                send(finalDone);
              } else {
                send({ ...finalDone, type: "bot_done", botId: responder.id });
              }
            }
            if (finalJudge) {
              send({
                type: "judge_result",
                approved: finalJudge.approved,
                reason: finalJudge.reason,
                attempt: attempt + 1,
                final: true,
                botId: responder.id,
              });
            }

            const finishedJob = jobs.getJob(actId);
            const jobFailed = Boolean(
              finishedJob &&
                (finishedJob.status === "hata" || finishedJob.status === "yarim_kaldi") &&
                finishedJob.error !== "durduruldu",
            );
            if (finishedJob && (jobFailed || correction)) {
              const sourceJob = jobFailed ? finishedJob : correction!.job;
              const sourceError = jobFailed
                ? (finishedJob.error ?? runError ?? "bilinmeyen hata")
                : null;
              try {
                const learned = await learnFromJob({
                  config,
                  store: lessonStore,
                  botId: responder.id,
                  botName: responder.name,
                  job: {
                    id: sourceJob.id,
                    task: sourceJob.task,
                    error: sourceError ?? sourceJob.error,
                    outputSummary: sourceJob.outputSummary,
                  },
                  failed: jobFailed,
                  error: sourceError,
                  correction: correction?.text ?? null,
                  rejectionReason: rejected ? finalJudge!.reason : null,
                  model: rpModel,
                  fallback: rpFallback,
                });
                if (learned) {
                  broadcast({ type: "lessons_updated", botId: responder.id });
                }
              } catch (err) {
                logError(config.home, "lessons", `ders kaydedilemedi: ${errorMessage(err)}`);
              }
              if (jobFailed) {
                try {
                  const failureReason = sourceError ?? "bilinmeyen hata";
                  const proposal = await maybePropose({
                    config,
                    store: suggestionStore,
                    botId: responder.id,
                    botName: responder.name,
                    task: sourceJob.task,
                    failureType: classifyFailure(failureReason, sourceJob.task),
                    reason: failureReason,
                    sourceJobId: sourceJob.id,
                    model: rpModel,
                    fallback: rpFallback,
                  });
                  if (proposal.suggestion) {
                    broadcast({
                      type: "suggestion_added",
                      suggestion: {
                        ...proposal.suggestion,
                        botName: responder.name,
                      },
                    });
                  }
                } catch (err) {
                  logError(config.home, "proposer", `öneri kaydedilemedi: ${errorMessage(err)}`);
                }
              }
            }
            // Self-evolution Faz 1: direkt bot görevi tamamlanınca TEK çağrıyla ders önerisi.
            // Aynı görev kimliği (actId) için alt ajan ya da önceki adım öneri açtıysa tekrar açılmaz.
            if (finalDone && finalDone.stopReason !== "aborted" && evolutionEnabled(config)) {
              try {
                const evolution = sharedDb
                  ? new EvolutionStore(sharedDb, { ownsDb: false })
                  : new EvolutionStore(dbPath);
                try {
                  await proposeLessonFromTask({
                    config,
                    store: evolution,
                    botId: responder.id,
                    botName: responder.name,
                    task: finishedJob?.task ?? jobTask,
                    summary: typeof finalDone.text === "string" ? finalDone.text : "",
                    jobId: actId,
                    skills,
                    model: rpModel,
                    fallback: rpFallback,
                  });
                } finally {
                  if (!sharedDb) evolution.close();
                }
              } catch (err) {
                logError(config.home, "evolution", `öneri kaydedilemedi: ${errorMessage(err)}`);
              }
            }
            // Zamanlı hafıza: görev tamamlanınca TEK çağrıyla kalıcı bilgi çıkarımı.
            // Hata sessizce yutulur; görev yanıtı ve durum kodu etkilenmez.
            if (finalDone && finalDone.stopReason !== "aborted" && memoryEnabled(config)) {
              try {
                const facts = sharedDb
                  ? new MemoryFactStore(sharedDb, { ownsDb: false })
                  : new MemoryFactStore(dbPath);
                try {
                  await extractFactsFromTask({
                    config,
                    store: facts,
                    task: finishedJob?.task ?? jobTask,
                    summary: typeof finalDone.text === "string" ? finalDone.text : "",
                    source: `job:${actId}`,
                    model: rpModel,
                    fallback: rpFallback,
                  });
                } finally {
                  if (!sharedDb) facts.close();
                }
              } catch (err) {
                logError(config.home, "memory-facts", `bilgi kaydedilemedi: ${errorMessage(err)}`);
              }
            }
            if (finishedJob && finishedJob.finishedAt !== null) activeActivityId = undefined;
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
          untrackRun(sessionId, abortController);
          stopHeartbeat();
          denyAllLocal();
          if (activeActivityId) {
            const rec = jobs.getJob(activeActivityId);
            if (rec && rec.finishedAt === null) {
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
        untrackRun(sessionId, abortController);
        stopHeartbeat();
        abortController.abort();
        denyAllLocal();
        if (activeActivityId) {
          const rec = jobs.getJob(activeActivityId);
          if (rec && rec.finishedAt === null) {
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
    if (has("codemode") && body.codemode !== undefined && typeof body.codemode !== "boolean") {
      return "codemode true veya false olmalı";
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

    if (path === "/api/events" && req.method === "GET") {
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (heartbeat !== undefined) clearInterval(heartbeat);
        heartbeat = undefined;
        if (controllerRef) {
          eventClients.delete(controllerRef);
          controllerRef = undefined;
        }
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllerRef = controller;
          eventClients.set(controller, undefined);
          sendEventTo(controller, {
            type: "snapshot",
            bots: botStatusMap(),
            approvals: listPendingApprovals(),
            suggestions: listPendingSuggestions(),
            activities: listActivities(),
            inbox: inbox.list(),
          });
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify({ type: "heartbeat" })}\n\n`));
            } catch {
              cleanup();
            }
          }, 15_000);
          heartbeat.unref?.();
          eventClients.set(controller, heartbeat);
          req.signal.addEventListener("abort", cleanup, { once: true });
        },
        cancel() {
          cleanup();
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
    }

    if (path === "/api/approvals" && req.method === "GET") {
      return json({ approvals: listPendingApprovals() });
    }

    if (path === "/api/inbox" && req.method === "GET") {
      return json({ items: inbox.list(), pending: inbox.pendingCount() });
    }

    const inboxMatch = /^\/api\/inbox\/([^/]+)$/.exec(path);
    if (inboxMatch && req.method === "POST") {
      const id = decodeURIComponent(inboxMatch[1]);
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        return errorJson("Geçersiz JSON", 400);
      }
      if (body && typeof body.dismiss === "boolean" && body.dismiss) {
        if (!inbox.dismiss(id)) return errorJson("Inbox satırı bulunamadı", 404);
        return json({ ok: true, id, dismissed: true });
      }
      const answer = typeof body?.answer === "string" ? body.answer.trim() : "";
      if (!answer) return errorJson("Cevap boş olamaz", 400);
      if (!inbox.answer(id, answer)) {
        return errorJson("Inbox satırı bulunamadı (zaten cevaplanmış olabilir)", 404);
      }
      return json({ ok: true, id, answer });
    }

    if (path === "/api/bot-status" && req.method === "GET") {
      const statuses = botStatusMap();
      const states: Record<string, string> = {};
      for (const [botId, status] of Object.entries(statuses)) {
        states[botId] = agentStateFromBotStatus(status);
      }
      return json({ statuses, states, bots: statuses });
    }

    if (path === "/api/activity" && req.method === "GET") {
      return json({ activities: listActivities(), bots: botStatusMap() });
    }

    if (path === "/api/jobs" && req.method === "GET") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 200) || 200));
      const list = jobs.listJobs(limit);
      const records = list.map(toActivityRecord);
      return json({
        jobs: list.map((job) => ({
          id: job.id,
          bot: job.bot,
          botId: job.bot,
          sessionId: job.sessionId,
          task: job.task,
          gorev: job.task,
          status: job.status,
          durum: job.status,
          startedAt: job.startedAt,
          baslangic: job.startedAt,
          finishedAt: job.finishedAt,
          bitis: job.finishedAt,
          outputSummary: job.outputSummary ?? "",
          ciktiOzeti: job.outputSummary ?? "",
          error: job.error,
          judgeStatus: job.judgeStatus,
          judgeReason: job.judgeReason,
          fallbackFrom: job.fallbackFrom,
          fallbackTo: job.fallbackTo,
          fallbackReason: job.fallbackReason,
          fallbackPaid: job.fallbackPaid,
          botStatus: jobs.botStatus(job.bot),
        })),
        activities: records,
        bots: botStatusMap(),
      });
    }

    if (path === "/api/outputs" && req.method === "GET") {
      const bot = (url.searchParams.get("botId") ?? url.searchParams.get("bot") ?? "").trim();
      const sessionId = (url.searchParams.get("sessionId") ?? "").trim();
      const limit = Math.min(
        500,
        Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100),
      );
      return json({
        outputs: jobs.listOutputs({
          bot: bot || undefined,
          sessionId: sessionId || undefined,
          limit,
        }),
      });
    }

    if (path === "/api/diff" && req.method === "GET") {
      let cwd = config.cwd;
      const rel = (url.searchParams.get("cwd") ?? "").trim();
      if (rel) {
        const root = resolve(config.cwd);
        const candidate = resolve(root, rel);
        if (candidate === root || candidate.startsWith(root + sep)) cwd = candidate;
      }
      return json({ diff: collectGitDiff(cwd), cwd });
    }

    if (path === "/api/files" && req.method === "GET") {
      const requested = (url.searchParams.get("path") ?? "").trim();
      if (!requested) return errorJson("path gerekli", 400);
      try {
        return json(readEditableFile(config.cwd, requested));
      } catch (err) {
        return fileEditError(err);
      }
    }

    if (path === "/api/files" && req.method === "PUT") {
      let body: any;
      try {
        body = await req.json();
      } catch {
        return errorJson("Geçersiz JSON", 400);
      }
      const requested = typeof body?.path === "string" ? body.path.trim() : "";
      if (!requested || typeof body?.content !== "string" || typeof body?.version !== "string") {
        return errorJson("path, content ve version gerekli", 400);
      }
      try {
        const saved = saveEditableFile(config.cwd, requested, body.content, body.version);
        return json({ ok: true, path: saved.path, version: saved.version, size: saved.size });
      } catch (err) {
        return fileEditError(err);
      }
    }

    if (path === "/api/bots" && req.method === "GET") {
      const statuses = botStatusMap();
      return json({
        bots: listBots(config).map((bot) => {
          const additionsCount = suggestionStore.countAdditions(bot.id);
          const status = statuses[bot.id] ?? "bosta";
          return {
            ...bot,
            status,
            state: agentStateFromBotStatus(status),
            lessonCount: lessonStore.countLessons(bot.id),
            additionsCount,
            additionsLimit: MAX_BOT_ADDITIONS,
            additionsFull: additionsCount >= MAX_BOT_ADDITIONS,
          };
        }),
      });
    }

    if (path === "/api/suggestions" && req.method === "GET") {
      return json({ suggestions: listPendingSuggestions() });
    }

    const suggestionProbeMatch = /^\/api\/suggestions\/(\d+)\/probe$/.exec(path);
    if (suggestionProbeMatch && req.method === "POST") {
      const id = Number(suggestionProbeMatch[1]);
      const started = suggestionStore.startProbe(id);
      if (!started.ok) {
        return errorJson(started.error, started.status);
      }
      const suggestion = started.suggestion;
      broadcast({ type: "suggestions_updated", botId: suggestion.botId });
      await mcpReady;
      const sourceJob = suggestion.sourceJobId
        ? jobs.getJob(suggestion.sourceJobId)
        : null;
      const outcome = await runSuggestionProbe({
        config,
        suggestion,
        sourceJob,
        botProfile: getBot(config, suggestion.botId),
        lessons: lessonStore.recentLessons(suggestion.botId, 10).map((l) => l.lesson),
        existingAdditions: suggestionStore.listAdditions(suggestion.botId),
        extraTools: mcp.toolDefs(),
      });
      const updated = suggestionStore.finishProbe(id, outcome.status, outcome.reason);
      broadcast({ type: "suggestions_updated", botId: suggestion.botId });
      return json({ ok: true, suggestion: updated });
    }

    const suggestionDecisionMatch = /^\/api\/suggestions\/(\d+)\/(accept|reject)$/.exec(path);
    if (suggestionDecisionMatch && req.method === "POST") {
      const id = Number(suggestionDecisionMatch[1]);
      const action = suggestionDecisionMatch[2];
      if (action === "accept") {
        const result = suggestionStore.acceptSuggestion(id);
        if (!result.suggestion) return errorJson(result.error ?? "Öneri bulunamadı", 404);
        if (!result.addition) return errorJson(result.error ?? "Öneri kabul edilemedi", 400);
        broadcast({ type: "suggestions_updated", botId: result.suggestion.botId });
        return json({ ok: true, suggestion: result.suggestion, addition: result.addition });
      }
      const rejected = suggestionStore.rejectSuggestion(id);
      if (!rejected) return errorJson("Öneri bulunamadı", 404);
      broadcast({ type: "suggestions_updated", botId: rejected.botId });
      return json({ ok: true, suggestion: rejected });
    }

    const botAdditionsMatch = /^\/api\/bots\/([^/]+)\/additions$/.exec(path);
    if (botAdditionsMatch && req.method === "GET") {
      const id = decodeURIComponent(botAdditionsMatch[1]);
      if (!getBot(config, id)) return errorJson("Bot bulunamadı", 404);
      const additions = suggestionStore.listAdditions(id);
      const count = additions.length;
      return json({
        botId: id,
        additions,
        limit: MAX_BOT_ADDITIONS,
        full: count >= MAX_BOT_ADDITIONS,
      });
    }

    const botAdditionMatch = /^\/api\/bots\/([^/]+)\/additions\/(\d+)$/.exec(path);
    if (botAdditionMatch && req.method === "DELETE") {
      const id = decodeURIComponent(botAdditionMatch[1]);
      if (!getBot(config, id)) return errorJson("Bot bulunamadı", 404);
      const additionId = Number(botAdditionMatch[2]);
      if (!suggestionStore.deleteAddition(id, additionId)) {
        return errorJson("Prompt eki bulunamadı", 404);
      }
      broadcast({ type: "suggestions_updated", botId: id });
      return json({ ok: true, botId: id, id: additionId });
    }

    const botLessonsMatch = /^\/api\/bots\/([^/]+)\/lessons$/.exec(path);
    if (botLessonsMatch && req.method === "GET") {
      const id = decodeURIComponent(botLessonsMatch[1]);
      if (!getBot(config, id)) return errorJson("Bot bulunamadı", 404);
      return json({ botId: id, lessons: lessonStore.listLessons(id, 100) });
    }

    const botLessonMatch = /^\/api\/bots\/([^/]+)\/lessons\/(\d+)$/.exec(path);
    if (botLessonMatch && req.method === "DELETE") {
      const id = decodeURIComponent(botLessonMatch[1]);
      if (!getBot(config, id)) return errorJson("Bot bulunamadı", 404);
      const lessonId = Number(botLessonMatch[2]);
      if (!lessonStore.deleteLesson(id, lessonId)) {
        return errorJson("Ders bulunamadı", 404);
      }
      broadcast({ type: "lessons_updated", botId: id });
      return json({ ok: true, botId: id, id: lessonId });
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
        // Oturum + bağlı işler + cron referansları; yarıda kalırsa hiçbir şey silinmez.
        let result: Awaited<ReturnType<SessionCleanup["deleteSession"]>>;
        try {
          result = await sessionCleanup.deleteSession(id);
        } catch (err) {
          return errorJson(`Oturum silinemedi: ${errorMessage(err)}`, 500);
        }
        if (!result.ok) return errorJson("Oturum bulunamadı", 404);
        return json({ ok: true, jobs: result.jobs, outputs: result.outputs, cronRefs: result.cronRefs });
      }
    }

    if (path === "/api/search" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
      const grouped = searchAll({
        query: q,
        limit,
        config,
        sessions: store,
        jobs,
        memory,
      });
      return json({
        query: q,
        engine: grouped.engine,
        results: grouped.results,
        groups: grouped.groups,
      });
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
      return json(await listSkillItems());
    }

    const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(path);
    if (skillMatch) {
      const key = decodeURIComponent(skillMatch[1]);
      const skill = await findSkillByKey(key);
      if (!skill) return errorJson("Skill bulunamadı", 404);
      if (req.method === "GET") return json({ skill });

      if (req.method === "PUT" || req.method === "PATCH") {
        let body: any;
        try {
          body = await req.json();
        } catch {
          return errorJson("Geçersiz JSON gövdesi", 400);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return errorJson("Geçersiz istek gövdesi", 400);
        }
        const has = (field: string) => Object.prototype.hasOwnProperty.call(body, field);

        // enabled: config'e kalıcı yazılır (skills.disabled); core index'i ve yüklemeyi uygular.
        if (has("enabled")) {
          if (typeof body.enabled !== "boolean") {
            return errorJson("enabled true/false olmalı", 400);
          }
          const next = new Set(config.skillsDisabled ?? []);
          if (body.enabled) next.delete(skill.id);
          else next.add(skill.id);
          try {
            saveConfigSettings(config, { skillsDisabled: [...next] });
          } catch (err) {
            logError(config.home, "skills", `aç/kapat kaydedilemedi: ${errorMessage(err)}`);
            return errorJson(`Skill durumu kaydedilemedi: ${errorMessage(err)}`, 500);
          }
        }

        // content: Settings editörünün mevcut sözleşmesi (skill dosyasını yazar).
        if (has("content")) {
          if (typeof body.content !== "string") {
            return errorJson("content metni gerekli", 400);
          }
          writeFileSync(skill.path, body.content);
        }

        if (!has("enabled") && !has("content")) return errorJson("content metni gerekli", 400);
        const updated = (await listSkillItems()).skills.find((s) => s.id === skill.id) ?? skill;
        return json({ skill: updated });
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
          const tools = applyCodemode(
            filterToolsForProfile(
              [
                ...createToolRegistry({ memory: botMemory, skills, config }),
                ...mcp.toolDefs(),
              ],
              responder?.tools ?? ["*"],
            ),
            Boolean(responder?.codemode),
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
          const voiceLessons = lessonStore
            .recentLessons(botId, 10)
            .map((l) => l.lesson);
          const voiceAdditions = formatAdditionsPrompt(
            suggestionStore.listAdditions(botId),
          );
          const systemPrompt = [
            basePrompt,
            extraPrompt ? `## Bot profili\n${extraPrompt}` : "",
            voiceLessons.length
              ? `Derslerin:\n${voiceLessons.map((l) => `- ${l}`).join("\n")}`
              : "",
            voiceAdditions,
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
    jobs,
    lessons: lessonStore,
    suggestions: suggestionStore,
    inbox,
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
      for (const [controller, heartbeat] of eventClients) {
        if (heartbeat !== undefined) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* zaten kapalı */
        }
      }
      eventClients.clear();
      server.stop(true);
      suggestionStore.close();
      lessonStore.close();
      memoryFacts.close();
      store.close();
      jobs.close();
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
