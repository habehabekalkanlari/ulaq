import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { errorMessage, logError } from "./log";
import { streamCompletion, streamWithFallback, type ProviderFn } from "./provider";

export type MemoryFactStatus = "active" | "superseded";

/** Zamanlı hafıza kaydı: subject — predicate: object (geçerlilik aralığıyla). */
export interface MemoryFact {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  source: string;
  validFrom: number;
  validTo: number | null;
  status: MemoryFactStatus;
  createdAt: number;
}

export interface AddFactInput {
  subject: string;
  predicate: string;
  object: string;
  source?: string;
  now?: number;
}

export interface AddFactResult {
  fact: MemoryFact | null;
  action: "added" | "unchanged" | "superseded";
  superseded?: MemoryFact;
}

/** Prompta eklenecek en fazla ilgili bilgi sayısı. */
export const MAX_RECALL_FACTS = 10;
const MAX_FACTS_PER_EXTRACTION = 3;
const MAX_SUBJECT_CHARS = 80;
const MAX_PREDICATE_CHARS = 80;
const MAX_OBJECT_CHARS = 300;
const MAX_SUMMARY_CHARS = 1500;

const TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
`;
const INDEX_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_memory_facts_status
  ON memory_facts(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_facts_key
  ON memory_facts(subject, predicate, status);
`;

/** memory.enabled varsayılan true; yalnızca açıkça false ise kapalıdır. */
export function memoryEnabled(config: Pick<UlaqConfig, "memory">): boolean {
  return config.memory?.enabled !== false;
}

function mapFact(row: any): MemoryFact {
  return {
    id: row.id,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    source: row.source ?? "",
    validFrom: row.valid_from,
    validTo: row.valid_to ?? null,
    status: row.status as MemoryFactStatus,
    createdAt: row.created_at,
  };
}

const TR_LOWER: Record<string, string> = { İ: "i", I: "ı" };

/** Karşılaştırma/token için Türkçe-duyarlı normalize (küçük harf, noktalama → boşluk). */
export function normalizeFactText(value: string): string {
  return String(value ?? "")
    .replace(/[İI]/g, (ch) => TR_LOWER[ch] ?? ch)
    .toLocaleLowerCase("tr")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function factTokens(text: string): string[] {
  const norm = normalizeFactText(text);
  if (!norm) return [];
  return norm.split(" ").filter((t) => t.length >= 2);
}

const SUBJECT_SYNONYMS: Record<string, string> = {
  user: "kullanıcı",
  kullanici: "kullanıcı",
  kullanıcının: "kullanıcı",
  kişi: "kullanıcı",
  kisi: "kullanıcı",
};

/** Subject'i kanonik hale getirir (kullanıcı varyantları → "kullanıcı"). */
export function canonicalizeSubject(raw: string): string {
  const norm = normalizeFactText(raw);
  if (!norm) return "";
  return SUBJECT_SYNONYMS[norm] ?? norm;
}

/** Sondaki meta/gürültü kelimeleri (değişikliği, güncellemesi...) atılır. */
const PREDICATE_META_WORDS = new Set([
  "değişikliği",
  "değişiklik",
  "güncellemesi",
  "güncelleme",
  "notu",
  "kaydı",
]);

/** Kanonik predicate sözlüğü: normalize + ek kırpma sonrası eşanlamlılar. */
const PREDICATE_SYNONYMS: Record<string, string> = {
  "terminal tercih": "favori terminal",
  "favori terminal tercih": "favori terminal",
  "terminal seçimi": "favori terminal",
  "isim": "ad",
  "kullanıcının ad": "ad",
  "yaşadığı şehir": "şehir",
  "bulunduğu şehir": "şehir",
  "yaşadığı yer": "şehir",
};

// Uzun ekler önce denenir; yalın "e/a" yabancı kelimeleri bozmamak için yoktur.
const TR_SUFFIXES = [
  "lerinden",
  "larından",
  "lerinin",
  "larının",
  "leri",
  "ları",
  "nin",
  "nın",
  "nun",
  "nün",
  "den",
  "dan",
  "ten",
  "tan",
  "de",
  "da",
  "te",
  "ta",
  "si",
  "sı",
  "su",
  "sü",
  "in",
  "ın",
  "un",
  "ün",
  "ye",
  "ya",
  "i",
  "ı",
  "u",
  "ü",
  "ler",
  "lar",
];

function stripTurkishSuffix(word: string): string {
  if (word.length < 5) return word;
  for (const suffix of TR_SUFFIXES) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, -suffix.length);
      if (stem.length >= 3) return stem;
    }
  }
  return word;
}

/**
 * Predicate'i kanonik biçime getirir: Türkçe küçük harf, noktalama temizliği,
 * sondaki meta kelime (değişikliği vb.) atma, Türkçe iyelik/hâl eki kırpma
 * (terminali→terminal) ve bilinen eşanlamlıları kanonik forma çevirme
 * (terminal tercihi değişikliği → favori terminal).
 */
export function canonicalizePredicate(raw: string): string {
  const words = normalizeFactText(raw).split(" ").filter(Boolean);
  if (words.length === 0) return "";
  while (words.length > 1 && PREDICATE_META_WORDS.has(words[words.length - 1])) words.pop();
  const rawPhrase = words.join(" ");
  if (PREDICATE_SYNONYMS[rawPhrase]) return PREDICATE_SYNONYMS[rawPhrase];
  words[words.length - 1] = stripTurkishSuffix(words[words.length - 1]);
  const phrase = words.join(" ");
  return PREDICATE_SYNONYMS[phrase] ?? phrase;
}

/** Meta/araç çıktısı kayıtları ("USER.md — kaydedilen bilgi: ..." vb.) fact sayılmaz. */
export function isMetaFact(subject: string, predicate: string, object: string): boolean {
  const norm = normalizeFactText(`${subject} ${predicate} ${object}`);
  if (!norm) return true;
  if (/\b(user|memory)\s*md\b/.test(norm)) return true;
  if (/\bkaydedilen bilgi\b/.test(norm)) return true;
  if (/\b(tool|araç|arac)\s+(çıktısı|çıktı|ciktisi|cikti|sonucu|sonuç)\b/.test(norm)) return true;
  if (/\b(dosya|dosya içeriği|log|kayıt listesi)\b/.test(norm)) return true;
  return false;
}

/** memory_facts tablosu: aktif/superseded kayıtlar (silme yok, geçerlilik aralığı var). */
export class MemoryFactStore {
  readonly db: Database;
  private readonly ownsDb: boolean;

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
    this.db.exec(TABLE_SCHEMA);
    this.db.exec(INDEX_SCHEMA);
  }

  getFact(id: string): MemoryFact | null {
    const clean = String(id ?? "").trim();
    if (!clean) return null;
    const row = this.db.query("SELECT * FROM memory_facts WHERE id = ?").get(clean) as any;
    return row ? mapFact(row) : null;
  }

  listFacts(opts: { status?: MemoryFactStatus; limit?: number } = {}): MemoryFact[] {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 200) || 200));
    const rows = opts.status
      ? (this.db
          .query("SELECT * FROM memory_facts WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
          .all(opts.status, limit) as any[])
      : (this.db
          .query("SELECT * FROM memory_facts ORDER BY created_at DESC, rowid DESC LIMIT ?")
          .all(limit) as any[]);
    return rows.map(mapFact);
  }

  /**
   * Bilgi ekler. Aynı subject+predicate:
   * - aynı object tekrar gelirse yeni kayıt açılmaz ("unchanged"),
   * - farklı object gelirse eski aktif kayıt superseded olur (validTo=şimdi, silinmez),
   *   yeni kayıt active olarak açılır ("superseded").
   */
  addFact(input: AddFactInput, now?: number): AddFactResult {
    const rawSubject = clipField(input.subject, MAX_SUBJECT_CHARS);
    const rawPredicate = clipField(input.predicate, MAX_PREDICATE_CHARS);
    const object = clipField(input.object, MAX_OBJECT_CHARS);
    if (!rawSubject || !rawPredicate || !object) return { fact: null, action: "unchanged" };
    if (isMetaFact(rawSubject, rawPredicate, object)) return { fact: null, action: "unchanged" };
    // Kanonik anahtar: subject ve predicate ek/eşanlamlı farklarından arındırılır.
    const subject = canonicalizeSubject(rawSubject);
    const predicate = canonicalizePredicate(rawPredicate);
    if (!subject || !predicate) return { fact: null, action: "unchanged" };
    const source = String(input.source ?? "").replace(/\s+/g, " ").trim();
    const ts = now ?? input.now ?? Date.now();
    const activeAll = (this.db.query("SELECT * FROM memory_facts WHERE status = 'active'").all() as any[])
      .map(mapFact);
    const active = activeAll.filter(
      (f) =>
        canonicalizeSubject(f.subject) === subject &&
        canonicalizePredicate(f.predicate) === predicate,
    );

    const same = active.find((f) => normalizeFactText(f.object) === normalizeFactText(object));
    if (same) return { fact: same, action: "unchanged" };

    // Aynı subject+object farklı predicate ile gelirse yeni kayıt açılmaz.
    const sameObject = activeAll.find(
      (f) =>
        canonicalizeSubject(f.subject) === subject &&
        normalizeFactText(f.object) === normalizeFactText(object),
    );
    if (sameObject) return { fact: sameObject, action: "unchanged" };

    for (const old of active) {
      this.db
        .query("UPDATE memory_facts SET status = 'superseded', valid_to = ? WHERE id = ?")
        .run(ts, old.id);
    }
    const id = `fact_${randomUUID().slice(0, 8)}`;
    this.db
      .query(
        `INSERT INTO memory_facts
           (id, subject, predicate, object, source, valid_from, valid_to, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', ?)`,
      )
      .run(id, subject, predicate, object, source, ts, ts);
    const fact = this.getFact(id)!;
    const superseded = active[0] ? this.getFact(active[0].id) ?? undefined : undefined;
    return { fact, action: active.length > 0 ? "superseded" : "added", superseded };
  }

  /** Kaydı silmeden geçerliliğini kapatır (unut): status=superseded, validTo=şimdi. */
  supersedeFact(id: string, now?: number): MemoryFact | null {
    const fact = this.getFact(id);
    if (!fact) return null;
    if (fact.status === "superseded") return fact;
    const ts = now ?? Date.now();
    this.db
      .query("UPDATE memory_facts SET status = 'superseded', valid_to = ? WHERE id = ?")
      .run(ts, fact.id);
    return this.getFact(fact.id);
  }

  /** Kelime eşleşmesiyle sadece active kayıtları getirir (en fazla 10 varsayılan). */
  recall(query: string, limit = MAX_RECALL_FACTS): MemoryFact[] {
    return recallFacts(this, query, limit);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

function clipField(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max).trim() : text;
}

/** Kelime eşleşmesiyle ilgili aktif bilgileri puanlayıp döndürür (en fazla limit, varsayılan 10). */
export function recallFacts(
  store: MemoryFactStore,
  query: string,
  limit = MAX_RECALL_FACTS,
): MemoryFact[] {
  const qNorm = normalizeFactText(query);
  const qTokens = factTokens(query);
  if (!qNorm || qTokens.length === 0) return [];
  const safeLimit = Math.max(1, Math.min(MAX_RECALL_FACTS, Math.floor(limit) || MAX_RECALL_FACTS));
  const scored: Array<{ fact: MemoryFact; score: number }> = [];
  for (const fact of store.listFacts({ status: "active", limit: 1000 })) {
    const combined = `${fact.subject} ${fact.predicate} ${fact.object}`;
    const factText = normalizeFactText(combined);
    const tokens = new Set(factTokens(combined));
    let score = 0;
    for (const t of qTokens) {
      if (factText.includes(t)) score += 1;
    }
    for (const t of tokens) {
      if (t.length >= 3 && qNorm.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ fact, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.fact.createdAt - a.fact.createdAt ||
      (a.fact.id < b.fact.id ? -1 : a.fact.id > b.fact.id ? 1 : 0),
  );
  return scored.slice(0, safeLimit).map((s) => s.fact);
}

function factDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** CLI listeleme için tek satır biçimi. */
export function formatFactLine(fact: MemoryFact): string {
  const validity =
    fact.validTo === null
      ? `${factDate(fact.validFrom)} → …`
      : `${factDate(fact.validFrom)} → ${factDate(fact.validTo)}`;
  return `${fact.id} · ${fact.status} · ${fact.subject} — ${fact.predicate}: ${fact.object} · ${validity}`;
}

export function formatFactList(facts: MemoryFact[]): string {
  if (facts.length === 0) return "Kayıtlı bilgi yok.";
  return facts.map((f, i) => `${i + 1}. ${formatFactLine(f)}`).join("\n");
}

/** Prompta eklenecek "Bilinenler:" bloğu (boşsa ""). */
export function formatKnownFacts(facts: MemoryFact[]): string {
  if (facts.length === 0) return "";
  const lines = facts
    .slice(0, MAX_RECALL_FACTS)
    .map((f) => `- ${f.subject} — ${f.predicate}: ${f.object}`);
  return ["Bilinenler:", ...lines].join("\n");
}

export interface ExtractionPromptInput {
  task: string;
  summary: string;
}

/** Görev/sohbet sonrası tek çağrı için bilgi çıkarım promptu. */
export function buildFactExtractionPrompt(input: ExtractionPromptInput): {
  system: string;
  user: string;
} {
  const system = [
    "You extract durable facts from a finished agent task or chat turn into a temporal memory database.",
    "Return ONLY a JSON array (no prose, no markdown fences) of triples:",
    '[{"subject":"...","predicate":"...","object":"..."}]',
    "Rules:",
    '- subject: ALWAYS use the literal string "kullanıcı".',
    '- predicate: short, canonical, lowercase noun phrase; never inflect it. Example: use "favori terminal" — NOT "favori terminali", NOT "terminal tercihi", NOT "terminal tercihi değişikliği".',
    "- Only durable, reusable facts: user identity/preferences, project/environment facts, decisions.",
    "- Never store meta records or tool output (e.g. \"USER.md — kaydedilen bilgi: ...\", file contents, logs, progress notes).",
    "- Never store secrets, tokens, passwords, or one-off progress notes.",
    "- subject/predicate <= 80 chars, object <= 300 chars.",
    "- Return at most 3 facts per task.",
    "- If there is no durable fact, return exactly: []",
  ].join("\n");
  const user = [
    `Görev: ${String(input.task ?? "").slice(0, MAX_SUMMARY_CHARS)}`,
    `Özet: ${String(input.summary ?? "").slice(0, MAX_SUMMARY_CHARS)}`,
  ].join("\n");
  return { system, user };
}

export interface ExtractedFactTriple {
  subject: string;
  predicate: string;
  object: string;
}

/** Model cevabından JSON üçlü dizisini ayıklar; bozuk/boş cevapta [] döner. */
export function parseExtractedFacts(raw: string): ExtractedFactTriple[] {
  let text = String(raw ?? "").trim();
  if (!text) return [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out: ExtractedFactTriple[] = [];
  for (const item of parsed.slice(0, MAX_FACTS_PER_EXTRACTION)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const subject = clipField(rec.subject, MAX_SUBJECT_CHARS);
    const predicate = clipField(rec.predicate, MAX_PREDICATE_CHARS);
    const object = clipField(rec.object, MAX_OBJECT_CHARS);
    if (!subject || !predicate || !object) continue;
    out.push({ subject, predicate, object });
  }
  return out;
}

export interface ExtractFactsInput {
  config: UlaqConfig;
  store: MemoryFactStore;
  task: string;
  summary: string;
  /** Kaynak etiketi, ör. "job:act_123" ya da "chat:sessionId". */
  source?: string;
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
  now?: number;
}

/**
 * Görev/sohbet bitince TEK model çağrısıyla kalıcı bilgileri çıkarır ve memory_facts'e yazar.
 * Kalıcı bilgi yoksa/bozuk cevapta ya da model hatasında sessizce [] döner; throw etmez.
 */
export async function extractFactsFromTask(input: ExtractFactsInput): Promise<MemoryFact[]> {
  if (!memoryEnabled(input.config)) return [];
  const provider = input.provider ?? streamCompletion;
  try {
    const prompt = buildFactExtractionPrompt({ task: input.task, summary: input.summary });
    const chain = buildFallbackChain(input.config, input.model, input.fallback);
    const signal = AbortSignal.timeout(30_000);
    let raw = "";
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
    const triples = parseExtractedFacts(raw);
    const ts = input.now ?? Date.now();
    const stored: MemoryFact[] = [];
    for (const triple of triples) {
      const res = input.store.addFact(
        { ...triple, source: input.source ?? "", now: ts },
        ts,
      );
      if (res.fact && res.action !== "unchanged") stored.push(res.fact);
    }
    return stored;
  } catch (err) {
    logError(input.config.home, "memory-facts", `bilgi çıkarılamadı: ${errorMessage(err)}`);
    return [];
  }
}
