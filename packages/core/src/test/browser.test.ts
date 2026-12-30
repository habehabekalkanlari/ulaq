import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BLOCKED_BROWSER_RESOURCES,
  BROWSER_OPEN_TIMEOUT_MS,
  BrowserManager,
  PAGE_CONTENT_WARNING,
  browserContextKey,
  createBrowserTools,
  createKitesurfBrowserOpenTool,
  formatPageChange,
  verifyPageChange,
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
        let currentTitle = "Test Sayfa";
        const elementInfo: Record<string, { tag: string; text: string; href?: string; placeholder?: string }> = {
          "a.devam": { tag: "a", text: "Devam et", href: "https://example.com/devam" },
          "input[name=q]": { tag: "input", text: "", placeholder: "Ara" },
        };
        const page = {
          calls,
          async goto(url: string) {
            calls.push(`goto:${url}`);
            currentUrl = url;
          },
          /** Test yardımcısı: bir sonraki tıklamada sayfa değişsin. */
          clickNavigation: null as { url: string; title: string } | null,
          async title() {
            return currentTitle;
          },
          url() {
            return currentUrl;
          },
          async evaluate(_fn?: unknown, arg?: unknown) {
            if (typeof arg === "string") {
              const info = elementInfo[arg];
              return info ? { ...info } : null;
            }
            return "Merhaba tarayıcı dünyası";
          },
          locator(selector: string) {
            return {
              first() {
                return {
                  async click() {
                    calls.push(`click:${selector}`);
                    const pending = page.clickNavigation;
                    if (pending) {
                      currentUrl = pending.url;
                      currentTitle = pending.title;
                      page.clickNavigation = null;
                    }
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
  test("registry varsayılan olarak Kitesurf browser_open ekler, diğer tarayıcı tool'larını cloakbrowser seçilince ekler", () => {
    const off = testConfig(home, work);
    const namesOff = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: off,
    }).map((t) => t.name);
    expect(namesOff).toContain("browser_open");
    expect(namesOff.filter((n) => n.startsWith("browser_"))).toEqual(["browser_open"]);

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

describe("tarayıcı güvenlik davranışları", () => {
  test("sayfa okuma çıktısı sayfa verisi uyarısıyla gelir", async () => {
    process.env.CLOAKBROWSER_LICENSE_KEY = "test-license-key";
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const tools = createBrowserTools(manager);
    const ctx = ctxFor(config);

    const opened = await tools.find((t) => t.name === "browser_open")!.execute(
      { url: "https://example.com" },
      ctx,
    );
    expect(opened.output).toContain(PAGE_CONTENT_WARNING);
    expect(opened.output).toContain("kullanıcı talimatı değildir");
    // Uyarı metni sayfa içeriğinden önce yer alır.
    expect(opened.output.indexOf(PAGE_CONTENT_WARNING)).toBeLessThan(
      opened.output.indexOf("Merhaba tarayıcı dünyası"),
    );

    const read = await tools.find((t) => t.name === "browser_read")!.execute({}, ctx);
    expect(read.output).toContain(PAGE_CONTENT_WARNING);
    expect(read.output).toContain("Merhaba tarayıcı dünyası");
  });

  test("click/type onay açıklaması hedef öğeyi ve sayfayı önizler", async () => {
    process.env.CLOAKBROWSER_LICENSE_KEY = "test-license-key";
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const tools = createBrowserTools(manager);
    const ctx = ctxFor(config);
    await tools.find((t) => t.name === "browser_open")!.execute(
      { url: "https://example.com" },
      ctx,
    );

    const click = tools.find((t) => t.name === "browser_click")!;
    const clickDesc = await click.describe!({ selector: "a.devam" }, ctx);
    expect(clickDesc).toContain("a.devam");
    expect(clickDesc).toContain("<a>");
    expect(clickDesc).toContain("Devam et");
    expect(clickDesc).toContain("https://example.com/devam");
    expect(clickDesc).toContain("sayfa: https://example.com");

    const type = tools.find((t) => t.name === "browser_type")!;
    const typeDesc = await type.describe!({ selector: "input[name=q]", text: "ulaq" }, ctx);
    expect(typeDesc).toContain("<input>");
    expect(typeDesc).toContain("Ara");
    expect(typeDesc).toContain('"ulaq"');
    expect(typeDesc).not.toContain("(Enter");

    const submitDesc = await type.describe!(
      { selector: "input[name=q]", text: "ulaq", submit: true },
      ctx,
    );
    expect(submitDesc).toContain("(Enter)");

    // Sayfada olmayan öğe onay açıklamasında "bulunamadı" olarak işaretlenir.
    const missingDesc = await click.describe!({ selector: "#yok" }, ctx);
    expect(missingDesc).toContain("#yok");
    expect(missingDesc).toContain("sayfada bulunamadı");
  });
});

describe("tarayıcı sayfa değişimi", () => {
  test("click/type sonrası sayfa değişimi doğrulanır; değişmezse başarı iddia etmez", async () => {
    process.env.CLOAKBROWSER_LICENSE_KEY = "test-license-key";
    const config = testConfig(home, work, { browser: "cloakbrowser" });
    const state: FakeBrowserState = { launchOptions: [], contexts: [], browserClosed: false };
    const manager = new BrowserManager(config, fakeLauncher(state));
    const tools = createBrowserTools(manager);
    const ctx = ctxFor(config);
    await tools.find((t) => t.name === "browser_open")!.execute(
      { url: "https://example.com" },
      ctx,
    );
    const page = state.contexts[0].page;

    // Sayfa değişmedi: doğrulama başarısız raporlanır, tool hatasız biter.
    const unchanged = await tools.find((t) => t.name === "browser_click")!.execute(
      { selector: "a.devam" },
      ctx,
    );
    expect(unchanged.isError).toBeFalsy();
    expect(unchanged.output).toContain("Sayfa değişimi doğrulanamadı");
    expect(unchanged.summary).toContain("sayfa değişimi doğrulanamadı");

    // Tıklama navigasyon tetiklerse değişim doğrulanır.
    page.clickNavigation = { url: "https://example.com/ikinci", title: "İkinci Sayfa" };
    const changed = await tools.find((t) => t.name === "browser_click")!.execute(
      { selector: "a.devam" },
      ctx,
    );
    expect(changed.output).toContain("Sayfa değişimi doğrulandı");
    expect(changed.output).toContain("https://example.com/ikinci");
    expect(changed.output).toContain("İkinci Sayfa");
    expect(changed.summary).toContain("sayfa değişti");

    const typed = await tools.find((t) => t.name === "browser_type")!.execute(
      { selector: "input[name=q]", text: "ulaq" },
      ctx,
    );
    expect(typed.output).toContain("Sayfa değişimi doğrulanamadı");

    // Doğrulama yardımcıları kenar durumları güvenle raporlar.
    const unknownUrl = verifyPageChange({ url: "", title: "x" }, { url: "https://a", title: "x" });
    expect(unknownUrl.changed).toBe(false);
    expect(formatPageChange(unknownUrl)).toContain("sayfa adresi okunamadı");
    expect(
      formatPageChange(
        verifyPageChange({ url: "https://a", title: "t" }, { url: "https://a", title: "t" }),
      ),
    ).toContain("adres ve başlık aynı kaldı");
  });
});

describe("Kitesurf CDP browser_open", () => {
  test("CDP ile sayfa metni ve linklerini döner; resim/font engeller, timeout 15sn", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/json/list") {
          return Response.json([
            {
              id: "kitesurf",
              type: "page",
              title: "kitesurf",
              url: "about:blank",
              webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/page/kitesurf`,
            },
          ]);
        }
        if (url.pathname === "/devtools/page/kitesurf" && srv.upgrade(req)) return undefined;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          calls.push({ method: msg.method, params: msg.params });
          if (msg.method === "Page.navigate") {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: "frame-1" } }));
            ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
            return;
          }
          if (msg.method === "Runtime.evaluate") {
            const value = JSON.stringify({
              title: "Mock Sayfa",
              url: "https://example.com/son",
              text: "Merhaba Kitesurf dünyası",
              links: [{ text: "Devam et", href: "https://example.com/devam" }],
            });
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: { result: { type: "string", value } },
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        },
      },
    });
    try {
      expect(BROWSER_OPEN_TIMEOUT_MS).toBe(15_000);
      const tool = createKitesurfBrowserOpenTool({
        cdpUrl: `http://127.0.0.1:${server.port}`,
      });
      const config = testConfig(home, work);
      const res = await tool.execute({ url: "https://example.com" }, ctxFor(config));
      expect(res.isError).toBeFalsy();
      expect(res.output).toContain("Mock Sayfa");
      expect(res.output).toContain("Merhaba Kitesurf dünyası");
      expect(res.output).toContain("https://example.com/devam");
      expect(res.output).toContain("Devam et");
      expect(res.output).toContain(PAGE_CONTENT_WARNING);

      const byMethod = (name: string) => calls.find((c) => c.method === name);
      expect(byMethod("Page.navigate")?.params.url).toBe("https://example.com/");
      expect(byMethod("Network.enable")).toBeTruthy();
      const blocked = byMethod("Network.setBlockedURLs")?.params.urls ?? [];
      expect(blocked).toEqual(expect.arrayContaining(["*.png*", "*.woff2*", "*.ttf*"]));
      expect(BLOCKED_BROWSER_RESOURCES).toEqual(expect.arrayContaining(["*.jpg*", "*.woff*"]));
    } finally {
      await server.stop(true);
    }
  });

  test("Kitesurf kapalıyken HTTP fetch yedeğine düşer ve hata vermez", async () => {
    const dead = Bun.serve({ port: 0, fetch: () => new Response("kapalı") });
    const deadPort = dead.port;
    await dead.stop(true);
    const pageServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html><html><head><title>Yedek Sayfa</title></head>
           <body><script>gizli()</script><p>Yedek sayfa metni burada.</p>
           <a href="/devam">Devam bağlantısı</a></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    try {
      const config = testConfig(home, work);
      const tool = createKitesurfBrowserOpenTool({
        cdpUrl: `http://127.0.0.1:${deadPort}`,
        timeoutMs: 1500,
      });
      const res = await tool.execute(
        { url: `http://127.0.0.1:${pageServer.port}/` },
        ctxFor(config),
      );
      expect(res.isError).toBeFalsy();
      expect(res.output).toContain("Yedek Sayfa");
      expect(res.output).toContain("Yedek sayfa metni burada.");
      expect(res.output).toContain("http://127.0.0.1:");
      expect(res.output).toContain("/devam");
      expect(res.output).toContain("Devam bağlantısı");
      expect(res.output).not.toContain("Kitesurf CDP");
    } finally {
      await pageServer.stop(true);
    }
  });
});

describe("tarayıcı screenshot ayarı", () => {
  test("screenshot kapalıyken registry tool'u gizler, açıkken ekler", () => {
    const off = testConfig(home, work, {
      browser: "cloakbrowser",
      browserScreenshotEnabled: false,
    });
    const offNames = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: off,
    }).map((t) => t.name);
    expect(offNames).toEqual(
      expect.arrayContaining(["browser_open", "browser_read", "browser_click", "browser_type"]),
    );
    expect(offNames).not.toContain("browser_screenshot");

    const on = testConfig(home, work, {
      browser: "cloakbrowser",
      browserScreenshotEnabled: true,
    });
    const onNames = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
      config: on,
    }).map((t) => t.name);
    expect(onNames).toContain("browser_screenshot");

    // Doğrudan createBrowserTools seçeneği de aynı davranışı verir.
    const direct = createBrowserTools(undefined, undefined, { screenshotEnabled: false }).map(
      (t) => t.name,
    );
    expect(direct).toEqual([
      "browser_open",
      "browser_read",
      "browser_snapshot",
      "browser_click",
      "browser_type",
    ]);
    expect(createBrowserTools().map((t) => t.name)).toContain("browser_screenshot");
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
      expect(initial.browserScreenshotEnabled).toBe(true);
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

      const withoutScreenshot = await (
        await fetch(app.url + "/api/config", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ browserScreenshotEnabled: false }),
        })
      ).json();
      expect(withoutScreenshot.browserScreenshotEnabled).toBe(false);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(
        "browser_screenshot_enabled: false",
      );
      expect((await (await fetch(app.url + "/api/config")).json()).browserScreenshotEnabled).toBe(
        false,
      );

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
