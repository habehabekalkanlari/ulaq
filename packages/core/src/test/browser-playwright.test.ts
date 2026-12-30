import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BROWSER_IDLE_TIMEOUT_MS,
  BrowserManager,
  PAGE_CONTENT_WARNING,
  browserContextKey,
  createBrowserTools,
  findSystemBrowser,
  type BrowserLaunchOptions,
} from "../browser";
import { listBots } from "../bots";
import { MemoryStore } from "../memory";
import { getRole } from "../roles";
import { checkBrowserUrl } from "../sandbox";
import { allToolNames, createToolRegistry } from "../tools";
import { tempDir, testConfig } from "./helpers";
import type { UlaqConfig } from "../config";

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;
const savedBrowserPath = process.env.ULAQ_BROWSER_PATH;

beforeEach(() => {
  const a = tempDir("ulaq-pw-home-");
  const b = tempDir("ulaq-pw-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work, { browserEnabled: true });
});

afterEach(() => {
  cleanup();
  if (savedBrowserPath === undefined) delete process.env.ULAQ_BROWSER_PATH;
  else process.env.ULAQ_BROWSER_PATH = savedBrowserPath;
});

interface FakeState {
  launches: BrowserLaunchOptions[];
  clicks: string[];
  browserClosed: boolean;
}

function fakeBrowser() {
  const state: FakeState = { launches: [], clicks: [], browserClosed: false };
  const launcher = async (opts: BrowserLaunchOptions) => {
    state.launches.push({ ...opts });
    return {
      async newContext() {
        let url = "about:blank";
        let title = "Test Sayfa";
        const page = {
          async goto(u: string) {
            url = u;
          },
          async title() {
            return title;
          },
          url() {
            return url;
          },
          async evaluate(fnOrArg?: unknown, arg?: unknown) {
            if (arg && typeof arg === "object" && (arg as any).__ulaqSnapshot) {
              return [
                { uid: "e1", tag: "a", text: "Devam et", href: "https://example.com/devam" },
                { uid: "e2", tag: "button", text: "Giriş yap" },
              ];
            }
            if (typeof fnOrArg === "function") return "Sayfa metni örneği";
            return null;
          },
          locator(selector: string) {
            return {
              first() {
                return {
                  async click() {
                    state.clicks.push(`click:${selector}`);
                  },
                  async fill(_t: string) {},
                  async press(_k: string) {},
                  async innerText() {
                    return `seçili: ${selector}`;
                  },
                };
              },
            };
          },
          getByText(text: string) {
            return {
              first() {
                return {
                  async click() {
                    state.clicks.push(`text:${text}`);
                  },
                };
              },
            };
          },
          async screenshot() {
            return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          },
        };
        return {
          page,
          async newPage() {
            return page;
          },
          async close() {},
        };
      },
      async close() {
        state.browserClosed = true;
      },
    };
  };
  return { launcher, state };
}

const ctxFor = (cfg: UlaqConfig, extra: Record<string, unknown> = {}) => ({
  cwd: work,
  sessionId: "s1",
  botId: "arastirmaci",
  config: cfg,
  requestApproval: async () => ({ approved: false }),
  ...extra,
});

function toolsFor(cfg: UlaqConfig, manager: BrowserManager) {
  const list = createBrowserTools(manager);
  return { list, tool: (name: string) => list.find((t) => t.name === name)! };
}

describe("Playwright tarayıcı: araç kayıtları ve bot bağlama", () => {
  test("browser_snapshot dahil tüm araçlar browserEnabled ile registry'de", () => {
    expect(allToolNames()).toContain("browser_snapshot");
    const names = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config,
    }).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "browser_open",
        "browser_read",
        "browser_click",
        "browser_type",
        "browser_snapshot",
        "browser_screenshot",
      ]),
    );
    const off = testConfig(home, work, { browserEnabled: false });
    const offNames = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: off,
    }).map((t) => t.name);
    // Playwright araçları kapalıyken registry'de olmaz; Kitesurf CDP/HTTP yedekli
    // browser_open (565f696) tarayıcı olmadan da çalıştığı için kalır.
    expect(offNames.filter((n) => n.startsWith("browser_"))).toEqual(["browser_open"]);
  });

  test("araçlar arastirmaci ve kodcu bot profillerine bağlanır", () => {
    const browserTools = [
      "browser_open",
      "browser_read",
      "browser_click",
      "browser_type",
      "browser_snapshot",
      "browser_screenshot",
    ];
    const bots = listBots(config);
    for (const id of ["arastirmaci", "kodcu"]) {
      const bot = bots.find((b) => b.id === id)!;
      for (const name of browserTools) expect(bot.tools, `${id}:${name}`).toContain(name);
      expect(bot.systemPrompt).toContain("browser_snapshot");
    }
    for (const id of ["arastirmaci", "kodcu"]) {
      for (const name of browserTools) expect(getRole(config, id)!.tools).toContain(name);
    }
  });
});

describe("Playwright tarayıcı: URL doğrulama ve localhost sandbox onayı", () => {
  test("checkBrowserUrl: yalnızca http/https; localhost/127.0.0.1 ask; strict deny", () => {
    expect(checkBrowserUrl("https://example.com/a").verdict).toBe("allow");
    expect(checkBrowserUrl("http://example.com").verdict).toBe("allow");
    for (const bad of ["", "ftp://example.com/x", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "not a url"]) {
      expect(checkBrowserUrl(bad).verdict, bad).toBe("deny");
    }
    expect(checkBrowserUrl("http://localhost:3000").verdict).toBe("ask");
    expect(checkBrowserUrl("http://127.0.0.1:8080").verdict).toBe("ask");
    expect(checkBrowserUrl("http://[::1]:8080").verdict).toBe("ask");
    expect(checkBrowserUrl("https://app.localhost/x").verdict).toBe("ask");
    expect(checkBrowserUrl("http://localhost:3000").reason).toContain("localhost");
    expect(checkBrowserUrl("http://localhost:3000", { mode: "strict" }).verdict).toBe("deny");
    expect(checkBrowserUrl("http://localhost:3000", { mode: "strict" }).reason).toContain("strict");
    expect(checkBrowserUrl("https://example.com", { mode: "strict" }).verdict).toBe("allow");
  });

  test("browser_open sandbox hook'u ve onaysız execute: localhost açılmaz, onayla açılır", async () => {
    const sandboxConfig = testConfig(home, work, {
      browserEnabled: true,
      sandbox: { enabled: true, mode: "normal" },
    });
    const { launcher, state } = fakeBrowser();
    const manager = new BrowserManager(sandboxConfig, launcher);
    const { tool } = toolsFor(sandboxConfig, manager);
    const open = tool("browser_open");
    const ctx = ctxFor(sandboxConfig);

    expect(open.sandbox!({ url: "https://example.com" }, ctx)!.verdict).toBe("allow");
    expect(open.sandbox!({ url: "http://localhost:3000" }, ctx)!.verdict).toBe("ask");
    expect(open.sandbox!({ url: "http://127.0.0.1:8080" }, ctx)!.verdict).toBe("ask");
    expect(open.sandbox!({ url: "file:///etc/passwd" }, ctx)!.verdict).toBe("deny");

    const blocked = await open.execute({ url: "http://localhost:3000" }, ctx);
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain("onay");
    expect(state.launches).toHaveLength(0);

    const allowed = await open.execute(
      { url: "http://localhost:3000" },
      ctxFor(sandboxConfig, { sandboxApproved: true }),
    );
    expect(allowed.isError).toBeFalsy();
    expect(state.launches).toHaveLength(1);

    const bad = await open.execute(
      { url: "ftp://example.com/x" },
      ctxFor(sandboxConfig, { sandboxApproved: true }),
    );
    expect(bad.isError).toBe(true);

    const strictConfig = testConfig(home, work, {
      browserEnabled: true,
      sandbox: { enabled: true, mode: "strict" },
    });
    const strictOpen = createBrowserTools(
      new BrowserManager(strictConfig, fakeBrowser().launcher),
    ).find((t) => t.name === "browser_open")!;
    expect(
      strictOpen.sandbox!({ url: "http://localhost:3000" }, ctxFor(strictConfig))!.verdict,
    ).toBe("deny");
  });
});

describe("Playwright tarayıcı: snapshot, metinle tıklama, screenshot yolu", () => {
  test("browser_snapshot sayfa metnini ve tıklanabilir öğeleri selector ile döner", async () => {
    const { launcher } = fakeBrowser();
    const manager = new BrowserManager(config, launcher);
    const { tool } = toolsFor(config, manager);
    const ctx = ctxFor(config);
    await tool("browser_open").execute({ url: "https://example.com" }, ctx);
    const snap = await tool("browser_snapshot").execute({}, ctx);
    expect(snap.isError).toBeFalsy();
    expect(snap.output).toContain(PAGE_CONTENT_WARNING);
    expect(snap.output).toContain("Sayfa metni örneği");
    expect(snap.output).toContain("Tıklanabilir öğeler (2)");
    expect(snap.output).toContain('[a] "Devam et"');
    expect(snap.output).toContain('selector: [data-ulaq-uid="e1"]');
    expect(snap.output).toContain('[button] "Giriş yap"');
    expect(snap.output).toContain("https://example.com/devam");
    expect(snap.summary).toContain("2 öğe");
  });

  test("browser_click selector veya metin (text) ile tıklar; requiresApproval korunur", async () => {
    const { launcher, state } = fakeBrowser();
    const manager = new BrowserManager(config, launcher);
    const { tool } = toolsFor(config, manager);
    const ctx = ctxFor(config);
    await tool("browser_open").execute({ url: "https://example.com" }, ctx);
    const click = tool("browser_click");
    expect(click.requiresApproval).toBe(true);

    const noTarget = await click.execute({}, ctx);
    expect(noTarget.isError).toBe(true);

    const byText = await click.execute({ text: "Devam et" }, ctx);
    expect(byText.isError).toBeFalsy();
    expect(state.clicks).toContain("text:Devam et");

    const bySelector = await click.execute({ selector: "a.x" }, ctx);
    expect(bySelector.isError).toBeFalsy();
    expect(state.clicks).toContain("click:a.x");

    const desc = await click.describe!({ text: "Devam et" }, ctx);
    expect(desc).toContain("Devam et");
  });

  test("browser_screenshot ~/.ulaq/screenshots altına kaydeder ve dosya yolunu döner", async () => {
    const { launcher } = fakeBrowser();
    const manager = new BrowserManager(config, launcher);
    const { tool } = toolsFor(config, manager);
    const ctx = ctxFor(config);
    await tool("browser_open").execute({ url: "https://example.com" }, ctx);
    const shot = await tool("browser_screenshot").execute({}, ctx);
    expect(shot.isError).toBeFalsy();
    const match = /\/api\/screenshots\/([A-Za-z0-9._-]+\.png)/.exec(shot.output);
    expect(match).toBeTruthy();
    const abs = join(home, "screenshots", match![1]);
    expect(shot.output).toContain(abs);
    expect(abs.startsWith(join(home, "screenshots"))).toBe(true);
    expect(existsSync(abs)).toBe(true);
    expect(readFileSync(abs).length).toBeGreaterThan(0);
  });
});

describe("Playwright tarayıcı: sistem Chrome yolu, headless ve boşta kapanma", () => {
  test("headless ayarı ve sistem tarayıcı executablePath launch seçeneklerine geçer", async () => {
    const fakeExe = join(work, "fake-chrome");
    writeFileSync(fakeExe, "#!/bin/sh\n");
    process.env.ULAQ_BROWSER_PATH = fakeExe;
    expect(findSystemBrowser()).toBe(fakeExe);
    delete process.env.ULAQ_BROWSER_PATH;
    expect(findSystemBrowser([join(work, "yok-boyle-bir-sey")])).toBeNull();
    process.env.ULAQ_BROWSER_PATH = fakeExe;

    const { launcher, state } = fakeBrowser();
    const headlessConfig = testConfig(home, work, { browserEnabled: true, browserHeadless: true });
    const manager = new BrowserManager(headlessConfig, launcher);
    await manager.getPage(browserContextKey("s1", "arastirmaci"));
    expect(state.launches).toHaveLength(1);
    expect(state.launches[0].executablePath).toBe(fakeExe);
    expect(state.launches[0].headless).toBe(true);
    expect(state.launches[0].humanize).toBe(false);
    expect(state.launches[0].licenseKey).toBe("");
  });

  test("boşta (idle) süre dolunca tarayıcı kapanır; tek süreç yeniden kullanılır", async () => {
    expect(BROWSER_IDLE_TIMEOUT_MS).toBe(5 * 60_000);
    const { launcher, state } = fakeBrowser();
    const manager = new BrowserManager(config, launcher, { idleTimeoutMs: 30 });
    const key = browserContextKey("s1", "arastirmaci");
    await manager.getPage(key);
    await manager.getPage(key);
    expect(state.launches).toHaveLength(1);
    expect(state.browserClosed).toBe(false);
    await Bun.sleep(90);
    expect(state.browserClosed).toBe(true);
    expect(manager.has(key)).toBe(false);
  });
});
