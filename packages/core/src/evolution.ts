import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { slugifySkillName } from "./learning";
import { isSimilarLesson, sanitizeLessonText } from "./lessons";
import { errorMessage, logError } from "./log";
import { streamCompletion, streamWithFallback, type ProviderFn } from "./provider";
import { scanSkills, type SkillEntry } from "./skills";

export type EvolutionProposalStatus = "pending" | "approved" | "rejected";

export type EvolutionProposalKind = "lesson" | "skill_file";

/** Self-evolution Faz 1: skill dosyasına eklenecek tek ders önerisi (onay kuyruğu). */
export interface LessonProposal {
  id: string;
  botId: string;
  skillPath: string;
  /** Skill dosyasının sonuna eklenecek ekleme satırları ("+ - YYYY-MM-DD: ders"). */
  diff: string;
  reason: string;
  status: EvolutionProposalStatus;
  createdAt: number;
  /** Öneriyi tetikleyen görev kimliği (act_...); aynı görev için tek proposal garantisi. */
  sourceJobId: string | null;
  /** "lesson": diff eklemesi; "skill_file": tam SKILL.md içeriği (learning skill action'ları). */
  kind: EvolutionProposalKind;
  /** skill_file önerisinin onayda yazılacak tam dosya içeriği. */
  content: string | null;
  /** skill_file için create/update. */
  op: "create" | "update" | null;
}

export interface CreateProposalInput {
  id?: string;
  botId: string;
  skillPath: string;
  diff?: string;
  reason?: string;
  sourceJobId?: string | null;
  kind?: EvolutionProposalKind;
  content?: string;
  op?: "create" | "update";
}

/** Görev bitince modele sorulan tek soru. */
export const EVOLUTION_QUESTION = "Bu görevden skill'e eklenecek tek ders var mı? Yoksa NONE de.";

const MAX_LESSON_CHARS = 280;
const MAX_REASON_CHARS = 200;
const MAX_SUMMARY_CHARS = 1500;

const TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS evolution_proposals (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  skill_path TEXT NOT NULL,
  diff TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  source_job_id TEXT,
  kind TEXT NOT NULL DEFAULT 'lesson',
  content TEXT,
  op TEXT
);
`;
const INDEX_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_evolution_proposals_status
  ON evolution_proposals(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_evolution_proposals_job
  ON evolution_proposals(source_job_id) WHERE source_job_id IS NOT NULL;
`;

/** evolution.enabled varsayılan true; yalnızca açıkça false ise kapalıdır. */
export function evolutionEnabled(config: Pick<UlaqConfig, "evolution">): boolean {
  return config.evolution?.enabled !== false;
}

function mapProposal(row: any): LessonProposal {
  const kind: EvolutionProposalKind = row.kind === "skill_file" ? "skill_file" : "lesson";
  const op = row.op === "create" || row.op === "update" ? row.op : null;
  return {
    id: row.id,
    botId: row.bot_id,
    skillPath: row.skill_path,
    diff: row.diff ?? "",
    reason: row.reason ?? "",
    status: row.status as EvolutionProposalStatus,
    createdAt: row.created_at,
    sourceJobId: row.source_job_id ?? null,
    kind,
    content: typeof row.content === "string" ? row.content : null,
    op,
  };
}

export function lessonDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Ders satırını onay kuyruğunda saklanan ekleme (diff) biçimine çevirir. */
export function formatLessonDiff(lesson: string, ts: number): string {
  const clean = String(lesson ?? "").replace(/\s+/g, " ").trim();
  return `+ - ${lessonDate(ts)}: ${clean}`;
}

/** Diff'teki "+" ekleme satırlarını döndürür. */
export function diffAdditions(diff: string): string[] {
  return String(diff ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1).trim())
    .filter(Boolean);
}

/** "- 2026-12-27: ders" satırından tarihi atıp ders metnini çıkarır. */
export function lessonTextOfBullet(bullet: string): string {
  return String(bullet ?? "")
    .replace(/^[-*]\s*/, "")
    .replace(/^\d{4}-\d{2}-\d{2}\s*[:\-–]\s*/, "")
    .trim();
}

/** Skill dosyasındaki mevcut ders satırları ("## Dersler" altı ya da tarihli maddeler). */
export function existingLessonBullets(content: string): string[] {
  const lines = String(content ?? "").split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => /^##\s+Dersler\s*$/i.test(l.trim()));
  const out: string[] = [];
  if (headingIdx >= 0) {
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (/^##\s+/.test(t)) break;
      const m = /^[-*]\s+(.+)$/.exec(t);
      if (m) out.push(lessonTextOfBullet(m[1]));
    }
    return out;
  }
  // Başlık yoksa yalnızca tarihli ders maddeleri dikkate alınır.
  for (const line of lines) {
    const t = line.trim();
    if (/^[-*]\s+\d{4}-\d{2}-\d{2}\s*[:\-–]/.test(t)) out.push(lessonTextOfBullet(t));
  }
  return out;
}

export function lessonExistsInSkill(content: string, lesson: string): boolean {
  const clean = String(lesson ?? "").trim();
  if (!clean) return false;
  return existingLessonBullets(content).some((b) => isSimilarLesson(b, clean));
}

/**
 * Diff eklemelerini skill içeriğine uygular: mevcut "## Dersler" başlığının sonuna,
 * yoksa dosyanın sonuna "## Dersler" başlığı açıp ekler. Aynı/benzer ders eklenmez.
 */
export function appendLessonsToContent(
  content: string,
  diff: string,
): { content: string; added: string[]; duplicates: string[] } {
  const additions = diffAdditions(diff);
  const added: string[] = [];
  const duplicates: string[] = [];
  for (const bullet of additions) {
    const text = lessonTextOfBullet(bullet);
    if (!text) continue;
    const dup =
      lessonExistsInSkill(content, text) ||
      added.some((b) => isSimilarLesson(lessonTextOfBullet(b), text));
    if (dup) {
      duplicates.push(bullet);
      continue;
    }
    added.push(bullet);
  }
  if (added.length === 0) return { content, added, duplicates };

  const block = added.join("\n");
  const heading = /^##\s+Dersler\s*$/m.exec(content);
  if (heading) {
    const sectionStart = heading.index + heading[0].length;
    const rest = content.slice(sectionStart);
    const nextHeading = /\n##\s+/.exec(rest);
    const bodyEnd = nextHeading ? nextHeading.index : rest.length;
    const body = rest.slice(0, bodyEnd);
    const tail = rest.slice(bodyEnd);
    const prefix = body.trimEnd();
    const nextBody = `${prefix}\n${block}${tail ? `\n${tail.replace(/^\n/, "")}` : "\n"}`;
    return { content: content.slice(0, sectionStart) + nextBody, added, duplicates };
  }

  const base = content.trimEnd();
  const sep = base ? "\n\n" : "";
  const nextContent = `${base}${sep}## Dersler\n\n${block}\n`;
  return { content: nextContent, added, duplicates };
}

/** Dosya yoksa skill taramasının tanıyacağı minimal frontmatter iskeleti. */
function skillSkeleton(path: string): string {
  const name = basename(path).replace(/\.md$/i, "") || "dersler";
  return `---\nname: ${name}\ndescription: Görevlerden çıkarılan dersler\n---\n`;
}

export interface ParsedEvolutionLesson {
  skillName: string;
  lesson: string;
  reason: string;
}

/** Model cevabını ayrıştırır: NONE → null; SKILL/DERS/NEDEN etiketleri ya da düz metin. */
export function parseEvolutionResponse(raw: string): ParsedEvolutionLesson | null {
  let text = String(raw ?? "").trim();
  if (!text) return null;
  const fence = /```(?:[a-z]+)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  if (/^none\b/i.test(text)) return null;

  const fields: Record<string, string> = {};
  const plain: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^none$/i.test(trimmed)) return null;
    const m = /^(skill|ders|neden|lesson|reason)\s*:\s*(.*)$/i.exec(trimmed);
    if (m) fields[m[1].toLowerCase()] = m[2].trim();
    else plain.push(trimmed);
  }
  const lessonRaw = (fields.ders ?? fields.lesson ?? plain.join(" ")).replace(/\s+/g, " ").trim();
  const lesson = sanitizeLessonText(lessonRaw.slice(0, MAX_LESSON_CHARS));
  if (!lesson) return null;
  const skillName = (fields.skill ?? "").replace(/^[`"']+|[`"']+$/g, "").trim();
  const reason = sanitizeLessonText((fields.neden ?? fields.reason ?? "").slice(0, MAX_REASON_CHARS));
  return { skillName, lesson, reason };
}

export interface EvolutionPromptInput {
  botId: string;
  botName?: string;
  task: string;
  summary: string;
  skills: Array<{ name: string; description: string; path?: string }>;
}

/** Görev sonrası tek çağrı için sistem + kullanıcı promptu. */
export function buildEvolutionPrompt(input: EvolutionPromptInput): { system: string; user: string } {
  const system = [
    "You review a finished bot task and decide whether it yields ONE durable lesson worth adding to a skill file.",
    EVOLUTION_QUESTION,
    "Answer in plain text, no markdown fences, exactly in this format:",
    "SKILL: <existing skill name from the list, or leave empty>",
    "DERS: <one short actionable lesson sentence in Turkish, max 200 chars>",
    "NEDEN: <one short reason in Turkish, max 200 chars>",
    "If there is nothing worth adding, answer ONLY: NONE",
    "Do not wrap the answer in quotes. Do not write multiple lessons.",
  ].join("\n");

  const skills =
    input.skills.length > 0
      ? input.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
      : "(henüz skill yok)";
  const user = [
    `Bot: ${input.botName ?? input.botId} (${input.botId})`,
    `Görev: ${input.task}`,
    `Görev özeti: ${String(input.summary ?? "").slice(0, MAX_SUMMARY_CHARS)}`,
    "Mevcut skill'ler:",
    skills,
  ].join("\n");
  return { system, user };
}

/** Ders için hedef skill dosyası: modelin seçtiği mevcut skill ya da bota özel dersler dosyası. */
export function resolveSkillPath(
  config: Pick<UlaqConfig, "home">,
  botId: string,
  skillName: string,
  skills: SkillEntry[],
): string {
  const wanted = String(skillName ?? "").trim();
  if (wanted) {
    const slug = slugifySkillName(wanted);
    const match = skills.find(
      (s) => s.name === wanted || s.name === slug || slugifySkillName(s.name) === slug,
    );
    if (match) return match.path;
  }
  const botSlug = slugifySkillName(botId) || "bot";
  return join(config.home, "skills", `${botSlug}-dersler.md`);
}

/** Onay kuyruğu deposu: ulaq.db içindeki evolution_proposals tablosu (migration güvenli). */
export class EvolutionStore {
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
    // Eski şemalı veritabanları için güvenli migration.
    this.ensureColumn("source_job_id", "source_job_id TEXT");
    this.ensureColumn("kind", "kind TEXT NOT NULL DEFAULT 'lesson'");
    this.ensureColumn("content", "content TEXT");
    this.ensureColumn("op", "op TEXT");
    this.db.exec(INDEX_SCHEMA);
  }

  private ensureColumn(column: string, ddl: string): void {
    const cols = this.db.query("PRAGMA table_info(evolution_proposals)").all() as any[];
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE evolution_proposals ADD COLUMN ${ddl}`);
    }
  }

  createProposal(input: CreateProposalInput, now?: number): LessonProposal {
    const botId = String(input.botId ?? "").trim() || "bot";
    const skillPath = String(input.skillPath ?? "").trim();
    const kind: EvolutionProposalKind = input.kind === "skill_file" ? "skill_file" : "lesson";
    const content =
      kind === "skill_file" ? String(input.content ?? "") : null;
    const op =
      kind === "skill_file" ? (input.op === "update" ? "update" : "create") : null;
    const diff = String(input.diff ?? "").trim();
    const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim();
    const sourceJobId = String(input.sourceJobId ?? "").trim() || null;
    if (!skillPath) throw new Error("skillPath gerekli");
    if (kind === "lesson" && !diff) throw new Error("diff gerekli");
    if (kind === "skill_file" && !content?.trim()) throw new Error("content gerekli");
    if (sourceJobId && this.getProposalByJob(sourceJobId)) {
      throw new Error(`Bu görev için zaten öneri var: ${sourceJobId}`);
    }
    let id = String(input.id ?? "").trim();
    if (!id) {
      do {
        id = `evo_${randomUUID().slice(0, 8)}`;
      } while (this.getProposal(id));
    } else if (this.getProposal(id)) {
      throw new Error(`Bu öneri id'si zaten var: ${id}`);
    }
    const ts = now ?? Date.now();
    this.db
      .query(
        `INSERT INTO evolution_proposals
           (id, bot_id, skill_path, diff, reason, status, created_at, source_job_id, kind, content, op)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(id, botId, skillPath, diff, reason, ts, sourceJobId, kind, content, op);
    return this.getProposal(id)!;
  }

  getProposal(id: string): LessonProposal | null {
    const clean = String(id ?? "").trim();
    if (!clean) return null;
    const row = this.db.query("SELECT * FROM evolution_proposals WHERE id = ?").get(clean) as any;
    return row ? mapProposal(row) : null;
  }

  /** Aynı görev için açılmış öneri (varsa) — görev kimliğiyle dedupe için. */
  getProposalByJob(jobId: string): LessonProposal | null {
    const clean = String(jobId ?? "").trim();
    if (!clean) return null;
    const row = this.db
      .query("SELECT * FROM evolution_proposals WHERE source_job_id = ?")
      .get(clean) as any;
    return row ? mapProposal(row) : null;
  }

  listProposals(status?: EvolutionProposalStatus): LessonProposal[] {
    const rows = status
      ? (this.db
          .query("SELECT * FROM evolution_proposals WHERE status = ? ORDER BY created_at DESC, rowid DESC")
          .all(status) as any[])
      : (this.db
          .query("SELECT * FROM evolution_proposals ORDER BY created_at DESC, rowid DESC")
          .all() as any[]);
    return rows.map(mapProposal);
  }

  setStatus(id: string, status: EvolutionProposalStatus): boolean {
    const clean = String(id ?? "").trim();
    if (!clean) return false;
    if (status !== "pending" && status !== "approved" && status !== "rejected") return false;
    const res = this.db
      .query("UPDATE evolution_proposals SET status = ? WHERE id = ?")
      .run(status, clean);
    return res.changes > 0;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

export interface ProposeLessonInput {
  config: UlaqConfig;
  store: EvolutionStore;
  botId: string;
  botName?: string;
  task: string;
  summary: string;
  /** Görev kimliği (act_...): aynı görev için tek proposal garantisi. */
  jobId?: string | null;
  skills?: SkillEntry[];
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
  now?: number;
}

/**
 * Görev bitince modele TEK çağrı yapar; ders varsa pending proposal oluşturur.
 * Skill dosyasına dokunmaz. Model hatası/boş cevap/NONE durumunda null döner, throw etmez.
 * Aynı görev kimliği için zaten öneri açıldıysa model çağrılmadan null döner.
 */
export async function proposeLessonFromTask(input: ProposeLessonInput): Promise<LessonProposal | null> {
  if (!evolutionEnabled(input.config)) return null;
  const jobId = String(input.jobId ?? "").trim() || null;
  if (jobId && input.store.getProposalByJob(jobId)) return null;
  const provider = input.provider ?? streamCompletion;
  try {
    const skills = input.skills ?? scanSkills(input.config.skillsDirs);
    const prompt = buildEvolutionPrompt({
      botId: input.botId,
      botName: input.botName,
      task: input.task,
      summary: input.summary,
      skills: skills.map((s) => ({ name: s.name, description: s.description, path: s.path })),
    });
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

    const parsed = parseEvolutionResponse(raw);
    if (!parsed) return null;

    const skillPath = resolveSkillPath(input.config, input.botId, parsed.skillName, skills);
    if (existsSync(skillPath)) {
      const content = readFileSync(skillPath, "utf8");
      if (lessonExistsInSkill(content, parsed.lesson)) return null;
    }
    const duplicatePending = input.store
      .listProposals("pending")
      .filter((p) => p.skillPath === skillPath)
      .some((p) =>
        diffAdditions(p.diff).some((b) => isSimilarLesson(lessonTextOfBullet(b), parsed.lesson)),
      );
    if (duplicatePending) return null;

    const ts = input.now ?? Date.now();
    return input.store.createProposal(
      {
        botId: input.botId,
        skillPath,
        diff: formatLessonDiff(parsed.lesson, ts),
        reason: parsed.reason,
        sourceJobId: jobId,
      },
      ts,
    );
  } catch (err) {
    logError(input.config.home, "evolution", `ders önerisi oluşturulamadı: ${errorMessage(err)}`);
    return null;
  }
}

export interface ProposalApplyResult {
  ok: boolean;
  status?: EvolutionProposalStatus;
  applied: boolean;
  skillPath?: string;
  message: string;
}

/**
 * Pending öneriyi onaylar: diff'teki ders satırları skill dosyasına "## Dersler" başlığı
 * altına tarihli madde olarak eklenir. Aynı/benzer ders zaten varsa eklenmez ve öneri reddedilir.
 */
export function approveProposal(
  store: EvolutionStore,
  id: string,
  opts: { now?: number } = {},
): ProposalApplyResult {
  const p = store.getProposal(id);
  if (!p) return { ok: false, applied: false, message: `Öneri bulunamadı: ${id}` };
  if (p.status !== "pending") {
    return { ok: false, status: p.status, applied: false, message: `Öneri zaten ${p.status}: ${id}` };
  }
  try {
    if (p.kind === "skill_file") {
      const content = p.content ?? "";
      if (!content.trim()) {
        return { ok: false, applied: false, skillPath: p.skillPath, message: "Skill içeriği boş." };
      }
      mkdirSync(dirname(p.skillPath), { recursive: true });
      writeFileSync(p.skillPath, content);
      store.setStatus(p.id, "approved");
      return {
        ok: true,
        status: "approved",
        applied: true,
        skillPath: p.skillPath,
        message: `Skill yazıldı: ${p.skillPath}`,
      };
    }
    const content = existsSync(p.skillPath) ? readFileSync(p.skillPath, "utf8") : skillSkeleton(p.skillPath);
    const res = appendLessonsToContent(content, p.diff);
    if (res.added.length === 0) {
      store.setStatus(p.id, "rejected");
      return {
        ok: true,
        status: "rejected",
        applied: false,
        skillPath: p.skillPath,
        message: "Aynı ders zaten var; eklenmedi.",
      };
    }
    mkdirSync(dirname(p.skillPath), { recursive: true });
    writeFileSync(p.skillPath, res.content);
    store.setStatus(p.id, "approved");
    return {
      ok: true,
      status: "approved",
      applied: true,
      skillPath: p.skillPath,
      message: `Ders eklendi: ${p.skillPath}`,
    };
  } catch (err) {
    return { ok: false, applied: false, message: `Ders eklenemedi: ${errorMessage(err)}` };
  }
}

/** Pending öneriyi reddeder; skill dosyasına dokunulmaz. */
export function rejectProposal(store: EvolutionStore, id: string): ProposalApplyResult {
  const p = store.getProposal(id);
  if (!p) return { ok: false, applied: false, message: `Öneri bulunamadı: ${id}` };
  if (p.status !== "pending") {
    return { ok: false, status: p.status, applied: false, message: `Öneri zaten ${p.status}: ${id}` };
  }
  store.setStatus(p.id, "rejected");
  return { ok: true, status: "rejected", applied: false, skillPath: p.skillPath, message: "Öneri reddedildi." };
}

/** CLI listeleme çıktısı. */
export function formatProposalList(proposals: LessonProposal[]): string {
  if (proposals.length === 0) return "Ders önerisi yok.";
  return proposals
    .map((p, i) => {
      const bullets = p.kind === "skill_file" ? [] : diffAdditions(p.diff);
      const lines = [
        `${i + 1}. ${p.id} · ${p.status} · ${p.botId} · ${lessonDate(p.createdAt)}${p.kind === "skill_file" ? ` · skill_${p.op ?? "create"}` : ""}`,
        `   skill: ${p.skillPath}`,
        ...bullets.map((b) => `   ders: ${lessonTextOfBullet(b)}`),
        p.kind === "skill_file" && p.reason ? `   işlem: ${p.reason}` : "",
        p.reason ? `   neden: ${p.reason}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    })
    .join("\n");
}
