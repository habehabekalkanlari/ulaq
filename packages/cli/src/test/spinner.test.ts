import { describe, expect, test } from "bun:test";
import agentSpinners from "../agent-ui/agent-spinners.json";
import { SPINNER_STATES, SPINNERS, Spinner, resolveTty, type SpinnerSpec } from "../agent-ui/spinner";

/** readonly frame dizisini düz obje olarak karşılaştırmak için. */
const plain = (s: SpinnerSpec) => ({ verb: s.verb, interval: s.interval, frames: [...s.frames] });
import { uiHarness } from "./agent-ui-harness";

describe("cli-kit spinner verisi (vendor)", () => {
  test("tam 17 spinner alındı; lisans ve kaynak notu dosyanın başında", () => {
    const keys = Object.keys(agentSpinners);
    expect(keys.slice(0, 2)).toEqual(["_license", "_source"]);
    expect(keys.slice(2).sort()).toEqual([...SPINNER_STATES].sort());
    expect(SPINNER_STATES).toHaveLength(17);
    expect(agentSpinners._license).toContain("MIT License");
    expect(agentSpinners._license).toContain("Copyright (c) 2026 Ben Gordon");
    expect(agentSpinners._source).toContain("https://github.com/benjilx/cli-kit");
    expect(agentSpinners._source).toContain("spinners.json");
    // istenenler dışındaki spinner'lar alınmadı
    for (const name of ["installing", "deploying", "done", "callingTools", "clicking", "retrying"]) {
      expect((agentSpinners as Record<string, unknown>)[name]).toBeUndefined();
    }
  });

  test("frame'ler ve hızlar cli-kit ile birebir aynı", () => {
    expect(plain(SPINNERS.thinking)).toEqual({
      verb: "Thinking",
      interval: 200,
      frames: ["◌", "○", "◎", "◉", "◉", "◎", "○", "◌"],
    });
    expect(plain(SPINNERS.askingToRun)).toEqual({ verb: "Asking to run", interval: 500, frames: ["y/n▌", "y/n "] });
    expect(plain(SPINNERS.searching)).toEqual({
      verb: "Searching",
      interval: 100,
      frames: ["●···", "·●··", "··●·", "···●", "···●", "··●·", "·●··", "●···"],
    });
    expect(plain(SPINNERS.sleeping)).toEqual({ verb: "Sleeping", interval: 500, frames: ["z   ", "zZ  ", "zZz ", "    "] });
    expect(SPINNERS.rateLimited.frames).toEqual(["◷", "◶", "◵", "◴"]);
    expect(SPINNERS.listening.frames[0]).toBe("▁▃▁ ");
    for (const state of SPINNER_STATES) {
      expect(SPINNERS[state].frames.length).toBeGreaterThan(0);
      expect(SPINNERS[state].interval).toBeGreaterThan(0);
      expect(agentSpinners[state]).toEqual(plain(SPINNERS[state]));
      expect(typeof SPINNERS[state].verb).toBe("string");
    }
  });
});

describe("Spinner: TTY", () => {
  test("start ilk frame'i yazar; tick \\r ile yerinde günceller, \\x1b[K ile kirletmez", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.start("searching", 'web_search "bun"');
    expect(h.out()).toBe('\r●··· web_search "bun"\x1b[K');
    expect(sp.active).toBe(true);
    expect(sp.text).toBe('●··· web_search "bun"');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(SPINNERS.searching.interval);
    expect(h.timers[0].unrefCalled).toBe(true);

    h.advance(200);
    h.tick();
    expect(h.out()).toBe('\r●··· web_search "bun"\x1b[K\r··●· web_search "bun"\x1b[K');
    expect(sp.text).toBe('··●· web_search "bun"');
    expect(h.timers[0].ms).toBe(100);
  });

  test("frame süresi spinner'ın kendi hızına göre ilerler (sonda başa sarar)", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.start("rateLimited", "429");
    h.advance(1500); // 500ms × 3
    h.tick();
    expect(sp.text).toBe("◴ 429");
    h.advance(500);
    h.tick();
    expect(sp.text).toBe("◷ 429");
  });

  test("setState yeni spinner'ın ilk frame'i ve hızıyla devam eder", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.start("searching", "a");
    h.advance(300);
    h.tick();
    h.writes.length = 0;
    sp.setState("writing", "write_file a.ts");
    expect(h.writes).toEqual(["\r█    write_file a.ts\x1b[K"]);
    expect(h.timers[0].cleared).toBe(true);
    expect(h.timers[1].ms).toBe(SPINNERS.writing.interval);
    expect(sp.text).toBe("█    write_file a.ts");
    h.advance(200);
    h.tick();
    expect(h.writes.at(-1)).toBe("\r▪█   write_file a.ts\x1b[K");
    // yalnız etiket değişirse state aynı kalır
    sp.setState("writing", "write_file b.ts");
    expect(sp.text).toBe("▪█   write_file b.ts");
  });

  test("stop satırı temizler, final metni yazar ve zamanlayıcıyı durdurur", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.start("thinking", "x");
    h.writes.length = 0;
    sp.stop("✓ 3 sonuç");
    expect(h.writes).toEqual(["\r\x1b[K", "✓ 3 sonuç\n"]);
    expect(sp.active).toBe(false);
    expect(h.timers[0].cleared).toBe(true);
    h.tick(3);
    expect(h.writes).toHaveLength(2);
    expect(sp.text).toBe("");
  });

  test("fail ✗ ile yazar; final metinsiz stop yalnızca temizler; aktif değilken stop hiçbir şey yazmaz", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.stop();
    sp.fail("x");
    expect(h.out()).toBe("");
    sp.start("reading", "a");
    h.writes.length = 0;
    sp.fail("dosya yok");
    expect(h.writes).toEqual(["\r\x1b[K", "✗ dosya yok\n"]);
    sp.start("reading", "b");
    h.writes.length = 0;
    sp.stop();
    expect(h.writes).toEqual(["\r\x1b[K"]);
  });

  test("Ctrl+C: satır temizlenir, dinleyici kaldırılır, sinyal yeniden yükseltilir", () => {
    const h = uiHarness(true);
    const sp = new Spinner(h.host);
    sp.start("thinking", "x");
    expect(h.signals.listenerCount("SIGINT")).toBe(1);
    h.writes.length = 0;
    h.signals.emit("SIGINT");
    expect(h.writes).toEqual(["\r\x1b[K"]);
    expect(h.raised()).toEqual(["SIGINT"]);
    expect(sp.active).toBe(false);
    expect(h.signals.listenerCount("SIGINT")).toBe(0);
    expect(h.timers[0].cleared).toBe(true);
    // stop sonrası dinleyici kalmaz
    sp.start("thinking", "y");
    sp.stop("bitti");
    expect(h.signals.listenerCount("SIGINT")).toBe(0);
    expect(h.raised()).toHaveLength(1);
  });
});

describe("Spinner: TTY değil (pipe, CI, log dosyası)", () => {
  test("animasyon yok: başlangıç ve bitiş satırı, \\r/\\x1b yok, zamanlayıcı yok", () => {
    const h = uiHarness(false);
    const sp = new Spinner(h.host);
    sp.start("searching", 'web_search "bun"');
    expect(h.out()).toBe('[searching] web_search "bun"\n');
    h.tick(5);
    expect(h.out()).toBe('[searching] web_search "bun"\n');
    expect(h.timers).toHaveLength(0);
    expect(h.signals.listenerCount("SIGINT")).toBe(0);
    sp.setState("reading", "read_file a.txt");
    expect(h.out()).toBe('[searching] web_search "bun"\n[reading] read_file a.txt\n');
    sp.stop("✓ 3 sonuç");
    expect(h.out()).toBe('[searching] web_search "bun"\n[reading] read_file a.txt\n✓ 3 sonuç\n');
    sp.start("thinking", "y");
    sp.fail("patladı");
    expect(h.out().endsWith("✗ patladı\n")).toBe(true);
    expect(h.out()).not.toContain("\r");
    expect(h.out()).not.toContain("\x1b");
  });

  test("final metinsiz stop ekstra satır basmaz", () => {
    const h = uiHarness(false);
    const sp = new Spinner(h.host);
    sp.start("thinking", "x");
    sp.stop();
    expect(h.out()).toBe("[thinking] x\n");
  });
});

describe("resolveTty", () => {
  test("isTTY + normal TERM → true; pipe, TERM=dumb, CI → false", () => {
    expect(resolveTty({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true);
    expect(resolveTty({ isTTY: true }, { TERM: "alacritty" })).toBe(true);
    expect(resolveTty({ isTTY: false }, { TERM: "xterm" })).toBe(false);
    expect(resolveTty({}, { TERM: "xterm" })).toBe(false);
    expect(resolveTty({ isTTY: true }, { TERM: "dumb" })).toBe(false);
    expect(resolveTty({ isTTY: true }, { TERM: "xterm", CI: "true" })).toBe(false);
    expect(resolveTty({ isTTY: true }, {})).toBe(true);
  });
});
