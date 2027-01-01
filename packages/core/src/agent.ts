import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { compactMessages } from "./context";
import { SkillUsageStore } from "./curator";
import { defaultLearningRunner, type LearningInput } from "./learning";
import { errorMessage, logError } from "./log";
import { MemoryStore } from "./memory";
import { buildSystemPrompt } from "./prompt";
import {
  streamCompletion,
  streamWithFallback,
  type CompletionRequest,
  type ProviderFn,
  type ToolSpec,
} from "./provider";
import { AppendRejectedError, contentToText, type SessionStore, type StoredMessage } from "./sessions";
import { scanSkills, type SkillEntry } from "./skills";
import { recordSkillLoaded } from "./skills/skillState";
import { createDelegateTool } from "./subagent";
import { EXEC_CODE_TOOL, createToolRegistry, validateToolArgs } from "./tools";
import type {
  ApprovalDecision,
  ApprovalRequest,
  Artifact,
  ChatMessage,
  ProviderEvent,
  SubagentUiEvent,
  ToolCall,
  ToolContext,
  ToolDef,
  ToolResult,
} from "./types";

export type StopReason = "complete" | "max_turns" | "aborted";

/** Sağlayıcının bildirdiği token kullanımı; yoksa alanlar 0 kalır ve olaya eklenmez. */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type AgentEvent =
  | { type: "session"; sessionId: string; title: string }
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "tool_call_start";
      id: string;
      name: string;
      args: Record<string, unknown>;
      requiresApproval: boolean;
    }
  | { type: "approval_request"; id: string; callId?: string; tool: string; args: Record<string, unknown>; description: string }
  | { type: "approval_resolved"; id: string; callId?: string; approved: boolean; remember?: boolean }
  | { type: "tool_result"; id: string; name: string; output: string; isError: boolean; summary?: string; artifact?: Artifact; search?: ToolResult["search"] }
  | { type: "turn_end"; turn: number; finishReason: string; usage?: TokenUsage }
  | { type: "model_fallback"; from: string; to: string; reason: string; turn?: number }
  | {
      type: "context_compacted";
      removed: number;
      kept: number;
      tokensBefore: number;
      tokensAfter: number;
      summarized: boolean;
      summaryError?: string;
    }
  | { type: "done"; sessionId: string; text: string; turns: number; stopReason: StopReason; usage?: TokenUsage }
  | { type: "error"; message: string }
  | SubagentUiEvent;

export type { ProviderFn };

export interface RunAgentOptions {
  config: UlaqConfig;
  store: SessionStore;
  sessionId: string;
  /** Yeni kullanıcı mesajı; verilirse önce depoya eklenir. */
  userMessage?: ChatMessage;
  model?: string;
  /** Bu çalıştırmada genel fallback listesi yerine kullanılacak model id'leri. */
  fallback?: string[];
  cwd?: string;
  signal?: AbortSignal;
  autoApprove?: boolean;
  /** Onay gerektiren tool çağrılarını kullanıcıya sormadan reddeder. */
  autoDeny?: boolean;
  /** Oturum boyunca onaylanan tool adları (remember=true ile eklenir). */
  approvedTools?: Set<string>;
  /** Onay gerektiren tool'lar için karar kaynağı. Verilmezse reddedilir. */
  onApproval?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  provider?: ProviderFn;
  tools?: ToolDef[];
  memory?: MemoryStore;
  skills?: SkillEntry[];
  maxTurns?: number;
  approvalTimeoutMs?: number;
  /** Tur sonrası arka plan öğrenme çalıştırıcısını geçersiz kılar (testler/alt agentlar). */
  learningRunner?: (input: LearningInput) => Promise<unknown> | unknown;
  /** true ise bu çalıştırmada öğrenme incelemesi tetiklenmez. */
  noLearning?: boolean;
  /** skill_view kullanım sayacı deposu (varsayılan: ~/.ulaq/skill-usage.json). */
  skillUsage?: SkillUsageStore;
  /** Sistem promptunu tamamen değiştirir (alt agent rolleri için). */
  systemPrompt?: string;
  /** Ana sistem promptuna eklenen bot profili talimatı. */
  extraSystemPrompt?: string;
  /** Botun kalıcı dersleri; doluysa sistem promptuna "Derslerin:" başlığıyla eklenir. */
  lessons?: string[];
  /** Yargıç reddinden sonra tekrar denemede modele verilen geri bildirim (kaydedilmez). */
  retryFeedback?: string;
  /** Bu çalıştırmadaki assistant/tool mesajlarına yazılacak bot profili id'si. */
  botId?: string;
  /** Ek tool tanımları (ör. MCP sunucularından gelen tool'lar). */
  extraTools?: ToolDef[];
}

function parseArgs(raw: string): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function describeApproval(name: string, args: Record<string, unknown>): string {
  if (name === "terminal") return `Run command: ${String(args.command ?? "")}`;
  if (name === "browser_click") return `Tarayıcıda tıkla: ${String(args.selector ?? "")}`;
  if (name === "browser_type") {
    return `Tarayıcıda yaz: ${String(args.selector ?? "")} = ${String(args.text ?? "").slice(0, 120)}`;
  }
  return `Run tool ${name} with ${JSON.stringify(args).slice(0, 200)}`;
}

/**
 * Ulaq agent döngüsü:
 * sistem promptu kur → modele sor → tool çağrılarını (gerekirse onayla) çalıştır →
 * sonuçları modele geri ver → model bitirene kadar tekrarla (varsayılan 25 tur).
 */
export async function* runAgent(opts: RunAgentOptions): AsyncGenerator<AgentEvent> {
  const { config, store, sessionId } = opts;
  const cwd = opts.cwd ?? config.cwd;
  const maxTurns = opts.maxTurns ?? config.maxTurns;
  const provider: ProviderFn = opts.provider ?? streamCompletion;
  const memory = opts.memory ?? new MemoryStore(config.home);
  const skills = opts.skills ?? scanSkills(config.skillsDirs);
  const skillUsage = opts.skillUsage ?? new SkillUsageStore(join(config.home, "skill-usage.json"));
  const tools =
    opts.tools ??
    [
      ...createToolRegistry({
        memory,
        skills,
        config,
        onSkillUse: (skill) => {
          skillUsage.recordUse(skill);
          recordSkillLoaded(skill.name);
        },
      }),
      createDelegateTool(),
      ...(opts.extraTools ?? []),
    ];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const chain = buildFallbackChain(config, opts.model, opts.fallback);

  const session = store.getSession(sessionId);
  if (!session) {
    yield { type: "error", message: `Oturum bulunamadı: ${sessionId}` };
    return;
  }

  const transcriptParts: string[] = [];
  const runUserText = opts.userMessage ? contentToText(opts.userMessage.content).trim() : "";
  if (runUserText) transcriptParts.push(`User: ${runUserText}`);

  /**
   * Günlük yazımı before-append kancası tarafından reddedilirse (bozuk kayıt, oturum
   * silinmiş) koşu bozulmaz: hata günlüğe düşer, kayıt yazılmaz. Diğer hatalar aynen fırlar.
   */
  const persist = (msg: ChatMessage): StoredMessage | null => {
    try {
      return store.appendMessage(sessionId, msg);
    } catch (err) {
      if (!(err instanceof AppendRejectedError)) throw err;
      logError(config.home, "session", `kayıt yazılmadı: ${errorMessage(err)}`);
      return null;
    }
  };

  if (opts.userMessage) {
    const text = typeof opts.userMessage.content === "string"
      ? opts.userMessage.content
      : (opts.userMessage.content ?? [])
          .map((p) => (p.type === "text" ? p.text : ""))
          .join(" ")
          .trim();
    if (text && session.title === "Yeni sohbet") {
      store.renameSession(sessionId, text.replace(/\s+/g, " ").slice(0, 64));
    }
    persist(opts.userMessage);
  }

  yield { type: "session", sessionId, title: store.getSession(sessionId)?.title ?? session.title };

  const baseSystemPrompt =
    opts.systemPrompt ??
    buildSystemPrompt({
      config,
      memory: memory.read("memory"),
      user: memory.read("user"),
      skills: skills.map(({ name, description, path }) => ({ name, description, path })),
      cwd,
      maxTurns,
    });
  const extraPrompt = opts.extraSystemPrompt?.trim();
  const lessonLines = (opts.lessons ?? [])
    .map((l) => String(l ?? "").trim())
    .filter((l) => l.length > 0);
  const lessonsPrompt = lessonLines.length
    ? `Derslerin:\n${lessonLines.map((l) => `- ${l}`).join("\n")}`
    : "";
  // Codemode açık profilde (tool listesinde exec_code varsa) yönlendirme satırı koddan gelir;
  // böylece codemode'u açan her bot (chat, ses, alt agent) profiline dokunmadan otomatik alır.
  const codemodePrompt = toolMap.has(EXEC_CODE_TOOL)
    ? "Codemode açık: salt-okunur işleri exec_code ile toplu yap."
    : "";
  const systemPrompt = [
    baseSystemPrompt,
    extraPrompt ? `## Bot profili\n${extraPrompt}` : "",
    lessonsPrompt,
    codemodePrompt,
  ]
    .filter(Boolean)
    .join("\n\n");

  // Kalıcı sıkıştırma durumunu güncellemek için her mesajın DB id'si izlenir.
  const messageIdOf = new Map<ChatMessage, number>();
  const historyEntries = store.getHistoryEntries(sessionId);
  let messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...historyEntries.map((e) => {
      messageIdOf.set(e.message, e.id);
      return e.message;
    }),
  ];
  const retryText = opts.retryFeedback?.trim();
  if (retryText) {
    messages.push({
      role: "user",
      content: `## Yargıç reddi\nÖnceki denemen reddedildi: ${retryText}\nBu sefer istenen çıktıyı gerçekten üret ve kanıtla.`,
    });
  }

  /** Eski turları özetlemek için kısa, toolsuz bir model çağrısı; zincirdeki modelleri sırayla dener. */
  const summarizeOld = async (old: ChatMessage[]): Promise<string> => {
    const lines: string[] = [];
    for (const m of old) {
      const body = contentToText(m.content).trim();
      const calls = m.tool_calls
        ?.map((c) => `${c.function.name}(${(c.function.arguments ?? "").slice(0, 200)})`)
        .join(", ");
      if (m.role === "tool") {
        lines.push(`Tool result (${m.name ?? "tool"}): ${body.slice(0, 600)}`);
      } else if (calls) {
        lines.push(`${m.role}: ${body} [tool_calls: ${calls}]`.trim());
      } else if (body) {
        lines.push(`${m.role}: ${body.slice(0, 800)}`);
      }
    }
    const transcript = lines.join("\n").slice(-12000);
    let out = "";
    for await (const ev of streamWithFallback(
      chain,
      {
        messages: [
          {
            role: "system",
            content:
              "You compress earlier conversation turns for an AI agent. Preserve durable facts, user preferences, decisions, file paths, important tool results and open tasks. Reply with only the summary text.",
          },
          { role: "user", content: transcript },
        ],
        tools: [],
      },
      provider,
      { signal: opts.signal },
    )) {
      if (ev.type === "text_delta") out += ev.text;
    }
    if (!out.trim()) throw new Error("Özet boş döndü");
    return out.trim();
  };

  const toolSchemas: ToolSpec[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    requiresApproval: t.requiresApproval,
  }));

  let turns = 0;
  let lastText = "";
  let stopReason: StopReason = "complete";
  let totalUsage: TokenUsage | undefined;
  // Sıkıştırma defteri: önceki özet mesajı ve kalıcı işaret durumu.
  let lastSummaryMessage: ChatMessage | undefined;
  const savedCompaction = store.getCompaction(sessionId);
  let previousSummarizedUntil = savedCompaction?.summarizedUntil ?? 0;
  let totalSummarizedCount = savedCompaction?.summarizedCount ?? 0;
  // Fallback bir kez tetiklendikten sonra çalıştırma boyunca o modelden devam edilir.
  let activeModelIndex = 0;

  /** Abort edilen çağrılar için transcript'te eksik tool cevabı bırakmayan sentetik mesaj. */
  const cancelToolCall = (call: ToolCall, name: string): string => {
    const content = "Çağrı iptal edildi (kullanıcı durdurdu); tool çalıştırılmadı.";
    const cancelStored = persist({
      role: "tool",
      tool_call_id: call.id,
      name,
      content,
      bot_id: opts.botId ?? null,
    });
    const cancelMsg: ChatMessage = { role: "tool", tool_call_id: call.id, name, content };
    if (cancelStored) messageIdOf.set(cancelMsg, cancelStored.id);
    messages.push(cancelMsg);
    transcriptParts.push(`Tool ${name} [iptal]: ${content}`);
    return content;
  };

  while (true) {
    if (opts.signal?.aborted) {
      stopReason = "aborted";
      break;
    }
    if (turns >= maxTurns) {
      stopReason = "max_turns";
      break;
    }
    turns += 1;
    yield { type: "turn_start", turn: turns };

    // Bağlam sınırına yaklaşıldıysa eski turları özetleyip yer aç (sistem promptu/hafıza sabit kalır)
    try {
      const compaction = await compactMessages({
        messages,
        summarize: summarizeOld,
        options: {
          contextLimit: config.contextLimit,
          threshold: config.compactionThreshold,
        },
        previousSummary: lastSummaryMessage,
      });
      if (compaction.compacted) {
        messages = compaction.messages;
        lastSummaryMessage = compaction.inserted;
        // Özetlenen mesajların DB id'lerini kalıcı işaretle; sonraki
        // çalıştırmada aynı mesajlar bir daha özetlenmez.
        const summarizedIds = compaction.removedIds
          .map((m) => messageIdOf.get(m))
          .filter((id): id is number => typeof id === "number");
        const summarizedUntil = summarizedIds.length
          ? Math.max(...summarizedIds)
          : previousSummarizedUntil;
        if (compaction.summarized && summarizedUntil > previousSummarizedUntil) {
          previousSummarizedUntil = summarizedUntil;
          totalSummarizedCount += compaction.removedCount;
          store.setCompaction(sessionId, {
            summarizedUntil,
            summary: compaction.summary ?? "",
            summarizedCount: totalSummarizedCount,
          });
        }
        yield {
          type: "context_compacted",
          removed: compaction.removedCount,
          kept: compaction.keptCount,
          tokensBefore: compaction.tokensBefore,
          tokensAfter: compaction.tokensAfter,
          summarized: compaction.summarized,
          summaryError: compaction.summaryError,
        };
      }
    } catch (err) {
      logError(config.home, "context", `sıkıştırma başarısız: ${errorMessage(err)}`);
    }

    let text = "";
    let reasoning = "";
    let finishReason = "stop";
    let turnUsage: TokenUsage | undefined;
    let partialCalls: Array<ToolCall | undefined> = [];

    const pendingEvents: AgentEvent[] = [];
    const stream = streamWithFallback(
      chain,
      { messages, tools: toolSchemas, signal: opts.signal },
      provider,
      {
        signal: opts.signal,
        startIndex: activeModelIndex,
        onFallback: ({ from, to, reason }) => {
          // Yeni deneme sıfırdan başlar: yarım kalan tur çıktısı taşınmaz.
          text = "";
          reasoning = "";
          finishReason = "stop";
          partialCalls = [];
          pendingEvents.push({ type: "model_fallback", from: from.id, to: to.id, reason, turn: turns });
        },
      },
    );
    try {
      while (true) {
        const next = await stream.next();
        while (pendingEvents.length > 0) yield pendingEvents.shift()!;
        if (next.done) {
          // Başarılı model, çalıştırmanın kalanında sabit kalır; sonraki turlar ölü modele dönmez.
          activeModelIndex = next.value.modelIndex;
          break;
        }
        const ev = next.value;
        if (ev.type === "text_delta") {
          text += ev.text;
          yield { type: "text_delta", text: ev.text };
        } else if (ev.type === "reasoning_delta") {
          reasoning += ev.text;
          yield { type: "reasoning_delta", text: ev.text };
        } else if (ev.type === "tool_call") {
          const idx = ev.index ?? 0;
          let call = partialCalls[idx];
          if (!call) {
            call = {
              id: ev.id || `call_${turns}_${idx}`,
              type: "function",
              function: { name: "", arguments: "" },
            };
            partialCalls[idx] = call;
          }
          if (ev.id) call.id = ev.id;
          if (ev.name) call.function.name = ev.name;
          if (ev.argumentsDelta) call.function.arguments += ev.argumentsDelta;
        } else if (ev.type === "finish") {
          finishReason = ev.finishReason;
          if (ev.usage && (ev.usage.prompt_tokens || ev.usage.completion_tokens)) {
            turnUsage = {
              promptTokens: ev.usage.prompt_tokens ?? 0,
              completionTokens: ev.usage.completion_tokens ?? 0,
              totalTokens:
                (ev.usage.prompt_tokens ?? 0) + (ev.usage.completion_tokens ?? 0),
            };
          }
        }
      }
    } catch (err) {
      while (pendingEvents.length > 0) yield pendingEvents.shift()!;
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      const message =
        err instanceof Error ? err.message : String(err);
      yield { type: "error", message };
      return;
    }
    // Abort, akış sırasında catch bloğunda yakalanır; burada yalnızca güvenlik kontrolü kalır.
    if ((stopReason as StopReason) === "aborted") break;

    const toolCalls = partialCalls.filter((c): c is ToolCall => Boolean(c && c.function.name));
    lastText = text;
    if (text.trim()) transcriptParts.push(`Assistant: ${text.trim()}`);

    const assistantMsg: ChatMessage = {
      role: "assistant",
      content: text || (toolCalls.length ? null : ""),
      reasoning: reasoning || undefined,
      tool_calls: toolCalls.length ? toolCalls : undefined,
    };
    // Geçmişe eklemeden önce reasoning'i sakla
    const assistantStored = persist({
      role: "assistant",
      content: assistantMsg.content,
      reasoning: assistantMsg.reasoning,
      tool_calls: assistantMsg.tool_calls,
      bot_id: opts.botId ?? null,
    });
    if (assistantStored) messageIdOf.set(assistantMsg, assistantStored.id);
    messages.push(assistantMsg);

    yield { type: "turn_end", turn: turns, finishReason, usage: turnUsage };

    if (turnUsage) {
      totalUsage = totalUsage
        ? {
            promptTokens: totalUsage.promptTokens + turnUsage.promptTokens,
            completionTokens: totalUsage.completionTokens + turnUsage.completionTokens,
            totalTokens: totalUsage.totalTokens + turnUsage.totalTokens,
          }
        : turnUsage;
    }

    if (toolCalls.length === 0) {
      stopReason = "complete";
      break;
    }

    let cancelled = false;
    for (const call of toolCalls) {
      if (cancelled || opts.signal?.aborted) {
        cancelled = true;
        stopReason = "aborted";
        const cancelName = call.function.name;
        const cancelOutput = cancelToolCall(call, cancelName);
        yield {
          type: "tool_result",
          id: call.id,
          name: cancelName,
          output: cancelOutput,
          isError: true,
          summary: "iptal edildi",
        };
        continue;
      }
      const name = call.function.name;
      const tool = toolMap.get(name);
      const parsedArgs = parseArgs(call.function.arguments);
      // Şema denetimi agent döngüsü ve exec_code için aynıdır; uymayan çağrı tool'a gitmez.
      const argError = parsedArgs && tool ? validateToolArgs(tool, parsedArgs) : null;
      let output = "";
      let isError = false;
      let summary: string | undefined;
      let artifact: Artifact | undefined;
      let search: ToolResult["search"];

      if (!parsedArgs) {
        output = `Geçersiz tool argümanları (JSON bekleniyordu): ${call.function.arguments.slice(0, 300)}`;
        isError = true;
        yield { type: "tool_call_start", id: call.id, name, args: {}, requiresApproval: false };
        yield { type: "tool_result", id: call.id, name, output, isError };
      } else if (!tool) {
        output = `Bilinmeyen tool: ${name}. Mevcut tool'lar: ${tools.map((t) => t.name).join(", ")}`;
        isError = true;
        yield { type: "tool_call_start", id: call.id, name, args: parsedArgs, requiresApproval: false };
        yield { type: "tool_result", id: call.id, name, output, isError };
      } else if (argError) {
        output = `Geçersiz tool argümanları: ${argError}`;
        isError = true;
        yield { type: "tool_call_start", id: call.id, name, args: parsedArgs, requiresApproval: false };
        yield { type: "tool_result", id: call.id, name, output, isError };
      } else {
        const sandboxCtx = {
          cwd,
          sessionId,
          botId: opts.botId ?? null,
          config,
          signal: opts.signal,
          requestApproval: async () => ({ approved: false }),
        } as ToolContext;
        let sandboxVerdict: "allow" | "ask" | "deny" = "allow";
        let sandboxReason = "";
        if (typeof tool.sandbox === "function") {
          try {
            const res = tool.sandbox(parsedArgs, sandboxCtx);
            if (res) {
              sandboxVerdict = res.verdict;
              sandboxReason = res.reason ?? "";
            }
          } catch {
            sandboxVerdict = "ask";
            sandboxReason = "sandbox taraması başarısız oldu";
          }
        }
        let denied = false;
        if (sandboxVerdict === "deny") {
          denied = true;
          output = `Sandbox komutu engelledi: ${sandboxReason}`;
          isError = true;
          summary = "sandbox engelledi";
          yield {
            type: "tool_call_start",
            id: call.id,
            name,
            args: parsedArgs,
            requiresApproval: false,
          };
        } else {
        const approvalRequired =
          sandboxVerdict === "ask" ||
          (Boolean(tool.requiresApproval) &&
            !opts.autoApprove &&
            !opts.approvedTools?.has(name));
        const autoDenied = approvalRequired && Boolean(opts.autoDeny);
        const needsApproval = approvalRequired && !autoDenied;

        yield {
          type: "tool_call_start",
          id: call.id,
          name,
          args: parsedArgs,
          requiresApproval: needsApproval,
        };

        if (autoDenied) {
          denied = true;
          output =
            "Kullanıcı bu tool çağrısını reddetti. Komutu çalıştırma; gerekirse alternatif öner veya kullanıcıya sor.";
          isError = true;
          summary = "kullanıcı reddetti";
        } else if (needsApproval) {
          const approvalCtx = {
            cwd,
            sessionId,
            botId: opts.botId ?? null,
            config,
            requestApproval: async () => ({ approved: false }),
          } as ToolContext;
          let description = describeApproval(name, parsedArgs);
          if (typeof tool.describe === "function") {
            try {
              const custom = await tool.describe(parsedArgs, approvalCtx);
              if (custom && custom.trim()) description = custom;
            } catch {
              /* özel açıklama alınamadıysa genel açıklama kullanılır */
            }
          }
          const req: ApprovalRequest = {
            id: `apr_${randomUUID()}`,
            tool: name,
            args: parsedArgs,
            description,
          };
          yield { type: "approval_request", id: req.id, callId: call.id, tool: req.tool, args: req.args, description: req.description };

          let decision: ApprovalDecision = { approved: false };
          let abortedDuringApproval = false;
          if (opts.onApproval) {
            const timeoutMs = opts.approvalTimeoutMs ?? 120_000;
            const signal = opts.signal;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let onAbort: (() => void) | undefined;
            try {
              const abortDecision = new Promise<ApprovalDecision>((resolve) => {
                if (!signal) return;
                if (signal.aborted) {
                  abortedDuringApproval = true;
                  resolve({ approved: false });
                  return;
                }
                onAbort = () => {
                  abortedDuringApproval = true;
                  resolve({ approved: false });
                };
                signal.addEventListener("abort", onAbort, { once: true });
              });
              decision = await Promise.race([
                opts.onApproval(req),
                abortDecision,
                new Promise<ApprovalDecision>((resolve) => {
                  timer = setTimeout(() => resolve({ approved: false }), timeoutMs);
                }),
              ]);
            } catch {
              decision = { approved: false };
            } finally {
              if (timer) clearTimeout(timer);
              if (onAbort) signal?.removeEventListener("abort", onAbort);
            }
          }
          if (abortedDuringApproval) {
            // Abort onay beklerken geldiyse 120 sn beklemeyiz: çağrı iptal edilmiş sayılır.
            cancelled = true;
            stopReason = "aborted";
            decision = { approved: false };
          }
          yield { type: "approval_resolved", id: req.id, callId: call.id, approved: decision.approved, remember: decision.remember };
          if (!decision.approved) {
            denied = true;
            if (abortedDuringApproval) {
              output = "Çağrı iptal edildi (kullanıcı durdurdu); tool çalıştırılmadı.";
              isError = true;
              summary = "iptal edildi";
            } else {
              output = "Kullanıcı bu tool çağrısını reddetti. Komutu çalıştırma; gerekirse alternatif öner veya kullanıcıya sor.";
              isError = true;
              summary = "kullanıcı reddetti";
            }
          } else if (decision.remember) {
            opts.approvedTools?.add(name);
          }
        }

        if (!denied) {
          const queue: AgentEvent[] = [];
          let wake: (() => void) | null = null;
          const notify = () => {
            const w = wake;
            wake = null;
            w?.();
          };
          const emit = (ev: SubagentUiEvent) => {
            queue.push(ev);
            notify();
          };
          try {
            let settled = false;
            let value: ToolResult | undefined;
            let failure: unknown;
            let failed = false;
            const promise = tool.execute(parsedArgs, {
              cwd,
              sessionId,
              botId: opts.botId ?? null,
              config,
              signal: opts.signal,
              sandboxApproved: true,
              requestApproval: async () => ({ approved: false }),
              provider,
              model: opts.model,
              autoApprove: opts.autoApprove,
              approvedTools: opts.approvedTools,
              skills,
              memory,
              emit,
            });
            promise.then(
              (r) => {
                value = r;
                settled = true;
                notify();
              },
              (e) => {
                failure = e;
                failed = true;
                settled = true;
                notify();
              },
            );
            while (true) {
              while (queue.length > 0) yield queue.shift()!;
              if (settled) break;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            while (queue.length > 0) yield queue.shift()!;
            if (failed) throw failure;
            const result = value!;
            output = result.output;
            isError = Boolean(result.isError);
            summary = result.summary;
            artifact = result.artifact;
            search = result.search;
          } catch (err) {
            output = `Tool çalıştırılırken hata: ${(err as Error).message}`;
            isError = true;
          }
        }
        }

        yield {
          type: "tool_result",
          id: call.id,
          name,
          output,
          isError,
          summary,
          artifact,
          search,
        };
      }

      const toolLine = (summary ?? output.split("\n").find((l) => l.trim()) ?? "").slice(0, 240);
      transcriptParts.push(`Tool ${name}${isError ? " [error]" : ""}: ${toolLine}`);

      const toolMsg: ChatMessage = {
        role: "tool",
        tool_call_id: call.id,
        name,
        content: output,
        bot_id: opts.botId ?? null,
      };
      const toolStored = persist(toolMsg);
      if (toolStored) messageIdOf.set(toolMsg, toolStored.id);
      messages.push(toolMsg);
    }

    if (stopReason === "aborted") break;
  }

  yield { type: "done", sessionId, text: lastText, turns, stopReason, usage: totalUsage };

  // Öğrenme incelemesi ana cevabı geciktirmeden arka planda çalışır.
  if (
    config.learning &&
    !opts.noLearning &&
    (stopReason === "complete" || stopReason === "max_turns")
  ) {
    const runner = opts.learningRunner ?? defaultLearningRunner;
    const input: LearningInput = {
      config,
      sessionId,
      cwd,
      userText: runUserText,
      transcript: transcriptParts.join("\n").slice(-6000),
      assistantText: lastText,
      stopReason,
      memory,
      fallback: opts.fallback,
    };
    Promise.resolve()
      .then(() => runner(input))
      .catch((err) => logError(config.home, "learning", `background review error: ${errorMessage(err)}`));
  }
}
