import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BrowserManager,
  browserContextKey,
  createBrowserTools,
  type BrowserLaunchOptions,
} from "../browser";
import { loadConfig, saveConfigSettings } from "../config";
import { MemoryStore } from "../memory";
import { startServer, type UlaqServer } from "../server";
import { createToolRegistry } from "../tools";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
const savedLicense = process.env.CLOAKBROWSER_LICENSE_KEY;
const savedHome = process.env.ULAQ_HOME;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
});

afterEach(() => {
  cleanup();
  if (savedLicense === undefined) delete process.env.CLOAKBROWSER_LICENSE_KEY;
  else process.env.CLOAKBROWSER_LICENSE_KEY = savedLicense;
  if (savedHome === undefined) delete process.env.ULAQ_HOME;
  else process.env.ULAQ_HOME = savedHome;
});

interface FakeBrowserState {
  launchOptions: BrowserLaunchOptions[];
  contexts: Array<{ closed: boolean; page: any }>;
  browserClosed: boolean;
}

function fakeLauncher(state: FakeBrowserState) {
  return async (opts: BrowserLaunchOptions) => {
    state.launchOptions.push({ ...opts });
    return {
      async newContext() {
        const calls: string[] = [];
        let currentUrl = "about:blank";
        const page = {
          calls,
          async goto(url: string) {
            calls.push(`goto:${url}`);
            currentUrl = url;
          },
          async title() {
            return "Test Sayfa";
          },
          url() {
            return currentUrl;
          },
          async evaluate() {
            return "Merhaba tarayıcı dünyası";
          },
          locator(selector: string) {
            return {
              first() {
                return {
                  async click() {
                    calls.push(`click:${selector}`);
                  },
                  async fill(text: string) {
                    calls.push(`fill:${selector}:${text}`);
                  },
                  async press(key: string) {
                    calls.push(`press:${selector}:${key}`);
                  },
                  async innerText() {
                    return `seçili: ${selector}`;
                  },
                };
              },
            };
          },
          async screenshot(opts: { fullPage?: boolean }) {
            calls.push(`screenshot:${Boolean(opts.fullPage)}`);
            return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          },
        };
        const entry = { closed: false, page };
        state.contexts.push(entry);
        return {
          page,
          async newPage() {
            return page;
          },
          async close() {
            entry.closed = true;
          },
        };
      },
      async close() {
        state.browserClosed = true;
      },
    };
  };
}

const ctxFor = (config: any, sessionId = "s1", botId = "ulaq") => ({
  cwd: work,
  sessionId,
  botId,
  config,
  requestApproval: async () => ({ approved: false }),
});

describe("tarayıcı tool'ları", () => {
  test("registry varsayılan olarak tarayıcı tool'larını gizler, cloakbrowser seçilince ekler", () => {
    const off = testConfig(home, work);
    const namesOff = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: off,
    }).map((t) => t.name);
    expect(namesOff.some((n) => n.startsWith("browser_"))).toBe(false);

    const on = testConfig(home, work, { browser: "cloakbrowser" });
    const tools = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: on,
    });
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "browser_open",
        "browser_read",
        "browser_click",
        "browser_type",
        "browser_screenshot",
      ]),
    );
    const byName = (n: string) => tools.find((t) => t.name === n)!;
    expect(byName("browser_open").requiresApproval).toBeFalsy();
    expect(byName("browser_read").requiresApproval).toBeFalsy();
    expect(byName("browser_screenshot").requiresApproval).toBeFalsy();
    expect(byName("browser_click").requiresApproval).toBe(true);
    expect(byName("browser_type").requiresApproval).toBe(true);
  });

  test("lisans anahtarı yoksa anlaşılır hata verir", async () => {
    delete process.env.CLOAKBROWSER_LICENSE_KEY;
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const open = createBrowserTools(manager).find((t) => t.name === "browser_open")!;
    const res = await open.execute({ url: "https://example.com" }, ctxFor(config));
    expect(res.isError).toBe(true);
    expect(res.output).toContain("CLOAKBROWSER_LICENSE_KEY");
    expect(state.launchOptions).toHaveLength(0);
  });

  test("humanize true ve headless ayardan gelir; open/read/click/type/screenshot çalışır", async () => {
    process.env.CLOAKBROWSER_LICENSE_KEY = "test-license-key";
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const tools = createBrowserTools(manager);
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const ctx = ctxFor(config);

    const readBeforeOpen = await tool("browser_read").execute({}, ctx);
    expect(readBeforeOpen.isError).toBe(true);
    expect(readBeforeOpen.output).toContain("browser_open");

    const opened = await tool("browser_open").execute({ url: "https://example.com" }, ctx);
    expect(opened.isError).toBeFalsy();
    expect(opened.output).toContain("Test Sayfa");
    expect(opened.output).toContain("https://example.com");
    expect(state.launchOptions).toHaveLength(1);
    expect(state.launchOptions[0]).toEqual({
      headless: false,
      humanize: true,
      licenseKey: "test-license-key",
    });

    const read = await tool("browser_read").execute({ selector: "main" }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.output).toContain("seçili: main");

    const clicked = await tool("browser_click").execute({ selector: "a.devam" }, ctx);
    expect(clicked.isError).toBeFalsy();
    expect(state.contexts[0].page.calls).toContain("click:a.devam");

    const typed = await tool("browser_type").execute(
      { selector: "input[name=q]", text: "ulaq", submit: true },
      ctx,
    );
    expect(typed.isError).toBeFalsy();
    expect(state.contexts[0].page.calls).toContain("fill:input[name=q]:ulaq");
    expect(state.contexts[0].page.calls).toContain("press:input[name=q]:Enter");

    const shot = await tool("browser_screenshot").execute({ full_page: true }, ctx);
    expect(shot.isError).toBeFalsy();
    const match = /\/api\/screenshots\/([A-Za-z0-9._-]+\.png)/.exec(shot.output);
    expect(match).toBeTruthy();
    const file = join(home, "screenshots", match![1]);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).length).toBeGreaterThan(0);
    expect(state.contexts[0].page.calls).toContain("screenshot:true");

    // headless ayarı true olduğunda launch seçeneğine yansır (yeni config/manager)
    const headlessConfig = testConfig(home, work, {
      browser: "cloakbrowser",
      browserHeadless: true,
    });
    const headlessState: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const headlessManager = new BrowserManager(headlessConfig, fakeLauncher(headlessState));
    await headlessManager.getPage(browserContextKey("s1", "ulaq"));
    expect(headlessState.launchOptions[0].headless).toBe(true);
  });

  test("bot ve oturum başına ayrı context açar; oturum kapanınca kapanır", async () => {
    process.env.CLOAKBROWSER_LICENSE_KEY = "test-license-key";
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const open = createBrowserTools(manager).find((t) => t.name === "browser_open")!;

    await open.execute({ url: "https://a.example" }, ctxFor(config, "s1", "bot-a"));
    await open.execute({ url: "https://b.example" }, ctxFor(config, "s1", "bot-b"));
    await open.execute({ url: "https://c.example" }, ctxFor(config, "s2", "bot-a"));

    expect(state.contexts).toHaveLength(3);
    expect(manager.has(browserContextKey("s1", "bot-a"))).toBe(true);
    expect(manager.has(browserContextKey("s1", "bot-b"))).toBe(true);
    expect(manager.has(browserContextKey("s2", "bot-a"))).toBe(true);
    // Tek tarayıcı süreci paylaşılır.
    expect(state.launchOptions).toHaveLength(1);

    await manager.closeSession("s1");
    expect(manager.has(browserContextKey("s1", "bot-a"))).toBe(false);
    expect(manager.has(browserContextKey("s1", "bot-b"))).toBe(false);
    expect(manager.has(browserContextKey("s2", "bot-a"))).toBe(true);
    expect(state.contexts.filter((c) => c.closed)).toHaveLength(2);
    expect(state.browserClosed).toBe(false);

    await manager.closeAll();
    expect(state.contexts.every((c) => c.closed)).toBe(true);
    expect(state.browserClosed).toBe(true);
  });
});

describe("tarayıcı ayarları", () => {
  test("config.yaml browser ve browser_headless okunur/yazılır; geçersizler reddedilir", () => {
    process.env.ULAQ_HOME = home;
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "browser: cloakbrowser",
        "browser_headless: true",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.browser).toBe("cloakbrowser");
    expect(config.browserHeadless).toBe(true);

    saveConfigSettings(config, { browser: "none", browserHeadless: false });
    expect(config.browser).toBe("none");
    expect(config.browserHeadless).toBe(false);
    const written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("browser: none");
    expect(written).toContain("browser_headless: false");

    expect(() => saveConfigSettings(config, { browser: "puppeteer" })).toThrow(/none veya cloakbrowser/);
    expect(() => saveConfigSettings(config, { browserHeadless: "evet" })).toThrow(/true\/false/);
  });

  test("sunucu config payload'ı tarayıcı durumunu döner; lisans değeri sızmaz; screenshot sunulur", async () => {
    delete process.env.CLOAKBROWSER_LICENSE_KEY;
    process.env.ULAQ_HOME = home;
    const config = testConfig(home, work);
    const app: UlaqServer = startServer({
      config,
      port: 0,
      uiDistDir: join(work, "ui-dist"),
      cron: false,
      mcp: false,
    });
    try {
      const initial = await (await fetch(app.url + "/api/config")).json();
      expect(initial.browser).toBe("none");
      expect(initial.browserHeadless).toBe(false);
      expect(initial.browserLicenseConfigured).toBe(false);

      const patched = await (
        await fetch(app.url + "/api/config", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ browser: "cloakbrowser", browserHeadless: true }),
        })
      ).json();
      expect(patched.browser).toBe("cloakbrowser");
      expect(patched.browserHeadless).toBe(true);

      process.env.CLOAKBROWSER_LICENSE_KEY = "super-secret-license";
      const withKey = await (await fetch(app.url + "/api/config")).json();
      expect(withKey.browserLicenseConfigured).toBe(true);
      expect(JSON.stringify(withKey)).not.toContain("super-secret-license");

      mkdirSync(join(home, "screenshots"), { recursive: true });
      writeFileSync(join(home, "screenshots/shot.png"), Buffer.from([1, 2, 3, 4]));
      const shot = await fetch(app.url + "/api/screenshots/shot.png");
      expect(shot.status).toBe(200);
      expect(shot.headers.get("content-type")).toBe("image/png");
      expect((await shot.arrayBuffer()).byteLength).toBe(4);
      expect((await fetch(app.url + "/api/screenshots/yok.png")).status).toBe(404);
      expect((await fetch(app.url + "/api/screenshots/..%2F..%2Fconfig.yaml")).status).toBe(404);
    } finally {
      app.stop();
    }
  });
});
