import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { normalizeLessonText, sanitizeLessonText } from "./lessons";
import { errorMessage, logError } from "./log";
import { streamCompletion, streamWithFallback, type ProviderFn } from "./provider";

export type SuggestionKind = "system_prompt" | "rule" | "tool_description";
export type SuggestionStatus = "pending" | "accepted" | "rejected";
export type ProbeStatus = "running" | "approved" | "rejected" | "error";

export interface BotSuggestion {
  id: number;
  botId: string;
  kind: SuggestionKind;
  text: string;
  rationale: string;
  failureType: string;
  sourceJobId: string | null;
  status: SuggestionStatus;
  createdAt: number;
  decidedAt: number | null;
  probeStatus: ProbeStatus | null;
  probeReason: string | null;
  probeAt: number | null;
}

export interface BotAddition {
  id: number;
  botId: string;
  kind: SuggestionKind;
  text: string;
  sourceJobId: string | null;
  sourceSuggestionId: number | null;
  createdAt: number;
}

export interface ProposalResult {
  suggestion: BotSuggestion | null;
  skipped:
    | "first_failure"
    | "limit"
    | "pending_exists"
    | "rejected_before"
    | "generation_failed"
    | null;
  failureCount: number;
}

export const MAX_BOT_ADDITIONS = 10;

export const SUGGESTION_KINDS: readonly SuggestionKind[] = [
  "system_prompt",
  "rule",
  "tool_description",
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  failure_type TEXT NOT NULL,
  reason TEXT,
  source_job_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_failures_type ON bot_failures(bot_id, failure_type);
CREATE TABLE IF NOT EXISTS bot_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  rationale TEXT NOT NULL,
  failure_type TEXT NOT NULL,
  source_job_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  probe_status TEXT,
  probe_reason TEXT,
  probe_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bot_suggestions_bot ON bot_suggestions(bot_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS bot_additions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  source_job_id TEXT,
  source_suggestion_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_additions_bot ON bot_additions(bot_id, created_at DESC);
`;

function mapSuggestion(row: any): BotSuggestion {
  return {
    id: row.id,
    botId: row.bot_id,
    kind: row.kind as SuggestionKind,
    text: row.text,
    rationale: row.rationale,
    failureType: row.failure_type,
    sourceJobId: row.source_job_id ?? null,
    status: row.status as SuggestionStatus,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? null,
    probeStatus: (row.probe_status as ProbeStatus | null) ?? null,
    probeReason: row.probe_reason ?? null,
    probeAt: row.probe_at ?? null,
  };
}

function mapAddition(row: any): BotAddition {
  return {
    id: row.id,
    botId: row.bot_id,
    kind: row.kind as SuggestionKind,
    text: row.text,
    sourceJobId: row.source_job_id ?? null,
    sourceSuggestionId: row.source_suggestion_id ?? null,
    createdAt: row.created_at,
  };
}

const TR_MAP: Record<string, string> = {
  İ: "i",
  I: "ı",
  Ç: "ç",
  Ğ: "ğ",
  Ö: "ö",
  Ş: "ş",
  Ü: "ü",
};

function trLower(text: string): string {
  return String(text ?? "")
    .replace(/[İIÇĞÖŞÜ]/g, (ch) => TR_MAP[ch] ?? ch)
    .toLocaleLowerCase("tr");
}

/** Başarısızlık sebebini "aynı tür hata" karşılaştırması için sınıflandırır. */
export function classifyFailure(reason: string, task = ""): string {
  const lower = trLower(`${reason} ${task}`);
  if (/(zaman aşımı|zaman asimi|timeout|timed out)/.test(lower)) return "zaman-asimi";
  if (/(disk dolu|disk alan|yer yok|enospc|no space)/.test(lower)) return "disk-alani";
  if (
    /(dosya|file|\.(txt|md|json|ts|tsx|js|py|css|html|yml|yaml|csv))/.test(lower) &&
    /(kanıt|kanit|yok|bulunamadı|bulunamadi|doğrulan|dogrulan|eksik|olmadı|olmadi|oluşmadı|olusmadi)/.test(
      lower,
    )
  ) {
    return "dosya-kaniti-yok";
  }
  if (
    /(test|pytest|jest|vitest)/.test(lower) &&
    /(kanıt|kanit|yok|bulunamadı|bulunamadi|çalış|calis|fail|hata|eksik)/.test(lower)
  ) {
    return "test-kaniti-yok";
  }
  if (
    /(kaynak|araştırma|arastirma|referans)/.test(lower) &&
    /(kanıt|kanit|yok|bulunamadı|bulunamadi|eksik)/.test(lower)
  ) {
    return "kaynak-kaniti-yok";
  }
  if (/(kullanıcı.*reddet|onay.*reddet|izin|permission|denied)/.test(lower)) {
    return "izin-reddi";
  }
  if (/(bulunamadı|bulunamadi|not found|404)/.test(lower)) return "bulunamadi";
  if (/(sağlayıcı hatası|provider|500|502|503)/.test(lower)) return "saglayici-hatasi";
  return "genel-hata";
}

/** Öneri deposu: başarısızlık sayacı, bekleyen öneriler ve kabul edilmiş kalıcı ekler. */
export class SuggestionStore {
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
    // Eski öneri veritabanlarına izole deneme sütunlarını ekle.
    try {
      const cols = this.db.query("PRAGMA table_info(bot_suggestions)").all() as Array<{
        name: string;
      }>;
      if (!cols.some((c) => c.name === "probe_status")) {
        this.db.exec("ALTER TABLE bot_suggestions ADD COLUMN probe_status TEXT");
      }
      if (!cols.some((c) => c.name === "probe_reason")) {
        this.db.exec("ALTER TABLE bot_suggestions ADD COLUMN probe_reason TEXT");
      }
      if (!cols.some((c) => c.name === "probe_at")) {
        this.db.exec("ALTER TABLE bot_suggestions ADD COLUMN probe_at INTEGER");
      }
    } catch {
      /* sütun eklenemediyse mevcut şema yeterli olabilir */
    }
  }

  private nextTimestamp(): number {
    const now = Math.max(Date.now(), this.lastTs + 1);
    this.lastTs = now;
    return now;
  }

  recordFailure(
    botId: string,
    failureType: string,
    input: { reason?: string | null; sourceJobId?: string | null; now?: number } = {},
  ): number {
    const bot = String(botId ?? "").trim();
    const type = String(failureType ?? "").trim() || "genel-hata";
    if (!bot) return 0;
    const ts = input.now ?? this.nextTimestamp();
    this.db
      .query(
        `INSERT INTO bot_failures (bot_id, failure_type, reason, source_job_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(bot, type, input.reason ?? null, input.sourceJobId ?? null, ts);
    return this.countFailures(bot, type);
  }

  countFailures(botId: string, failureType: string): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS c FROM bot_failures WHERE bot_id = ? AND failure_type = ?",
      )
      .get(String(botId ?? "").trim(), failureType) as any;
    return Number(row?.c ?? 0);
  }

  listSuggestions(botId?: string, status?: SuggestionStatus): BotSuggestion[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (botId) {
      clauses.push("bot_id = ?");
      params.push(botId);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT * FROM bot_suggestions ${where}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...params) as any[];
    return rows.map(mapSuggestion);
  }

  listPendingSuggestions(botId?: string): BotSuggestion[] {
    return this.listSuggestions(botId, "pending");
  }

  getSuggestion(id: number): BotSuggestion | null {
    const row = this.db
      .query("SELECT * FROM bot_suggestions WHERE id = ?")
      .get(Math.floor(id)) as any;
    return row ? mapSuggestion(row) : null;
  }

  hasPendingSuggestion(botId: string, failureType: string): boolean {
    const row = this.db
      .query(
        `SELECT id FROM bot_suggestions
         WHERE bot_id = ? AND failure_type = ? AND status = 'pending' LIMIT 1`,
      )
      .get(botId, failureType) as any;
    return Boolean(row);
  }

  hasRejectedSuggestion(botId: string, failureType: string): boolean {
    const row = this.db
      .query(
        `SELECT id FROM bot_suggestions
         WHERE bot_id = ? AND failure_type = ? AND status = 'rejected' LIMIT 1`,
      )
      .get(botId, failureType) as any;
    return Boolean(row);
  }

  createSuggestion(input: {
    botId: string;
    kind: SuggestionKind;
    text: string;
    rationale: string;
    failureType: string;
    sourceJobId?: string | null;
    now?: number;
  }): BotSuggestion | null {
    const bot = String(input.botId ?? "").trim();
    const text = cleanSuggestionText(input.text);
    const rationale = sanitizeLessonText(input.rationale);
    if (!bot || !text || !rationale) return null;
    const kind = SUGGESTION_KINDS.includes(input.kind) ? input.kind : "rule";
    const ts = input.now ?? this.nextTimestamp();
    const res = this.db
      .query(
        `INSERT INTO bot_suggestions
           (bot_id, kind, text, rationale, failure_type, source_job_id, status, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      )
      .run(
        bot,
        kind,
        text,
        rationale,
        input.failureType,
        input.sourceJobId ?? null,
        ts,
      );
    return this.getSuggestion(Number(res.lastInsertRowid));
  }

  countAdditions(botId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS c FROM bot_additions WHERE bot_id = ?")
      .get(String(botId ?? "").trim()) as any;
    return Number(row?.c ?? 0);
  }

  listAdditions(botId: string): BotAddition[] {
    const bot = String(botId ?? "").trim();
    if (!bot) return [];
    const rows = this.db
      .query(
        `SELECT * FROM bot_additions WHERE bot_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(bot) as any[];
    return rows.map(mapAddition);
  }

  /** Kabul edilmiş kalıcı ek ekler; bot başına 10 sınırını aşamaz. */
  addAddition(input: {
    botId: string;
    kind: SuggestionKind;
    text: string;
    sourceJobId?: string | null;
    sourceSuggestionId?: number | null;
    now?: number;
  }): { addition: BotAddition | null; error?: string } {
    const bot = String(input.botId ?? "").trim();
    const text = cleanSuggestionText(input.text);
    if (!bot || !text) return { addition: null, error: "Geçersiz prompt eki." };
    if (this.countAdditions(bot) >= MAX_BOT_ADDITIONS) {
      return {
        addition: null,
        error: `Bu bot için en fazla ${MAX_BOT_ADDITIONS} prompt eki kaydedilebilir.`,
      };
    }
    const kind = SUGGESTION_KINDS.includes(input.kind) ? input.kind : "rule";
    const ts = input.now ?? this.nextTimestamp();
    const res = this.db
      .query(
        `INSERT INTO bot_additions
           (bot_id, kind, text, source_job_id, source_suggestion_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bot,
        kind,
        text,
        input.sourceJobId ?? null,
        input.sourceSuggestionId ?? null,
        ts,
      );
    const row = this.db
      .query("SELECT * FROM bot_additions WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as any;
    return { addition: mapAddition(row) };
  }

  acceptSuggestion(
    id: number,
    now?: number,
  ): { suggestion: BotSuggestion | null; addition: BotAddition | null; error?: string } {
    const suggestion = this.getSuggestion(id);
    if (!suggestion) return { suggestion: null, addition: null, error: "Öneri bulunamadı." };
    if (suggestion.status !== "pending") {
      return {
        suggestion,
        addition: null,
        error:
          suggestion.status === "rejected"
            ? "Bu öneri daha önce reddedildi."
            : "Bu öneri zaten kabul edildi.",
      };
    }
    const added = this.addAddition({
      botId: suggestion.botId,
      kind: suggestion.kind,
      text: suggestion.text,
      sourceJobId: suggestion.sourceJobId,
      sourceSuggestionId: suggestion.id,
      now,
    });
    if (!added.addition) {
      return { suggestion, addition: null, error: added.error };
    }
    const ts = now ?? this.nextTimestamp();
    this.db
      .query("UPDATE bot_suggestions SET status = 'accepted', decided_at = ? WHERE id = ?")
      .run(ts, suggestion.id);
    return {
      suggestion: this.getSuggestion(suggestion.id),
      addition: added.addition,
    };
  }

  /** İzole denemeyi başlatır; aynı öneri için eşzamanlı ikinci denemeyi engeller. */
  startProbe(
    id: number,
    now?: number,
  ): { ok: true; suggestion: BotSuggestion } | { ok: false; status: number; error: string } {
    const suggestion = this.getSuggestion(id);
    if (!suggestion) return { ok: false, status: 404, error: "Öneri bulunamadı." };
    if (suggestion.status !== "pending") {
      return { ok: false, status: 400, error: "Sadece bekleyen öneri denenebilir." };
    }
    if (suggestion.probeStatus === "running") {
      return { ok: false, status: 409, error: "Bu öneri zaten deneniyor." };
    }
    const ts = now ?? this.nextTimestamp();
    const res = this.db
      .query(
        `UPDATE bot_suggestions
         SET probe_status = 'running', probe_reason = NULL, probe_at = ?
         WHERE id = ? AND status = 'pending'
           AND COALESCE(probe_status, '') != 'running'`,
      )
      .run(ts, suggestion.id);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: "Bu öneri zaten deneniyor." };
    }
    return { ok: true, suggestion: this.getSuggestion(suggestion.id)! };
  }

  finishProbe(
    id: number,
    status: ProbeStatus,
    reason: string,
    now?: number,
  ): BotSuggestion | null {
    const suggestion = this.getSuggestion(id);
    if (!suggestion) return null;
    const ts = now ?? this.nextTimestamp();
    this.db
      .query(
        "UPDATE bot_suggestions SET probe_status = ?, probe_reason = ?, probe_at = ? WHERE id = ?",
      )
      .run(status, sanitizeLessonText(reason), ts, suggestion.id);
    return this.getSuggestion(suggestion.id);
  }

  rejectSuggestion(id: number, now?: number): BotSuggestion | null {
    const suggestion = this.getSuggestion(id);
    if (!suggestion) return null;
    if (suggestion.status === "pending") {
      const ts = now ?? this.nextTimestamp();
      this.db
        .query("UPDATE bot_suggestions SET status = 'rejected', decided_at = ? WHERE id = ?")
        .run(ts, suggestion.id);
    }
    return this.getSuggestion(suggestion.id);
  }

  deleteAddition(botId: string, id: number): boolean {
    const bot = String(botId ?? "").trim();
    if (!bot || !Number.isFinite(id)) return false;
    const res = this.db
      .query("DELETE FROM bot_additions WHERE id = ? AND bot_id = ?")
      .run(Math.floor(id), bot);
    return res.changes > 0;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

export function cleanSuggestionText(raw: string): string {
  const text = String(raw ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .trim();
  if (!text) return "";
  return text.length > 400 ? text.slice(0, 399).trimEnd() + "…" : text;
}

export function suggestionKindLabel(kind: SuggestionKind): string {
  switch (kind) {
    case "system_prompt":
      return "Sistem promptu eki";
    case "tool_description":
      return "Araç açıklaması";
    default:
      return "Kural";
  }
}

export interface GeneratedSuggestion {
  kind: SuggestionKind;
  text: string;
  rationale: string;
}

export function parseSuggestionResponse(raw: string): GeneratedSuggestion | null {
  if (!raw || !raw.trim()) return null;
  let text = raw.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const kind = SUGGESTION_KINDS.includes(parsed.kind) ? (parsed.kind as SuggestionKind) : "rule";
  const suggestionText = cleanSuggestionText(parsed.text);
  const rationale = sanitizeLessonText(parsed.rationale);
  if (!suggestionText || !rationale) return null;
  return { kind, text: suggestionText, rationale };
}

export interface GenerateSuggestionInput {
  config: UlaqConfig;
  botId: string;
  botName?: string;
  task: string;
  failureType: string;
  reason: string;
  existingAdditions?: string[];
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
}

function fallbackSuggestion(input: GenerateSuggestionInput): GeneratedSuggestion {
  const rationale = sanitizeLessonText(
    `Aynı tür hata (${input.failureType}) iki kez tekrarlandı: ${input.reason}`,
  );
  let text = "Kanıt olmadan işi tamamlandı sayma; önce istenen çıktıyı doğrula.";
  if (input.failureType === "dosya-kaniti-yok") {
    text = "Dosya oluşturduğunu bildirmeden önce dosyanın diskte var olduğunu okuyarak doğrula.";
  } else if (input.failureType === "test-kaniti-yok") {
    text = "Testleri çalıştırmadan tamamlandı deme; test komutunun çıktısını kontrol et.";
  } else if (input.failureType === "kaynak-kaniti-yok") {
    text = "Araştırma işlerinde somut kaynak bağlantısı olmadan sonuç verme.";
  } else if (input.failureType === "zaman-asimi") {
    text = "Uzun sürebilecek işlerde önce küçük adımlarla ilerle ve zaman aşımına karşı durumu kontrol et.";
  } else if (input.failureType === "disk-alani") {
    text = "Dosya yazmadan önce hedef diskte yeterli boş alan olup olmadığını kontrol et.";
  }
  return { kind: "rule", text, rationale };
}

/** Önerici için ayrı sistem/kullanıcı promptu üretir. */
export function buildProposerPrompt(input: GenerateSuggestionInput): {
  system: string;
  user: string;
} {
  const system = [
    "You are Ulaq's prompt improvement proposer.",
    "After the same bot repeats the same kind of failure twice, propose ONE small improvement to the bot's prompt/rules.",
    "Allowed kinds: system_prompt (extra system prompt instruction), rule (behavior rule), tool_description (clarification for using a tool).",
    "Do NOT propose code changes, file edits, or new tools. Only prompt/rule/tool-description text.",
    "Write in Turkish. Suggested text must be one sentence or a short paragraph, general and actionable.",
    "Return ONLY a JSON object with this shape:",
    '{"kind":"system_prompt|rule|tool_description","text":"...","rationale":"hangi başarısızlıktan çıktığını anlatan tek cümle"}',
  ].join("\n");
  const additions =
    input.existingAdditions && input.existingAdditions.length > 0
      ? input.existingAdditions.map((a) => `- ${a}`).join("\n")
      : "(henüz kalıcı ek yok)";
  const user = [
    `Bot: ${input.botName ?? input.botId} (${input.botId})`,
    `Başarısızlık türü: ${input.failureType}`,
    `Görev: ${input.task}`,
    `Hata / ret sebebi: ${input.reason}`,
    `Mevcut kabul edilmiş prompt ekleri:\n${additions}`,
  ].join("\n");
  return { system, user };
}

/** Ayrı bir model çağrısıyla tek bir prompt/kural önerisi üretir. */
export async function generateSuggestion(
  input: GenerateSuggestionInput,
): Promise<GeneratedSuggestion> {
  const provider = input.provider ?? streamCompletion;
  try {
    const chain = buildFallbackChain(input.config, input.model, input.fallback);
    const prompt = buildProposerPrompt(input);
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
    const parsed = parseSuggestionResponse(raw);
    if (parsed) return parsed;
  } catch (err) {
    logError(input.config.home, "proposer", `öneri üretilemedi: ${errorMessage(err)}`);
  }
  return fallbackSuggestion(input);
}

export interface MaybeProposeInput extends GenerateSuggestionInput {
  store: SuggestionStore;
  sourceJobId?: string | null;
}

/** Başarısızlığı kaydeder; aynı bot aynı tür hatayı 2 kez yaptıysa tek öneri üretir. */
export async function maybePropose(input: MaybeProposeInput): Promise<ProposalResult> {
  const failureType = input.failureType || classifyFailure(input.reason, input.task);
  const failureCount = input.store.recordFailure(input.botId, failureType, {
    reason: input.reason,
    sourceJobId: input.sourceJobId ?? null,
  });
  if (failureCount < 2) {
    return { suggestion: null, skipped: "first_failure", failureCount };
  }
  if (input.store.countAdditions(input.botId) >= MAX_BOT_ADDITIONS) {
    return { suggestion: null, skipped: "limit", failureCount };
  }
  if (input.store.hasPendingSuggestion(input.botId, failureType)) {
    return { suggestion: null, skipped: "pending_exists", failureCount };
  }
  if (input.store.hasRejectedSuggestion(input.botId, failureType)) {
    return { suggestion: null, skipped: "rejected_before", failureCount };
  }

  const generated = await generateSuggestion({
    ...input,
    failureType,
    existingAdditions:
      input.existingAdditions ??
      input.store.listAdditions(input.botId).map((a) => a.text),
  });
  const suggestion = input.store.createSuggestion({
    botId: input.botId,
    kind: generated.kind,
    text: generated.text,
    rationale: generated.rationale,
    failureType,
    sourceJobId: input.sourceJobId ?? null,
  });
  if (!suggestion) {
    return { suggestion: null, skipped: "generation_failed", failureCount };
  }
  return { suggestion, skipped: null, failureCount };
}

/** Kabul edilen ekleri sistem promptuna eklenecek tek bir bölüme çevirir. */
export function formatAdditionsPrompt(additions: BotAddition[]): string {
  if (additions.length === 0) return "";
  const lines = additions.map(
    (a) => `- [${suggestionKindLabel(a.kind)}] ${a.text}`,
  );
  return `## Kalıcı Prompt Ekleri\n${lines.join("\n")}`;
}

export { normalizeLessonText };
