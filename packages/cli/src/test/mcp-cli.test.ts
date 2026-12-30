import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UlaqConfig } from "@ulaq/core";
import { tempDir, testConfig } from "../../../core/src/test/helpers";
import { MCP_HELP, runMcpCli } from "../mcp-cli";

const MOCK = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } });
    else if (msg.method === "tools/list") out({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Metni yansıtır" }, { name: "topla", description: "Toplar" }] } });
  }
});
function out(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
`;

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;
let mockScript: string;

function collect() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, log: (s: string) => out.push(s), fail: (s: string) => err.push(s) };
}

beforeEach(() => {
  const a = tempDir("ulaq-mcp-cli-home-");
  const b = tempDir("ulaq-mcp-cli-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mockScript = join(work, "mock-mcp.js");
  writeFileSync(mockScript, MOCK);
  config = testConfig(home, work, {
    mcpServers: [
      { name: "mock", command: process.execPath, args: [mockScript] },
      { name: "kapali", command: process.execPath, args: [mockScript], enabled: false },
    ],
  });
});
afterEach(() => cleanup());

describe("ulaq mcp CLI", () => {
  test("listele: sunucuları ve araç sayılarını gösterir; devre dışı sunucu başlatılmaz", async () => {
    const io = collect();
    expect(await runMcpCli(config, ["listele"], io.log, io.fail, { timeoutMs: 5000 })).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("mock");
    expect(text).toContain("2 araç");
    expect(text).toContain("kapali");
    expect(text).toContain("devre dışı");
    expect(io.err).toHaveLength(0);
  });

  test("test <sunucu>: bağlanır ve araçları basar", async () => {
    const io = collect();
    expect(await runMcpCli(config, ["test", "mock"], io.log, io.fail, { timeoutMs: 5000 })).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain("mock");
    expect(text).toContain("echo");
    expect(text).toContain("topla");
    expect(text).toContain("Metni yansıtır");
  });

  test("eksik/bilinmeyen sunucu, hatalı alt komut ve help", async () => {
    const io = collect();
    expect(await runMcpCli(config, ["test"], io.log, io.fail)).toBe(1);
    expect(io.err.join("\n")).toContain("Kullanım");

    const io2 = collect();
    expect(await runMcpCli(config, ["test", "yok"], io2.log, io2.fail)).toBe(1);
    expect(io2.err.join("\n")).toContain("bulunamadı");

    const io3 = collect();
    expect(await runMcpCli(config, ["zart"], io3.log, io3.fail)).toBe(1);
    expect(io3.err.join("\n")).toContain("Bilinmeyen");

    const ioHelp = collect();
    expect(await runMcpCli(config, ["help"], ioHelp.log, ioHelp.fail)).toBe(0);
    expect(ioHelp.out.join("\n")).toBe(MCP_HELP);
  });

  test("bağlanamayan sunucu test komutunda zarif hata verir", async () => {
    const bad = testConfig(home, work, {
      mcpServers: [{ name: "bozuk", command: process.execPath, args: [join(work, "yok.js")] }],
    });
    const io = collect();
    expect(await runMcpCli(bad, ["test", "bozuk"], io.log, io.fail, { timeoutMs: 2000 })).toBe(1);
    expect(io.err.join("\n")).toContain("Hata");
  });
});
