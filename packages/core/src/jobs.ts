import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type JobStatus =
  | "calisiyor"
  | "onay_bekliyor"
  | "bitti"
  | "hata"
  | "yarim_kaldi";

export type BotStatus = JobStatus | "bosta";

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
  error TEXT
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

  createJob(input: CreateJobInput): JobRecord {
    const id = input.id?.trim() || `job_${randomUUID()}`;
    const startedAt = input.startedAt ?? this.nextTimestamp();
    const status = input.status ?? "calisiyor";
    this.db
      .query(
        `INSERT INTO jobs (id, bot, session_id, task, status, started_at, finished_at, output_summary, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    return this.getJob(id)!;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as any;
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
    return this.getJob(id);
  }

  /** Sunucu açılışında yarıda kalmış işleri işaretler; otomatik yeniden başlatmaz. */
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
    return res.changes;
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
    const row = this.db
      .query("SELECT * FROM job_outputs WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as any;
    return mapOutput(row);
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
