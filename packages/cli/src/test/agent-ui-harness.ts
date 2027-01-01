import { EventEmitter } from "node:events";

/** Spinner/AgentDisplay testleri için sahte çıktı, zamanlayıcı, saat ve sinyal kaynağı. */
export interface FakeTimer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  unrefCalled: boolean;
  unref(): void;
}

export function uiHarness(tty: boolean) {
  let out = "";
  const writes: string[] = [];
  const timers: FakeTimer[] = [];
  const signals = new EventEmitter();
  const raised: string[] = [];
  let now = 1_000_000;
  const host = {
    tty,
    write: (text: string) => {
      out += text;
      writes.push(text);
    },
    now: () => now,
    setInterval: ((fn: () => void, ms: number) => {
      const timer: FakeTimer = {
        fn,
        ms,
        cleared: false,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true;
        },
      };
      timers.push(timer);
      return timer;
    }) as any,
    clearInterval: ((timer: FakeTimer | undefined) => {
      if (timer) timer.cleared = true;
    }) as any,
    signals: {
      once: (ev: string, fn: () => void) => signals.once(ev, fn),
      removeListener: (ev: string, fn: () => void) => signals.removeListener(ev, fn),
      raise: (sig: string) => {
        raised.push(sig);
      },
    },
  };
  /** Aktif zamanlayıcıları n kez tetikler. */
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) for (const t of timers) if (!t.cleared) t.fn();
  };
  return {
    host,
    out: () => out,
    writes,
    timers,
    tick,
    signals,
    raised: () => raised,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

export type UiHarness = ReturnType<typeof uiHarness>;
