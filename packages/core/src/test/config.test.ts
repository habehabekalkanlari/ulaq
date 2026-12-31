import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_TURNS,
  defaultConfigText,
  loadConfig,
  resolveModel,
  publicModels,
  saveConfigSettings,
} from "../config";
import { isSkillDisabled, resetSkillState } from "../skills/skillState";
import { tempDir } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  for (const k of ["ULAQ_HOME", "ULAQ_CONFIG", "ULAQ_API_KEY", "OPENAI_API_KEY", "TEST_KEY", "TEST_CLOUD_KEY", "ULAQ_PORT"]) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.ULAQ_HOME = home;
});

afterEach(() => {
  cleanup();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("loadConfig", () => {
  test("varsayılan config dosyasını oluşturur ve makul varsayılanlar döner", () => {
    const config = loadConfig({ cwd: work });
    expect(existsSync(join(home, "config.yaml"))).toBe(true);
    expect(existsSync(join(home, "skills"))).toBe(true);
    expect(config.base_url).toBe("http://localhost:8080/v1");
    expect(config.model).toBe("local");
    expect(config.port).toBe(4317);
    expect(config.maxTurns).toBe(25);
    expect(MAX_TURNS).toBe(25);
    expect(config.cwd).toBe(work);
    expect(config.models).toHaveLength(1);
    expect(config.models[0].id).toBe("local");
    expect(config.skillsDirs).toEqual([join(home, "skills")]);
  });

  test("api_key yoksa .env / ortam değişkeninden gelir", () => {
    writeFileSync(join(work, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    writeFileSync(join(work, ".env"), "ULAQ_API_KEY=from-dotenv\n");
    const config = loadConfig({ cwd: work });
    expect(config.api_key).toBe("from-dotenv");
  });

  test("proje .env dosyası ortam değişkenini ezmez", () => {
    process.env.ULAQ_API_KEY = "from-env";
    writeFileSync(join(work, ".env"), "ULAQ_API_KEY=from-dotenv\n");
    const config = loadConfig({ cwd: work });
    expect(config.api_key).toBe("from-env");
  });

  test("${VAR} genişletmesi ve çoklu model listesi çalışır", () => {
    process.env.TEST_KEY = "local-secret";
    process.env.TEST_CLOUD_KEY = "cloud-secret";
    writeFileSync(
      join(home, "config.yaml"),
      `base_url: http://localhost:9000/v1/
model: qwen
api_key: \${TEST_KEY}
port: 5555
models:
  - id: qwen
    label: Qwen yerel
    base_url: http://localhost:9000/v1/
    model: qwen3-8b
  - id: cloud
    label: Bulut
    base_url: https://api.example.com/v1
    api_key: \${TEST_CLOUD_KEY}
    model: gpt-4o-mini
`,
    );
    const config = loadConfig({ cwd: work });
    expect(config.api_key).toBe("local-secret");
    expect(config.base_url).toBe("http://localhost:9000/v1");
    expect(config.port).toBe(5555);
    expect(config.models.map((m) => m.id)).toEqual(["qwen", "cloud"]);

    const local = resolveModel(config, "qwen");
    expect(local.baseUrl).toBe("http://localhost:9000/v1");
    expect(local.model).toBe("qwen3-8b");
    expect(local.apiKey).toBe("local-secret");
    expect(local.label).toBe("Qwen yerel");

    const cloud = resolveModel(config, "cloud");
    expect(cloud.apiKey).toBe("cloud-secret");
    expect(cloud.model).toBe("gpt-4o-mini");

    // varsayılan model seçilir
    expect(resolveModel(config).id).toBe("qwen");

    const models = publicModels(config);
    expect(models).toHaveLength(2);
    expect(JSON.stringify(models)).not.toContain("secret");
    expect(() => resolveModel(config, "yok")).toThrow(/Bilinmeyen model/);
  });

  test("ULAQ_PORT ortam değişkeni config portunu ezer", () => {
    process.env.ULAQ_PORT = "6111";
    const config = loadConfig({ cwd: work });
    expect(config.port).toBe(6111);
  });

  test("proje skills klasörü varsa skillsDirs'e eklenir", () => {
    const fs = require("node:fs");
    fs.mkdirSync(join(work, "skills"), { recursive: true });
    const config = loadConfig({ cwd: work });
    expect(config.skillsDirs).toContain(join(work, "skills"));
  });

  test("config yaml bozuk olduğunda varsayılanlarla devam eder", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: 123\nmodel: x\n");
    const config = loadConfig({ cwd: work });
    expect(config.base_url).toBe("123");
    expect(config.model).toBe("x");
  });

  test("learning varsayılan olarak açıktır", () => {
    const config = loadConfig({ cwd: work });
    expect(config.learning).toBe(true);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("learning: true");
  });

  test("learning: false / 'false' / 0 kapatır, true açar", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nlearning: false\n");
    expect(loadConfig({ cwd: work }).learning).toBe(false);

    writeFileSync(join(home, "config.yaml"), 'base_url: http://x/v1\nmodel: m\nlearning: "false"\n');
    expect(loadConfig({ cwd: work }).learning).toBe(false);

    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nlearning: 0\n");
    expect(loadConfig({ cwd: work }).learning).toBe(false);

    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nlearning: true\n");
    expect(loadConfig({ cwd: work }).learning).toBe(true);
  });

  test("evolution.enabled varsayılan olarak açıktır; evolution.enabled: false kapatır", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    expect(loadConfig({ cwd: work }).evolution).toEqual({ enabled: true });

    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nevolution:\n  enabled: false\n");
    expect(loadConfig({ cwd: work }).evolution).toEqual({ enabled: false });

    writeFileSync(join(home, "config.yaml"), 'base_url: http://x/v1\nmodel: m\nevolution:\n  enabled: "false"\n');
    expect(loadConfig({ cwd: work }).evolution.enabled).toBe(false);

    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nevolution:\n  enabled: true\n");
    expect(loadConfig({ cwd: work }).evolution.enabled).toBe(true);
  });

  test("memory.enabled varsayılan olarak açıktır; memory.enabled: false kapatır", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    expect(loadConfig({ cwd: work }).memory).toEqual({ enabled: true });

    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nmemory:\n  enabled: false\n");
    expect(loadConfig({ cwd: work }).memory).toEqual({ enabled: false });

    writeFileSync(join(home, "config.yaml"), 'base_url: http://x/v1\nmodel: m\nmemory:\n  enabled: "false"\n');
    expect(loadConfig({ cwd: work }).memory.enabled).toBe(false);
  });

  test("sandbox varsayılan enabled=true, mode=normal; strict ve kapatma okunur", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    expect(loadConfig({ cwd: work }).sandbox).toEqual({ enabled: true, mode: "normal" });

    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\nsandbox:\n  enabled: false\n  mode: strict\n",
    );
    expect(loadConfig({ cwd: work }).sandbox).toEqual({ enabled: false, mode: "strict" });

    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\nsandbox:\n  mode: saçma\n",
    );
    expect(loadConfig({ cwd: work }).sandbox).toEqual({ enabled: true, mode: "normal" });
  });

  test("browser.enabled ve browser.headless varsayılan true; nested ve eski anahtarlar okunur", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    const def = loadConfig({ cwd: work });
    expect(def.browserEnabled).toBe(true);
    expect(def.browserHeadless).toBe(true);

    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\nbrowser:\n  enabled: false\n  headless: false\n",
    );
    const nested = loadConfig({ cwd: work });
    expect(nested.browserEnabled).toBe(false);
    expect(nested.browserHeadless).toBe(false);
    expect(nested.browser).toBe("none");

    saveConfigSettings(nested, { browser: { enabled: true, headless: true } });
    expect(nested.browserEnabled).toBe(true);
    expect(nested.browserHeadless).toBe(true);
    const yaml = readFileSync(join(home, "config.yaml"), "utf8");
    expect(yaml).toContain("enabled: true");
    expect(yaml).toContain("headless: true");
  });

  test("context_limit, compaction_threshold ve fallback varsayılanları", () => {
    const config = loadConfig({ cwd: work });
    expect(config.contextLimit).toBe(8192);
    expect(config.compactionThreshold).toBe(0.7);
    expect(config.fallback).toEqual([]);
  });

  test("context_limit, compaction_threshold ve fallback config'den okunur", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: ana",
        "context_limit: 2048",
        "compaction_threshold: 0.6",
        "fallback:",
        "  - ollama",
        "  - yedek",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.contextLimit).toBe(2048);
    expect(config.compactionThreshold).toBe(0.6);
    expect(config.fallback).toEqual(["ollama", "yedek"]);
  });

  test("geçersiz context_limit / compaction_threshold / fallback varsayılana düşer", () => {
    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\ncontext_limit: -5\ncompaction_threshold: 2\nfallback: oops\n",
    );
    const config = loadConfig({ cwd: work });
    expect(config.contextLimit).toBe(8192);
    expect(config.compactionThreshold).toBe(0.7);
    expect(config.fallback).toEqual([]);

    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\ncontext_limit: abc\ncompaction_threshold: 0\n",
    );
    const config2 = loadConfig({ cwd: work });
    expect(config2.contextLimit).toBe(8192);
    expect(config2.compactionThreshold).toBe(0.7);
  });

  test("mcp_servers varsayılan olarak boştur; config.yaml örneği mcp_servers içerir", () => {
    const config = loadConfig({ cwd: work });
    expect(config.mcpServers).toEqual([]);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("mcp_servers:");
  });

  test("mcp_servers listesi name/command/args/env/cwd ile ayrıştırılır", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "mcp_servers:",
        "  - name: dosyalar",
        '    command: npx',
        '    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]',
        "    env:",
        "      DEBUG: '1'",
        "    cwd: /tmp",
        "  - command: /usr/bin/fs-mcp",
        '    args: ["--root", "/ev"]',
        "  - name: eksik-komut",
        "    args: [x]",
        "  - name: bayrak-arg",
        "    command: node",
        "    args: [server.js, 42]",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.mcpServers).toHaveLength(3);
    expect(config.mcpServers[0]).toEqual({
      name: "dosyalar",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      env: { DEBUG: "1" },
      cwd: "/tmp",
    });
    expect(config.mcpServers[1]).toMatchObject({
      name: "fs-mcp",
      command: "/usr/bin/fs-mcp",
      args: ["--root", "/ev"],
    });
    expect(config.mcpServers[2]).toMatchObject({
      name: "bayrak-arg",
      command: "node",
      args: ["server.js", "42"],
    });
  });

  test("mcp_servers ad→tanım eşlemesi ve ad çakışması ele alınır", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "mcp_servers:",
        "  bir: /bin/bir",
        "  iki:",
        "    command: /bin/iki",
        "    args: [--a]",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.mcpServers).toEqual([
      { name: "bir", command: "/bin/bir", args: [], env: undefined, cwd: undefined },
      { name: "iki", command: "/bin/iki", args: ["--a"], env: undefined, cwd: undefined },
    ]);

    const { parseMcpServers } = require("../config");
    const dup = parseMcpServers([
      { name: "ayni", command: "a" },
      { name: "ayni", command: "b" },
    ]);
    expect(dup.map((s: any) => s.name)).toEqual(["ayni", "ayni-2"]);
  });

  test("saveConfigSettings ayarları yaml'a yazar, yorumları korur ve canlı config'i günceller", () => {
    process.env.TEST_KEY = "cok-gizli-anahtar";
    writeFileSync(
      join(home, "config.yaml"),
      [
        "# kullanıcı yorumu",
        "base_url: http://x/v1",
        "model: ana",
        "api_key: ${TEST_KEY}",
        "port: 5555",
        "context_limit: 2048",
        "learning: true",
        "fallback:",
        "  - yedek",
        "models:",
        "  - id: ana",
        "    base_url: http://x/v1",
        "    model: ana-1",
        "  - id: yedek",
        "    base_url: http://x/v1",
        "    model: yedek-1",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.api_key).toBe("cok-gizli-anahtar");
    expect(config.model).toBe("ana");

    saveConfigSettings(config, {
      model: "yedek",
      fallback: ["ana", "ana", "yedek"],
      contextLimit: 4096,
      learning: false,
    });

    // canlı nesne hemen güncel
    expect(config.model).toBe("yedek");
    expect(config.fallback).toEqual(["ana", "yedek"]);
    expect(config.contextLimit).toBe(4096);
    expect(config.learning).toBe(false);

    const written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("# kullanıcı yorumu");
    expect(written).toContain("api_key: ${TEST_KEY}");
    expect(written).toContain("model: yedek");
    expect(written).toContain("context_limit: 4096");
    expect(written).toContain("learning: false");
    expect(written).not.toContain("cok-gizli-anahtar");

    // yeniden yüklenince kalıcı
    const reloaded = loadConfig({ cwd: work });
    expect(reloaded.model).toBe("yedek");
    expect(reloaded.fallback).toEqual(["ana", "yedek"]);
    expect(reloaded.contextLimit).toBe(4096);
    expect(reloaded.learning).toBe(false);
    expect(reloaded.models.map((m) => m.id)).toEqual(["ana", "yedek"]);

    // publicModels yalnızca tanımlı bilgisini verir, anahtarı sızdırmaz
    const models = publicModels(reloaded);
    expect(models[0].apiKeyConfigured).toBe(true);
    expect(JSON.stringify(models)).not.toContain("cok-gizli-anahtar");
  });

  test("saveConfigSettings geçersiz değerleri reddeder ve dosyayı değiştirmez", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: ana",
        "models:",
        "  - id: ana",
        "    base_url: http://x/v1",
        "  - id: yedek",
        "    base_url: http://x/v1",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    const before = readFileSync(join(home, "config.yaml"), "utf8");

    expect(() => saveConfigSettings(config, { model: "yok" })).toThrow(/Bilinmeyen model/);
    expect(() => saveConfigSettings(config, { fallback: ["yok"] })).toThrow(/Bilinmeyen model/);
    expect(() => saveConfigSettings(config, { fallback: "ana" })).toThrow(/liste/);
    expect(() => saveConfigSettings(config, { contextLimit: 0 })).toThrow(/pozitif/);
    expect(() => saveConfigSettings(config, { contextLimit: "abc" })).toThrow(/pozitif/);
    expect(() => saveConfigSettings(config, { learning: "evet" as any })).toThrow(/true\/false/);
    expect(() => saveConfigSettings(config, {})).toThrow(/Güncellenecek alan/);

    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(before);
    expect(config.model).toBe("ana");
    expect(config.contextLimit).toBe(8192);
    expect(config.learning).toBe(true);
  });

  test("apiKeyConfigured tanımsız anahtarda false döner", () => {
    const config = loadConfig({ cwd: work });
    expect(publicModels(config)[0].apiKeyConfigured).toBe(false);
    const config2 = loadConfig({ cwd: work });
    config2.api_key = "secret-x";
    expect(publicModels(config2)[0].apiKeyConfigured).toBe(true);
    expect(JSON.stringify(publicModels(config2))).not.toContain("secret-x");
  });

  test("telegram varsayılan olarak tanımsızdır; örnek config telegram içerir", () => {
    const config = loadConfig({ cwd: work });
    expect(config.telegram).toBeUndefined();
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("telegram:");
  });

  test("telegram.token env'den genişletilir, allowed_users normalize edilir", () => {
    process.env.ULAQ_TELEGRAM_TOKEN = "123:ABC";
    try {
      writeFileSync(
        join(home, "config.yaml"),
        [
          "base_url: http://x/v1",
          "model: m",
          "telegram:",
          "  token: ${ULAQ_TELEGRAM_TOKEN}",
          "  allowed_users: [123, '456', ' 789 ', 123, '']",
          "",
        ].join("\n"),
      );
      const config = loadConfig({ cwd: work });
      expect(config.telegram).toEqual({
        token: "123:ABC",
        allowedUsers: ["123", "456", "789"],
      });
    } finally {
      delete process.env.ULAQ_TELEGRAM_TOKEN;
    }
  });

  test("token boşsa telegram tanımsız olur", () => {
    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\ntelegram:\n  token: ''\n  allowed_users: [1]\n",
    );
    expect(loadConfig({ cwd: work }).telegram).toBeUndefined();
  });
});

describe("genişletilmiş ayarlar", () => {
  test("max_turns, subagent_max_turns, terminal_timeout_ms ve approval_mode okunur; geçersizler varsayılana düşer", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "max_turns: 40",
        "subagent_max_turns: 7",
        "terminal_timeout_ms: 45000",
        "approval_mode: auto",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.maxTurns).toBe(40);
    expect(config.subagentMaxTurns).toBe(7);
    expect(config.terminalTimeoutMs).toBe(45000);
    expect(config.approvalMode).toBe("auto");

    writeFileSync(
      join(home, "config.yaml"),
      [
        "base_url: http://x/v1",
        "model: m",
        "max_turns: 0",
        "subagent_max_turns: abc",
        "terminal_timeout_ms: 500",
        "approval_mode: belki",
        "",
      ].join("\n"),
    );
    const invalid = loadConfig({ cwd: work });
    expect(invalid.maxTurns).toBe(25);
    expect(invalid.subagentMaxTurns).toBe(15);
    expect(invalid.terminalTimeoutMs).toBe(30000);
    expect(invalid.approvalMode).toBe("ask");
  });

  test("saveConfigSettings agent ayarları, port, search_url ve base_url yazar; canlı ve kalıcıdır", () => {
    process.env.TEST_KEY = "cok-gizli";
    writeFileSync(
      join(home, "config.yaml"),
      [
        "# kullanıcı yorumu",
        "base_url: http://x/v1",
        "model: ana",
        "api_key: ${TEST_KEY}",
        "port: 5555",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });

    saveConfigSettings(config, {
      baseUrl: "https://yeni.example.com/v1/",
      port: 6000,
      searchUrl: "http://searx.local/",
      maxTurns: 40,
      subagentMaxTurns: 8,
      terminalTimeoutMs: 45000,
      approvalMode: "deny",
    });

    expect(config.base_url).toBe("https://yeni.example.com/v1");
    expect(config.port).toBe(6000);
    expect(config.searchUrl).toBe("http://searx.local");
    expect(config.maxTurns).toBe(40);
    expect(config.subagentMaxTurns).toBe(8);
    expect(config.terminalTimeoutMs).toBe(45000);
    expect(config.approvalMode).toBe("deny");

    const written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("# kullanıcı yorumu");
    expect(written).toContain("api_key: ${TEST_KEY}");
    expect(written).not.toContain("cok-gizli");
    expect(written).toContain("max_turns: 40");
    expect(written).toContain("subagent_max_turns: 8");
    expect(written).toContain("terminal_timeout_ms: 45000");
    expect(written).toContain("approval_mode: deny");

    const reloaded = loadConfig({ cwd: work });
    expect(reloaded.base_url).toBe("https://yeni.example.com/v1");
    expect(reloaded.port).toBe(6000);
    expect(reloaded.searchUrl).toBe("http://searx.local");
    expect(reloaded.maxTurns).toBe(40);
    expect(reloaded.approvalMode).toBe("deny");

    // search_url temizlenebilir
    saveConfigSettings(config, { searchUrl: null });
    expect(config.searchUrl).toBeUndefined();
    expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("search_url:");
  });

  test("saveConfigSettings geçersiz agent/port/url değerlerini reddeder", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    const config = loadConfig({ cwd: work });
    const before = readFileSync(join(home, "config.yaml"), "utf8");

    expect(() => saveConfigSettings(config, { maxTurns: 0 })).toThrow(/max_turns/);
    expect(() => saveConfigSettings(config, { maxTurns: 1001 })).toThrow(/max_turns/);
    expect(() => saveConfigSettings(config, { subagentMaxTurns: 0 })).toThrow(/subagent_max_turns/);
    expect(() => saveConfigSettings(config, { terminalTimeoutMs: 999 })).toThrow(/terminal_timeout_ms/);
    expect(() => saveConfigSettings(config, { terminalTimeoutMs: 120001 })).toThrow(/terminal_timeout_ms/);
    expect(() => saveConfigSettings(config, { approvalMode: "hepsi" })).toThrow(/approval_mode/);
    expect(() => saveConfigSettings(config, { port: 70000 })).toThrow(/port/);
    expect(() => saveConfigSettings(config, { searchUrl: "ftp://x" })).toThrow(/search_url/);
    expect(() => saveConfigSettings(config, { baseUrl: "x" })).toThrow(/base_url/);
    expect(() => saveConfigSettings(config, { apiKeyEnv: "kötü ad" })).toThrow(/ortam/);

    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(before);
    expect(config.maxTurns).toBe(25);
    expect(config.approvalMode).toBe("ask");
  });

  test("models ekleme/silme/güncelleme ${ENV} referansını korur, anahtar değerini sızdırmaz", () => {
    process.env.TEST_KEY = "ana-secret";
    process.env.TEST_CLOUD_KEY = "bulut-secret";
    writeFileSync(
      join(home, "config.yaml"),
      [
        "# modeller yorumu",
        "base_url: http://x/v1",
        "model: ana",
        "api_key: ${TEST_KEY}",
        "models:",
        "  - id: ana",
        "    base_url: http://x/v1",
        "    model: ana-1",
        "  - id: bulut",
        "    label: Bulut",
        "    base_url: https://api.example.com/v1",
        "    api_key: ${TEST_CLOUD_KEY}",
        "    model: gpt-4o-mini",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    const pub = publicModels(config);
    expect(pub.find((m) => m.id === "bulut")?.apiKeyEnv).toBe("TEST_CLOUD_KEY");
    expect(JSON.stringify(pub)).not.toContain("bulut-secret");
    expect(JSON.stringify(pub)).not.toContain("ana-secret");

    // cloud modeli apiKeyEnv gönderilmeden güncellenince eski ${ENV} korunur
    saveConfigSettings(config, {
      models: [
        { id: "ana", base_url: "http://x/v1", model: "ana-1" },
        { id: "bulut", label: "Yeni Bulut", base_url: "https://api.example.com/v1", model: "gpt-4o" },
      ],
    });
    let written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("# modeller yorumu");
    expect(written).toContain("api_key: ${TEST_CLOUD_KEY}");
    expect(written).not.toContain("bulut-secret");
    expect(config.models.find((m) => m.id === "bulut")?.label).toBe("Yeni Bulut");
    expect(resolveModel(config, "bulut").apiKey).toBe("bulut-secret");
    expect(config.models.find((m) => m.id === "bulut")?.apiKeyEnv).toBe("TEST_CLOUD_KEY");

    // silme + yeni model ekleme
    saveConfigSettings(config, {
      models: [
        { id: "ana", base_url: "http://x/v1" },
        { id: "yeni", label: "Yeni", base_url: "https://yeni.example.com/v1", model: "y", apiKeyEnv: "TEST_KEY" },
      ],
    });
    written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).not.toContain("${TEST_CLOUD_KEY}");
    expect(written).toContain("api_key: ${TEST_KEY}");
    expect(config.models.map((m) => m.id)).toEqual(["ana", "yeni"]);
    expect(resolveModel(config, "yeni").apiKey).toBe("ana-secret");
    expect(resolveModel(config, "yeni").model).toBe("y");

    const reloaded = loadConfig({ cwd: work });
    expect(reloaded.models.map((m) => m.id)).toEqual(["ana", "yeni"]);
    expect(resolveModel(reloaded, "yeni").apiKey).toBe("ana-secret");
    expect(JSON.stringify(publicModels(reloaded))).not.toContain("ana-secret");

    // geçersiz model gövdeleri reddedilir
    expect(() => saveConfigSettings(config, { models: [] })).toThrow(/en az/);
    expect(() =>
      saveConfigSettings(config, {
        models: [
          { id: "a", base_url: "http://x" },
          { id: "a", base_url: "http://x" },
        ],
      }),
    ).toThrow(/Tekrarlanan/);
    expect(() => saveConfigSettings(config, { models: [{ id: "a", base_url: "ftp://x" }] })).toThrow(
      /base_url/,
    );
    expect(() =>
      saveConfigSettings(config, {
        models: [{ id: "a", base_url: "http://x", apiKeyEnv: "bad name" }],
      }),
    ).toThrow(/ortam/);
  });

  test("apiKeyEnv güncellemesi ${ENV} yazar ve canlı anahtarı yeniler", () => {
    process.env.TEST_KEY = "bir";
    process.env.TEST_CLOUD_KEY = "iki";
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\napi_key: ${TEST_KEY}\n");
    const config = loadConfig({ cwd: work });
    expect(config.api_key).toBe("bir");
    expect(config.apiKeyEnv).toBe("TEST_KEY");

    saveConfigSettings(config, { apiKeyEnv: "TEST_CLOUD_KEY" });
    expect(config.apiKeyEnv).toBe("TEST_CLOUD_KEY");
    expect(config.api_key).toBe("iki");
    const written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("api_key: ${TEST_CLOUD_KEY}");
    expect(written).not.toContain("${TEST_KEY}");
    expect(written).not.toContain("iki");

    saveConfigSettings(config, { apiKeyEnv: null });
    expect(config.apiKeyEnv).toBeUndefined();
    expect(config.api_key).toBe("");
    expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("api_key:");
  });

  test("mcp_servers env gizliliğini korur, telegram ${ENV} referansıyla güncellenir", () => {
    process.env.ULAQ_TELEGRAM_TOKEN = "tg-gizli-token";
    try {
      writeFileSync(
        join(home, "config.yaml"),
        [
          "# gateway yorumu",
          "base_url: http://x/v1",
          "model: m",
          "mcp_servers:",
          "  - name: dosyalar",
          "    command: npx",
          '    args: ["-y", "pkg", "/tmp"]',
          "    env:",
          "      DEBUG: '1'",
          "      API_TOKEN: gizli-env-degeri",
          "    cwd: /tmp",
          "telegram:",
          "  token: ${ULAQ_TELEGRAM_TOKEN}",
          "  allowed_users: [123]",
          "",
        ].join("\n"),
      );
      const config = loadConfig({ cwd: work });
      expect(config.mcpServers[0].env).toEqual({ DEBUG: "1", API_TOKEN: "gizli-env-degeri" });
      expect(config.telegram?.token).toBe("tg-gizli-token");

      // env alanı gönderilmezse mevcut env korunur; tokenEnv gönderilmezse token korunur
      saveConfigSettings(config, {
        mcpServers: [
          { name: "dosyalar", command: "npx", args: ["-y", "pkg", "/tmp"], cwd: "/tmp" },
          { name: "yeni", command: "/bin/mcp", args: [] },
        ],
        telegram: { allowedUsers: ["456", "456"] },
      });

      expect(config.mcpServers.map((s) => s.name)).toEqual(["dosyalar", "yeni"]);
      expect(config.mcpServers[0].env).toEqual({ DEBUG: "1", API_TOKEN: "gizli-env-degeri" });
      expect(config.telegram).toEqual({ token: "tg-gizli-token", allowedUsers: ["456"] });
      expect(config.telegramTokenEnv).toBe("ULAQ_TELEGRAM_TOKEN");
      expect(config.telegramAllowedUsers).toEqual(["456"]);

      let written = readFileSync(join(home, "config.yaml"), "utf8");
      expect(written).toContain("# gateway yorumu");
      expect(written).toContain("telegram:");
      expect(written).toContain("token: ${ULAQ_TELEGRAM_TOKEN}");
      expect(written).not.toContain("tg-gizli-token");

      process.env.OTHER_TG_TOKEN = "yeni-token";
      saveConfigSettings(config, {
        telegram: { tokenEnv: "OTHER_TG_TOKEN", allowedUsers: ["789"] },
      });
      expect(config.telegram).toEqual({ token: "yeni-token", allowedUsers: ["789"] });
      written = readFileSync(join(home, "config.yaml"), "utf8");
      expect(written).toContain("token: ${OTHER_TG_TOKEN}");
      expect(written).not.toContain("yeni-token");

      expect(() =>
        saveConfigSettings(config, { mcpServers: [{ name: "x", command: "", args: [] }] }),
      ).toThrow(/command/);
      expect(() =>
        saveConfigSettings(config, { telegram: { allowedUsers: ["abc"] } }),
      ).toThrow(/kullanıcı/);
      expect(() =>
        saveConfigSettings(config, { telegram: { tokenEnv: "kötü ad" } }),
      ).toThrow(/ortam/);

      // token temizlenince telegram kaldırılır
      saveConfigSettings(config, { telegram: { tokenEnv: null, allowedUsers: [] } });
      expect(config.telegram).toBeUndefined();
      expect(config.telegramTokenEnv).toBeUndefined();
      written = readFileSync(join(home, "config.yaml"), "utf8");
      expect(written).not.toContain("telegram:");
      delete process.env.OTHER_TG_TOKEN;
    } finally {
      delete process.env.ULAQ_TELEGRAM_TOKEN;
    }
  });
});

describe("skills.disabled (skill aç/kapat kalıcılığı)", () => {
  afterEach(() => resetSkillState());

  test("loadConfig skills.disabled okur, temizler ve core'a bildirir", () => {
    writeFileSync(
      join(home, "config.yaml"),
      [
        "# skill yorumu",
        "base_url: http://x/v1",
        "model: m",
        "skills:",
        "  disabled: [kapali, '  bos-birak  ', kapali, 7, '']",
        "",
      ].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.skillsDisabled).toEqual(["kapali", "bos-birak", "7"]);
    expect(isSkillDisabled("kapali")).toBe(true);
    expect(isSkillDisabled("acik")).toBe(false);
    // Varsayılan config şablonu anahtarı belgeler.
    expect(defaultConfigText()).toContain("# skills:\n#   disabled: []");
  });

  test("liste yokken boş döner; düz skills_disabled anahtarı da desteklenir", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    expect(loadConfig({ cwd: work }).skillsDisabled).toEqual([]);
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\nskills_disabled: [eski]\n");
    expect(loadConfig({ cwd: work }).skillsDisabled).toEqual(["eski"]);
    expect(isSkillDisabled("eski")).toBe(true);
  });

  test("saveConfigSettings skills.disabled'ı yazar, yorumları korur; restart sonrası korunur", () => {
    writeFileSync(
      join(home, "config.yaml"),
      ["# kullanıcı yorumu", "base_url: http://x/v1", "model: m", "port: 5555", ""].join("\n"),
    );
    const config = loadConfig({ cwd: work });
    expect(config.skillsDisabled).toEqual([]);

    saveConfigSettings(config, { skillsDisabled: ["kapali", "kapali", "diger"] });
    expect(config.skillsDisabled).toEqual(["kapali", "diger"]);
    expect(isSkillDisabled("kapali")).toBe(true);

    const written = readFileSync(join(home, "config.yaml"), "utf8");
    expect(written).toContain("# kullanıcı yorumu");
    expect(written).toContain("port: 5555");
    expect(written).toContain("skills:\n  disabled:\n    - kapali\n    - diger");

    // Restart: core durumu sıfırlanır, config dosyasından geri gelir.
    resetSkillState();
    expect(isSkillDisabled("kapali")).toBe(false);
    const reloaded = loadConfig({ cwd: work });
    expect(reloaded.skillsDisabled).toEqual(["kapali", "diger"]);
    expect(isSkillDisabled("kapali")).toBe(true);

    // Tekrar açınca listeden çıkar; diğer giriş korunur.
    saveConfigSettings(reloaded, { skillsDisabled: ["diger"] });
    expect(reloaded.skillsDisabled).toEqual(["diger"]);
    expect(isSkillDisabled("kapali")).toBe(false);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("skills:\n  disabled:\n    - diger\n");
  });

  test("geçersiz skills.disabled reddedilir; dosya ve canlı config değişmez", () => {
    writeFileSync(join(home, "config.yaml"), "base_url: http://x/v1\nmodel: m\n");
    const config = loadConfig({ cwd: work });
    const before = readFileSync(join(home, "config.yaml"), "utf8");

    expect(() => saveConfigSettings(config, { skillsDisabled: "kapali" })).toThrow(/liste/);
    expect(() => saveConfigSettings(config, { skillsDisabled: ["kapali", ""] })).toThrow(/boş olamaz/);
    expect(() => saveConfigSettings(config, { skillsDisabled: [5] })).toThrow(/boş olamaz/);

    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(before);
    expect(config.skillsDisabled).toEqual([]);
    expect(isSkillDisabled("kapali")).toBe(false);
  });
});
