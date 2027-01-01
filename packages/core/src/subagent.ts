import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runAgent } from "./agent";
import { botMemoryDir, listBots, type BotProfile } from "./bots";
import type { UlaqConfig } from "./config";
import { SkillUsageStore } from "./curator";
import { EvolutionStore, evolutionEnabled, proposeLessonFromTask } from "./evolution";
import { MemoryFactStore, extractFactsFromTask, memoryEnabled } from "./memory-facts";
import { errorMessage, logError } from "./log";
import { MemoryStore } from "./memory";
import { streamCompletion, type ProviderFn } from "./provider";
import { loadRoles, type RoleDef } from "./roles";
import { SessionStore } from "./sessions";
import { scanSkills, type SkillEntry } from "./skills";
import { recordSkillLoaded } from "./skills/skillState";
import { getBrowserManager } from "./browser";
import { applyCodemode, createToolRegistry, isProfileOnlyTool } from "./tools";
import type { SubagentUiEvent, ToolDef, ToolResult } from "./types";

export const SUBAGENT_MAX_TURNS = 15;
export const MAX_PARALLEL_SUBAGENTS = 4;

export interface RunSubagentOptions {
  id?: string;
  role: RoleDef;
  task: string;
  config: UlaqConfig;
  cwd: string;
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
  autoApprove?: boolean;
  autoDeny?: boolean;
  approvedTools?: Set<string>;
  /** Bot profili ile çalışıyorsa hafıza izole olarak profil klasöründen okunur/yazılır. */
  profile?: BotProfile;
  /** Ana görevin kimliği (act_...): evolution önerilerinde görev başına tek kayıt için. */
  jobId?: string | null;
  skills?: SkillEntry[];
  memory?: MemoryStore;
  signal?: AbortSignal;
  maxTurns?: number;
  emit?: (ev: SubagentUiEvent) => void;
}

export interface RunSubagentResult {
  id: string;
  role: string;
  ok: boolean;
  summary: string;
  text: string;
  turns: number;
  toolCalls: number;
  error?: string;
}

/** Profil alanlarını alt agent rol tanımına dönüştürür; eski rol varsa tool listesi korunur. */
export function profileToRole(profile: BotProfile, legacyRole?: RoleDef): RoleDef {
  const tools = profile.tools.length
    ? [...profile.tools]
    : [
        ...new Set([
          ...(legacyRole?.tools?.length ? legacyRole.tools : []),
          "memory",
        ]),
      ];
  return {
    name: profile.id,
    description: profile.name,
    tools,
    systemPrompt:
      profile.systemPrompt.trim() ||
      legacyRole?.systemPrompt ||
      `You are the "${profile.name}" bot.`,
    path: legacyRole?.path ?? "",
  };
}

export function buildSubagentPrompt(
  role: RoleDef,
  cwd: string,
  tools: ToolDef[],
  maxTurns: number,
): string {
  const toolNames = tools.map((t) => t.name);
  return [
    role.systemPrompt,
    "",
    "## Subagent context",
    `- Role: ${role.name} — ${role.description}`,
    `- Working directory: ${cwd}`,
    `- Allowed tools: ${toolNames.join(", ") || "(none)"}`,
    `- Turn budget: ${maxTurns}`,
    "You are a subagent spawned by the main Ulaq agent. You have your own isolated context and cannot ask the user questions.",
    "Only use the allowed tools listed above; other tools are unavailable to you. File/command rules from your role apply.",
    "Finish with a concise final answer that the parent agent can use directly. Do not repeat the task text back.",
  ].join("\n");
}

function truncate(s: string, max: number): string {
  const clean = s.trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function progressNote(name: string, args: Record<string, unknown>): string {
  if (typeof args.command === "string") return `${name}: ${truncate(args.command, 80)}`;
  if (typeof args.path === "string") return `${name}: ${args.path}`;
  if (typeof args.query === "string") return `${name}: ${truncate(args.query, 60)}`;
  if (typeof args.name === "string") return `${name}: ${args.name}`;
  return name;
}

/**
 * Tek bir alt agentı kendi context'i ve 15 turluk bütçesiyle çalıştırır.
 * Sonuç özet olarak ana agent'a döner; alt agent verileri geçici bellekte tutulur.
 */
export async function runSubagent(opts: RunSubagentOptions): Promise<RunSubagentResult> {
  const id = opts.id ?? `sub_${randomUUID().slice(0, 8)}`;
  const role = opts.role;
  const config = opts.config;
  const profile = opts.profile;
  // Profil botları her zaman yalnızca kendi MEMORY.md/klasörüne erişir.
  const memory = profile
    ? new MemoryStore(botMemoryDir(config.home, profile.id))
    : (opts.memory ?? new MemoryStore(config.home));
  const skills = opts.skills ?? scanSkills(config.skillsDirs);
  const maxTurns = opts.maxTurns ?? config.subagentMaxTurns ?? SUBAGENT_MAX_TURNS;
  const allowed = new Set(role.tools);
  const baseTools = createToolRegistry({
    memory,
    skills,
    config,
    onSkillUse: (skill) => {
      new SkillUsageStore(`${config.home}/skill-usage.json`).recordUse(skill);
      recordSkillLoaded(skill.name);
    },
  });
  const tools = applyCodemode(
    baseTools.filter(
      (t) =>
        (t.name !== "memory" || Boolean(profile)) &&
        t.name !== "settings" &&
        // "*" wildcard'ı profil-only tool'ları açmaz; profile açıkça yazılması gerekir.
        (allowed.has(t.name) || (allowed.has("*") && !isProfileOnlyTool(t.name))),
    ),
    Boolean(profile?.codemode),
  );

  const store = new SessionStore(":memory:");
  const session = store.createSession({ title: `alt-agent: ${role.name}` });
  let summaryText = "";
  let turns = 0;
  let toolCalls = 0;
  let ok = false;
  let error: string | undefined;

  const emit = opts.emit;
  try {
    emit?.({ type: "subagent_start", id, role: role.name, task: opts.task });
    emit?.({ type: "subagent_progress", id, role: role.name, note: "başladı", turn: 0 });

    for await (const ev of runAgent({
      config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: opts.task },
      model: opts.model,
      fallback: opts.fallback,
      cwd: opts.cwd,
      signal: opts.signal,
      autoApprove: opts.autoApprove,
      autoDeny: opts.autoDeny,
      approvedTools: opts.approvedTools,
      onApproval: async () => ({ approved: false }),
      provider: opts.provider ?? streamCompletion,
      tools,
      memory,
      skills,
      maxTurns,
      systemPrompt: buildSubagentPrompt(role, opts.cwd, tools, maxTurns),
      noLearning: true,
    })) {
      if (ev.type === "text_delta") {
        summaryText += ev.text;
      } else if (ev.type === "turn_start") {
        turns = Math.max(turns, ev.turn);
        emit?.({ type: "subagent_progress", id, role: role.name, note: `tur ${ev.turn}`, turn: ev.turn });
      } else if (ev.type === "tool_call_start") {
        toolCalls += 1;
        emit?.({
          type: "subagent_progress",
          id,
          role: role.name,
          note: progressNote(ev.name, ev.args),
          turn: turns,
        });
      } else if (ev.type === "tool_result") {
        const mark = ev.isError ? "✗" : "✓";
        emit?.({
          type: "subagent_progress",
          id,
          role: role.name,
          note: `${mark} ${truncate(ev.summary ?? ev.output.split("\n")[0] ?? ev.name, 90)}`,
          turn: turns,
        });
      } else if (ev.type === "done") {
        turns = ev.turns;
        ok = ev.stopReason === "complete";
        if (ev.text.trim()) summaryText = ev.text;
        if (ev.stopReason === "max_turns") {
          error = `Alt agent ${maxTurns} turda tamamlanamadı (tur bütçesi doldu).`;
        }
      } else if (ev.type === "error") {
        error = ev.message;
        ok = false;
      }
    }

    // Son metin cevabı depodan da al (akış birikimi yedek)
    const msgs = store.getMessages(session.id);
    const lastAssistant = [...msgs]
      .reverse()
      .find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim());
    const text = (lastAssistant ? String(lastAssistant.content) : summaryText).trim();
    if (!text && !error) {
      error = "Alt agent metin cevabı üretmedi.";
      ok = false;
    }
    if (error && ok) ok = false;
    const summary = truncate(text || error || "Sonuç yok", 4000);
    emit?.({
      type: "subagent_done",
      id,
      role: role.name,
      ok,
      summary,
      turns,
      error,
    });

    // Self-evolution Faz 1: görev sonrası TEK model çağrısıyla ders önerisi
    // (yeni proposal onay kuyruğuna yazılır; skill dosyasına dokunulmaz).
    if (evolutionEnabled(config)) {
      try {
        const evolution = new EvolutionStore(join(config.home, "ulaq.db"));
        try {
          await proposeLessonFromTask({
            config,
            store: evolution,
            botId: profile?.id ?? role.name,
            botName: profile?.name ?? role.description,
            task: opts.task,
            summary,
            jobId: opts.jobId ?? null,
            skills,
            model: opts.model,
            fallback: opts.fallback,
            provider: opts.provider,
          });
        } finally {
          evolution.close();
        }
      } catch (err) {
        // Ders çıkarma başarısız olsa bile görev sonucu etkilenmez.
        logError(config.home, "evolution", `öneri kaydedilemedi: ${errorMessage(err)}`);
      }
    }

    // Zamanlı hafıza: görev sonrası TEK çağrıyla kalıcı bilgi çıkarımı (hata sessizce yutulur).
    if (memoryEnabled(config)) {
      try {
        const facts = new MemoryFactStore(join(config.home, "ulaq.db"));
        try {
          await extractFactsFromTask({
            config,
            store: facts,
            task: opts.task,
            summary,
            source: opts.jobId ? `job:${opts.jobId}` : `subagent:${role.name}`,
            model: opts.model,
            fallback: opts.fallback,
            provider: opts.provider,
          });
        } finally {
          facts.close();
        }
      } catch (err) {
        logError(config.home, "memory-facts", `bilgi kaydedilemedi: ${errorMessage(err)}`);
      }
    }

    return { id, role: role.name, ok, summary, text, turns, toolCalls, error };
  } catch (err) {
    error = (err as Error)?.message ?? String(err);
    const summary = truncate(error, 4000);
    emit?.({ type: "subagent_done", id, role: role.name, ok: false, summary, turns, error });
    return { id, role: role.name, ok: false, summary, text: "", turns, toolCalls, error };
  } finally {
    if (config.browser === "cloakbrowser") {
      try {
        await getBrowserManager(config).closeSession(session.id);
      } catch {
        /* tarayıcı context'i zaten kapanmış olabilir */
      }
    }
    store.close();
  }
}

interface DelegateTaskInput {
  role: string;
  task: string;
  label?: string;
}

function normalizeTasks(args: Record<string, any>): DelegateTaskInput[] | string {
  let list: any[] = [];
  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    list = args.tasks;
  } else if (args.role || args.task) {
    list = [{ role: args.role, task: args.task }];
  } else {
    return "Geçersiz delegate_task çağrısı: role+task veya tasks[] gerekli.";
  }
  if (list.length > MAX_PARALLEL_SUBAGENTS) {
    return `En fazla ${MAX_PARALLEL_SUBAGENTS} alt görev aynı anda çalıştırılabilir (verilen: ${list.length}).`;
  }
  const tasks: DelegateTaskInput[] = [];
  for (const item of list) {
    const role = typeof item?.role === "string" ? item.role.trim() : "";
    const task = typeof item?.task === "string" ? item.task.trim() : "";
    if (!role || !task) return "Her alt görev için role ve task (boş olmayan) gerekli.";
    tasks.push({ role, task, label: typeof item?.label === "string" ? item.label : undefined });
  }
  return tasks;
}

/**
 * delegate_task tool'u: ana agent alt agent(lar) doğurur. Görevler paralel çalışır
 * (en fazla 4) ve sonuçlar özet olarak ana agent'a döner.
 */
export function createDelegateTool(opts: { jobId?: string | null } = {}): ToolDef {
  const delegateJobId = String(opts.jobId ?? "").trim() || null;
  return {
    name: "delegate_task",
    consequential: true,
    description:
      "Spawn one or more subagents with their own isolated context and a 15-turn budget. " +
      "Use for parallel or independent work. Roles: kodcu (writes code), testci (writes/runs tests), " +
      "hata-avcisi (root-cause investigation), arastirmaci (web/file research), elestirmen (read-only review). " +
      "Each subagent returns a concise summary to you. At most 4 tasks run concurrently.",
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", description: "Rol adı (tek görev için)" },
        task: { type: "string", description: "Alt agente verilecek görev (tek görev için)" },
        label: { type: "string", description: "İsteğe bağlı kısa etiket" },
        tasks: {
          type: "array",
          description: "Paralel çalıştırılacak görevler (en fazla 4)",
          items: {
            type: "object",
            properties: {
              role: { type: "string" },
              task: { type: "string" },
              label: { type: "string" },
            },
            required: ["role", "task"],
          },
        },
      },
    },
    async execute(args, ctx): Promise<ToolResult> {
      const normalized = normalizeTasks(args);
      if (typeof normalized === "string") {
        return { output: normalized, isError: true, summary: "delegate_task: geçersiz girdi" };
      }
      const profiles = listBots(ctx.config);
      const profileMap = new Map(profiles.map((p) => [p.id, p]));
      const roles = loadRoles(ctx.config);
      const roleMap = new Map(roles.map((r) => [r.name, r]));
      const knownNames = [
        ...new Set([...profiles.map((p) => p.id), ...roles.map((r) => r.name)]),
      ];
      const missing = normalized.filter(
        (t) => !profileMap.has(t.role) && !roleMap.has(t.role),
      );
      if (missing.length > 0) {
        return {
          output: `Bilinmeyen rol: ${[...new Set(missing.map((t) => t.role))].join(", ")}. Mevcut roller: ${knownNames.join(", ")}`,
          isError: true,
          summary: "delegate_task: bilinmeyen rol",
        };
      }
      const disabled = normalized.filter((t) => profileMap.get(t.role)?.enabled === false);
      if (disabled.length > 0) {
        return {
          output: `Pasif bot: ${[...new Set(disabled.map((t) => t.role))].join(", ")}. Aktif bir bot seçin.`,
          isError: true,
          summary: "delegate_task: pasif bot",
        };
      }

      const runOne = async (t: DelegateTaskInput) => {
        const profile = profileMap.get(t.role);
        const legacyRole = roleMap.get(t.role);
        const role = profile
          ? profileToRole(profile, legacyRole)
          : legacyRole!;
        const approvalMode = profile?.approvalMode ?? null;
        const autoApprove =
          approvalMode === "auto"
            ? true
            : approvalMode === "deny"
              ? false
              : ctx.autoApprove;
        const autoDeny = approvalMode === "deny" ? true : undefined;
        const id = `sub_${randomUUID().slice(0, 8)}`;
        const taskText = t.label ? `${t.task}` : t.task;
        const result = await runSubagent({
          id,
          role,
          task: taskText,
          config: ctx.config,
          cwd: ctx.cwd,
          model: profile?.model || ctx.model,
          fallback: profile && profile.fallback.length > 0 ? profile.fallback : undefined,
          provider: ctx.provider,
          autoApprove,
          autoDeny,
          approvedTools: ctx.approvedTools,
          profile,
          jobId: delegateJobId,
          skills: ctx.skills,
          memory: profile ? undefined : ctx.memory,
          signal: ctx.signal,
          emit: ctx.emit,
        });
        return { ...result, label: t.label, task: t.task };
      };

      const results = await Promise.all(normalized.map((t) => runOne(t)));
      const okCount = results.filter((r) => r.ok).length;
      const blocks = results.map((r, i) => {
        const header = `### [${i + 1}] ${r.role}${r.label ? ` — ${r.label}` : ""}${r.ok ? "" : " (hata)"}`;
        const meta = `Görev: ${truncate(r.task, 200)}\nTur: ${r.turns} · Araç çağrısı: ${r.toolCalls}`;
        return `${header}\n${meta}\n${r.summary}`;
      });
      const output = blocks.join("\n\n");
      const failed = results.length - okCount;
      return {
        output,
        isError: okCount === 0 && failed > 0,
        summary:
          failed === 0
            ? `${results.length} alt agent tamamlandı`
            : `${okCount}/${results.length} alt agent başarılı (${failed} hata)`,
      };
    },
  };
}
