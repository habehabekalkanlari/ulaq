import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileTools, writeFileTool } from "../tools/files";
import { terminalTool } from "../tools/terminal";
import { parseDuckDuckGoHtml, webSearch, webSearchTool } from "../tools/web-search";
import { createToolRegistry } from "../tools";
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

describe("createToolRegistry", () => {
  test("tüm beklenen tool'lar kayıtlı", () => {
    const registry = createToolRegistry({
      memory: new MemoryStore(home),
      skills: [],
    });
    const names = registry.map((t) => t.name).sort();
    expect(names).toEqual(
      ["list_files", "memory", "read_file", "skill_view", "terminal", "web_search", "write_file", "cron"].sort(),
    );
    const terminal = registry.find((t) => t.name === "terminal")!;
    expect(terminal.requiresApproval).toBe(true);
  });
});
