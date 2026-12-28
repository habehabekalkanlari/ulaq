import { join } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { SkillUsageStore, runCurator } from "./curator";
import { EvolutionStore } from "./evolution";
import { errorMessage, logError } from "./log";
import {
  MEMORY_LIMIT,
  MemoryStore,
  USER_LIMIT,
  memoryFileName,
  memoryLimit,
  type MemoryKind,
} from "./memory";
import { streamCompletion, streamWithFallback, type CompletionRequest } from "./provider";
import { checkWritePath, sandboxEnabled } from "./sandbox";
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
    "- Only durable facts, user preferences, project/environment facts, or reusable procedures. Never store secrets, tokens, or passwords.",
    "- Do NOT record ephemeral work notes: file-change notes (\"şu dosya değişti\"), \"henüz commit edilmedi\"/pending commit notes, test counts, dated progress/status notes, or temporary words like \"henüz\", \"şu an\", \"şimdilik\".",
    "- Classification: user facts/preferences/profile → user_add/user_replace/user_rewrite (USER.md). Project/environment/architecture/decision facts → memory_add/memory_replace/memory_rewrite (MEMORY.md).",
    "- Before adding, compare with the existing MEMORY.md/USER.md; never duplicate a similar line — update the existing line instead.",
    "- Keep each memory entry as a short durable fact (one line); do not store conversation summaries or progress logs.",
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

/** Türkçe karakterleri ASCII'ye indirger; karşılaştırma ve desen eşleşmesi güvenli olsun. */
function hygieneLower(text: string): string {
  return String(text ?? "")
    .replace(/[çÇ]/g, "c")
    .replace(/[ğĞ]/g, "g")
    .replace(/[ıİI]/g, "i")
    .replace(/[öÖ]/g, "o")
    .replace(/[şŞ]/g, "s")
    .replace(/[üÜ]/g, "u")
    .toLowerCase();
}

function normalizeMemoryEntry(text: string): string {
  return hygieneLower(text)
    .replace(/^[-*•\d.)\s]+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function memoryEntryTokens(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter(Boolean));
}

/** Geçici iş notu / bayat durum ifadesi kalıcı hafızaya yazılmamalı. */
export function isEphemeralMemoryNote(content: string): boolean {
  const raw = String(content ?? "").trim();
  if (!raw) return true;
  const lower = hygieneLower(raw);
  const patterns: RegExp[] = [
    /\bhenuz\b/,
    /\bsu an\b/,
    /\bsu anda\b/,
    /\bsu asamada\b/,
    /\bsimdilik\b/,
    /\bgecici olarak\b/,
    /\b(commit|push) edilmedi\b/,
    /\bcommitlenmedi\b/,
    /\b(commit|push) bekliyor\b/,
    /\b(su|bu)\s+(dosya|klasor|dizin)\b/,
    /\b(dosya|dosyasi|dosyalar|klasor|dizin|kod|script|betik|fonksiyon|sinif|bilesen)\b.*\b(degisti|degistirildi|guncellendi|eklendi|silindi|olusturuldu|yazildi|duzeltildi)\b/,
    /\b(bugun|dun|az once|bu sabah|bu aksam)\b/,
    /\b\d{1,2}(?:-\d{1,2})?\s+(ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)\b/,
    /\b(ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)\s+20\d{2}\b/,
    /(?:^|\s)20\d{2}-\d{2}-\d{2}(?:\s|$)/,
    /\b\d{1,2}[./]\d{1,2}[./]20\d{2}\b/,
    /\b\d+\s*(test|tests|pass|passing|fail|failing)\b/,
    /\b(test|testler|testi)\b.*\b(sayisi|sonucu|gecti|basarili|kirildi|dustu)\b/,
    /\b(ilerleme|durum notu|calisma notu|sonraki adim|yapilacak|todo)\b/,
  ];
  return patterns.some((re) => re.test(lower));
}

/** Kullanıcı profili mi, proje/ortam bilgisi mi? Açıkça kullanıcı bilgisiyse USER.md'ye yönlendirir. */
export function inferMemoryKind(content: string, requested: MemoryKind): MemoryKind {
  const lower = hygieneLower(content);
  const projectInfo =
    /\b(proje|repo|repository|ortam|environment|sunucu|server|veritabani|database|sqlite|bun|node|react|vite|typescript|api|port|klasor|dizin|mimari|framework|kutuphane|bagimlilik|script|saglayici|provider)\b/;
  if (projectInfo.test(lower)) return "memory";
  const userInfo =
    /\b(kullanici|kullanicinin|adi|adim|benim adim|tercih|sever|seviyor|konusuyor|konusur|iletisim|meslek|yas|yasiyor|ilgi|hobi)\b/;
  if (userInfo.test(lower)) return "user";
  return requested;
}

/** İki hafıza satırı aynı/çok benzer mi? */
export function isSimilarMemoryEntry(a: string, b: string): boolean {
  const na = normalizeMemoryEntry(a);
  const nb = normalizeMemoryEntry(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const lengthRatio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  if (lengthRatio < 0.7) return false;
  if (na.length >= 10 && nb.length >= 10 && (na.includes(nb) || nb.includes(na))) return true;
  const ta = memoryEntryTokens(na);
  const tb = memoryEntryTokens(nb);
  if (ta.size === 0 || tb.size === 0) return false;
  let common = 0;
  for (const t of ta) {
    if (tb.has(t)) common += 1;
  }
  const union = ta.size + tb.size - common;
  return union > 0 && common / union >= 0.78;
}

function memoryEntries(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function formatMemoryEntries(entries: string[]): string {
  return entries.join("\n\n");
}

function findSimilarEntryIndex(entries: string[], content: string): number {
  for (let i = 0; i < entries.length; i++) {
    if (isSimilarMemoryEntry(entries[i], content)) return i;
  }
  return -1;
}

function writeEntriesWithEviction(
  memory: MemoryStore,
  home: string,
  kind: MemoryKind,
  entries: string[],
  protectedIndices: Set<number>,
): { ok: boolean; changed: boolean; error?: string } {
  const limit = memoryLimit(kind);
  const name = memoryFileName(kind);
  const active = entries.map((text, index) => ({
    text,
    keep: protectedIndices.has(index) || text.startsWith("#"),
  }));
  const removed: string[] = [];
  const currentLength = () => formatMemoryEntries(active.map((e) => e.text)).trim().length;

  while (currentLength() > limit) {
    let removeIndex = active.findIndex((e) => !e.keep && isEphemeralMemoryNote(e.text));
    if (removeIndex < 0) removeIndex = active.findIndex((e) => !e.keep);
    if (removeIndex < 0) break;
    removed.push(active[removeIndex].text);
    active.splice(removeIndex, 1);
  }

  const next = formatMemoryEntries(active.map((e) => e.text)).trim();
  if (next.length > limit) {
    return {
      ok: false,
      changed: false,
      error: `${name} ${next.length}/${limit} karakter sınırını aşıyor (${next.length - limit} fazla). İçeriği özetleyip kısaltın, sonra action="rewrite" ile sıkıştırın.`,
    };
  }
  if (removed.length > 0) {
    logError(
      home,
      "learning",
      `${name} sınırı doldu; ayıklanan satırlar: ${removed.join(" | ")}`,
    );
  }
  const res = memory.write(kind, next);
  if (!res.ok) return { ok: false, changed: false, error: res.error };
  return { ok: true, changed: true };
}

function applyHygienicAdd(
  memory: MemoryStore,
  home: string,
  kind: MemoryKind,
  content: string,
): { ok: boolean; changed: boolean; error?: string } {
  const clean = content.replace(/\s+/g, " ").trim();
  if (!clean || isEphemeralMemoryNote(clean)) return { ok: true, changed: false };
  const targetKind = inferMemoryKind(clean, kind);
  const entries = memoryEntries(memory.read(targetKind));
  const similarIndex = findSimilarEntryIndex(entries, clean);
  if (similarIndex >= 0) {
    if (normalizeMemoryEntry(entries[similarIndex]) === normalizeMemoryEntry(clean)) {
      return { ok: true, changed: false };
    }
    entries[similarIndex] = clean;
    return writeEntriesWithEviction(
      memory,
      home,
      targetKind,
      entries,
      new Set([similarIndex]),
    );
  }
  entries.push(clean);
  return writeEntriesWithEviction(
    memory,
    home,
    targetKind,
    entries,
    new Set([entries.length - 1]),
  );
}

function applyHygienicRewrite(
  memory: MemoryStore,
  home: string,
  kind: MemoryKind,
  content: string,
): { ok: boolean; changed: boolean; error?: string } {
  const rawEntries = memoryEntries(content).filter((line) => !isEphemeralMemoryNote(line));
  const entries: string[] = [];
  for (const line of rawEntries) {
    const idx = findSimilarEntryIndex(entries, line);
    if (idx >= 0) {
      entries[idx] = line;
    } else {
      entries.push(line);
    }
  }
  if (entries.length === 0) return { ok: true, changed: false };
  return writeEntriesWithEviction(memory, home, kind, entries, new Set());
}

export interface ApplyReviewContext {
  config: UlaqConfig;
  memory: MemoryStore;
  skills?: SkillEntry[];
  /** Onay kuyruğu deposu; verilmezse ~/.ulaq/ulaq.db kullanılır. */
  evolution?: EvolutionStore;
  botId?: string;
}

/**
 * Review action'larını hafıza dosyalarına uygular; skill_create/skill_update
 * onaysız diske yazılmaz, evolution onay kuyruğuna proposal olarak düşer.
 */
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
  const hasSkillActions = actions.some(
    (a) => a.type === "skill_create" || a.type === "skill_update",
  );
  const ownsEvolution = hasSkillActions && !ctx.evolution;
  const evolutionStore =
    ctx.evolution ?? (hasSkillActions ? new EvolutionStore(join(ctx.config.home, "ulaq.db")) : null);

  for (const action of actions) {
    try {
      if (action.type.startsWith("memory_") || action.type.startsWith("user_")) {
        const kind = splitKind(action.type);
        const suffix = action.type.slice(action.type.indexOf("_") + 1);
        if (suffix === "add") {
          const content = String((action as any).content ?? "");
          if (isEphemeralMemoryNote(content)) continue;
          const targetKind = inferMemoryKind(content, kind);
          const res = applyHygienicAdd(ctx.memory, ctx.config.home, kind, content);
          if (!res.ok) {
            errors.push(`${action.type}: ${res.error ?? "yazılamadı"}`);
          } else if (res.changed) {
            applied.push(`${action.type}:${targetKind}`);
          }
          continue;
        }
        if (suffix === "rewrite") {
          const content = String((action as any).content ?? "");
          const res = applyHygienicRewrite(ctx.memory, ctx.config.home, kind, content);
          if (!res.ok) {
            errors.push(`${action.type}: ${res.error ?? "yazılamadı"}`);
          } else if (res.changed) {
            applied.push(`${action.type}:${kind}`);
          }
          continue;
        }
        if (suffix === "replace") {
          const content = String((action as any).content ?? "");
          if (isEphemeralMemoryNote(content)) continue;
          const res = ctx.memory.replace(kind, (action as any).old_text, content);
          if (!res.ok) {
            errors.push(`${action.type}: ${res.error ?? "yazılamadı"}`);
          } else {
            applied.push(`${action.type}:${kind}`);
          }
          continue;
        }
        const res = ctx.memory.remove(kind, (action as any).old_text);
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
        if (sandboxEnabled(ctx.config)) {
          const check = checkWritePath(targetPath, {
            cwd: ctx.config.cwd,
            projectRoot: ctx.config.cwd,
            home: ctx.config.home,
            mode: ctx.config.sandbox?.mode ?? "normal",
          });
          if (check.verdict !== "allow") {
            errors.push(`${action.type}: Sandbox yazmayı engelledi: ${check.reason}`);
            continue;
          }
        }
        evolutionStore!.createProposal({
          botId: ctx.botId ?? "ulaq",
          skillPath: targetPath,
          kind: "skill_file",
          op: existing ? "update" : "create",
          content: skillFileContent(name, description, body),
          reason: `${action.type}: ${slug}`,
        });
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
  if (ownsEvolution) evolutionStore?.close();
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
