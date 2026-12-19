import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { SkillUsageStore, runCurator } from "./curator";
import { errorMessage, logError } from "./log";
import {
  MEMORY_LIMIT,
  MemoryStore,
  USER_LIMIT,
  type MemoryKind,
} from "./memory";
import { streamCompletion, streamWithFallback, type CompletionRequest } from "./provider";
import { scanSkills, type SkillEntry, type SkillIndexEntry } from "./skills";
import type { ProviderEvent } from "./types";

export type ReviewProvider = (req: CompletionRequest) => AsyncGenerator<ProviderEvent>;

export type ReviewAction =
  | { type: "memory_add"; content: string }
  | { type: "memory_replace"; old_text: string; content: string }
  | { type: "memory_remove"; old_text: string }
  | { type: "memory_rewrite"; content: string }
  | { type: "user_add"; content: string }
  | { type: "user_replace"; old_text: string; content: string }
  | { type: "user_remove"; old_text: string }
  | { type: "user_rewrite"; content: string }
  | { type: "skill_create"; name: string; description: string; body: string }
  | { type: "skill_update"; name: string; description?: string; body?: string };

export interface LearningInput {
  config: UlaqConfig;
  sessionId: string;
  cwd: string;
  userText: string;
  transcript: string;
  assistantText?: string;
  stopReason?: string;
  /** Bot profiline izole hafıza deposu (verilmezse ana hafıza). */
  memory?: MemoryStore;
  fallback?: string[];
}

export interface BuildReviewPromptInput {
  transcript: string;
  memory: string;
  user: string;
  skills: SkillIndexEntry[];
  cwd?: string;
}

export interface LearningOutcome {
  ok: boolean;
  actions: ReviewAction[];
  applied: string[];
  errors: string[];
  error?: string;
  raw?: string;
}

export interface RunLearningReviewInput {
  config: UlaqConfig;
  sessionId?: string;
  cwd?: string;
  userText?: string;
  transcript: string;
  provider?: ReviewProvider;
  now?: number;
  model?: string;
  memory?: MemoryStore;
  fallback?: string[];
}

/** Arka plan review çağrısı için sistem + kullanıcı promptu üretir. */
export function buildReviewPrompt(input: BuildReviewPromptInput): { system: string; user: string } {
  const system = [
    "You are Ulaq's learning reviewer. You run in the background after an assistant turn and decide",
    "whether anything from the turn should be remembered long-term, or whether a skill should be created or updated.",
    "Return ONLY a JSON object (no prose, no markdown fences) with this shape:",
    `{"actions":[`,
    `  {"type":"memory_add","content":"..."},`,
    `  {"type":"memory_replace","old_text":"...","content":"..."},`,
    `  {"type":"memory_remove","old_text":"..."},`,
    `  {"type":"memory_rewrite","content":"..."},`,
    `  {"type":"user_add","content":"..."},`,
    `  {"type":"user_replace","old_text":"...","content":"..."},`,
    `  {"type":"user_remove","old_text":"..."},`,
    `  {"type":"user_rewrite","content":"..."},`,
    `  {"type":"skill_create","name":"lowercase-slug","description":"one line","body":"markdown"},`,
    `  {"type":"skill_update","name":"existing-name","description":"...","body":"markdown"}`,
    `]}`,
    "Rules:",
    "- Only durable facts, user preferences, or reusable procedures. Never store secrets, tokens, or passwords.",
    "- Do not record ephemeral details or things already present in memory/skills.",
    "- Prefer updating an existing skill over creating a near-duplicate; reuse its exact name.",
    "- Skill names: lowercase letters, digits and hyphens (max 48 chars). Description: one line (<120 chars).",
    `- MEMORY.md limit is ${MEMORY_LIMIT} chars; USER.md limit is ${USER_LIMIT} chars. Keep additions short; if a file is near its limit, use the rewrite action with a compressed version.`,
    '- If nothing is worth persisting, return {"actions":[]}.',
  ].join("\n");

  const memory = input.memory.trim();
  const user = input.user.trim();
  const skills =
    input.skills.length > 0
      ? input.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
      : "(no skills yet)";

  const userPrompt = [
    input.cwd ? `Working directory: ${input.cwd}` : "",
    "## Turn transcript",
    input.transcript.slice(-8000) || "(empty)",
    "",
    `## Current MEMORY.md (${memory.length}/${MEMORY_LIMIT} chars)`,
    memory || "(empty)",
    "",
    `## Current USER.md (${user.length}/${USER_LIMIT} chars)`,
    user || "(empty)",
    "",
    "## Existing skills",
    skills,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  return { system, user: userPrompt };
}

/** Modelin cevabından JSON action listesini çıkarır; bozuk/boş cevapta [] döner. */
export function parseReviewResponse(raw: string): ReviewAction[] {
  if (!raw || !raw.trim()) return [];
  let text = raw.trim();
  // ```json ... ``` çitlerini kaldır
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as any).actions)
      ? (parsed as any).actions
      : [];
  const actions: ReviewAction[] = [];
  for (const item of list) {
    const a = normalizeAction(item);
    if (a) actions.push(a);
  }
  return actions;
}

function normalizeAction(item: any): ReviewAction | null {
  if (!item || typeof item !== "object" || typeof item.type !== "string") return null;
  const type = item.type;
  const content = typeof item.content === "string" ? item.content.trim() : undefined;
  const oldText = typeof item.old_text === "string" ? item.old_text : undefined;
  switch (type) {
    case "memory_add":
    case "user_add":
      return content ? ({ type, content } as ReviewAction) : null;
    case "memory_replace":
    case "user_replace":
      return content !== undefined && oldText ? ({ type, old_text: oldText, content } as ReviewAction) : null;
    case "memory_remove":
    case "user_remove":
      return oldText ? ({ type, old_text: oldText } as ReviewAction) : null;
    case "memory_rewrite":
    case "user_rewrite":
      return content !== undefined ? ({ type, content } as ReviewAction) : null;
    case "skill_create": {
      const body = typeof item.body === "string" ? item.body.trim() : "";
      if (!body) return null;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) return null;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim().replace(/\s+/g, " ")
          : "Açıklama yok";
      return { type: "skill_create", name, description, body };
    }
    case "skill_update": {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) return null;
      const action: ReviewAction = { type: "skill_update", name };
      if (typeof item.body === "string" && item.body.trim()) action.body = item.body.trim();
      if (typeof item.description === "string" && item.description.trim()) {
        action.description = item.description.trim().replace(/\s+/g, " ");
      }
      if (!action.body && !action.description) return null;
      return action;
    }
    default:
      return null;
  }
}

const TR_MAP: Record<string, string> = {
  ç: "c",
  ğ: "g",
  ı: "i",
  İ: "i",
  ö: "o",
  ş: "s",
  ü: "u",
  Ç: "c",
  Ğ: "g",
  Ö: "o",
  Ş: "s",
  Ü: "u",
};

export function slugifySkillName(name: string): string {
  const mapped = name
    .trim()
    .replace(/[çğıİöşüÇĞÖŞÜ]/g, (ch) => TR_MAP[ch] ?? ch)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return mapped
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function skillFileContent(name: string, description: string, body: string): string {
  const safeDesc = description.replace(/\s+/g, " ").trim() || "Açıklama yok";
  return `---\nname: ${name}\ndescription: ${safeDesc}\n---\n\n${body.trim()}\n`;
}

function splitKind(type: string): MemoryKind {
  return type.startsWith("user_") ? "user" : "memory";
}

export interface ApplyReviewContext {
  config: UlaqConfig;
  memory: MemoryStore;
  skills?: SkillEntry[];
}

/** Review action'larını hafıza dosyalarına ve skills/ altına uygular; hataları biriktirir. */
export function applyReviewActions(
  actions: ReviewAction[],
  ctx: ApplyReviewContext,
): { applied: string[]; errors: string[] } {
  const applied: string[] = [];
  const errors: string[] = [];
  const skillMap = new Map<string, SkillEntry>(
    (ctx.skills ?? scanSkills(ctx.config.skillsDirs)).map((s) => [s.name, s]),
  );
  const homeSkillsDir = join(ctx.config.home, "skills");

  for (const action of actions) {
    try {
      if (action.type.startsWith("memory_") || action.type.startsWith("user_")) {
        const kind = splitKind(action.type);
        const suffix = action.type.slice(action.type.indexOf("_") + 1);
        let res;
        if (suffix === "add") res = ctx.memory.add(kind, (action as any).content);
        else if (suffix === "replace") res = ctx.memory.replace(kind, (action as any).old_text, (action as any).content);
        else if (suffix === "remove") res = ctx.memory.remove(kind, (action as any).old_text);
        else res = ctx.memory.write(kind, (action as any).content);
        if (!res.ok) {
          errors.push(`${action.type}: ${res.error ?? "yazılamadı"}`);
        } else {
          applied.push(`${action.type}:${kind}`);
        }
        continue;
      }

      if (action.type === "skill_create" || action.type === "skill_update") {
        const slug = slugifySkillName(action.name);
        if (!slug) {
          errors.push(`${action.type}: geçersiz skill adı "${action.name}"`);
          continue;
        }
        const existing = skillMap.get(action.name) ?? skillMap.get(slug);
        let targetPath: string;
        let name: string;
        let description: string;
        let body: string;

        if (action.type === "skill_create") {
          targetPath = existing?.path ?? join(homeSkillsDir, `${slug}.md`);
          name = existing?.name ?? action.name;
          description = action.description;
          body = action.body;
        } else if (existing) {
          targetPath = existing.path;
          name = existing.name;
          description = action.description ?? existing.description;
          body = action.body ?? existing.body;
        } else {
          targetPath = join(homeSkillsDir, `${slug}.md`);
          name = action.name;
          description = action.description ?? "Açıklama yok";
          body = action.body ?? "";
        }

        if (!body.trim()) {
          errors.push(`${action.type}: "${action.name}" için gövde boş`);
          continue;
        }
        mkdirSync(join(targetPath, ".."), { recursive: true });
        writeFileSync(targetPath, skillFileContent(name, description, body));
        skillMap.set(name, { name, description, path: targetPath, body: body.trim() });
        if (slug !== name && !skillMap.has(slug)) {
          skillMap.set(slug, { name, description, path: targetPath, body: body.trim() });
        }
        applied.push(`${action.type}:${slug}`);
        continue;
      }
    } catch (err) {
      errors.push(`${(action as any).type}: ${errorMessage(err)}`);
    }
  }
  return { applied, errors };
}

/**
 * Tur sonrası öğrenme incelemesi: modele kısa, toolsuz bir çağrı yapar,
 * dönen action'ları uygular ve eski skill'ler için curator'ı çalıştırır.
 * Hataları yutar ve ~/.ulaq/logs/ulaq.log dosyasına yazar.
 */
export async function runLearningReview(input: RunLearningReviewInput): Promise<LearningOutcome> {
  const { config } = input;
  const memory = input.memory ?? new MemoryStore(config.home);
  const skills = scanSkills(config.skillsDirs);
  const provider: ReviewProvider = input.provider ?? streamCompletion;

  try {
    // Ana model 429/5xx verirse agent.ts ile aynı fallback zinciri denenir.
    const chain = buildFallbackChain(config, input.model, input.fallback);
    const prompt = buildReviewPrompt({
      transcript: input.transcript,
      memory: memory.read("memory"),
      user: memory.read("user"),
      skills: skills.map(({ name, description, path }) => ({ name, description, path })),
      cwd: input.cwd ?? config.cwd,
    });

    let raw = "";
    const signal = AbortSignal.timeout(60_000);
    for await (const ev of streamWithFallback(
      chain,
      {
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        tools: [],
        signal,
      },
      provider,
      {
        signal,
        onFallback: ({ from, to, reason }) =>
          logError(config.home, "learning", `review fallback: ${from.id} -> ${to.id} (${reason})`),
      },
    )) {
      if (ev.type === "text_delta") raw += ev.text;
    }

    const actions = parseReviewResponse(raw);
    const { applied, errors } = applyReviewActions(actions, { config, memory, skills });
    for (const e of errors) logError(config.home, "learning", e);

    try {
      runCurator(config.home, new SkillUsageStore(join(config.home, "skill-usage.json")), {
        now: input.now ?? Date.now(),
      });
    } catch (err) {
      logError(config.home, "learning", `curator failed: ${errorMessage(err)}`);
    }

    return { ok: true, actions, applied, errors, raw };
  } catch (err) {
    const message = errorMessage(err);
    logError(config.home, "learning", `review failed: ${message}`);
    return { ok: false, actions: [], applied: [], errors: [message], error: message };
  }
}

/** runAgent'ın varsayılan arka plan öğrenme çalıştırıcısı. */
export async function defaultLearningRunner(input: LearningInput): Promise<LearningOutcome> {
  return runLearningReview({
    config: input.config,
    sessionId: input.sessionId,
    cwd: input.cwd,
    userText: input.userText,
    transcript: input.transcript,
    memory: input.memory,
    fallback: input.fallback,
  });
}
