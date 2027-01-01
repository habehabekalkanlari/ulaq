/*
 * Kaynak notu: forgetSession/referencedSessionIds, deepseek-harness'in silinen oturuma
 * bağlı zamanlanmış görevleri unutmasından uyarlandı
 * (packages/schedule/schedule/src/index.ts → 'workspace/session-deleted' / forgetDeletedSessions).
 * Uyarlama: harness görevi oturuma hedefler ve siler; Ulaq'ta session_id yalnızca son
 * çalıştırmanın sonuç oturumudur, bu yüzden görev korunur, referanslar temizlenir.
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
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UlaqConfig } from "./config";
import type { ProviderFn } from "./provider";
import type { SessionStore } from "./sessions";
import type { ToolDef, ToolResult } from "./types";

export type CronLastStatus = "ok" | "error";

export interface CronHistoryEntry {
  /** Çalışma zamanı (ms). */
  at: number;
  status: CronLastStatus;
  /** Çıktı/hatanın ilk satırından kısa özet. */
  summary: string;
  error?: string;
  sessionId?: string;
}

/** Görev başına saklanan en fazla çalıştırma geçmişi sayısı. */
export const CRON_HISTORY_LIMIT = 20;

export interface CronJob {
  id: string;
  name?: string;
  /** "30dk", "2s", "1sa", "1g", "her gun 09:00" veya 5 alanlı cron ifadesi. */
  schedule: string;
  /** LLM görevi: aynı agent döngüsünden geçer. */
  prompt?: string;
  /** Script modu: tokensız, yalnızca komut çalıştırılır ve sonucu kaydedilir. */
  script?: string;
  cwd?: string;
  model?: string;
  enabled: boolean;
  created_at: number;
  last_run?: number;
  last_status?: CronLastStatus;
  last_error?: string;
  session_id?: string;
  next_run?: number;
  /** En yeni kayıt başta olacak şekilde kalıcı çalıştırma geçmişi. */
  history?: CronHistoryEntry[];
}

export interface CronRunResult {
  jobId: string;
  ok: boolean;
  sessionId?: string;
  output?: string;
  error?: string;
}

export interface ParsedCronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

export type ParsedSchedule =
  | { kind: "interval"; raw: string; intervalMs: number }
  | { kind: "daily"; raw: string; hour: number; minute: number }
  | { kind: "cron"; raw: string; fields: ParsedCronFields };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const CRON_SCRIPT_TIMEOUT_MS = 60_000;

function parseCronField(
  field: string,
  min: number,
  max: number,
  opts: { allowSevenAsZero?: boolean } = {},
): Set<number> {
  const values = new Set<number>();
  const normalize = (n: number) => (opts.allowSevenAsZero && n === 7 ? 0 : n);
  const add = (n: number) => {
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(`Cron alanı aralık dışı: ${n} (${min}-${max})`);
    }
    values.add(normalize(n));
  };
  const pieces = field.split(",");
  if (pieces.some((p) => p === "")) throw new Error(`Geçersiz cron alanı: "${field}"`);
  for (const piece of pieces) {
    const [rangePart, stepPart, ...extra] = piece.split("/");
    if (extra.length > 0) throw new Error(`Geçersiz cron adımı: "${piece}"`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) <= 0) {
        throw new Error(`Geçersiz cron adımı: "${piece}"`);
      }
      step = Number(stepPart);
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [a, b, ...rest] = rangePart.split("-");
      if (rest.length > 0 || !/^\d+$/.test(a) || !/^\d+$/.test(b)) {
        throw new Error(`Geçersiz cron aralığı: "${rangePart}"`);
      }
      start = Number(a);
      end = Number(b);
      if (start > end) throw new Error(`Geçersiz cron aralığı: "${rangePart}"`);
      // aralık uçlarını da doğrula
      if (start < min || end > max) {
        throw new Error(`Cron alanı aralık dışı: ${rangePart}`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) throw new Error(`Geçersiz cron alanı: "${field}"`);
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    }
    for (let v = start; v <= end; v += step) add(v);
  }
  return values;
}

/** "30dk", "her gun 09:00" veya 5 alanlı cron ifadelerini ayrıştırır; geçersizse hata fırlatır. */
export function parseSchedule(expr: string): ParsedSchedule {
  const raw = String(expr ?? "").trim();
  if (!raw) throw new Error("Zamanlama ifadesi boş olamaz.");
  const lower = raw.toLowerCase();

  const interval = /^(\d+)\s*(sn|s|dk|dakika|min|m|saat|sa|h|gün|gun|g|d)$/.exec(lower);
  if (interval) {
    const value = Number(interval[1]);
    if (value <= 0) throw new Error(`Geçersiz zamanlama aralığı: "${raw}"`);
    const unit = interval[2];
    let unitMs: number;
    if (["sn", "s"].includes(unit)) unitMs = 1000;
    else if (["dk", "dakika", "min", "m"].includes(unit)) unitMs = MINUTE_MS;
    else if (["saat", "sa", "h"].includes(unit)) unitMs = 60 * MINUTE_MS;
    else unitMs = DAY_MS;
    return { kind: "interval", raw, intervalMs: value * unitMs };
  }

  const daily =
    /^(?:her\s*gün|her\s*gun|hergün|hergun|günlük|gunluk)(?:\s+saat)?\s+(\d{1,2})[:.](\d{2})$/.exec(
      lower,
    );
  if (daily) {
    const hour = Number(daily[1]);
    const minute = Number(daily[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error(`Geçersiz saat: "${raw}" (SS:DD, 00:00-23:59)`);
    }
    return { kind: "daily", raw, hour, minute };
  }

  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Geçersiz zamanlama ifadesi: "${raw}". Örnekler: "30dk", "her gun 09:00", "*/15 * * * *"`,
    );
  }
  const [minF, hourF, domF, monthF, dowF] = fields;
  const parsed: ParsedCronFields = {
    minute: parseCronField(minF, 0, 59),
    hour: parseCronField(hourF, 0, 23),
    dom: parseCronField(domF, 1, 31),
    month: parseCronField(monthF, 1, 12),
    dow: parseCronField(dowF, 0, 7, { allowSevenAsZero: true }),
    domAny: domF === "*",
    dowAny: dowF === "*",
  };
  return { kind: "cron", raw, fields: parsed };
}

function cronFieldsMatch(f: ParsedCronFields, d: Date): boolean {
  if (!f.month.has(d.getMonth() + 1)) return false;
  if (!f.hour.has(d.getHours())) return false;
  if (!f.minute.has(d.getMinutes())) return false;
  if (f.domAny && f.dowAny) return true;
  const domMatch = f.dom.has(d.getDate());
  const dowMatch = f.dow.has(d.getDay());
  if (!f.domAny && !f.dowAny) return domMatch || dowMatch;
  return f.domAny ? dowMatch : domMatch;
}

/** Verilen andan kesinlikle sonraki ilk çalışma zamanını döndürür. */
export function nextRunAt(expr: string, from: number): number {
  const parsed = parseSchedule(expr);
  if (parsed.kind === "interval") return from + parsed.intervalMs;
  if (parsed.kind === "daily") {
    const base = new Date(from);
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate(),
      parsed.hour,
      parsed.minute,
      0,
      0,
    );
    if (candidate.getTime() <= from) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
  }
  // cron: sonraki dakika sınırından başlayarak en fazla ~400 gün tara
  let t = Math.floor(from / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = from + 400 * DAY_MS;
  while (t <= limit) {
    if (cronFieldsMatch(parsed.fields, new Date(t))) return t;
    t += MINUTE_MS;
  }
  throw new Error(`Zamanlama ifadesi 400 gün içinde tetiklenmiyor: "${expr}"`);
}

export function nextRunForJob(
  job: Pick<CronJob, "schedule" | "last_run" | "created_at">,
): number {
  const parsed = parseSchedule(job.schedule);
  const base = job.last_run ?? job.created_at;
  if (parsed.kind === "interval") return base + parsed.intervalMs;
  return nextRunAt(job.schedule, base);
}

export function isJobDue(job: CronJob, now: number): boolean {
  if (!job.enabled) return false;
  try {
    return nextRunForJob(job) <= now;
  } catch {
    return false;
  }
}

function jobLabel(job: Pick<CronJob, "name" | "prompt" | "script" | "id">): string {
  if (job.name) return job.name;
  const source = job.prompt ?? job.script ?? job.id;
  const clean = source.replace(/\s+/g, " ").trim();
  return clean.length > 48 ? clean.slice(0, 47) + "…" : clean;
}

function formatLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatCronList(jobs: CronJob[], now = Date.now()): string {
  if (jobs.length === 0) return "Zamanlanmış görev yok.";
  const lines = ["ID         ZAMANLAMA            SONRAKİ              SON DURUM  AD/GÖREV"];
  for (const job of jobs) {
    let next = "—";
    try {
      next = formatLocal(nextRunForJob(job));
    } catch {
      /* bozuk zamanlama */
    }
    const status = job.last_status ?? "—";
    const prefix = job.enabled ? "" : "[kapalı] ";
    lines.push(
      `${job.id.padEnd(10)} ${job.schedule.padEnd(19)} ${next.padEnd(20)} ${status.padEnd(10)} ${prefix}${jobLabel(job)}`,
    );
  }
  return lines.join("\n");
}

/** ~/.ulaq/cron.json deposu. Her çağrıda dosyadan okur; yazmada atomik rename kullanır. */
export class CronStore {
  constructor(public readonly file: string) {}

  load(): CronJob[] {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      return list.filter((j: any) => j && typeof j.id === "string" && typeof j.schedule === "string");
    } catch {
      return [];
    }
  }

  save(jobs: CronJob[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, JSON.stringify(jobs, null, 2) + "\n");
    renameSync(tmp, this.file);
  }

  list(): CronJob[] {
    return this.load();
  }

  find(idOrPrefix: string): CronJob | undefined {
    const jobs = this.load();
    const exact = jobs.find((j) => j.id === idOrPrefix);
    if (exact) return exact;
    const matches = jobs.filter((j) => j.id.startsWith(idOrPrefix));
    return matches.length === 1 ? matches[0] : undefined;
  }

  add(
    input: {
      schedule: string;
      prompt?: string;
      script?: string;
      name?: string;
      cwd?: string;
      model?: string;
      enabled?: boolean;
      id?: string;
    },
    now = Date.now(),
  ): CronJob {
    const schedule = String(input.schedule ?? "").trim();
    parseSchedule(schedule);
    const prompt = input.prompt !== undefined ? String(input.prompt).trim() : undefined;
    const script = input.script !== undefined ? String(input.script).trim() : undefined;
    if (prompt && script) {
      throw new Error("Bir görev ya prompt (LLM) ya da script (komut) olmalı; ikisi birden olamaz.");
    }
    if (!prompt && !script) {
      throw new Error("Görev için prompt veya script gerekli.");
    }
    const job: CronJob = {
      id: input.id ?? `cron_${randomUUID().slice(0, 8)}`,
      name: input.name?.trim() || undefined,
      schedule,
      prompt: prompt || undefined,
      script: script || undefined,
      cwd: input.cwd || undefined,
      model: input.model || undefined,
      enabled: input.enabled !== false,
      created_at: now,
    };
    job.next_run = nextRunForJob(job);
    const jobs = this.load();
    jobs.push(job);
    this.save(jobs);
    return job;
  }

  remove(idOrPrefix: string): CronJob | null {
    const jobs = this.load();
    const exactIdx = jobs.findIndex((j) => j.id === idOrPrefix);
    let idx = exactIdx;
    if (idx < 0) {
      const matches = jobs.map((j, i) => ({ j, i })).filter(({ j }) => j.id.startsWith(idOrPrefix));
      if (matches.length === 1) idx = matches[0].i;
    }
    if (idx < 0) return null;
    const [removed] = jobs.splice(idx, 1);
    this.save(jobs);
    return removed;
  }

  update(id: string, patch: Partial<CronJob>): CronJob | null {
    const jobs = this.load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx < 0) return null;
    jobs[idx] = { ...jobs[idx], ...patch, id: jobs[idx].id };
    this.save(jobs);
    return jobs[idx];
  }

  /**
   * Oturuma işaret eden referansları temizler: görevin session_id'si ve geçmiş
   * kayıtlarındaki sessionId. Görevin kendisi (zamanlama/prompt) korunur; Ulaq'ta
   * session_id yalnızca son çalıştırmanın sonuç oturumudur, görev oturuma bağlı değildir.
   * Temizlenen referans sayısını döner; değişiklik yoksa yazmaz, yazım hatası fırlar.
   */
  forgetSession(sessionId: string): number {
    let refs = 0;
    const next = this.load().map((job) => {
      let out = job;
      if (out.session_id === sessionId) {
        refs += 1;
        out = { ...out, session_id: undefined };
      }
      if (out.history?.some((h) => h.sessionId === sessionId)) {
        refs += out.history.filter((h) => h.sessionId === sessionId).length;
        out = {
          ...out,
          history: out.history.map((h) => (h.sessionId === sessionId ? { ...h, sessionId: undefined } : h)),
        };
      }
      return out;
    });
    if (refs > 0) this.save(next);
    return refs;
  }

  /** Görevlerde geçen oturum id'leri (session_id ve geçmiş kayıtları; sarkan referans taraması için). */
  referencedSessionIds(): string[] {
    const ids = new Set<string>();
    for (const job of this.load()) {
      if (job.session_id) ids.add(job.session_id);
      for (const h of job.history ?? []) if (h.sessionId) ids.add(h.sessionId);
    }
    return [...ids];
  }
}

export function cronFilePath(config: Pick<UlaqConfig, "home">): string {
  return join(config.home, "cron.json");
}

function firstLine(s: string, max = 160): string {
  const line = (s.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

function summarizeRun(output: string, error: string | undefined, ok: boolean): string {
  const skip = /^(exit_code:|stdout:|stderr:|\(zaman aşımı:)/i;
  const line = output
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !skip.test(l));
  const chosen = (line ?? firstLine(error ?? "", 200)).trim();
  if (!chosen) return ok ? "tamamlandı" : "hata";
  return chosen.length > 200 ? chosen.slice(0, 199) + "…" : chosen;
}

/** cron tool: agent'ın zamanlanmış prompt/script görevlerini yönetmesini sağlar. */
export function createCronTool(): ToolDef {
  return {
    name: "cron",
    // listeleme hariç her işlem zamanlanmış işleri değiştirir.
    consequential: (args) => {
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      return action !== "" && action !== "list";
    },
    description:
      "Manage scheduled tasks stored in ~/.ulaq/cron.json. Schedules: interval like \"30dk\", \"2sa\", \"1g\"; daily like \"her gun 09:00\"; or a 5-field cron expression like \"*/15 * * * *\". " +
      "A job either has a prompt (runs through the normal agent loop, results saved as a session) or a script (token-free: runs the shell command and saves its output as a session).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"] },
        schedule: { type: "string", description: 'Örn. "her gun 09:00", "30dk", "0 9 * * 1-5"' },
        prompt: { type: "string", description: "LLM görevi (prompt modu)" },
        script: { type: "string", description: "Çalıştırılacak komut (script modu, tokensız)" },
        name: { type: "string", description: "İsteğe bağlı kısa ad" },
        id: { type: "string", description: "Kaldırılacak görev id'si (remove)" },
        cwd: { type: "string", description: "Çalışma klasörü" },
        model: { type: "string", description: "Prompt görevleri için model id" },
      },
      required: ["action"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      const store = new CronStore(cronFilePath(ctx.config));
      const action = String(args.action ?? "");
      if (action === "list") {
        const jobs = store.list();
        if (jobs.length === 0) return { output: "Zamanlanmış görev yok.", summary: "0 görev" };
        const text = formatCronList(jobs);
        return { output: text, summary: `${jobs.length} zamanlanmış görev` };
      }
      if (action === "add") {
        try {
          const job = store.add({
            schedule: String(args.schedule ?? ""),
            prompt: args.prompt !== undefined ? String(args.prompt) : undefined,
            script: args.script !== undefined ? String(args.script) : undefined,
            name: args.name !== undefined ? String(args.name) : undefined,
            cwd: args.cwd !== undefined ? String(args.cwd) : undefined,
            model: args.model !== undefined ? String(args.model) : undefined,
          });
          return {
            output: `Zamanlanmış görev eklendi: ${job.id} · ${job.schedule} · sonraki: ${formatLocal(
              job.next_run ?? nextRunForJob(job),
            )} · ${job.prompt ? "prompt" : "script"}: ${firstLine(job.prompt ?? job.script ?? "")}`,
            summary: `cron add: ${job.id} (${job.schedule})`,
          };
        } catch (err) {
          return {
            output: `Görev eklenemedi: ${(err as Error).message}`,
            isError: true,
            summary: "cron add hatası",
          };
        }
      }
      if (action === "remove") {
        const id = String(args.id ?? "").trim();
        if (!id) return { output: "remove için id gerekli.", isError: true };
        const removed = store.remove(id);
        if (!removed) {
          return { output: `Görev bulunamadı: ${id}`, isError: true, summary: "cron remove: bulunamadı" };
        }
        return {
          output: `Görev kaldırıldı: ${removed.id} (${jobLabel(removed)})`,
          summary: `cron remove: ${removed.id}`,
        };
      }
      return { output: `Bilinmeyen cron action: ${action}`, isError: true };
    },
  };
}

export interface CronSchedulerOptions {
  config: UlaqConfig;
  store: SessionStore;
  provider?: ProviderFn;
  /** Tick aralığı (ms); varsayılan 30 sn. */
  intervalMs?: number;
  now?: () => number;
  /** Testler için: görev çalıştıktan sonra çağrılır. */
  onJobDone?: (job: CronJob, result: CronRunResult) => void;
  /** Prompt görevlerine eklenecek ek tool'lar (ör. MCP); her çalıştırmada yeniden çağrılır. */
  extraTools?: () => ToolDef[];
}

async function runScriptJob(
  job: CronJob,
  cwd: string,
  timeoutMs = CRON_SCRIPT_TIMEOUT_MS,
): Promise<{ output: string; ok: boolean; error?: string }> {
  const proc = Bun.spawn(["bash", "-lc", job.script ?? ""], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const sections = [`exit_code: ${exitCode}`];
  if (timedOut) sections.push(`(zaman aşımı: ${timeoutMs}ms, komut sonlandırıldı)`);
  if (stdout.trim()) sections.push(`stdout:\n${stdout.trimEnd()}`);
  if (stderr.trim()) sections.push(`stderr:\n${stderr.trimEnd()}`);
  const output = sections.join("\n");
  const ok = !timedOut && exitCode === 0;
  return {
    output,
    ok,
    error: ok ? undefined : timedOut ? "script zaman aşımına uğradı" : `script çıkış kodu ${exitCode}`,
  };
}

/** Zamanlanmış prompt/script görevlerini yürüten zamanlayıcı. */
export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private runningJobs = new Set<string>();

  constructor(private readonly opts: CronSchedulerOptions) {}

  start(): void {
    if (this.timer) return;
    const interval = this.opts.intervalMs ?? 30_000;
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    (this.timer as any).unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  isRunning(jobId: string): boolean {
    return this.runningJobs.has(jobId);
  }

  async tick(now = this.opts.now?.() ?? Date.now()): Promise<CronRunResult[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const results: CronRunResult[] = [];
    try {
      const store = new CronStore(cronFilePath(this.opts.config));
      const due = store
        .list()
        .filter((j) => j.enabled && !this.runningJobs.has(j.id) && isJobDue(j, now));
      for (const job of due) {
        results.push(await this.executeJob(job, now));
      }
    } finally {
      this.ticking = false;
    }
    return results;
  }

  async runJobById(id: string, now = this.opts.now?.() ?? Date.now()): Promise<CronRunResult | null> {
    const cronStore = new CronStore(cronFilePath(this.opts.config));
    const job = cronStore.find(id);
    if (!job) return null;
    if (this.runningJobs.has(job.id)) {
      return {
        jobId: job.id,
        ok: false,
        error: "Görev zaten çalışıyor.",
      };
    }
    return this.executeJob(job, now);
  }

  private async executeJob(job: CronJob, now: number): Promise<CronRunResult> {
    this.runningJobs.add(job.id);
    const { config, store } = this.opts;
    const cwd = job.cwd ?? config.cwd;
    let ok = false;
    let error: string | undefined;
    let sessionId: string | undefined;
    let output = "";
    try {
      if (job.script) {
        const run = await runScriptJob(job, cwd);
        output = run.output;
        ok = run.ok;
        error = run.error;
        const session = store.createSession({
          title: `Cron: ${jobLabel(job)}`,
          model: job.model ?? config.model,
        });
        sessionId = session.id;
        store.appendMessage(session.id, {
          role: "user",
          content: `[cron script] ${job.script}`,
        });
        store.appendMessage(session.id, { role: "assistant", content: output });
      } else if (job.prompt) {
        const session = store.createSession({
          title: `Cron: ${jobLabel(job)}`,
          model: job.model ?? config.model,
        });
        sessionId = session.id;
        let text = "";
        const { runAgent } = await import("./agent");
        for await (const ev of runAgent({
          config,
          store,
          sessionId: session.id,
          userMessage: { role: "user", content: job.prompt },
          model: job.model,
          cwd,
          provider: this.opts.provider,
          autoApprove: config.approvalMode === "auto",
          onApproval: async () => ({ approved: false }),
          extraTools: this.opts.extraTools?.() ?? [],
        })) {
          if (ev.type === "text_delta") text += ev.text;
          else if (ev.type === "error") {
            error = ev.message;
            ok = false;
          } else if (ev.type === "done") {
            ok = ev.stopReason === "complete";
            text = ev.text || text;
            if (!ok && !error) error = `tamamlanamadı (${ev.stopReason})`;
          }
        }
        output = text;
      } else {
        error = "Görev tanımsız (prompt/script yok).";
      }
    } catch (err) {
      ok = false;
      error = (err as Error)?.message ?? String(err);
    } finally {
      this.runningJobs.delete(job.id);
    }

    const result: CronRunResult = { jobId: job.id, ok, sessionId, output, error };
    try {
      const fresh = new CronStore(cronFilePath(config));
      const current = fresh.find(job.id);
      const summary = summarizeRun(output, error, ok);
      const entry: CronHistoryEntry = {
        at: now,
        status: ok ? "ok" : "error",
        summary,
        ...(error ? { error } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
      const patch: Partial<CronJob> = {
        last_run: now,
        last_status: ok ? "ok" : "error",
        last_error: error,
        session_id: sessionId,
        history: [entry, ...(current?.history ?? [])].slice(0, CRON_HISTORY_LIMIT),
      };
      try {
        patch.next_run = nextRunForJob({ ...job, last_run: now });
      } catch {
        /* bozuk zamanlama; next_run güncellenmez */
      }
      fresh.update(job.id, patch);
    } catch {
      /* depo yazılamadıysa sonuç yine de döner */
    }
    this.opts.onJobDone?.(job, result);
    return result;
  }
}
