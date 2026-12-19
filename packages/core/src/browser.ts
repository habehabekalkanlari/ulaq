import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UlaqConfig } from "./config";
import type { ToolContext, ToolDef, ToolResult } from "./types";

export interface BrowserLaunchOptions {
  headless: boolean;
  humanize: boolean;
  licenseKey: string;
}

export type BrowserLauncher = (opts: BrowserLaunchOptions) => Promise<any>;

interface ContextEntry {
  context: any;
  page: any;
}

const MAX_TEXT = 8000;
const MAX_READ_TEXT = 30000;
const NAV_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;

/** Lisans anahtarını yalnızca ortam değişkeninden okur; yoksa anlaşılır hata verir. */
export function browserLicenseKey(env: Record<string, string | undefined> = process.env): string {
  const key = (env.CLOAKBROWSER_LICENSE_KEY ?? "").trim();
  if (!key) {
    throw new Error(
      "CloakBrowser lisans anahtarı yok. CLOAKBROWSER_LICENSE_KEY ortam değişkenini ayarlayın (ücretsiz anahtar: https://cloakbrowser.dev/free).",
    );
  }
  return key;
}

async function defaultLauncher(opts: BrowserLaunchOptions): Promise<any> {
  const moduleName = "cloakbrowser";
  let mod: any;
  try {
    mod = await import(moduleName);
  } catch {
    throw new Error(
      "CloakBrowser paketi yüklü değil. Kurun: bun add cloakbrowser (veya npm install cloakbrowser).",
    );
  }
  const launch = mod?.launch ?? mod?.default?.launch;
  if (typeof launch !== "function") {
    throw new Error("CloakBrowser paketi launch fonksiyonu sunmuyor.");
  }
  return launch({ headless: opts.headless, humanize: true, licenseKey: opts.licenseKey });
}

/** Oturum + bot başına ayrı context anahtarı. */
export function browserContextKey(sessionId: string, botId?: string | null): string {
  return `${sessionId}:${botId || "ulaq"}`;
}

function maskSecret(message: string): string {
  const key = (process.env.CLOAKBROWSER_LICENSE_KEY ?? "").trim();
  return key ? message.split(key).join("***") : message;
}

/**
 * CloakBrowser tabanlı tarayıcı yöneticisi.
 * Tek bir tarayıcı süreci açar; her oturum/bot için ayrı Playwright context tutar.
 * Oturum kapanınca ilgili context kapatılır.
 */
export class BrowserManager {
  private browser: any | null = null;
  private launching: Promise<any> | null = null;
  private entries = new Map<string, ContextEntry>();

  constructor(
    private config: UlaqConfig,
    private launcher: BrowserLauncher = defaultLauncher,
  ) {}

  private async ensureBrowser(): Promise<any> {
    if (this.browser) return this.browser;
    if (!this.launching) {
      const licenseKey = browserLicenseKey();
      const headless = Boolean(this.config.browserHeadless);
      this.launching = this.launcher({ headless, humanize: true, licenseKey })
        .then((b) => {
          this.browser = b;
          return b;
        })
        .finally(() => {
          this.launching = null;
        });
    }
    return this.launching;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  activeKeys(): string[] {
    return [...this.entries.keys()];
  }

  async getPage(key: string): Promise<any> {
    const existing = this.entries.get(key);
    if (existing) return existing.page;
    const browser = await this.ensureBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();
    this.entries.set(key, { context, page });
    return page;
  }

  getExistingPage(key: string): any | null {
    return this.entries.get(key)?.page ?? null;
  }

  async closeKey(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    try {
      await entry.context?.close?.();
    } catch {
      /* context zaten kapanmış olabilir */
    }
  }

  /** Oturuma ait tüm bot context'lerini kapatır. */
  async closeSession(sessionId: string): Promise<void> {
    const keys = this.activeKeys().filter(
      (key) => key === sessionId || key.startsWith(`${sessionId}:`),
    );
    for (const key of keys) await this.closeKey(key);
  }

  async closeAll(): Promise<void> {
    const keys = this.activeKeys();
    for (const key of keys) await this.closeKey(key);
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      try {
        await browser.close?.();
      } catch {
        /* tarayıcı zaten kapanmış olabilir */
      }
    }
  }
}

const managers = new WeakMap<UlaqConfig, BrowserManager>();

/** Config nesnesine bağlı paylaşılan tarayıcı yöneticisi. */
export function getBrowserManager(config: UlaqConfig, launcher?: BrowserLauncher): BrowserManager {
  if (launcher) return new BrowserManager(config, launcher);
  let manager = managers.get(config);
  if (!manager) {
    manager = new BrowserManager(config);
    managers.set(config, manager);
  }
  return manager;
}

function truncate(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).trimEnd() + "…";
}

async function pageTitle(page: any): Promise<string> {
  try {
    return String((await page.title?.()) ?? "").trim();
  } catch {
    return "";
  }
}

function pageUrl(page: any): string {
  try {
    return String(page.url?.() ?? "");
  } catch {
    return "";
  }
}

async function pageText(page: any, maxChars: number, selector?: string): Promise<string> {
  let text = "";
  try {
    if (selector) {
      const locator = page.locator?.(selector)?.first?.();
      if (locator && typeof locator.innerText === "function") {
        text = String((await locator.innerText({ timeout: ACTION_TIMEOUT_MS })) ?? "");
      } else if (typeof page.innerText === "function") {
        text = String((await page.innerText(selector, { timeout: ACTION_TIMEOUT_MS })) ?? "");
      }
    } else if (typeof page.evaluate === "function") {
      text = String(
        (await page.evaluate(() => (document.body ? document.body.innerText : ""))) ?? "",
      );
    } else if (typeof page.innerText === "function") {
      text = String((await page.innerText("body")) ?? "");
    }
  } catch (err) {
    throw new Error(`Sayfa metni okunamadı: ${(err as Error).message}`);
  }
  return truncate(text, maxChars);
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("url gerekli");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Geçersiz URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Yalnızca http(s) URL'leri açılabilir.");
  }
  return parsed.toString();
}

function errorResult(err: unknown, summary = "tarayıcı hatası"): ToolResult {
  const message = maskSecret(err instanceof Error ? err.message : String(err));
  return { output: `Tarayıcı hatası: ${message}`, isError: true, summary };
}

async function requirePage(manager: BrowserManager, ctx: ToolContext): Promise<any> {
  const key = browserContextKey(ctx.sessionId, ctx.botId);
  const page = manager.getExistingPage(key);
  if (!page) {
    throw new Error("Açık bir sayfa yok. Önce browser_open ile bir sayfa açın.");
  }
  return page;
}

/**
 * Tarayıcı tool'larını üretir. Yalnızca config.browser === "cloakbrowser" iken
 * registry'ye eklenir; aksi halde model bu tool'ları hiç görmez.
 */
export function createBrowserTools(manager?: BrowserManager, launcher?: BrowserLauncher): ToolDef[] {
  const managerFor = (ctx: ToolContext): BrowserManager => {
    if (ctx.config.browser !== "cloakbrowser") {
      throw new Error(
        "Tarayıcı aracı kapalı. Ayarlarda Tarayıcı olarak cloakbrowser seçin.",
      );
    }
    if (manager) return manager;
    return getBrowserManager(ctx.config, launcher);
  };

  const browserOpen: ToolDef = {
    name: "browser_open",
    description:
      "Open a URL in the session's browser and return the page title, final URL and a short text preview. Does not require approval.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Açılacak http(s) URL" },
      },
      required: ["url"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const url = normalizeUrl(String(args.url ?? ""));
        const page = await managerFor(ctx).getPage(browserContextKey(ctx.sessionId, ctx.botId));
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
        const title = await pageTitle(page);
        const finalUrl = pageUrl(page) || url;
        const preview = await pageText(page, 1200);
        const lines = [`Sayfa açıldı: ${title || "(başlıksız)"}`, `URL: ${finalUrl}`];
        if (preview) lines.push("", preview);
        return { output: lines.join("\n"), summary: `açıldı: ${title || finalUrl}` };
      } catch (err) {
        return errorResult(err, "browser_open hatası");
      }
    },
  };

  const browserRead: ToolDef = {
    name: "browser_read",
    description:
      "Read the visible text of the current page (optionally inside a CSS selector). Does not require approval.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "İsteğe bağlı CSS seçici" },
        max_chars: {
          type: "integer",
          description: `Maksimum karakter (varsayılan ${MAX_TEXT}, en fazla ${MAX_READ_TEXT})`,
        },
      },
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const page = await requirePage(managerFor(ctx), ctx);
        const requested = Number(args.max_chars ?? MAX_TEXT);
        const maxChars = Number.isFinite(requested)
          ? Math.min(MAX_READ_TEXT, Math.max(200, Math.floor(requested)))
          : MAX_TEXT;
        const selector = typeof args.selector === "string" && args.selector.trim()
          ? args.selector.trim()
          : undefined;
        const title = await pageTitle(page);
        const url = pageUrl(page);
        const text = await pageText(page, maxChars, selector);
        const output = [
          `Başlık: ${title || "(başlıksız)"}`,
          `URL: ${url}`,
          "",
          text || "(sayfada metin yok)",
        ].join("\n");
        return { output, summary: `okundu: ${title || url}` };
      } catch (err) {
        return errorResult(err, "browser_read hatası");
      }
    },
  };

  const browserClick: ToolDef = {
    name: "browser_click",
    description:
      "Click an element on the current page by CSS selector. Requires user approval in ask mode.",
    requiresApproval: true,
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Tıklanacak öğenin CSS seçicisi" },
      },
      required: ["selector"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const selector = String(args.selector ?? "").trim();
        if (!selector) return { output: "selector gerekli.", isError: true, summary: "browser_click: selector yok" };
        const page = await requirePage(managerFor(ctx), ctx);
        const locator = page.locator?.(selector)?.first?.();
        if (locator && typeof locator.click === "function") {
          await locator.click({ timeout: ACTION_TIMEOUT_MS });
        } else if (typeof page.click === "function") {
          await page.click(selector, { timeout: ACTION_TIMEOUT_MS });
        } else {
          throw new Error("Sayfa tıklama işlemini desteklemiyor.");
        }
        const title = await pageTitle(page);
        const url = pageUrl(page);
        return {
          output: `Tıklandı: ${selector}\nBaşlık: ${title || "(başlıksız)"}\nURL: ${url}`,
          summary: `tıklandı: ${selector}`,
        };
      } catch (err) {
        return errorResult(err, "browser_click hatası");
      }
    },
  };

  const browserType: ToolDef = {
    name: "browser_type",
    description:
      "Fill a form field on the current page by CSS selector; optionally press Enter. Requires user approval in ask mode.",
    requiresApproval: true,
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Form alanının CSS seçicisi" },
        text: { type: "string", description: "Yazılacak metin" },
        submit: { type: "boolean", description: "Yazdıktan sonra Enter'a bas (varsayılan false)" },
      },
      required: ["selector", "text"],
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const selector = String(args.selector ?? "").trim();
        if (!selector) return { output: "selector gerekli.", isError: true, summary: "browser_type: selector yok" };
        if (typeof args.text !== "string") {
          return { output: "text metin olmalı.", isError: true, summary: "browser_type: text yok" };
        }
        const text = args.text;
        const page = await requirePage(managerFor(ctx), ctx);
        const locator = page.locator?.(selector)?.first?.();
        if (locator && typeof locator.fill === "function") {
          await locator.fill(text, { timeout: ACTION_TIMEOUT_MS });
          if (args.submit === true && typeof locator.press === "function") {
            await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS });
          }
        } else if (typeof page.fill === "function") {
          await page.fill(selector, text, { timeout: ACTION_TIMEOUT_MS });
          if (args.submit === true && typeof page.press === "function") {
            await page.press(selector, "Enter", { timeout: ACTION_TIMEOUT_MS });
          }
        } else {
          throw new Error("Sayfa form doldurmayı desteklemiyor.");
        }
        const title = await pageTitle(page);
        const url = pageUrl(page);
        return {
          output: `Yazıldı: ${selector}${args.submit === true ? " (Enter)" : ""}\nBaşlık: ${title || "(başlıksız)"}\nURL: ${url}`,
          summary: `yazıldı: ${selector}`,
        };
      } catch (err) {
        return errorResult(err, "browser_type hatası");
      }
    },
  };

  const browserScreenshot: ToolDef = {
    name: "browser_screenshot",
    description:
      "Take a PNG screenshot of the current page, save it under ~/.ulaq/screenshots/ and show it in the chat. Does not require approval.",
    parameters: {
      type: "object",
      properties: {
        full_page: { type: "boolean", description: "Tüm sayfayı yakala (varsayılan false)" },
      },
    },
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const page = await requirePage(managerFor(ctx), ctx);
        const fullPage = args.full_page === true || args.fullPage === true;
        const data = await page.screenshot({ fullPage });
        if (!data) throw new Error("Ekran görüntüsü boş döndü.");
        const dir = join(ctx.config.home, "screenshots");
        mkdirSync(dir, { recursive: true });
        const filename = `browser-${Date.now()}-${randomUUID().slice(0, 8)}.png`;
        const abs = join(dir, filename);
        writeFileSync(abs, typeof data === "string" ? Buffer.from(data, "base64") : data);
        const url = `/api/screenshots/${filename}`;
        return {
          output: `Ekran görüntüsü kaydedildi: ${abs}\nscreenshot: ${url}`,
          summary: `ekran görüntüsü: ${filename}`,
        };
      } catch (err) {
        return errorResult(err, "browser_screenshot hatası");
      }
    },
  };

  return [browserOpen, browserRead, browserClick, browserType, browserScreenshot];
}
