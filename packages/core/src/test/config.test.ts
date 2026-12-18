import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_TURNS,
  loadConfig,
  resolveModel,
  publicModels,
  saveConfigSettings,
} from "../config";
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

  test("context_limit, compaction_threshold ve fallback varsayılanları", () => {
    const config = loadConfig({ cwd: work });
    expect(config.contextLimit).toBe(8192);
    expect(config.compactionThreshold).toBe(0.75);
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
    expect(config.compactionThreshold).toBe(0.75);
    expect(config.fallback).toEqual([]);

    writeFileSync(
      join(home, "config.yaml"),
      "base_url: http://x/v1\nmodel: m\ncontext_limit: abc\ncompaction_threshold: 0\n",
    );
    const config2 = loadConfig({ cwd: work });
    expect(config2.contextLimit).toBe(8192);
    expect(config2.compactionThreshold).toBe(0.75);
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
