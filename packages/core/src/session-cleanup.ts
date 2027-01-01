/*
 * Kaynak notu: oturum silme temizliği deepseek-harness'ten uyarlandı
 * (packages/schedule/schedule/src/index.ts → 'workspace/session-deleted' olayıyla
 * forgetDeletedSessions: silinen oturuma bağlı görevler tek dayanıklı toplu işlemden çıkarılır,
 * başarısızlık sonraki turda yeniden denenir).
 * Uyarlama: Cordis olay yeri yerine SessionCleanup + onDeleted dinleyicileri; JSON cron
 * deposu + SQLite iş tablosu; yarıda kalan artıklar açılışta reconcile() ile düzeltilir.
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
import type { CronStore } from "./cron";
import type { JobStore } from "./jobs";
import { errorMessage } from "./log";
import type { SessionStore } from "./sessions";

export interface SessionCleanupOptions {
  store: SessionStore;
  /** Paylaşılan SQLite üzerindeki iş deposu; verilmezse yalnız oturum silinir. */
  jobs?: JobStore;
  /** cron.json deposu; verilmezse cron referanslarına dokunulmaz. */
  cron?: Pick<CronStore, "forgetSession" | "referencedSessionIds">;
  /** Oturumun canlı koşusunu iptal eder (ayarlıysa); yalnız verilen oturumun koşusu.
   *  İptal eşzamanlı yapılır; koşu bir sonraki adımda devam ettiğinde oturum çoktan silinmiştir. */
  abortRun?: (sessionId: string) => void;
  /** Dinleyici hataları gibi uyarılar için günlük. */
  log?: (message: string) => void;
}

export interface CleanupResult {
  /** false: oturum yok, hiçbir şey yapılmadı. */
  ok: boolean;
  jobs: number;
  outputs: number;
  cronRefs: number;
}

/** Oturum silindikten sonra çağrılır; fırlayan hata silmeyi geri almaz, günlüğe düşer. */
export type SessionDeletedListener = (sessionId: string) => void | Promise<void>;

/**
 * Oturum silme temizliği. Sıra: varlık kontrolü → canlı koşuyu iptal → cron referansları →
 * tek SQLite işleminde işler + oturum → onDeleted dinleyicileri. Yalnız verilen oturuma dokunur.
 *
 * Tutarlılık: cron yazımı başarısızsa hiçbir şey silinmez (hata çağırana gider); SQLite adımı
 * tek işlem olduğundan ya hep ya hiç. Cron temizliği başarılı, SQLite başarısız olursa oturum
 * ve işler yerinde kalır, yalnız cron'daki sonuç bağlantıları temizlenmiş olur (zararsız).
 */
export class SessionCleanup {
  private readonly store: SessionStore;
  private readonly jobs?: JobStore;
  private readonly cron?: Pick<CronStore, "forgetSession" | "referencedSessionIds">;
  private readonly abortRun?: (sessionId: string) => void;
  private readonly log: (message: string) => void;
  private listeners: SessionDeletedListener[] = [];

  constructor(opts: SessionCleanupOptions) {
    this.store = opts.store;
    this.jobs = opts.jobs;
    this.cron = opts.cron;
    this.abortRun = opts.abortRun;
    this.log = opts.log ?? (() => {});
  }

  /** Oturum silindikten sonra çağrılacak dinleyici ekler; kaldıran işlevi döner. */
  onDeleted(listener: SessionDeletedListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  async deleteSession(sessionId: string): Promise<CleanupResult> {
    if (!this.store.getSession(sessionId)) return { ok: false, jobs: 0, outputs: 0, cronRefs: 0 };
    this.abortRun?.(sessionId);
    // Cron önce: yazım başarısızsa (disk dolu vb.) burada fırlar, hiçbir şey silinmemiş olur.
    const cronRefs = this.cron ? this.cron.forgetSession(sessionId) : 0;
    const { jobs, outputs } = this.jobs
      ? this.store.db.transaction(() => {
          const counts = this.jobs!.deleteSessionJobs(sessionId);
          this.store.deleteSession(sessionId);
          return counts;
        })()
      : (this.store.deleteSession(sessionId), { jobs: 0, outputs: 0 });
    for (const listener of this.listeners) {
      try {
        await listener(sessionId);
      } catch (err) {
        this.log(`oturum silindi ama dinleyici hata verdi (${sessionId}): ${errorMessage(err)}`);
      }
    }
    return { ok: true, jobs, outputs, cronRefs };
  }

  /**
   * Artık olmayan oturumlara sarkan iş kayıtlarını ve cron referanslarını düzeltir
   * (eski sürümle silinmiş oturumlar, yarıda kalan temizlik). Sunucu açılışında çağrılır;
   * mevcut oturumlara hiç dokunmaz.
   */
  reconcile(): { jobs: number; cronRefs: number } {
    const existing = new Set(this.store.listSessions().map((s) => s.id));
    let jobs = 0;
    if (this.jobs) {
      for (const sessionId of this.jobs.listSessionIds()) {
        if (existing.has(sessionId)) continue;
        jobs += this.store.db.transaction(() => {
          const counts = this.jobs!.deleteSessionJobs(sessionId);
          this.store.deleteSession(sessionId);
          return counts.jobs;
        })();
      }
    }
    let cronRefs = 0;
    if (this.cron) {
      for (const sessionId of this.cron.referencedSessionIds()) {
        if (!existing.has(sessionId)) cronRefs += this.cron.forgetSession(sessionId);
      }
    }
    return { jobs, cronRefs };
  }
}
