import agentSpinners from "./agent-spinners.json";

/**
 * cli-kit agent spinner'ları (vendor, MIT — bkz. agent-spinners.json başındaki lisans/not).
 * Frame'ler zamanla döner: `floor(geçen ms / interval) % frame sayısı`; böylece geç kalan
 * bir tick yanlış frame göstermez.
 */

/** Sadece bu 17 spinner alındı; sıra spec'teki listedir. */
export const SPINNER_STATES = [
  "thinking",
  "searching",
  "reading",
  "writing",
  "compiling",
  "runningTests",
  "findingTheBug",
  "reviewing",
  "delegating",
  "handingOff",
  "askingToRun",
  "waitingForYou",
  "remembering",
  "compacting",
  "rateLimited",
  "listening",
  "sleeping",
] as const;

export type SpinnerState = (typeof SPINNER_STATES)[number];

export interface SpinnerSpec {
  readonly verb: string;
  readonly interval: number;
  readonly frames: readonly string[];
}

const data = agentSpinners as unknown as Record<string, SpinnerSpec>;
export const SPINNERS: Readonly<Record<SpinnerState, SpinnerSpec>> = Object.freeze(
  Object.fromEntries(SPINNER_STATES.map((state) => [state, data[state]])),
) as Record<SpinnerState, SpinnerSpec>;

/** Satırın kalanını sil (imleçten satır sonuna): kısa etiket uzun olandan sonra kirletmez. */
export const CLEAR_LINE = "\x1b[K";

/** TTY + normal terminal + CI değil → animasyon; değilse (pipe, log) düz satır. */
export function resolveTty(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!stream.isTTY) return false;
  if (env.CI) return false;
  if ((env.TERM ?? "").toLowerCase() === "dumb") return false;
  return true;
}

export interface SpinnerSignals {
  once(event: string, fn: () => void): unknown;
  removeListener(event: string, fn: () => void): unknown;
  raise(signal: string): void;
}

/** Varsayılan: gerçek process sinyalleri; raise kendimizi yeniden işaretler (diğer dinleyiciler çalışır, yoksa process biter). */
export const processSignals: SpinnerSignals = {
  once: (event, fn) => process.once(event, fn),
  removeListener: (event, fn) => process.removeListener(event, fn),
  raise: (signal) => {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(130);
    }
  },
};

export interface SpinnerHost {
  write(text: string): void;
  tty: boolean;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (timer: unknown) => void;
  /** Verilmezse hiçbir sinyal dinlenmez (AgentDisplay kendi Ctrl+C'ini yönetir). */
  signals?: SpinnerSignals;
}

/**
 * Tek satırlık spinner. TTY'de `\r` + frame + `\x1b[K` ile yerinde güncellenir;
 * TTY değilken animasyonsuz, her state değişiminde bir başlangıç satırı ve stop'ta bitiş satırı.
 */
export class Spinner {
  private state: SpinnerState | null = null;
  private label = "";
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly host: SpinnerHost) {}

  get active(): boolean {
    return this.state !== null;
  }

  get currentState(): SpinnerState | null {
    return this.state;
  }

  get interval(): number {
    return this.state ? SPINNERS[this.state].interval : 0;
  }

  /** Ekrandaki satır içeriği (frame + etiket); aktif değilse boş. */
  get text(): string {
    return this.state ? `${this.frame()} ${this.label}` : "";
  }

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private frame(): string {
    const spec = SPINNERS[this.state!];
    const elapsed = Math.max(0, this.now() - this.startedAt);
    return spec.frames[Math.floor(elapsed / spec.interval) % spec.frames.length];
  }

  start(state: SpinnerState, label: string): void {
    this.stopTimer();
    this.state = state;
    this.label = label;
    this.startedAt = this.now();
    if (this.host.tty) {
      this.host.write(`\r${this.frame()} ${label}${CLEAR_LINE}`);
      this.startTimer();
      this.host.signals?.once("SIGINT", this.onInterrupt);
    } else {
      this.host.write(`[${state}] ${label}\n`);
    }
  }

  /** Aynı state'te yalnızca etiket değişir (frame ve sayaç korunur); yeni state'te frame baştan başlar. */
  setState(state: SpinnerState, label: string = this.label): void {
    if (!this.state) {
      this.start(state, label);
      return;
    }
    this.label = label;
    if (state !== this.state) {
      this.state = state;
      this.startedAt = this.now();
      if (this.host.tty) {
        this.host.write(`\r${this.frame()} ${label}${CLEAR_LINE}`);
        this.startTimer();
      } else {
        this.host.write(`[${state}] ${label}\n`);
      }
      return;
    }
    this.repaint();
  }

  /** Satırı yeniden yazar (TTY); bölge yeniden çizilirken kullanılır. */
  repaint(): void {
    if (this.state && this.host.tty) this.host.write(`\r${this.frame()} ${this.label}${CLEAR_LINE}`);
  }

  /** Satırı temizler; finalText varsa yazar. Aktif değilken hiçbir şey yapmaz. */
  stop(finalText: string = ""): void {
    if (!this.state) return;
    const wasTty = this.host.tty;
    this.state = null;
    this.label = "";
    this.stopTimer();
    this.host.signals?.removeListener("SIGINT", this.onInterrupt);
    if (wasTty) this.host.write(`\r${CLEAR_LINE}`);
    if (finalText) this.host.write(`${finalText}\n`);
  }

  fail(text: string): void {
    this.stop(`✗ ${text}`);
  }

  /** Çıktı yazmadan durdurur (satır silme çağıranın işi); Ctrl+C dinleyicisi de kalkar. */
  reset(): void {
    this.state = null;
    this.label = "";
    this.stopTimer();
    this.host.signals?.removeListener("SIGINT", this.onInterrupt);
  }

  /** Ctrl+C: yarım satır bırakma, dinleyiciyi kaldır, sinyali yeniden yükselt (varsayılan davranış korunur). */
  private onInterrupt = (): void => {
    this.state = null;
    this.label = "";
    this.stopTimer();
    this.host.signals?.removeListener("SIGINT", this.onInterrupt);
    if (this.host.tty) this.host.write(`\r${CLEAR_LINE}`);
    this.host.signals?.raise("SIGINT");
  };

  private startTimer(): void {
    this.stopTimer();
    const set = this.host.setInterval ?? setInterval;
    const timer = set(() => this.repaint(), SPINNERS[this.state!].interval) as ReturnType<typeof setInterval>;
    this.timer = timer;
    (timer as { unref?: () => void } | null)?.unref?.();
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    const clear = this.host.clearInterval ?? ((t: unknown) => clearInterval(t as ReturnType<typeof setInterval>));
    clear(this.timer);
    this.timer = null;
  }
}
