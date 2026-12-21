import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { errorMessage, logError } from "./log";
import { streamCompletion, streamWithFallback, type ProviderFn } from "./provider";

export interface BotLesson {
  id: number;
  botId: string;
  lesson: string;
  sourceJobId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AddLessonResult {
  lesson: BotLesson;
  action: "added" | "updated" | "unchanged";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  lesson TEXT NOT NULL,
  source_job_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_lessons_bot ON bot_lessons(bot_id, updated_at DESC, id DESC);
`;

function mapLesson(row: any): BotLesson {
  return {
    id: row.id,
    botId: row.bot_id,
    lesson: row.lesson,
    sourceJobId: row.source_job_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const TR_LOWER: Record<string, string> = {
  İ: "i",
  I: "ı",
};

/** Karşılaştırma için ders metnini normalize eder. */
export function normalizeLessonText(text: string): string {
  return text
    .trim()
    .replace(/[İI]/g, (ch) => TR_LOWER[ch] ?? ch)
    .toLocaleLowerCase("tr")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lessonTokens(normalized: string): Set<string> {
  return new Set(
    normalized
      .split(" ")
      .map((t) => t.trim())
      .filter((t) => t.length > 1),
  );
}

/**
 * İki dersin neredeyse aynı olup olmadığını söyler; farklı dersler yeni satır olur.
 * Sadece normalize metin eşitse ya da kelime Jaccard benzerliği çok yüksekse (>= 0.85)
 * ve uzunluklar yakınsa güncelleme sayılır.
 */
export function isSimilarLesson(a: string, b: string): boolean {
  const na = normalizeLessonText(a);
  const nb = normalizeLessonText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const lengthRatio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  if (lengthRatio < 0.8) return false;
  if (na.length >= 12 && nb.length >= 12 && (na.includes(nb) || nb.includes(na))) return true;
  const ta = lessonTokens(na);
  const tb = lessonTokens(nb);
  if (ta.size === 0 || tb.size === 0) return false;
  let common = 0;
  for (const t of ta) {
    if (tb.has(t)) common += 1;
  }
  const union = ta.size + tb.size - common;
  return union > 0 && common / union >= 0.85;
}

/** Tek cümlelik ders metnini temizler: satır sonu, madde işareti, tırnak ve fazla boşluk. */
export function sanitizeLessonText(raw: string): string {
  let text = String(raw ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  text = text
    .replace(/^[-*•\d.)\s]+/, "")
    .replace(/^(?:ders|lesson|not)\s*[:：-]\s*/i, "")
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  // Model birden fazla cümle yazdıysa ilk cümleyi tut.
  const first = /^(.+?[.!?…])(?:\s|$)/.exec(text);
  if (first && first[1].trim().length >= 8) text = first[1].trim();
  if (text.length > 280) text = text.slice(0, 279).trimEnd() + "…";
  return text;
}

/** Botun kalıcı ders deposu. Mevcut ulaq.db (SQLite) bağlantısını paylaşabilir. */
export class LessonStore {
  readonly db: Database;
  private readonly ownsDb: boolean;
  private lastTs = 0;

  constructor(target: string | Database, opts: { ownsDb?: boolean } = {}) {
    if (typeof target === "string") {
      if (target !== ":memory:") mkdirSync(dirname(target), { recursive: true });
      this.db = new Database(target, { create: true });
      this.ownsDb = opts.ownsDb ?? true;
    } else {
      this.db = target;
      this.ownsDb = opts.ownsDb ?? false;
    }
    if (typeof target === "string") {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
      } catch {
        /* :memory: veya paylaşımlı bağlantı */
      }
    }
    this.db.exec(SCHEMA);
  }

  private nextTimestamp(): number {
    const now = Math.max(Date.now(), this.lastTs + 1);
    this.lastTs = now;
    return now;
  }

  /** Ders ekler; aynısı/benzeri varsa yeni satır açmadan mevcut dersi günceller. */
  addLesson(
    botId: string,
    text: string,
    sourceJobId?: string | null,
    now?: number,
  ): AddLessonResult | null {
    const bot = String(botId ?? "").trim();
    const clean = sanitizeLessonText(text);
    if (!bot || !clean) return null;
    const existing = this.listLessons(bot, 1000);
    const similar = existing.find((row) => isSimilarLesson(row.lesson, clean));
    const ts = now ?? this.nextTimestamp();
    if (similar) {
      if (normalizeLessonText(similar.lesson) === normalizeLessonText(clean)) {
        return { lesson: similar, action: "unchanged" };
      }
      this.db
        .query(
          `UPDATE bot_lessons
           SET lesson = ?, source_job_id = COALESCE(?, source_job_id), updated_at = ?
           WHERE id = ? AND bot_id = ?`,
        )
        .run(clean, sourceJobId ?? null, ts, similar.id, bot);
      const updated = this.db
        .query("SELECT * FROM bot_lessons WHERE id = ? AND bot_id = ?")
        .get(similar.id, bot) as any;
      return { lesson: mapLesson(updated), action: "updated" };
    }
    const res = this.db
      .query(
        `INSERT INTO bot_lessons (bot_id, lesson, source_job_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(bot, clean, sourceJobId ?? null, ts, ts);
    const row = this.db
      .query("SELECT * FROM bot_lessons WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as any;
    return { lesson: mapLesson(row), action: "added" };
  }

  listLessons(botId: string, limit = 100): BotLesson[] {
    const bot = String(botId ?? "").trim();
    if (!bot) return [];
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT * FROM bot_lessons
         WHERE bot_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(bot, safeLimit) as any[];
    return rows.map(mapLesson);
  }

  /** Sistem promptuna girecek son dersler (yeniden eskiye). */
  recentLessons(botId: string, limit = 10): BotLesson[] {
    return this.listLessons(botId, limit);
  }

  deleteLesson(botId: string, id: number): boolean {
    const bot = String(botId ?? "").trim();
    if (!bot || !Number.isFinite(id)) return false;
    const res = this.db
      .query("DELETE FROM bot_lessons WHERE id = ? AND bot_id = ?")
      .run(Math.floor(id), bot);
    return res.changes > 0;
  }

  countLessons(botId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS c FROM bot_lessons WHERE bot_id = ?")
      .get(String(botId ?? "").trim()) as any;
    return Number(row?.c ?? 0);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

/** Kullanıcı mesajının bir düzeltme/geri bildirim olup olmadığını sezgisel olarak anlar. */
export function isLikelyCorrection(text: string): boolean {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  return /(?:^|[^\p{L}])(hayır|hayir|yanlış|yanlis|değil|degil|düzelt|duzelt|düzeltme|eksik|olmamış|olmamis|olmadı|hatalı|hatali|beğenmedim|begenmedim|şöyle olmalı|soyle olmali|şöyle yap|soyle yap|tekrar yap|yanlış yaptın|yanlis yaptin)(?=$|[^\p{L}])/iu.test(
    clean,
  ) ||
    /(?:^|[^a-z])(wrong|incorrect|fix it|that's not|not what i asked|correct this)(?=$|[^a-z])/i.test(clean);
}

export interface GenerateLessonInput {
  config: UlaqConfig;
  botId: string;
  botName?: string;
  jobId?: string | null;
  task: string;
  error?: string | null;
  outputSummary?: string | null;
  correction?: string | null;
  /** Yargıç reddiyse tek cümlelik red sebebi; ders doğrudan buna dayanır. */
  rejectionReason?: string | null;
  failed?: boolean;
  existingLessons?: string[];
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
}

function fallbackLesson(input: GenerateLessonInput): string {
  const task = (input.task || "iş").replace(/\s+/g, " ").trim().slice(0, 100);
  const correction = (input.correction ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  const rejection = (input.rejectionReason ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const error = (input.error ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (rejection) {
    return sanitizeLessonText(rejection);
  }
  if (correction) {
    return sanitizeLessonText(
      `Kullanıcı düzeltmesi: "${correction}" — benzer işlerde bu düzeltmeyi baştan uygula.`,
    );
  }
  return sanitizeLessonText(
    `"${task}" işi "${error || "bilinmeyen hata"}" hatasıyla başarısız oldu; benzer işte bu hatayı önleyecek adımları önce doğrula.`,
  );
}

function buildLessonMessages(input: GenerateLessonInput): { system: string; user: string } {
  const system = [
    "You extract a single-sentence lesson for a bot's lesson notebook after a failed task or a user correction.",
    "Write the lesson in Turkish, as ONE short actionable sentence (max 200 chars), no markdown, no quotes, no numbering.",
    "Generalize the lesson so it prevents the same mistake in future similar tasks.",
    "If an existing lesson already covers the same point, rewrite/update it instead of duplicating it.",
    "Return ONLY the sentence, nothing else.",
  ].join("\n");

  const existing =
    input.existingLessons && input.existingLessons.length > 0
      ? input.existingLessons.map((l) => `- ${l}`).join("\n")
      : "(henüz ders yok)";
  const user = [
    `Bot: ${input.botName ?? input.botId} (${input.botId})`,
    `Kaynak iş: ${input.jobId ?? "-"}`,
    `Görev: ${input.task}`,
    input.failed ? `Durum: BAŞARISIZ` : "Durum: KULLANICI DÜZELTMESİ",
    input.error ? `Hata: ${input.error}` : "",
    input.outputSummary ? `Çıktı özeti: ${input.outputSummary.slice(0, 500)}` : "",
    input.correction ? `Kullanıcı düzeltmesi: ${input.correction}` : "",
    input.rejectionReason ? `Yargıç red sebebi: ${input.rejectionReason}` : "",
    `Mevcut dersler:\n${existing}`,
  ]
    .filter(Boolean)
    .join("\n");
  return { system, user };
}

/** Modelden tek cümlelik ders ister; model erişilemezse deterministik bir derse düşer. */
export async function generateLesson(input: GenerateLessonInput): Promise<string> {
  const provider: ProviderFn = input.provider ?? streamCompletion;
  try {
    const chain = buildFallbackChain(input.config, input.model, input.fallback);
    const prompt = buildLessonMessages(input);
    let raw = "";
    const signal = AbortSignal.timeout(30_000);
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
      { signal },
    )) {
      if (ev.type === "text_delta") raw += ev.text;
    }
    const cleaned = sanitizeLessonText(raw);
    if (cleaned) return cleaned;
  } catch (err) {
    logError(input.config.home, "lessons", `ders çıkarılamadı: ${errorMessage(err)}`);
  }
  return fallbackLesson(input);
}

export interface LearnFromJobInput {
  config: UlaqConfig;
  store: LessonStore;
  botId: string;
  botName?: string;
  job: {
    id: string;
    task: string;
    error?: string | null;
    outputSummary?: string | null;
  };
  failed: boolean;
  error?: string | null;
  correction?: string | null;
  rejectionReason?: string | null;
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
}

/** Başarısız iş veya kullanıcı düzeltmesinden ders çıkarıp botun defterine kaydeder. */
export async function learnFromJob(
  input: LearnFromJobInput,
): Promise<AddLessonResult | null> {
  if (!input.failed && !input.correction && !input.rejectionReason) return null;
  const existing = input.store.listLessons(input.botId, 50).map((l) => l.lesson);
  const text = await generateLesson({
    config: input.config,
    botId: input.botId,
    botName: input.botName,
    jobId: input.job.id,
    task: input.job.task,
    error: input.error ?? input.job.error ?? null,
    outputSummary: input.job.outputSummary ?? null,
    correction: input.correction ?? null,
    rejectionReason: input.rejectionReason ?? null,
    failed: input.failed,
    existingLessons: existing,
    model: input.model,
    fallback: input.fallback,
    provider: input.provider,
  });
  return input.store.addLesson(input.botId, text, input.job.id);
}
