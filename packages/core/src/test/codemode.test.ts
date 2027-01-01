import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import { botProfilePath, createBot, getBot, updateBot } from "../bots";
import { MemoryStore } from "../memory";
import { SessionStore } from "../sessions";
import { profileToRole, runSubagent } from "../subagent";
import { applyCodemode, createToolRegistry, filterToolsForProfile } from "../tools";
import {
  CODEMODE_DEFAULT_TIMEOUT_MS,
  CODEMODE_MAX_LOGS,
  CODEMODE_MAX_OUTPUT,
  CODEMODE_MAX_TIMEOUT_MS,
  EXEC_CODE_TOOL,
  buildCodemodeDescription,
  codemodeReadPathError,
  createCodemodeTool,
  isCodemodeSafeTool,
  isSensitiveFile,
  resolveTimeoutMs,
  truncateOutput,
  validateToolArgs,
} from "../tools/codemode";
import { fileTools, writeFileTool } from "../tools/files";
import { agentReachTool } from "../tools/agent-reach";
import { terminalTool } from "../tools/terminal";
import { webSearchTool } from "../tools/web-search";
import type { ToolDef, ToolResult } from "../types";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";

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

/** Test için sahte salt-okunur tool: args'ı geri döner, delay_ms kadar bekler. */
function echoTool() {
  const calls: Array<Record<string, unknown>> = [];
  let active = 0;
  let maxActive = 0;
  const tool: ToolDef = {
    name: "echo",
    readOnly: true,
    description: "Args'ı olduğu gibi geri döner.",
    parameters: {
      type: "object",
      properties: {
        msg: { type: "string", description: "mesaj" },
        delay_ms: { type: "integer", description: "bekleme süresi" },
        upper: { type: "boolean", description: "büyük harf" },
      },
      required: ["msg"],
    },
    async execute(args): Promise<ToolResult> {
      calls.push({ ...args });
      active += 1;
      maxActive = Math.max(maxActive, active);
      const ms = Number(args.delay_ms ?? 0);
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      active -= 1;
      const text = String(args.msg);
      return { output: args.upper ? text.toUpperCase() : text, summary: `echo ${text}` };
    },
  };
  return { tool, calls, maxActive: () => maxActive };
}

/** isError döndüren sahte tool. */
const failTool: ToolDef = {
  name: "fail",
  readOnly: true,
  description: "Her zaman hata döner.",
  parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
  async execute() {
    return { output: "servis yanıt vermedi", isError: true };
  },
};

/** Throw eden sahte tool. */
const boomTool: ToolDef = {
  name: "boom",
  readOnly: true,
  description: "Her zaman patlar.",
  parameters: { type: "object", properties: {} },
  async execute() {
    throw new Error("sunucu çöktü");
  },
};

/** Onay gerektiren sahte tool (gönderme gibi consequential iş). */
const sendTool: ToolDef = {
  name: "send_message",
  description: "Mesaj gönderir.",
  requiresApproval: true,
  parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
  async execute() {
    return { output: "gönderildi" };
  },
};

const mk = (...tools: ToolDef[]) => createCodemodeTool(tools);

async function run(tool: ToolDef, code: string, args: Record<string, unknown> = {}) {
  return tool.execute({ code, ...args }, ctx);
}

describe("exec_code: temel çalışma", () => {
  test("basit kod çalışır, sonuç JSON olarak döner", async () => {
    const tool = mk();
    expect(tool.name).toBe(EXEC_CODE_TOOL);
    expect(tool.requiresApproval).toBeFalsy();
    const res = await run(tool, "return 1 + 2");
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe("3");
    const obj = await run(tool, 'return { ok: true, ad: "ulaq" }');
    expect(obj.output).toBe(JSON.stringify({ ok: true, ad: "ulaq" }));
    const none = await run(tool, "return");
    expect(none.output).toBe("null");
    const arr = await run(tool, "return [1, 2].map(x => x * 2)");
    expect(arr.output).toBe("[2,4]");
  });

  test("kod içinden tool çağrılır, sonuç kullanılır", async () => {
    const echo = echoTool();
    const res = await run(mk(echo.tool), 'const r = await tools.echo({ msg: "merhaba" }); return r.output');
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe('"merhaba"');
    expect(echo.calls).toEqual([{ msg: "merhaba" }]);
    // summary alanı da koda gider
    const sum = await run(mk(echo.tool), 'return (await tools.echo({ msg: "abc" })).summary');
    expect(sum.output).toBe('"echo abc"');
  });

  test("gerçek web_search kod içinden çağrılır, ana process'te çalışır", async () => {
    const html = `<html><body><div class="result"><a class="result__a" href="https://a.example/">A</a><a class="result__snippet">bir</a></div></body></html>`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(html, { headers: { "content-type": "text/html" } })) as any;
    try {
      const res = await run(
        createCodemodeTool([webSearchTool]),
        'const r = await tools.web_search({ query: "bun docs", limit: 1 }); return r.summary',
      );
      expect(res.isError).toBeFalsy();
      expect(res.output).toBe('"1 sonuç: bun docs"');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Promise.all ile 3 tool paralel çağrılır, sonuçlar karışmaz", async () => {
    const echo = echoTool();
    const res = await run(
      mk(echo.tool),
      [
        "const out = await Promise.all([",
        '  tools.echo({ msg: "a", delay_ms: 80 }),',
        '  tools.echo({ msg: "b", delay_ms: 10 }),',
        '  tools.echo({ msg: "c", delay_ms: 40 }),',
        "]);",
        "return out.map(r => r.output);",
      ].join("\n"),
    );
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe('["a","b","c"]');
    expect(echo.maxActive()).toBe(3);
  });

  test("tool hatası (isError) kod içinde catch ile yakalanır", async () => {
    const res = await run(
      mk(failTool),
      'try { await tools.fail({ msg: "x" }); return "yakalanmadı"; } catch (e) { return "yakalandı: " + e.message; }',
    );
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe('"yakalandı: servis yanıt vermedi"');
  });

  test("tool throw ederse kod içinde catch ile yakalanır", async () => {
    const res = await run(
      mk(boomTool),
      'const m = await tools.boom({}).then(() => "ok", e => "yakalandı: " + e.message); return m;',
    );
    expect(res.output).toBe('"yakalandı: sunucu çöktü"');
    // yakalanmayan hata exec_code sonucu olarak isError ile döner
    const uncaught = await run(mk(boomTool), "await tools.boom({}); return 1");
    expect(uncaught.isError).toBe(true);
    expect(uncaught.output).toContain("sunucu çöktü");
  });

  test("beklenmeyen redler worker'ı düşürmez", async () => {
    // await edilmeyen tool çağrısı ve yakalanmamış Promise reddi sonucu bozmaz
    const res = await run(mk(boomTool), 'tools.boom({}); Promise.reject(new Error("serbest")); return 1');
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe("1");
  });

  test("argüman şemaya uymazsa tool çalıştırılmaz, hata döner", async () => {
    const echo = echoTool();
    const tool = mk(echo.tool);
    const missing = await run(tool, 'return await tools.echo({}).then(() => "ok", e => e.message)');
    expect(missing.output).toContain("msg");
    const wrongType = await run(
      tool,
      'return await tools.echo({ msg: "a", delay_ms: "hızlı" }).then(() => "ok", e => e.message)',
    );
    expect(wrongType.output).toContain("delay_ms");
    const notObject = await run(tool, 'return await tools.echo("düz").then(() => "ok", e => e.message)');
    expect(notObject.output).toContain("obje");
    expect(echo.calls).toHaveLength(0);
  });
});

describe("exec_code: console", () => {
  test("console çıktısı sonuçla birlikte logs alanında döner; console yoksa sarmalanmaz", async () => {
    const tool = mk();
    const res = await run(tool, 'console.log("a", { b: 1 }, [1, 2]); console.error("x"); return 42');
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe(JSON.stringify({ result: 42, logs: 'a {"b":1} [1,2]\nx' }));
    const plain = await run(tool, "return 3");
    expect(plain.output).toBe("3");
    expect(plain.output).not.toContain("logs");
    const levels = await run(tool, 'console.warn("w"); console.info("i"); console.debug("d"); return 1');
    expect(JSON.parse(levels.output).logs).toBe("w\ni\nd");
  });

  test("logs en fazla 2000 karakter; toplam çıktı 8000'i aşmaz", async () => {
    const tool = mk();
    const res = await run(tool, 'for (let i = 0; i < 2000; i++) console.log("satır", i); return "ok"');
    const parsed = JSON.parse(res.output);
    expect(parsed.result).toBe("ok");
    expect(parsed.logs.length).toBeLessThanOrEqual(CODEMODE_MAX_LOGS);
    expect(parsed.logs.endsWith("[log kırpıldı]")).toBe(true);
    expect(parsed.logs).toContain("satır 0");
    expect(res.output.length).toBeLessThanOrEqual(CODEMODE_MAX_OUTPUT);
  });

  test("hata durumunda da yakalanan console döner", async () => {
    const res = await run(mk(), 'console.log("önce"); throw new Error("pat")');
    expect(res.isError).toBe(true);
    expect(res.output).toContain("pat");
    expect(res.output).toContain("önce");
    expect(res.output).toContain("console:");
  });

  test("console obje üzerinden dış dünyaya erişilemez", async () => {
    const res = await run(mk(), 'return console.log.constructor.constructor("return typeof process")()');
    expect(res.output).toBe('"undefined"');
  });
});

describe("exec_code: okuma yolu kısıtı", () => {
  const readTool = () => createCodemodeTool(fileTools());
  const attempt = (tool: ToolDef, code: string) => run(tool, code);

  beforeEach(() => {
    // workspace içinde
    mkdirSync(join(work, "alt"));
    writeFileSync(join(work, "notlar.txt"), "ICERIK");
    writeFileSync(join(work, "alt", "okuma.md"), "OKUMA");
    writeFileSync(join(work, ".env"), "SECRET=ic");
    writeFileSync(join(work, "config.yaml"), "api_key: IC-GIZLI");
    writeFileSync(join(work, "sunucu.key"), "ANAHTAR");
    writeFileSync(join(work, "sertifika.pem"), "SERTIFIKA");
    // workspace dışı (~/.ulaq gibi)
    writeFileSync(join(home, "config.yaml"), "api_key: ULAQ-GIZLI");
    writeFileSync(join(home, "disari.txt"), "DISARI");
    symlinkSync(join(home, "disari.txt"), join(work, "link.txt"));
  });

  test("workspace içindeki normal dosyalar okunur", async () => {
    const tool = readTool();
    const res = await attempt(tool, 'return (await tools.read_file({ path: "notlar.txt" })).output');
    expect(res.output).toBe('"ICERIK"');
    const sub = await attempt(tool, 'return (await tools.read_file({ path: "alt/okuma.md" })).output');
    expect(sub.output).toBe('"OKUMA"');
    const list = await attempt(tool, 'return (await tools.list_files({ path: "alt" })).summary');
    expect(list.isError).toBeFalsy();
    expect(list.output).toBe('"1 giriş"');
  });

  test("workspace kökü dışı okunamaz: ~/.ulaq/config.yaml, dış dosya, .. ve symlink", async () => {
    const tool = readTool();
    const ulaqConfig = await attempt(tool, `return await tools.read_file({ path: ${JSON.stringify(join(home, "config.yaml"))} }).then(r => r.output, e => "HATA: " + e.message)`);
    expect(ulaqConfig.output).toContain("HATA:");
    expect(ulaqConfig.output).toContain("workspace");
    expect(ulaqConfig.output).not.toContain("ULAQ-GIZLI");

    const outside = await attempt(tool, `return await tools.read_file({ path: ${JSON.stringify(join(home, "disari.txt"))} }).then(r => r.output, e => "HATA")`);
    expect(outside.output).toBe('"HATA"');
    const dotdot = await attempt(tool, 'return await tools.read_file({ path: "../disari.txt" }).then(r => r.output, e => "HATA")');
    expect(dotdot.output).toBe('"HATA"');
    // workspace içindeki symlink dışarıya çıkıyorsa da reddedilir
    const link = await attempt(tool, 'return await tools.read_file({ path: "link.txt" }).then(r => r.output, e => "HATA")');
    expect(link.output).toBe('"HATA"');
    const listOutside = await attempt(tool, `return await tools.list_files({ path: ${JSON.stringify(home)} }).then(r => r.output, e => "HATA")`);
    expect(listOutside.output).toBe('"HATA"');
  });

  test("hassas dosyalar workspace içinde de okunamaz", async () => {
    const tool = readTool();
    for (const name of [
      ".env",
      "config.yaml",
      "sunucu.key",
      "sertifika.pem",
      "alt/.env.local",
      "config.yml",
      "credentials.json",
      "api.token",
      "id_rsa",
      "id_ed25519.pub",
      ".npmrc",
      ".git-credentials",
    ]) {
      writeFileSync(join(work, name), "GIZLI");
      const res = await attempt(tool, `return await tools.read_file({ path: ${JSON.stringify(name)} }).then(r => r.output, e => "HATA: " + e.message)`);
      expect(res.output).toContain("HATA:");
      expect(res.output).toContain("hassas");
      expect(res.output).not.toContain("GIZLI");
    }
    // workspace kökü ~ olduğunda da ~/.ulaq/config.yaml kapalı kalır
    const fromHome = await readTool().execute(
      { code: 'return await tools.read_file({ path: "config.yaml" }).then(r => r.output, e => "HATA: " + e.message)' },
      { ...ctx, cwd: home },
    );
    expect(fromHome.output).toContain("hassas");
    expect(fromHome.output).not.toContain("ULAQ-GIZLI");
    const okFromHome = await readTool().execute(
      { code: 'return (await tools.read_file({ path: "disari.txt" })).output' },
      { ...ctx, cwd: home },
    );
    expect(okFromHome.output).toBe('"DISARI"');
  });

  test("workspace içindeki config.yml okuma denemesi hata verir", async () => {
    writeFileSync(join(work, "config.yml"), "api_key: YML-GIZLI");
    const res = await attempt(readTool(), 'return await tools.read_file({ path: "config.yml" }).then(r => r.output, e => "HATA: " + e.message)');
    expect(res.isError).toBeFalsy();
    expect(res.output).toContain("HATA:");
    expect(res.output).toContain("config.yml");
    expect(res.output).toContain("hassas bir dosya");
    expect(res.output).not.toContain("YML-GIZLI");
  });

  test("codemodeReadPathError saf fonksiyon", () => {
    expect(codemodeReadPathError("notlar.txt", { root: work })).toBeNull();
    expect(codemodeReadPathError(".", { root: work })).toBeNull();
    expect(codemodeReadPathError(join(work, "notlar.txt"), { root: work })).toBeNull();
    expect(codemodeReadPathError("", { root: work })).toBeNull();
    expect(codemodeReadPathError(5, { root: work })).toBeNull();
    expect(codemodeReadPathError(join(home, "x"), { root: work })).toContain("workspace");
    expect(codemodeReadPathError("link.txt", { root: work })).toContain("workspace");
    expect(codemodeReadPathError("yok-ve-yok.txt", { root: work })).toBeNull();
    for (const name of [
      ".env",
      ".env.production",
      "alt/sunucu.key",
      "x.pem",
      "config.yaml",
      "config.yml",
      "credentials",
      "Credentials.json",
      "tok.token",
      "id_rsa",
      "id_rsa.pub",
      "id_ed25519",
      "id_ed25519.pub",
      ".npmrc",
      ".git-credentials",
    ]) {
      expect(codemodeReadPathError(name, { root: work })).toContain("hassas");
      expect(isSensitiveFile(name)).toBe(true);
    }
    for (const name of ["notlar.txt", "environment.md", "config.json", "keynote.md", "tok.tokenizer", "rsa_id.txt", "npmrc-notes.md"]) {
      expect(isSensitiveFile(name)).toBe(false);
    }
  });
});

describe("exec_code: güvenlik", () => {
  test("onay gerektiren tool kod içinden çağrılamaz; exec_code kendini çağıramaz", async () => {
    const echo = echoTool();
    // onaylı / yan etkili / sandbox'li tool'lar listeye hiç girmez
    const tool = createCodemodeTool([writeFileTool, terminalTool, sendTool, echo.tool]);
    expect(tool.description).not.toContain("write_file(");
    expect(tool.description).not.toContain("terminal(");
    expect(tool.description).not.toContain("send_message(");
    expect(tool.description).not.toContain(`${EXEC_CODE_TOOL}(`);

    const res = await run(
      tool,
      [
        "const out = {};",
        "for (const [name, args] of [",
        '  ["write_file", { path: "x.txt", content: "x" }],',
        '  ["terminal", { command: "rm -rf /" }],',
        '  ["send_message", { to: "herkes" }],',
        '  ["exec_code", { code: "return 1" }],',
        '  ["yok_araç", {}],',
        "]) {",
        "  out[name] = await tools[name](args).then(() => 'ÇAĞRILDI', e => e.message);",
        "}",
        "return out;",
      ].join("\n"),
    );
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.output);
    for (const name of ["write_file", "terminal", "send_message", "exec_code", "yok_araç"]) {
      expect(out[name]).toContain("çağrılamaz");
    }
    expect(existsSync(join(work, "x.txt"))).toBe(false);
    expect(echo.calls).toHaveLength(0);
  });

  test("agent_reach kod içinden çağrılamaz (harici CLI çalıştırır, kod dışı)", async () => {
    expect(isCodemodeSafeTool(agentReachTool)).toBe(false);
    expect(agentReachTool.readOnly).toBeUndefined();
    const tool = createCodemodeTool([agentReachTool, echoTool().tool]);
    expect(tool.description).not.toContain("agent_reach(");
    const res = await run(
      tool,
      'return await tools.agent_reach({ channel: "web", action: "search", target: "x" }).then(() => "ÇAĞRILDI", e => e.message)',
    );
    expect(res.output).toContain("çağrılamaz");
    expect(res.output).toContain("agent_reach");
  });

  test("fs/process/Bun/require/import/fetch erişimi hata verir", async () => {
    writeFileSync(join(home, "gizli.txt"), "cok-gizli-deger");
    const tool = mk();
    const attempts = [
      { code: `return Bun.file("${join(home, "gizli.txt")}").text()`, error: "Bun is not defined" },
      { code: 'return require("fs").readFileSync("/etc/passwd", "utf8")', error: "require is not defined" },
      { code: "return process.env.HOME", error: "process is not defined" },
      { code: 'return fetch("https://example.com")', error: "fetch is not defined" },
      { code: "return typeof globalThis.Bun", error: '"undefined"' },
      { code: 'import fs from "node:fs"; return fs', error: "Unexpected identifier" },
      { code: 'return import("node:fs").then(() => "ok")', error: "dynamic import" },
      { code: "return typeof WebSocket", error: '"undefined"' },
    ];
    for (const { code, error } of attempts) {
      const res = await run(tool, code);
      expect([res.output, res.isError ? "hata" : "sonuç"].join(" | ")).toContain(error);
      expect(res.output).not.toContain("cok-gizli-deger");
      expect(res.output).not.toContain("root:");
    }
    expect(existsSync(join(home, "gizli.txt"))).toBe(true);
  });

  test("realm kaçış denemeleri dış dünyaya erişemez", async () => {
    const echo = echoTool();
    const tool = mk(echo.tool);
    const res = await run(
      tool,
      [
        "const r = await tools.echo({ msg: 'x' });",
        "return [",
        '  typeof process,',
        '  Function("return typeof process")(),',
        '  await (async () => {}).constructor("return typeof Bun")(),',
        '  tools.constructor.constructor("return typeof require")(),',
        '  r.constructor.constructor("return typeof fetch")(),',
        '  Object.getPrototypeOf(r).constructor.constructor("return typeof globalThis.process")(),',
        '  [].filter.constructor("return typeof WebSocket")(),',
        "].join(",");",
      ].join("\n"),
    );
    expect(res.output).toBe('"undefined,undefined,undefined,undefined,undefined,undefined,undefined"');
  });

  test("sonsuz döngü timeout ile kesilir", async () => {
    const tool = mk();
    const start = Date.now();
    const res = await run(tool, "while (true) {}", { timeoutMs: 400 });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("zaman aşımı");
    expect(Date.now() - start).toBeLessThan(5000);
    // Worker öldükten sonra aynı tool tekrar kullanılabilir
    const again = await run(tool, "return 7");
    expect(again.output).toBe("7");
  }, 15000);

  test("await sonrası sonsuz döngü de kesilir", async () => {
    const echo = echoTool();
    const start = Date.now();
    const res = await run(mk(echo.tool), 'await tools.echo({ msg: "a" }); while (true) {}', {
      timeoutMs: 400,
    });
    expect(res.isError).toBe(true);
    expect(res.output).toContain("zaman aşımı");
    expect(Date.now() - start).toBeLessThan(5000);
  }, 15000);

  test("abort sinyali worker'ı durdurur", async () => {
    const echo = echoTool();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const res = await mk(echo.tool).execute(
      { code: 'await tools.echo({ msg: "a", delay_ms: 5000 }); return 1' },
      { ...ctx, signal: controller.signal },
    );
    expect(res.isError).toBe(true);
    expect(res.output).toContain("iptal");
  }, 15000);

  test("8000 karakterden büyük sonuç kırpılır", async () => {
    const tool = mk();
    const res = await run(tool, 'return "x".repeat(10000)');
    expect(res.isError).toBeFalsy();
    expect(res.output.length).toBe(CODEMODE_MAX_OUTPUT);
    expect(res.output.endsWith("[kırpıldı]")).toBe(true);
    const small = await run(tool, 'return "kısa"');
    expect(small.output).toBe('"kısa"');
    expect(small.output).not.toContain("kırpıldı");
  });

  test("boş kod ve geçersiz sözdizimi hata döner", async () => {
    const tool = mk();
    expect((await run(tool, "   ")).isError).toBe(true);
    const syntax = await run(tool, "return 1 +");
    expect(syntax.isError).toBe(true);
    expect(syntax.output).toContain("Unexpected");
  });
});

describe("codemode yardımcıları", () => {
  test("isCodemodeSafeTool: bayraklardan türer (readOnly kod içi; onaylı/yan etkili/bayraksız kod dışı)", () => {
    const mcpAsk: ToolDef = {
      name: "mcp_sunucu_araç",
      description: "x",
      parameters: { type: "object", properties: {} },
      sandbox: () => ({ verdict: "ask", reason: "dış kod" }),
      async execute() {
        return { output: "" };
      },
    };
    const mcpDeny: ToolDef = { ...mcpAsk, sandbox: () => ({ verdict: "deny", reason: "yasak" }) };
    const mcpAuto: ToolDef = { ...mcpAsk, sandbox: () => null };
    const mcpNoHook: ToolDef = { ...mcpAsk, sandbox: undefined };
    expect(isCodemodeSafeTool(mcpAsk)).toBe(false);
    expect(isCodemodeSafeTool(mcpDeny)).toBe(false);
    expect(isCodemodeSafeTool(mcpAuto)).toBe(true);
    expect(isCodemodeSafeTool(mcpNoHook)).toBe(true);
    // bayrak yok → varsayılan kod dışı
    const unflagged: ToolDef = { ...sendTool, requiresApproval: undefined };
    expect(isCodemodeSafeTool(unflagged)).toBe(false);
    // readOnly → kod içi
    expect(isCodemodeSafeTool({ ...unflagged, readOnly: true })).toBe(true);
    // onaylı her şeyi ezer
    expect(isCodemodeSafeTool({ ...unflagged, readOnly: true, requiresApproval: true })).toBe(false);
    // yan etkili (bool ya da predikat) kod dışı
    expect(isCodemodeSafeTool({ ...unflagged, readOnly: true, consequential: true })).toBe(false);
    expect(isCodemodeSafeTool({ ...unflagged, readOnly: true, consequential: () => false })).toBe(false);
    // gerçek tool'lar
    expect(isCodemodeSafeTool(writeFileTool)).toBe(false);
    expect(isCodemodeSafeTool(terminalTool)).toBe(false);
    expect(isCodemodeSafeTool(webSearchTool)).toBe(true);
    for (const t of fileTools()) expect(isCodemodeSafeTool(t)).toBe(t.name !== "write_file");
    expect(isCodemodeSafeTool(createCodemodeTool([]))).toBe(false);
  });

  test("yan etkili tool'lar action'a göre sınıflanır (memory/cron/settings)", async () => {
    const registry = createToolRegistry({ memory: new MemoryStore(home), skills: [], config: testConfig(home, work) });
    for (const name of ["memory", "cron", "settings"]) {
      const tool = registry.find((t) => t.name === name)!;
      expect(typeof tool.consequential).toBe("function");
      const predicate = tool.consequential as (args: Record<string, unknown>) => boolean;
      const free = name === "memory" ? "read" : name === "cron" ? "list" : "get";
      expect(predicate({ action: free })).toBe(false);
      expect(predicate({ action: free.toUpperCase() })).toBe(false);
      expect(predicate({})).toBe(false);
      expect(predicate({ action: name === "memory" ? "add" : name === "cron" ? "add" : "update" })).toBe(true);
      expect(isCodemodeSafeTool(tool)).toBe(false);
    }
    for (const name of ["write_file", "media_control", "quick_note"]) {
      expect(registry.find((t) => t.name === name)!.consequential).toBe(true);
    }
    for (const name of ["web_search", "read_file", "list_files", "skill_view", "get_time"]) {
      expect(registry.find((t) => t.name === name)!.readOnly).toBe(true);
    }
    // agent_reach harici CLI çalıştırdığı için bilinçli bayraksız (kod dışı)
    expect(registry.find((t) => t.name === "agent_reach")!.readOnly).toBeUndefined();
    // bayrak onay akışını değiştirmez: bu tool'lar requiresApproval değil
    for (const name of ["write_file", "memory", "cron", "settings", "media_control"]) {
      expect(registry.find((t) => t.name === name)!.requiresApproval).toBeFalsy();
    }
  });

  test("validateToolArgs: required, tip, enum ve obje kontrolü", () => {
    const echo = echoTool().tool;
    expect(validateToolArgs(echo, { msg: "a", delay_ms: 5, upper: true })).toBeNull();
    expect(validateToolArgs(echo, {})).toContain('"msg"');
    expect(validateToolArgs(echo, { msg: 123 })).toContain("msg");
    expect(validateToolArgs(echo, { msg: "a", delay_ms: "hızlı" })).toContain("delay_ms");
    expect(validateToolArgs(echo, { msg: "a", delay_ms: 1.5 })).toContain("delay_ms");
    expect(validateToolArgs(echo, { msg: "a", upper: "evet" })).toContain("upper");
    expect(validateToolArgs(echo, "düz metin")).not.toBeNull();
    expect(validateToolArgs(echo, null)).not.toBeNull();
    expect(validateToolArgs(echo, [1])).not.toBeNull();
    expect(validateToolArgs(webSearchTool, { query: "x", limit: 3 })).toBeNull();
    expect(validateToolArgs(webSearchTool, { query: "x", limit: "beş" })).toContain("limit");
    expect(validateToolArgs(terminalTool, { command: "ls", cwd: "sub" })).toBeNull();
    const enumTool: ToolDef = {
      name: "enum_tool",
      description: "x",
      parameters: {
        type: "object",
        properties: { kind: { type: "string", enum: ["a", "b"] }, tags: { type: "array", items: { type: "string" } } },
        required: ["kind"],
      },
      async execute() {
        return { output: "" };
      },
    };
    expect(validateToolArgs(enumTool, { kind: "a", tags: ["x"] })).toBeNull();
    expect(validateToolArgs(enumTool, { kind: "c" })).toContain("kind");
    expect(validateToolArgs(enumTool, { kind: "a", tags: "x" })).toContain("tags");
    expect(validateToolArgs(enumTool, { kind: "a", tags: [1] })).toContain("tags");
    // bilinmeyen alan reddedilmez (mevcut araçlar ekstra alana izin veriyor)
    expect(validateToolArgs(echo, { msg: "a", ekstra: 1 })).toBeNull();
  });

  test("truncateOutput: sınır içinde dokunmaz, aşarsa kırıp not ekler", () => {
    const exact = "a".repeat(CODEMODE_MAX_OUTPUT);
    expect(truncateOutput("kısa")).toBe("kısa");
    expect(truncateOutput(exact)).toBe(exact);
    const big = truncateOutput("b".repeat(CODEMODE_MAX_OUTPUT + 500));
    expect(big.length).toBe(CODEMODE_MAX_OUTPUT);
    expect(big.endsWith("[kırpıldı]")).toBe(true);
    expect(big.startsWith("bbbb")).toBe(true);
  });

  test("resolveTimeoutMs: varsayılan 30 sn, 1 sn - 120 sn aralığına kırpılır", () => {
    expect(CODEMODE_DEFAULT_TIMEOUT_MS).toBe(30_000);
    expect(resolveTimeoutMs(undefined)).toBe(CODEMODE_DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs("farketmez")).toBe(CODEMODE_DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs(5000)).toBe(5000);
    expect(resolveTimeoutMs(10)).toBe(1000);
    expect(resolveTimeoutMs(-5)).toBe(1000);
    expect(resolveTimeoutMs(1e9)).toBe(CODEMODE_MAX_TIMEOUT_MS);
  });

  test("buildCodemodeDescription kullanılabilir tools listesini ve imzaları otomatik yazar", () => {
    const echo = echoTool().tool;
    const desc = buildCodemodeDescription([webSearchTool, echo]);
    // Yönlendirme kuralı açıklamanın başında, modelin ilk okuduğu şey
    expect(desc.startsWith("Birden fazla salt-okunur çağrı gerekiyorsa")).toBe(true);
    expect(desc).toContain("exec_code içinde Promise.all ile paralel çalıştır ve sadece gerekeni döndür.");
    expect(desc).toContain("browser_open yalnızca tek bir URL'yi doğrulamak için.");
    expect(desc).toContain("## Kullanılabilir tools");
    expect(desc).toContain(
      "web_search(query?: string, limit?: integer, type?: string, image_url?: string)",
    );
    expect(desc).toContain("echo(msg: string, delay_ms?: integer, upper?: boolean)");
    expect(desc).toContain(webSearchTool.description);
    expect(desc).not.toContain("write_file");
    expect(desc).toContain("return");
    expect(desc).toContain("catch");
    expect(desc).toContain("timeoutMs");
    expect(desc).toContain("8000");
    expect(desc).toContain("console");
    expect(desc).toContain("logs");
    expect(desc).toContain("2000");
    // read_file varken yol kısıtı da açıklamada belirir; hassas liste tek kaynaktan gelir
    expect(desc).not.toContain("workspace");
    const withRead = buildCodemodeDescription(fileTools());
    expect(withRead).toContain("workspace");
    expect(withRead).toContain(".env*");
    expect(withRead).toContain("config.yaml/yml");
    expect(withRead).toContain("id_ed25519*");
    expect(withRead).toContain(".git-credentials");
    // imza gerçek şemadan türetilir, elle yazılmaz
    const custom = buildCodemodeDescription([
      { ...echo, parameters: { type: "object", properties: { a: { type: "boolean" }, b: { type: "number" } }, required: ["a", "b"] } },
    ]);
    expect(custom).toContain("echo(a: boolean, b: number)");
  });
});

describe("agent döngüsü şema denetimi", () => {
  test("şema dışı argüman tool'a gitmeden hata döner; uyan çalışır", async () => {
    let executed = 0;
    const picky: ToolDef = {
      name: "picky",
      description: "x",
      parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
      async execute() {
        executed += 1;
        return { output: "çalıştı" };
      },
    };
    const oneOf: ToolDef = {
      name: "oneof_tool",
      description: "MCP tarzı birleşik şema",
      parameters: {
        type: "object",
        properties: { value: { oneOf: [{ type: "string" }, { type: "integer" }] } },
        required: ["value"],
      },
      async execute() {
        executed += 1;
        return { output: "oneof çalıştı" };
      },
    };
    const scripted = scriptedProvider([
      {
        toolCalls: [
          { name: "picky", arguments: {} },
          { name: "picky", arguments: { msg: 5 } },
          { name: "picky", arguments: { msg: "doğru" } },
          { name: "oneof_tool", arguments: { value: 3 } },
          { name: "terminal", arguments: { command: "ls", timeout_ms: "beş" } },
        ],
      },
      { text: "bitti" },
    ]);
    const store = new SessionStore(":memory:");
    try {
      const session = store.createSession({ title: "şema" });
      const events: AgentEvent[] = [];
      for await (const ev of runAgent({
        config: testConfig(home, work),
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "x" },
        provider: scripted.provider,
        tools: [picky, oneOf, terminalTool],
        noLearning: true,
      })) {
        events.push(ev);
      }
      const results = events.filter((e) => e.type === "tool_result") as Extract<AgentEvent, { type: "tool_result" }>[];
      expect(results.map((r) => r.isError)).toEqual([true, true, false, false, true]);
      expect(results[0].output).toContain("Geçersiz tool argümanları");
      expect(results[0].output).toContain('"msg"');
      expect(results[1].output).toContain("string bekleniyor");
      expect(results[2].output).toBe("çalıştı");
      expect(results[3].output).toBe("oneof çalıştı");
      expect(results[4].output).toContain("timeout_ms");
      expect(executed).toBe(2);
      // Şema hatası onay akışına girmez
      const starts = events.filter((e) => e.type === "tool_call_start") as Extract<AgentEvent, { type: "tool_call_start" }>[];
      expect(starts.map((s) => s.requiresApproval)).toEqual([false, false, false, false, false]);
      expect(events.some((e) => e.type === "approval_request")).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("registry bağlantısı", () => {
  const registry = () =>
    createToolRegistry({ memory: new MemoryStore(home), skills: [], config: testConfig(home, work) });

  test("applyCodemode kapalıyken liste değişmez", () => {
    const tools = filterToolsForProfile(registry(), ["web_search", "write_file"]);
    expect(applyCodemode(tools, false)).toBe(tools);
  });

  test("applyCodemode açık: exec_code + kod dışı tool'lar kalır, salt-okunur listeden çıkar", () => {
    const tools = applyCodemode(registry(), true);
    const names = tools.map((t) => t.name);
    expect(names[0]).toBe(EXEC_CODE_TOOL);
    expect(names.slice(1).sort()).toEqual(
      ["agent_reach", "cron", "media_control", "memory", "quick_note", "settings", "terminal", "write_file", "browser_open"].sort(),
    );
    const exec = tools[0];
    for (const safe of [
      "web_search(",
      "read_file(",
      "list_files(",
      "get_weather(",
      "get_currency(",
      "get_time(",
      "get_system_status(",
      "skill_view(",
    ]) {
      expect(exec.description).toContain(safe);
    }
    // browser_open bayraksız (navigasyon), agent_reach harici CLI, terminal/write_file/yan etkili tool'lar kod dışı
    for (const blocked of ["terminal(", "write_file(", "settings(", "cron(", "memory(", "quick_note(", "browser_open(", "agent_reach("]) {
      expect(exec.description).not.toContain(blocked);
    }
  });

  test("profilin tool listesi codemode'daki araçları belirler", () => {
    const tools = applyCodemode(
      filterToolsForProfile(registry(), ["web_search", "read_file", "write_file"]),
      true,
    );
    expect(tools.map((t) => t.name)).toEqual([EXEC_CODE_TOOL, "write_file"]);
    expect(tools[0].description).toContain("web_search(");
    expect(tools[0].description).toContain("read_file(");
    expect(tools[0].description).not.toContain("get_weather(");
  });

  test("codemode açıkken system prompt'a otomatik satır eklenir, kapalıyken eklenmez", async () => {
    const LINE = "Codemode açık: salt-okunur işleri exec_code ile toplu yap.";
    const config = testConfig(home, work);
    const bot = updateBot(config, "arastirmaci", { codemode: true });
    const registryTools = registry();
    const systemPromptOf = async (codemode: boolean) => {
      const scripted = scriptedProvider([{ text: "ok" }]);
      const store = new SessionStore(":memory:");
      try {
        const session = store.createSession({ title: "prompt" });
        for await (const _ev of runAgent({
          config,
          store,
          sessionId: session.id,
          userMessage: { role: "user", content: "x" },
          provider: scripted.provider,
          tools: applyCodemode(filterToolsForProfile(registryTools, bot.tools), codemode),
          extraSystemPrompt: "PROFIL-PROMPT-XYZ",
          noLearning: true,
        })) {
          /* olaylar tüketilir */
        }
        return String(scripted.requests[0].messages[0].content);
      } finally {
        store.close();
      }
    };
    const on = await systemPromptOf(true);
    // Satır ayrı bir paragraf olarak koddan gelir; profil prompt'una dokunulmaz
    expect(on.split("\n\n")).toContain(LINE);
    expect(on).toContain("## Bot profili\nPROFIL-PROMPT-XYZ");
    const off = await systemPromptOf(false);
    expect(off).not.toContain("Codemode açık");
    expect(off).toContain("PROFIL-PROMPT-XYZ");
  });

  test("alt agent (delegate_task) yolunda da satır profilden otomatik gelir", async () => {
    const LINE = "Codemode açık: salt-okunur işleri exec_code ile toplu yap.";
    const config = testConfig(home, work);
    const systemPromptOf = async (codemode: boolean) => {
      const profile = updateBot(config, "arastirmaci", { codemode });
      const scripted = scriptedProvider([{ text: "alt cevap" }]);
      await runSubagent({
        config,
        cwd: work,
        role: profileToRole(profile),
        profile,
        task: "görev",
        provider: scripted.provider,
        skills: [],
      });
      return String(scripted.requests[0].messages[0].content);
    };
    expect(await systemPromptOf(true)).toContain(LINE);
    expect(await systemPromptOf(false)).not.toContain(LINE);
  });

  test("runAgent exec_code'u çalıştırır, ara sonuçlar context'e girmez", async () => {
    const html = `<html><body><div class="result"><a class="result__a" href="https://a.example/">A</a><a class="result__snippet">Bun is a fast JavaScript runtime</a></div></body></html>`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(html, { headers: { "content-type": "text/html" } })) as any;
    const store = new SessionStore(":memory:");
    try {
      const code = [
        "const a = await tools.web_search({ query: 'alfa' });",
        "const b = await tools.web_search({ query: 'beta' });",
        "return { alfa: a.summary, beta: b.summary };",
      ].join("\n");
      const scripted = scriptedProvider([
        { toolCalls: [{ name: EXEC_CODE_TOOL, arguments: { code } }] },
        { text: "özet hazır" },
      ] as ScriptTurn[]);
      const session = store.createSession({ title: "Yeni sohbet" });
      const tools = applyCodemode(
        filterToolsForProfile([webSearchTool, writeFileTool], ["web_search", "write_file"]),
        true,
      );
      const events: AgentEvent[] = [];
      for await (const ev of runAgent({
        config: testConfig(home, work),
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "ara" },
        provider: scripted.provider,
        tools,
      })) {
        events.push(ev);
      }
      // Modele giden tool listesi: exec_code + kod dışı write_file
      expect(scripted.requests[0].tools.map((t: any) => t.name)).toEqual([EXEC_CODE_TOOL, "write_file"]);
      const result = events.find((e) => e.type === "tool_result") as Extract<AgentEvent, { type: "tool_result" }>;
      expect(result.isError).toBe(false);
      expect(result.output).toBe('{"alfa":"1 sonuç: alfa","beta":"1 sonuç: beta"}');
      expect(result.summary).toContain("web_search");
      // İkinci turda model yalnızca nihai JSON'u görür; ham snippet context'e girmez
      const toolMsg = scripted.requests[1].messages.find((m) => m.role === "tool")!;
      expect(toolMsg.content).toBe(result.output);
      expect(toolMsg.content).not.toContain("Bun is a fast");
      const done = events.find((e) => e.type === "done") as Extract<AgentEvent, { type: "done" }>;
      expect(done.text).toBe("özet hazır");
    } finally {
      globalThis.fetch = originalFetch;
      store.close();
    }
  });
});

describe("bot profili codemode alanı", () => {
  test("varsayılan false; açılınca profile.yaml'a yazılır, kapatılınca güncellenir", () => {
    const config = testConfig(home, work);
    expect(getBot(config, "ulaq")?.codemode).toBe(false);
    const bot = createBot(config, { name: "Deneme", tools: ["web_search"], codemode: true });
    expect(bot.codemode).toBe(true);
    expect(readFileSync(botProfilePath(home, bot.id), "utf8")).toContain("codemode: true");
    expect(getBot(config, bot.id)?.codemode).toBe(true);
    expect(updateBot(config, bot.id, { codemode: false }).codemode).toBe(false);
    expect(readFileSync(botProfilePath(home, bot.id), "utf8")).toContain("codemode: false");
    // alanı olmayan eski profil false sayılır
    writeFileSync(botProfilePath(home, bot.id), "id: deneme\nname: Deneme\ntools: [web_search]\n");
    expect(getBot(config, bot.id)?.codemode).toBe(false);
  });
});
