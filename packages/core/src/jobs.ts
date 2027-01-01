/*
 * Kaynak notu: deleteSessionJobs, deepseek-harness'in silinen oturuma bağlı görevleri
 * tek dayanıklı toplu işlemden çıkarmasından uyarlandı
 * (packages/schedule/schedule/src/index.ts → forgetDeletedSessions / removeDeletedTasks).
 * Uyarlama: görev yerine oturumun iş ve çıktı kayıtları; Cordis olayı yerine SessionCleanup çağrısı.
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
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { JudgeStatus } from "./judge";
import { makeSnippet } from "./sessions";

export type JobStatus =
  | "calisiyor"
  | "onay_bekliyor"
  | "bitti"
  | "hata"
  | "yarim_kaldi";

export type BotStatus = JobStatus | "bosta";

/** Arayüzde gösterilen sade ajan durumu. */
export type AgentState = "working" | "waiting" | "done" | "error" | "idle";

/** Eski Türkçe bot durumunu sade ajan durumuna eşler. */
export function agentStateFromBotStatus(status: BotStatus | string): AgentState {
  switch (status) {
    case "calisiyor":
      return "working";
    case "onay_bekliyor":
      return "waiting";
    case "bitti":
      return "done";
    case "hata":
    case "yarim_kaldi":
      return "error";
    default:
      return "idle";
  }
}

export interface JobRecord {
  id: string;
  bot: string;
  sessionId: string | null;
  task: string;
  status: JobStatus;
  startedAt: number;
  finishedAt: number | null;
  outputSummary: string | null;
  error: string | null;
  /** Yargıç kararı; yargıç koşmadıysa null. */
  judgeStatus: JudgeStatus | null;
  /** Yargıcın tek cümlelik gerekçesi. */
  judgeReason: string | null;
  /** Fallback uyarısı: hangi modelden hangi modele geçildi ve sebebi. */
  fallbackFrom: string | null;
  fallbackTo: string | null;
  fallbackReason: string | null;
  fallbackPaid: boolean;
}

export interface JobOutputRecord {
  id: number;
  jobId: string;
  bot: string;
  sessionId: string | null;
  tool: string;
  command: string | null;
  output: string;
  isError: boolean;
  createdAt: number;
}

export interface CreateJobInput {
  id?: string;
  bot: string;
  sessionId?: string | null;
  task: string;
  status?: JobStatus;
  startedAt?: number;
  outputSummary?: string | null;
  error?: string | null;
  judgeStatus?: JudgeStatus | null;
  judgeReason?: string | null;
}

export interface JobStatusPatch {
  outputSummary?: string | null;
  error?: string | null;
  finishedAt?: number | null;
}

export interface AddOutputInput {
  jobId: string;
  bot: string;
  sessionId?: string | null;
  tool: string;
  command?: string | null;
  output: string;
  isError?: boolean;
  createdAt?: number;
}

export interface JobSearchHit {
  job: JobRecord;
  snippet: string;
}

export interface OutputSearchHit {
  output: JobOutputRecord;
  snippet: string;
}

function escapeLikeToken(token: string): string {
  return token.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function firstMatchingSnippet(fields: Array<string | null | undefined>, query: string): string {
  const lowerQuery = query.toLocaleLowerCase("tr");
  const tokens = lowerQuery.match(/[\p{L}\p{N}_]+/gu) ?? [];
  for (const field of fields) {
    if (!field) continue;
    const lower = field.toLocaleLowerCase("tr");
    if (lower.includes(lowerQuery) || tokens.some((t) => lower.includes(t))) {
      return makeSnippet(field, query);
    }
  }
  for (const field of fields) {
    if (field && field.trim()) return makeSnippet(field, query);
  }
  return "";
}

/** İzin verilen iş durumu geçişleri. Biten işler tekrar açılmaz. */
export const JOB_STATUS_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  calisiyor: ["calisiyor", "onay_bekliyor", "bitti", "hata", "yarim_kaldi"],
  onay_bekliyor: ["onay_bekliyor", "calisiyor", "bitti", "hata", "yarim_kaldi"],
  yarim_kaldi: ["yarim_kaldi"],
  bitti: ["bitti"],
  hata: ["hata"],
};

export function isTerminalJobStatus(status: JobStatus): boolean {
  return status === "bitti" || status === "hata" || status === "yarim_kaldi";
}

export function canTransitionJobStatus(from: JobStatus, to: JobStatus): boolean {
  return JOB_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

/** İş listesinden botun canlı durumunu türetir (onay > çalışıyor > son iş). */
export function deriveBotStatus(
  jobs: Array<Pick<JobRecord, "status" | "startedAt">>,
): BotStatus {
  if (jobs.some((j) => j.status === "onay_bekliyor")) return "onay_bekliyor";
  if (jobs.some((j) => j.status === "calisiyor")) return "calisiyor";
  if (jobs.length === 0) return "bosta";
  let latest = jobs[0];
  for (const job of jobs) {
    if (job.startedAt > latest.startedAt) latest = job;
  }
  return latest.status;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  session_id TEXT,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  output_summary TEXT,
  error TEXT,
  judge_status TEXT,
  judge_reason TEXT,
  fallback_from TEXT,
  fallback_to TEXT,
  fallback_reason TEXT,
  fallback_paid INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_jobs_started ON jobs(started_at DESC);
CREATE TABLE IF NOT EXISTS job_outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  bot TEXT NOT NULL,
  session_id TEXT,
  tool TEXT NOT NULL,
  command TEXT,
  output TEXT NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_outputs_bot ON job_outputs(bot, created_at DESC);
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS jobs_fts USING fts5(
  task,
  output_summary,
  error,
  bot,
  job_id UNINDEXED
);
CREATE VIRTUAL TABLE IF NOT EXISTS job_outputs_fts USING fts5(
  command,
  output,
  tool,
  bot,
  output_id UNINDEXED,
  job_id UNINDEXED
);
`;

function mapJob(row: any): JobRecord {
  return {
    id: row.id,
    bot: row.bot,
    sessionId: row.session_id ?? null,
    task: row.task,
    status: row.status as JobStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
    outputSummary: row.output_summary ?? null,
    error: row.error ?? null,
    judgeStatus: (row.judge_status as JudgeStatus | null) ?? null,
    judgeReason: row.judge_reason ?? null,
    fallbackFrom: row.fallback_from ?? null,
    fallbackTo: row.fallback_to ?? null,
    fallbackReason: row.fallback_reason ?? null,
    fallbackPaid: Boolean(row.fallback_paid),
  };
}

function mapOutput(row: any): JobOutputRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    bot: row.bot,
    sessionId: row.session_id ?? null,
    tool: row.tool,
    command: row.command ?? null,
    output: row.output,
    isError: Boolean(row.is_error),
    createdAt: row.created_at,
  };
}

/**
 * Kalıcı iş ve komut çıktısı deposu. Mevcut ulaq.db (SQLite) ile aynı dosyayı
 * paylaşabilir; ek paket gerektirmez (bun:sqlite).
 */
export class JobStore {
  readonly db: Database;
  /** FTS5 sanal tabloları kullanılabilir mi (yoksa LIKE yedeği kullanılır). */
  ftsAvailable = false;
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
    // Eski iş veritabanlarına yargıç sütunlarını ekle.
    try {
      const cols = this.db.query("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "judge_status")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN judge_status TEXT");
      }
      if (!cols.some((c) => c.name === "judge_reason")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN judge_reason TEXT");
      }
      if (!cols.some((c) => c.name === "fallback_from")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN fallback_from TEXT");
      }
      if (!cols.some((c) => c.name === "fallback_to")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN fallback_to TEXT");
      }
      if (!cols.some((c) => c.name === "fallback_reason")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN fallback_reason TEXT");
      }
      if (!cols.some((c) => c.name === "fallback_paid")) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN fallback_paid INTEGER NOT NULL DEFAULT 0");
      }
    } catch {
      /* sütun eklenemediyse mevcut şema yeterli olabilir */
    }
    try {
      this.db.exec(FTS_SCHEMA);
      this.ftsAvailable = true;
      this.backfillFts();
    } catch {
      this.ftsAvailable = false;
    }
  }

  private backfillFts(): void {
    if (!this.ftsAvailable) return;
    try {
      const jobCount = (this.db.query("SELECT COUNT(*) AS c FROM jobs").get() as any).c as number;
      const jobFtsCount = (this.db.query("SELECT COUNT(*) AS c FROM jobs_fts").get() as any)
        .c as number;
      if (jobCount !== jobFtsCount) this.rebuildJobsFts();
      const outCount = (this.db.query("SELECT COUNT(*) AS c FROM job_outputs").get() as any)
        .c as number;
      const outFtsCount = (this.db.query("SELECT COUNT(*) AS c FROM job_outputs_fts").get() as any)
        .c as number;
      if (outCount !== outFtsCount) this.rebuildOutputsFts();
    } catch {
      /* indeks onarılamadı; LIKE yedeği kullanılır */
    }
  }

  private rebuildJobsFts(): void {
    if (!this.ftsAvailable) return;
    this.db.exec(`
      DELETE FROM jobs_fts;
      INSERT INTO jobs_fts (task, output_summary, error, bot, job_id)
      SELECT task, COALESCE(output_summary, ''), COALESCE(error, ''), bot, id FROM jobs
    `);
  }

  private rebuildOutputsFts(): void {
    if (!this.ftsAvailable) return;
    this.db.exec(`
      DELETE FROM job_outputs_fts;
      INSERT INTO job_outputs_fts (command, output, tool, bot, output_id, job_id)
      SELECT COALESCE(command, ''), output, tool, bot, id, job_id FROM job_outputs
    `);
  }

  private indexJob(id: string): void {
    if (!this.ftsAvailable) return;
    const job = this.getJob(id);
    if (!job) return;
    try {
      this.db.query("DELETE FROM jobs_fts WHERE job_id = ?").run(id);
      this.db
        .query("INSERT INTO jobs_fts (task, output_summary, error, bot, job_id) VALUES (?, ?, ?, ?, ?)")
        .run(job.task, job.outputSummary ?? "", job.error ?? "", job.bot, job.id);
    } catch {
      /* FTS güncellenemedi */
    }
  }

  private indexOutput(id: number): void {
    if (!this.ftsAvailable) return;
    const row = this.db.query("SELECT * FROM job_outputs WHERE id = ?").get(id) as any;
    if (!row) return;
    try {
      this.db.query("DELETE FROM job_outputs_fts WHERE output_id = ?").run(String(id));
      this.db
        .query(
          "INSERT INTO job_outputs_fts (command, output, tool, bot, output_id, job_id) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          row.command ?? "",
          row.output ?? "",
          row.tool ?? "",
          row.bot ?? "",
          String(row.id),
          row.job_id,
        );
    } catch {
      /* FTS güncellenemedi */
    }
  }

  private nextTimestamp(): number {
    const now = Math.max(Date.now(), this.lastTs + 1);
    this.lastTs = now;
    return now;
  }

  createJob(input: CreateJobInput): JobRecord {
    const id = input.id?.trim() || `job_${randomUUID()}`;
    const startedAt = input.startedAt ?? this.nextTimestamp();
    const status = input.status ?? "calisiyor";
    this.db
      .query(
        `INSERT INTO jobs (id, bot, session_id, task, status, started_at, finished_at, output_summary, error, judge_status, judge_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.bot,
        input.sessionId ?? null,
        input.task.trim() || "Görev",
        status,
        startedAt,
        isTerminalJobStatus(status) ? startedAt : null,
        input.outputSummary ?? null,
        input.error ?? null,
        input.judgeStatus ?? null,
        input.judgeReason ?? null,
      );
    this.indexJob(id);
    return this.getJob(id)!;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as any;
    return row ? mapJob(row) : null;
  }

  /** Bir botun belirli oturumdaki en son işi (düzeltme dersinin kaynağı için). */
  latestJobForSession(bot: string, sessionId: string): JobRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM jobs WHERE bot = ? AND session_id = ?
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(bot, sessionId) as any;
    return row ? mapJob(row) : null;
  }

  listJobs(limit = 200): JobRecord[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.db
      .query("SELECT * FROM jobs ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(safeLimit) as any[];
    return rows.map(mapJob);
  }

  setStatus(id: string, status: JobStatus, patch: JobStatusPatch = {}): JobRecord | null {
    const current = this.getJob(id);
    if (!current) return null;
    if (!canTransitionJobStatus(current.status, status)) return null;
    const terminal = isTerminalJobStatus(status);
    const finishedAt =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : terminal
          ? (current.finishedAt ?? Date.now())
          : null;
    const outputSummary =
      patch.outputSummary !== undefined ? patch.outputSummary : current.outputSummary;
    const error = patch.error !== undefined ? patch.error : current.error;
    this.db
      .query(
        `UPDATE jobs SET status = ?, finished_at = ?, output_summary = ?, error = ? WHERE id = ?`,
      )
      .run(status, finishedAt, outputSummary, error, id);
    this.indexJob(id);
    return this.getJob(id);
  }

  /** Fallback geçişini kalıcı iş kaydına yazar. */
  setFallback(
    id: string,
    input: { from: string; to: string; reason: string },
  ): JobRecord | null {
    const current = this.getJob(id);
    if (!current) return null;
    this.db
      .query(
        `UPDATE jobs
         SET fallback_from = ?, fallback_to = ?, fallback_reason = ?, fallback_paid = ?
         WHERE id = ?`,
      )
      .run(
        input.from,
        input.to,
        input.reason,
        /paid/i.test(input.to) ? 1 : 0,
        id,
      );
    this.indexJob(id);
    return this.getJob(id);
  }

  /** Yargıç kararını kalıcı işe yazar. */
  setJudgeDecision(id: string, status: JudgeStatus, reason: string): JobRecord | null {
    const current = this.getJob(id);
    if (!current) return null;
    this.db
      .query("UPDATE jobs SET judge_status = ?, judge_reason = ? WHERE id = ?")
      .run(status, reason, id);
    this.indexJob(id);
    return this.getJob(id);
  }

  /** Sunucu açılışında yarım kalmış işleri işaretler; otomatik yeniden başlatmaz. */
  recoverInterrupted(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE jobs
         SET status = 'yarim_kaldi',
             finished_at = COALESCE(finished_at, ?),
             error = COALESCE(error, 'Sunucu yeniden başlatıldığı için iş yarım kaldı'),
             output_summary = CASE
               WHEN output_summary IS NULL OR output_summary = ''
                 THEN 'Sunucu yeniden başlatıldı; iş yarım kaldı.'
               ELSE output_summary
             END
         WHERE status IN ('calisiyor', 'onay_bekliyor')`,
      )
      .run(now);
    if (res.changes > 0) this.rebuildJobsFts();
    return res.changes;
  }

  /**
   * Oturuma bağlı iş kayıtlarını siler: oturumun işleri, bu işlere ait komut çıktıları
   * ve arama indeksleri. Çağıranın SQLite işlemi içinde de çalışır; silinen sayıları döner.
   */
  deleteSessionJobs(sessionId: string): { jobs: number; outputs: number } {
    const outputFilter = "session_id = ? OR job_id IN (SELECT id FROM jobs WHERE session_id = ?)";
    const jobIds = (
      this.db.query("SELECT id FROM jobs WHERE session_id = ?").all(sessionId) as Array<{ id: string }>
    ).map((r) => r.id);
    const outputIds = (
      this.db.query(`SELECT id FROM job_outputs WHERE ${outputFilter}`).all(sessionId, sessionId) as Array<{
        id: number;
      }>
    ).map((r) => r.id);
    if (this.ftsAvailable) {
      try {
        for (const id of outputIds) {
          this.db.query("DELETE FROM job_outputs_fts WHERE output_id = ?").run(String(id));
        }
        for (const id of jobIds) this.db.query("DELETE FROM jobs_fts WHERE job_id = ?").run(id);
      } catch {
        /* FTS temizliği başarısız olsa da satırlar silinir */
      }
    }
    // Çıktılar önce silinir: filtre iş tablosuna bakıyor.
    const outputs = this.db.query(`DELETE FROM job_outputs WHERE ${outputFilter}`).run(sessionId, sessionId)
      .changes;
    const jobs = this.db.query("DELETE FROM jobs WHERE session_id = ?").run(sessionId).changes;
    return { jobs, outputs };
  }

  /** İş ve çıktı kayıtlarında geçen oturum id'leri (sarkan referans taraması için). */
  listSessionIds(): string[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT session_id FROM jobs WHERE session_id IS NOT NULL
         UNION
         SELECT DISTINCT session_id FROM job_outputs WHERE session_id IS NOT NULL`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  addOutput(input: AddOutputInput): JobOutputRecord {
    const createdAt = input.createdAt ?? this.nextTimestamp();
    const res = this.db
      .query(
        `INSERT INTO job_outputs (job_id, bot, session_id, tool, command, output, is_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobId,
        input.bot,
        input.sessionId ?? null,
        input.tool,
        input.command ?? null,
        input.output,
        input.isError ? 1 : 0,
        createdAt,
      );
    const insertedId = Number(res.lastInsertRowid);
    this.indexOutput(insertedId);
    const row = this.db.query("SELECT * FROM job_outputs WHERE id = ?").get(insertedId) as any;
    return mapOutput(row);
  }

  /** İşlerde (görev, çıktı özeti, hata, bot) arar: FTS5 varsa FTS5, yoksa LIKE. */
  searchJobs(query: string, limit = 20): JobSearchHit[] {
    const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (tokens.length === 0) return [];
    if (this.ftsAvailable) {
      const ftsQuery = tokens
        .map((t) => {
          const quoted = t.replace(/"/g, '""');
          return `(${["task", "output_summary", "error", "bot"]
            .map((col) => `${col}:"${quoted}"*`)
            .join(" OR ")})`;
        })
        .join(" AND ");
      try {
        const rows = this.db
          .query(
            `SELECT j.*, snippet(jobs_fts, -1, '<mark>', '</mark>', '…', 12) AS snip
             FROM jobs_fts f
             JOIN jobs j ON j.id = f.job_id
             WHERE jobs_fts MATCH ?
             ORDER BY j.started_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, limit) as any[];
        if (rows.length > 0) {
          return rows.map((r) => ({
            job: mapJob(r),
            snippet: r.snip?.trim()
              ? r.snip
              : firstMatchingSnippet([r.task, r.output_summary, r.error], query),
          }));
        }
      } catch {
        /* LIKE yedeğine düş */
      }
    }
    return this.searchJobsLike(query, limit);
  }

  searchJobsLike(query: string, limit = 20): JobSearchHit[] {
    const tokens = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLocaleLowerCase("tr"));
    if (tokens.length === 0) return [];
    const clause =
      "(LOWER(task) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(output_summary,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(error,'')) LIKE ? ESCAPE '\\' OR LOWER(bot) LIKE ? ESCAPE '\\')";
    const where = tokens.map(() => clause).join(" AND ");
    const params = tokens.flatMap((t) => {
      const p = `%${escapeLikeToken(t)}%`;
      return [p, p, p, p];
    });
    try {
      const rows = this.db
        .query(`SELECT * FROM jobs WHERE ${where} ORDER BY started_at DESC LIMIT ?`)
        .all(...params, limit) as any[];
      return rows.map((r) => {
        const job = mapJob(r);
        return {
          job,
          snippet: firstMatchingSnippet([job.task, job.outputSummary, job.error], query),
        };
      });
    } catch {
      return [];
    }
  }

  /** Komut çıktılarında (komut + çıktı + araç + bot) arar: FTS5 veya LIKE. */
  searchOutputs(query: string, limit = 20): OutputSearchHit[] {
    const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (tokens.length === 0) return [];
    if (this.ftsAvailable) {
      const ftsQuery = tokens
        .map((t) => {
          const quoted = t.replace(/"/g, '""');
          return `(${["command", "output", "tool", "bot"]
            .map((col) => `${col}:"${quoted}"*`)
            .join(" OR ")})`;
        })
        .join(" AND ");
      try {
        const rows = this.db
          .query(
            `SELECT o.*, snippet(job_outputs_fts, -1, '<mark>', '</mark>', '…', 12) AS snip
             FROM job_outputs_fts f
             JOIN job_outputs o ON o.id = CAST(f.output_id AS INTEGER)
             WHERE job_outputs_fts MATCH ?
             ORDER BY o.created_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, limit) as any[];
        if (rows.length > 0) {
          return rows.map((r) => ({
            output: mapOutput(r),
            snippet: r.snip?.trim()
              ? r.snip
              : firstMatchingSnippet([r.command, r.output], query),
          }));
        }
      } catch {
        /* LIKE yedeğine düş */
      }
    }
    return this.searchOutputsLike(query, limit);
  }

  searchOutputsLike(query: string, limit = 20): OutputSearchHit[] {
    const tokens = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLocaleLowerCase("tr"));
    if (tokens.length === 0) return [];
    const clause =
      "(LOWER(COALESCE(command,'')) LIKE ? ESCAPE '\\' OR LOWER(output) LIKE ? ESCAPE '\\' OR LOWER(tool) LIKE ? ESCAPE '\\' OR LOWER(bot) LIKE ? ESCAPE '\\')";
    const where = tokens.map(() => clause).join(" AND ");
    const params = tokens.flatMap((t) => {
      const p = `%${escapeLikeToken(t)}%`;
      return [p, p, p, p];
    });
    try {
      const rows = this.db
        .query(`SELECT * FROM job_outputs WHERE ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params, limit) as any[];
      return rows.map((r) => {
        const output = mapOutput(r);
        return {
          output,
          snippet: firstMatchingSnippet([output.command, output.output], query),
        };
      });
    } catch {
      return [];
    }
  }

  listOutputs(
    filter: { bot?: string; botId?: string; sessionId?: string; limit?: number } = {},
  ): JobOutputRecord[] {
    const bot = filter.bot ?? filter.botId;
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const clauses: string[] = [];
    const params: any[] = [];
    if (bot) {
      clauses.push("bot = ?");
      params.push(bot);
    }
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT *, rowid AS rid FROM job_outputs ${where} ORDER BY created_at DESC, id DESC LIMIT ?
         ) ORDER BY created_at ASC, id ASC`,
      )
      .all(...params, limit) as any[];
    return rows.map(mapOutput);
  }

  botStatus(bot: string): BotStatus {
    const rows = this.db
      .query("SELECT status, started_at FROM jobs WHERE bot = ? ORDER BY started_at DESC, rowid DESC")
      .all(bot) as Array<{ status: JobStatus; started_at: number }>;
    return deriveBotStatus(rows.map((r) => ({ status: r.status, startedAt: r.started_at })));
  }

  botStatuses(extraBots: string[] = []): Record<string, BotStatus> {
    const bots = new Set<string>(extraBots);
    const rows = this.db
      .query("SELECT DISTINCT bot FROM jobs")
      .all() as Array<{ bot: string }>;
    for (const row of rows) bots.add(row.bot);
    const out: Record<string, BotStatus> = {};
    for (const bot of bots) out[bot] = this.botStatus(bot);
    return out;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
