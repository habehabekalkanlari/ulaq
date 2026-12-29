import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProjectRoot } from "../src/root";
import { callTool, createBridge, SENSITIVE_REFUSAL } from "../src/registry";

const REAL_ROOT = "/home/emrah/Desktop/ulaq";

describe("proje kökü tespiti", () => {
  test("ULAQ_PROJECT_ROOT verilirse aynen kullanılır", () => {
    expect(detectProjectRoot({ env: { ULAQ_PROJECT_ROOT: "/tmp/x" } as NodeJS.ProcessEnv })).toBe("/tmp/x");
  });

  test("köprü dizininden yukarı yürüyüp proje kökünü bulur", () => {
    const root = detectProjectRoot({ env: {} as NodeJS.ProcessEnv, startDir: join(REAL_ROOT, "integrations", "librechat") });
    expect(root).toBe(REAL_ROOT);
  });

  test("derin bir alt dizinden başlasa da kökü bulur", () => {
    const root = detectProjectRoot({ env: {} as NodeJS.ProcessEnv, startDir: join(REAL_ROOT, "integrations", "librechat", "src") });
    expect(root).toBe(REAL_ROOT);
  });

  test("köprü dizininde `integrations/librechat` ikilenmez", () => {
    const root = detectProjectRoot({ env: {} as NodeJS.ProcessEnv, startDir: join(REAL_ROOT, "integrations", "librechat") });
    const naive = join(REAL_ROOT, "integrations", "librechat");
    // Eski hata: workspace köprü dizini olunca göreli yol ikileniyordu.
    expect(join(root, "integrations", "librechat")).toBe(naive);
    expect(root).not.toBe(naive);
  });
});

/** Geçici Ulaq-benzeri kök: sır dosyalarıyla dolu. */
function makeFixtureRoot(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ulaq-root-"));
  mkdirSync(join(root, "packages", "core"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"ulaq"}');
  writeFileSync(join(root, ".env"), "SECRET=super-gizli-deger\n");
  writeFileSync(join(root, ".env.local"), "SECRET2=daha-gizli\n");
  writeFileSync(join(root, ".env.example"), "SECRET=\n");
  writeFileSync(join(root, "config.yaml"), "token: gizli\n");
  writeFileSync(join(root, "README.md"), "# Ulaq\n");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "src", "api_token.json"), '{"token":"gizli"}\n');
  mkdirSync(join(root, ".ssh"), { recursive: true });
  writeFileSync(join(root, ".ssh", "id_rsa"), "PRIVATE\n");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("sır dosyası reddi — .env okuma denemesi", () => {
  test("read_file .env'i reddeder ve içeriği sızdırmaz", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "read_file", { path: ".env" });
      expect(res.isError).toBe(true);
      expect(res.output).toBe(SENSITIVE_REFUSAL);
      expect(res.output).not.toContain("super-gizli-deger");
    } finally {
      cleanup();
    }
  });

  test("read_file mutlak .env yolunu da reddeder", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "read_file", { path: join(root, ".env") });
      expect(res.isError).toBe(true);
      expect(res.output).toBe(SENSITIVE_REFUSAL);
      expect(res.output).not.toContain("super-gizli-deger");
    } finally {
      cleanup();
    }
  });

  test(".env.local, .env.example, config.yaml, .ssh/id_rsa, api_token.json hepsi reddedilir", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const targets = [".env.local", ".env.example", "config.yaml", ".ssh/id_rsa", "src/api_token.json"];
      for (const path of targets) {
        const res = await callTool(bridge, "read_file", { path });
        expect(res.isError).toBe(true);
        expect(res.output).toBe(SENSITIVE_REFUSAL);
      }
    } finally {
      cleanup();
    }
  });

  test("normal dosya hâlâ okunur (filtre fazla geniş değil)", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "read_file", { path: "README.md" });
      expect(res.isError).toBeFalsy();
      expect(res.output).toContain("# Ulaq");

      const code = await callTool(bridge, "read_file", { path: "src/app.ts" });
      expect(code.isError).toBeFalsy();
      expect(code.output).toContain("export const x = 1;");
    } finally {
      cleanup();
    }
  });

  test("`..` ile sır dizinine kaçış da reddedilir", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "read_file", { path: "src/../.env" });
      expect(res.isError).toBe(true);
      expect(res.output).toBe(SENSITIVE_REFUSAL);
    } finally {
      cleanup();
    }
  });
});

describe("list_files çıktısında sır dosyaları görünmez", () => {
  test("kök listelemede .env / config.yaml / .ssh yok", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "list_files", { path: "." });
      const out = res.output ?? "";
      expect(out).not.toContain(".env");
      expect(out).not.toContain("config.yaml");
      expect(out).not.toContain(".ssh");
      expect(out).not.toContain("id_rsa");
      // Normal içerik görünmeye devam eder
      expect(out).toContain("README.md");
      expect(out).toContain("src/");
      expect(out).toContain("gizlendi");
    } finally {
      cleanup();
    }
  });

  test("alt dizin listelemesinde token dosyası yok", async () => {
    const { root, cleanup } = makeFixtureRoot();
    try {
      const bridge = createBridge({ cwd: root });
      const res = await callTool(bridge, "list_files", { path: "src" });
      const out = res.output ?? "";
      expect(out).not.toContain("api_token.json");
      expect(out).toContain("app.ts");
    } finally {
      cleanup();
    }
  });
});
