import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileTools, writeFileTool } from "../tools/files";
import { terminalTool } from "../tools/terminal";
import { parseDuckDuckGoHtml, webSearch, webSearchTool } from "../tools/web-search";
import { createSettingsTool, createToolRegistry } from "../tools";
import { loadConfig } from "../config";
import { MemoryStore } from "../memory";
import { tempDir, testConfig } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
let ctx: any;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  ctx = {
    cwd: work,
    sessionId: "s1",
    config: testConfig(home, work),
    requestApproval: async () => ({ approved: false }),
  };
});
afterEach(() => cleanup());

const byName = (name: string) => fileTools().find((t) => t.name === name)!;

describe("dosya tool'ları", () => {
  test("write_file yazar, üst klasörleri açar ve artifact döner", async () => {
    expect(writeFileTool.name).toBe("write_file");
    const res = await writeFileTool.execute({ path: "alt/klasor/not.txt", content: "merhaba\nikinci satır" }, ctx);
    expect(res.isError).toBeFalsy();
    const target = join(work, "alt/klasor/not.txt");
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("merhaba\nikinci satır");
    expect(res.artifact).toEqual({ path: target, content: "merhaba\nikinci satır", kind: "file" });
    expect(res.summary).toContain("not.txt");
  });

  test("read_file satır aralığı, kısaltma ve birleşik yollar", async () => {
    mkdirSync(join(work, "src"), { recursive: true });
    writeFileSync(join(work, "src/a.txt"), Array.from({ length: 10 }, (_, i) => `satır ${i + 1}`).join("\n"));
    const read = byName("read_file");

    const all = await read.execute({ path: "src/a.txt" }, ctx);
    expect(all.output).toContain("satır 1");
    expect(all.output).toContain("satır 10");

    const slice = await read.execute({ path: "src/a.txt", offset: 3, limit: 2 }, ctx);
    expect(slice.output).toContain("satır 3\nsatır 4");
    expect(slice.output).not.toContain("satır 5");
    expect(slice.output).toContain("offset=5");

    const abs = await read.execute({ path: join(work, "src/a.txt"), limit: 1 }, ctx);
    expect(abs.output).toContain("satır 1");

    const missing = await read.execute({ path: "yok.txt" }, ctx);
    expect(missing.isError).toBe(true);

    const dir = await read.execute({ path: "src" }, ctx);
    expect(dir.isError).toBe(true);
    expect(dir.output).toContain("list_files");
  });

  test("list_files derinlik, sıralama ve node_modules atlama", async () => {
    mkdirSync(join(work, "src/alt"), { recursive: true });
    mkdirSync(join(work, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(work, ".git"), { recursive: true });
    writeFileSync(join(work, "README.md"), "x");
    writeFileSync(join(work, "src/a.ts"), "x");
    writeFileSync(join(work, "src/alt/b.ts"), "x");
    writeFileSync(join(work, "node_modules/pkg/index.js"), "x");
    const list = byName("list_files");

    const shallow = await list.execute({}, ctx);
    const lines = shallow.output.split("\n");
    expect(lines).toContain("README.md");
    expect(lines).toContain("src/");
    expect(lines).not.toContain("src/a.ts"); // varsayılan derinlik 1: sadece kök seviye
    expect(shallow.output).not.toContain("node_modules");
    expect(shallow.output).not.toContain(".git");

    const deep = await list.execute({ path: ".", depth: 2 }, ctx);
    expect(deep.output).toContain("src/a.ts");
    expect(deep.output).toContain("src/alt/");
    expect(deep.output).not.toContain("src/alt/b.ts");

    const deeper = await list.execute({ path: ".", depth: 3 }, ctx);
    expect(deeper.output).toContain("src/alt/b.ts");

    const missing = await list.execute({ path: "yok" }, ctx);
    expect(missing.isError).toBe(true);

    const file = await list.execute({ path: "README.md" }, ctx);
    expect(file.isError).toBe(true);
  });
});

describe("terminal tool", () => {
  test("onay gerektirir ve komutu çalıştırıp çıktı döner", async () => {
    expect(terminalTool.requiresApproval).toBe(true);
    const ok = await terminalTool.execute({ command: "echo merhaba-ulaq" }, ctx);
    expect(ok.isError).toBe(false);
    expect(ok.output).toContain("exit_code: 0");
    expect(ok.output).toContain("merhaba-ulaq");
    expect(ok.summary).toContain("echo merhaba-ulaq");
  });

  test("stderr ve sıfır olmayan çıkış kodu hata olarak raporlanır", async () => {
    const res = await terminalTool.execute({ command: "echo hata >&2; exit 3" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("exit_code: 3");
    expect(res.output).toContain("hata");
  });

  test("cwd parametresi kullanılır", async () => {
    mkdirSync(join(work, "sub"), { recursive: true });
    const res = await terminalTool.execute({ command: "pwd", cwd: "sub" }, ctx);
    expect(res.output).toContain(join(work, "sub"));
  });

  test("zaman aşımında komut sonlandırılır", async () => {
    const start = Date.now();
    const res = await terminalTool.execute({ command: "sleep 5", timeout_ms: 1000 }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("zaman aşımı");
    expect(Date.now() - start).toBeLessThan(4000);
  }, 10000);

  test("boş komut hata verir", async () => {
    const res = await terminalTool.execute({ command: "   " }, ctx);
    expect(res.isError).toBe(true);
  });
});

describe("web_search", () => {
  const html = `
<html><body>
<div class="result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs&rut=abc">Bun <b>Docs</b> &amp; Guide</a>
  <a class="result__snippet" href="x">Bun is a fast JavaScript <b>runtime</b> &amp; toolkit.</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.com/page">Example page</a>
  <div class="result__snippet">Second <i>snippet</i> here</div>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://third.example/">Third</a>
</div>
</body></html>`;

  test("DuckDuckGo HTML ayrıştırıcı başlık, yönlendirme URL'si ve snippet çıkarır", () => {
    const hits = parseDuckDuckGoHtml(html);
    expect(hits).toHaveLength(3);
    expect(hits[0]).toEqual({
      title: "Bun Docs & Guide",
      url: "https://bun.sh/docs",
      snippet: "Bun is a fast JavaScript runtime & toolkit.",
    });
    expect(hits[1].url).toBe("https://example.com/page");
    expect(hits[1].snippet).toBe("Second snippet here");
    expect(hits[2].url).toBe("https://third.example/");
    expect(parseDuckDuckGoHtml(html, 1)).toHaveLength(1);
    expect(parseDuckDuckGoHtml("<html>boş</html>")).toEqual([]);
  });

  test("tool, fetch sonucunu biçimlendirir", async () => {
    const originalFetch = globalThis.fetch;
    let calledUrl = "";
    globalThis.fetch = (async (input: any) => {
      calledUrl = String(input);
      return new Response(html, { headers: { "content-type": "text/html" } });
    }) as any;
    try {
      const res = await webSearchTool.execute({ query: "bun docs", limit: 2 }, ctx);
      expect(res.isError).toBeFalsy();
      expect(calledUrl).toContain("html.duckduckgo.com/html/?q=bun%20docs");
      expect(res.output).toContain("1. Bun Docs & Guide");
      expect(res.output).toContain("https://bun.sh/docs");
      expect(res.output).not.toContain("Third");
      expect(res.summary).toContain("2 sonuç");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("ağ hatası isError ile döner ve boş sorgu reddedilir", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("ağ yok");
    }) as any;
    try {
      const res = await webSearchTool.execute({ query: "x" }, ctx);
      expect(res.isError).toBe(true);
      expect(res.output).toContain("ağ yok");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect((await webSearchTool.execute({ query: "  " }, ctx)).isError).toBe(true);
  });

  test("search_url (SearXNG) tanımlıysa JSON API kullanılır", async () => {
    const originalFetch = globalThis.fetch;
    let calledUrl = "";
    globalThis.fetch = (async (input: any) => {
      calledUrl = String(input);
      return new Response(
        JSON.stringify({ results: [{ title: "S", url: "https://s.example", content: "özet" }] }),
        { headers: { "content-type": "application/json" } },
      );
    }) as any;
    try {
      ctx.config.searchUrl = "http://localhost:8888/";
      const hits = await webSearch("ulaq test", { searchUrl: ctx.config.searchUrl });
      expect(calledUrl).toBe("http://localhost:8888/search?q=ulaq%20test&format=json");
      expect(hits).toEqual([{ title: "S", url: "https://s.example", snippet: "özet" }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("settings tool", () => {
  const ctxWith = (config: any) => ({
    cwd: work,
    sessionId: "s1",
    config,
    requestApproval: async () => ({ approved: false }),
  });

  test("model, öğrenme, bağlam sınırı ve onay modunu doğrular/yazar; yorumları ve ${ENV} korur, sırları göstermez", async () => {
    const savedHome = process.env.ULAQ_HOME;
    const savedKey = process.env.TEST_KEY;
    const savedTg = process.env.ULAQ_TG_SECRET;
    process.env.ULAQ_HOME = home;
    process.env.TEST_KEY = "cok-gizli-api-anahtari";
    process.env.ULAQ_TG_SECRET = "cok-gizli-telegram-token";
    try {
      writeFileSync(
        join(home, "config.yaml"),
        [
          "# korunacak kullanıcı yorumu",
          "base_url: http://x/v1",
          "model: ana",
          "api_key: ${TEST_KEY}",
          "learning: true",
          "context_limit: 8192",
          "approval_mode: auto",
          "models:",
          "  - id: ana",
          "    base_url: http://x/v1",
          "    model: ana-1",
          "  - id: freepi",
          "    label: FreePi",
          "    base_url: http://x/v1",
          "    model: freepi-1",
          "telegram:",
          "  token: ${ULAQ_TG_SECRET}",
          "  allowed_users: [123]",
          "mcp_servers:",
          "  - name: gizli-mcp",
          "    command: node",
          "    args: [server.js]",
          "    env:",
          "      SECRET_TOKEN: gizli-env-degeri",
          "",
        ].join("\n"),
      );
      const config = loadConfig({ cwd: work });
      const tool = createSettingsTool();
      expect(tool.name).toBe("settings");
      const ctx = ctxWith(config);

      const res = await tool.execute(
        {
          action: "update",
          model: "freepi",
          learning: false,
          contextLimit: 100000,
          approvalMode: "ask",
        },
        ctx,
      );
      expect(res.isError).toBeFalsy();
      expect(res.output).toContain("model");
      expect(res.output).toContain("ana → freepi");
      expect(res.output).toContain("learning");
      expect(res.output).toContain("true → false");
      expect(res.output).toContain("context_limit");
      expect(res.output).toContain("8192 → 100000");
      expect(res.output).toContain("approval_mode");
      expect(res.output).toContain("auto → ask");

      expect(config.model).toBe("freepi");
      expect(config.learning).toBe(false);
      expect(config.contextLimit).toBe(100000);
      expect(config.approvalMode).toBe("ask");

      const written = readFileSync(join(home, "config.yaml"), "utf8");
      expect(written).toContain("# korunacak kullanıcı yorumu");
      expect(written).toContain("api_key: ${TEST_KEY}");
      expect(written).toContain("token: ${ULAQ_TG_SECRET}");
      expect(written).not.toContain("cok-gizli-api-anahtari");
      expect(written).not.toContain("cok-gizli-telegram-token");
      // Mevcut MCP env değeri dosyada korunur ama araç çıktısına sızmaz.
      expect(written).toContain("gizli-env-degeri");
      expect(written).toContain("model: freepi");
      expect(written).toContain("learning: false");
      expect(written).toContain("context_limit: 100000");
      expect(written).toContain("approval_mode: ask");

      // snake_case takma adları da aynı yola gider
      const snake = await tool.execute(
        { action: "update", context_limit: 120000, compaction_threshold: 0.5 },
        ctx,
      );
      expect(snake.isError).toBeFalsy();
      expect(config.contextLimit).toBe(120000);
      expect(config.compactionThreshold).toBe(0.5);
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("# korunacak kullanıcı yorumu");

      const got = await tool.execute({ action: "get" }, ctx);
      expect(got.isError).toBeFalsy();
      expect(got.output).toContain("freepi");
      expect(got.output).toContain("120000");
      expect(got.output).toContain("modeller:");
      expect(got.output).not.toContain("cok-gizli-api-anahtari");
      expect(got.output).not.toContain("cok-gizli-telegram-token");
      expect(got.output).not.toContain("gizli-env-degeri");
      expect(got.output).not.toContain("api_key");
      expect(got.output).not.toContain("token");
    } finally {
      if (savedHome === undefined) delete process.env.ULAQ_HOME;
      else process.env.ULAQ_HOME = savedHome;
      if (savedKey === undefined) delete process.env.TEST_KEY;
      else process.env.TEST_KEY = savedKey;
      if (savedTg === undefined) delete process.env.ULAQ_TG_SECRET;
      else process.env.ULAQ_TG_SECRET = savedTg;
    }
  });

  test("geçersiz değerleri ve gizli alanları reddeder; dosyayı değiştirmez", async () => {
    const savedHome = process.env.ULAQ_HOME;
    process.env.ULAQ_HOME = home;
    try {
      writeFileSync(
        join(home, "config.yaml"),
        [
          "# yorum",
          "base_url: http://x/v1",
          "model: ana",
          "api_key: ${TEST_KEY}",
          "context_limit: 8192",
          "learning: true",
          "models:",
          "  - id: ana",
          "    base_url: http://x/v1",
          "  - id: freepi",
          "    base_url: http://x/v1",
          "",
        ].join("\n"),
      );
      const config = loadConfig({ cwd: work });
      const before = readFileSync(join(home, "config.yaml"), "utf8");
      const tool = createSettingsTool();
      const ctx = ctxWith(config);

      const attempts: Array<{ args: Record<string, unknown>; contains?: string; notContains?: string }> = [
        { args: { action: "update", api_key: "yeni-sir" }, contains: "okunamaz veya değiştirilemez", notContains: "yeni-sir" },
        { args: { action: "update", apiKeyEnv: "YENI_KEY" }, contains: "okunamaz veya değiştirilemez" },
        { args: { action: "update", token: "token-sir" }, contains: "okunamaz veya değiştirilemez", notContains: "token-sir" },
        { args: { action: "update", telegram: { tokenEnv: "X" } }, contains: "okunamaz veya değiştirilemez" },
        { args: { action: "update", models: [{ id: "x", base_url: "http://x" }] }, contains: "okunamaz veya değiştirilemez" },
        { args: { action: "update", contextLimit: 0 }, contains: "pozitif" },
        { args: { action: "update", compactionThreshold: 2 }, contains: "0 ile 1" },
        { args: { action: "update", approvalMode: "belki" }, contains: "ask, auto veya deny" },
        { args: { action: "update", model: "yok" }, contains: "Bilinmeyen model" },
        { args: { action: "update", baseUrl: "ftp://x" }, contains: "http(s)" },
        { args: { action: "update" }, contains: "alan" },
        { args: { action: "sil" }, contains: "Bilinmeyen" },
      ];
      for (const attempt of attempts) {
        const res = await tool.execute(attempt.args, ctx);
        expect(res.isError).toBe(true);
        if (attempt.contains) expect(res.output).toContain(attempt.contains);
        if (attempt.notContains) expect(res.output).not.toContain(attempt.notContains);
      }
      expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(before);
      expect(config.model).toBe("ana");
      expect(config.contextLimit).toBe(8192);
    } finally {
      if (savedHome === undefined) delete process.env.ULAQ_HOME;
      else process.env.ULAQ_HOME = savedHome;
    }
  });
});

describe("createToolRegistry", () => {
  test("tüm beklenen tool'lar kayıtlı", () => {
    const registry = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
    });
    const names = registry.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "list_files",
        "memory",
        "read_file",
        "skill_view",
        "terminal",
        "web_search",
        "write_file",
        "cron",
        "settings",
        "get_weather",
        "media_control",
        "get_currency",
        "get_time",
        "get_system_status",
        "quick_note",
        "agent_reach",
        "browser_open",
      ].sort(),
    );
    const terminal = registry.find((t) => t.name === "terminal")!;
    expect(terminal.requiresApproval).toBe(true);
  });
});
