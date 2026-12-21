import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "./agent";
import type { BotProfile } from "./bots";
import type { UlaqConfig } from "./config";
import type { JobRecord } from "./jobs";
import { judgeJob, type ToolEvidence } from "./judge";
import { formatAdditionsPrompt, suggestionKindLabel, type BotAddition, type BotSuggestion } from "./proposer";
import { errorMessage } from "./log";
import { MemoryStore } from "./memory";
import { SessionStore } from "./sessions";
import { scanSkills } from "./skills";
import { createDelegateTool } from "./subagent";
import { createToolRegistry, filterToolsForProfile } from "./tools";
import type { ToolDef } from "./types";

export type WorktreeResult =
  | { ok: true; dir: string; cleanup: () => void }
  | { ok: false; reason: string };

function git(cwd: string, args: string[]) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 2_000_000,
  });
}

/** Ana çalışma alanından bağımsız, geçici bir git worktree oluşturur. */
export function createIsolatedWorktree(cwd: string, home: string): WorktreeResult {
  const base = (cwd || "").trim();
  if (!base) return { ok: false, reason: "Çalışma alanı yolu boş; izole deneme kurulamadı." };

  const inside = git(base, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error) {
    const code = (inside.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? "Git bulunamadı; izole deneme için git gerekli."
          : `Git çalıştırılamadı: ${inside.error.message}`,
    };
  }
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return {
      ok: false,
      reason: "Ana çalışma alanı bir git deposu değil; izole deneme kurulamadı.",
    };
  }

  const status = git(base, ["status", "--porcelain"]);
  if (status.error || status.status !== 0) {
    return {
      ok: false,
      reason: `Ana çalışma alanı durumu okunamadı: ${(status.stderr || status.error?.message || "bilinmeyen hata").trim().slice(0, 200)}`,
    };
  }
  if (status.stdout.trim()) {
    return {
      ok: false,
      reason: "Ana çalışma alanı temiz değil; izole deneme için önce değişiklikleri temizleyin.",
    };
  }

  const worktreesBase = join(home, "probe-worktrees");
  mkdirSync(worktreesBase, { recursive: true });
  const dir = join(
    worktreesBase,
    `probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const add = git(base, ["worktree", "add", "--detach", dir, "HEAD"]);
  if (add.error || add.status !== 0) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* yoksay */
    }
    const detail = (add.stderr || add.stdout || add.error?.message || "bilinmeyen hata")
      .trim()
      .slice(0, 300);
    return { ok: false, reason: `Worktree kurulamadı: ${detail}` };
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      git(base, ["worktree", "remove", "--force", dir]);
    } catch {
      /* yoksay */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* yoksay */
    }
    try {
      git(base, ["worktree", "prune"]);
    } catch {
      /* yoksay */
    }
  };
  return { ok: true, dir, cleanup };
}

export interface ProbeOutcome {
  status: "approved" | "rejected" | "error";
  reason: string;
}

export interface RunSuggestionProbeInput {
  config: UlaqConfig;
  suggestion: BotSuggestion;
  sourceJob: JobRecord | null;
  botProfile?: BotProfile;
  lessons?: string[];
  existingAdditions?: BotAddition[];
  extraTools?: ToolDef[];
}

/**
 * Öneriyi doğuran başarısız işi izole worktree içinde öneri prompta ekli olarak
 * tekrar çalıştırır ve sonucu yargıçla değerlendirir. Kalıcı iş/ders kaydı üretmez.
 */
export async function runSuggestionProbe(
  input: RunSuggestionProbeInput,
): Promise<ProbeOutcome> {
  if (!input.sourceJob) {
    return {
      status: "error",
      reason: "Kaynak iş bulunamadı; izole deneme çalıştırılamadı.",
    };
  }

  const worktree = createIsolatedWorktree(input.config.cwd, input.config.home);
  if (!worktree.ok) {
    return { status: "error", reason: worktree.reason };
  }

  let memDir = "";
  const store = new SessionStore(":memory:");
  try {
    memDir = mkdtempSync(join(input.config.home, "probe-mem-"));
    const memory = new MemoryStore(memDir);
    const skills = scanSkills(input.config.skillsDirs);
    const botProfile = input.botProfile;
    const tools = filterToolsForProfile(
      [
        ...createToolRegistry({
          memory,
          skills,
          config: input.config,
          onSkillUse: () => {
            /* deneme kullanım sayacını kirletmez */
          },
        }),
        createDelegateTool(),
        ...(input.extraTools ?? []),
      ],
      botProfile?.tools && botProfile.tools.length > 0 ? botProfile.tools : ["*"],
    );

    const lessons = (input.lessons ?? []).map((l) => l.trim()).filter(Boolean);
    const extraSystemPrompt = [
      botProfile?.systemPrompt?.trim() ?? "",
      formatAdditionsPrompt(input.existingAdditions ?? []),
      lessons.length > 0
        ? `Derslerin:\n${lessons.map((l) => `- ${l}`).join("\n")}`
        : "",
      `## Deneme Önerisi\n- [${suggestionKindLabel(input.suggestion.kind)}] ${input.suggestion.text}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const session = store.createSession({
      title: `Deneme: ${input.sourceJob.task}`.slice(0, 64),
      botId: input.suggestion.botId,
      model: botProfile?.model ?? input.config.model,
    });

    let doneEv: Extract<AgentEvent, { type: "done" }> | undefined;
    let errorMessageText = "";
    const calls: ToolEvidence[] = [];
    const callById = new Map<string, ToolEvidence>();

    for await (const ev of runAgent({
      config: input.config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: input.sourceJob.task },
      botId: input.suggestion.botId,
      model: botProfile?.model ?? undefined,
      fallback: botProfile?.fallback.length ? botProfile.fallback : undefined,
      cwd: worktree.dir,
      memory,
      skills,
      tools,
      extraSystemPrompt,
      lessons,
      autoApprove: true,
      approvedTools: new Set(),
      noLearning: true,
      signal: AbortSignal.timeout(120_000),
    })) {
      if (ev.type === "tool_call_start") {
        const item: ToolEvidence = {
          name: ev.name,
          args: ev.args ?? {},
          output: "",
          isError: false,
        };
        callById.set(ev.id, item);
        calls.push(item);
      } else if (ev.type === "tool_result") {
        const item = callById.get(ev.id) ?? {
          name: ev.name,
          args: {},
          output: "",
          isError: false,
        };
        item.output = typeof ev.output === "string" ? ev.output : String(ev.output ?? "");
        item.isError = Boolean(ev.isError);
        if (!callById.has(ev.id)) {
          callById.set(ev.id, item);
          calls.push(item);
        }
      } else if (ev.type === "done") {
        doneEv = ev;
      } else if (ev.type === "error") {
        errorMessageText = ev.message;
      }
    }

    if (errorMessageText) {
      return {
        status: "error",
        reason: `Deneme çalıştırılamadı: ${errorMessageText}`,
      };
    }
    if (!doneEv) {
      return { status: "error", reason: "Deneme yanıtı tamamlanmadı." };
    }

    const judgment = await judgeJob({
      config: input.config,
      task: input.sourceJob.task,
      claim: typeof doneEv.text === "string" ? doneEv.text : "",
      cwd: worktree.dir,
      calls,
      model: botProfile?.model ?? undefined,
      fallback: botProfile?.fallback.length ? botProfile.fallback : undefined,
    });
    return {
      status: judgment.approved ? "approved" : "rejected",
      reason: judgment.reason,
    };
  } catch (err) {
    return {
      status: "error",
      reason: `Deneme çalıştırılamadı: ${errorMessage(err)}`,
    };
  } finally {
    try {
      store.close();
    } catch {
      /* yoksay */
    }
    try {
      if (memDir) rmSync(memDir, { recursive: true, force: true });
    } catch {
      /* yoksay */
    }
    worktree.cleanup();
  }
}
