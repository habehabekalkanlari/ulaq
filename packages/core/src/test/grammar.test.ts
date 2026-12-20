import { describe, expect, test } from "bun:test";
import { buildToolCallGrammar, GRAMMAR_MAX_CALLS } from "../grammar";
import type { ToolSpec } from "../provider";
import { parseGbnf } from "./gbnf-check";

function tool(name: string, parameters: Record<string, unknown>): ToolSpec {
  return { name, description: `${name} tool`, parameters };
}

const pathTool = tool("read_file", {
  type: "object",
  properties: {
    path: { type: "string" },
    offset: { type: "integer" },
    limit: { type: "integer" },
  },
  required: ["path"],
});

const writeTool = tool("write_file", {
  type: "object",
  properties: {
    path: { type: "string" },
    content: { type: "string" },
  },
  required: ["path", "content"],
});

const cmdTool = tool("terminal", {
  type: "object",
  properties: {
    command: { type: "string" },
    cwd: { type: "string" },
    timeout_ms: { type: "integer" },
  },
  required: ["command"],
});

const noArgsTool = tool("list_files", {
  type: "object",
  properties: { path: { type: "string" }, depth: { type: "integer" } },
});

function accepts(grammar: string, text: string): boolean {
  return parseGbnf(grammar).match(text);
}

function build(tools: ToolSpec[] = [pathTool, writeTool, cmdTool, noArgsTool]): string {
  return buildToolCallGrammar(tools);
}

describe("gramer geçerliliği", () => {
  test("üretilen gramer ayrıştırılır ve tüm kurallar tanımlıdır", () => {
    const grammar = build();
    const parsed = parseGbnf(grammar);
    expect(parsed.rules.has("root")).toBe(true);
    expect(parsed.rules.has("call-array")).toBe(true);
    expect(parsed.rules.has("ws")).toBe(true);
  });

  test("ws sınırlıdır: {0,64}", () => {
    expect(build()).toMatch(/^ws ::= \( \[ \\t\\n\\r\] \) ?\{0,64\}$/m);
  });

  test("kural adları GBNF sözdizimine uyar (alt çizgi yok)", () => {
    const grammar = build();
    const ruleNames = [...grammar.matchAll(/^([^\s:#]+) ::=/gm)].map((m) => m[1]!);
    expect(ruleNames.length).toBeGreaterThan(0);
    for (const name of ruleNames) {
      expect(name).toMatch(/^[A-Za-z0-9-]+$/);
    }
  });

  test("aynı sanitize edilmiş ada düşen tool'lar çakışmaz", () => {
    const grammar = build([
      tool("a_b", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
      tool("a-b", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
    ]);
    const parsed = parseGbnf(grammar);
    expect(parsed.rules.has("call-a-b")).toBe(true);
    // ikinci tool için ayrı kural gerekir; aksi halde a-b tool'u gramerde iki kez anılır
    const names = [...grammar.matchAll(/^([a-z0-9-]+) ::=/gm)].map((m) => m[1]!);
    expect(new Set(names).size).toBe(names.length);
    expect(accepts(grammar, '[{"tool":"a_b","args":{"path":"x"}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"a-b","args":{"path":"x"}}]')).toBe(true);
  });

  test("güvenli olmayan tool adı gramerde literal olarak yer almaz", () => {
    const grammar = build([
      tool('bad"name', { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
    ]);
    expect(() => parseGbnf(grammar)).not.toThrow();
  });
});

describe("root her zaman dizi", () => {
  test("tek çağrı [{...}] biçiminde kabul edilir", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"read_file","args":{"path":"a.ts"}}]')).toBe(true);
  });

  test("çıplak nesne kökü reddedilir", () => {
    const grammar = build();
    expect(accepts(grammar, '{"tool":"read_file","args":{"path":"a.ts"}}')).toBe(false);
  });

  test("boş dizi reddedilir", () => {
    const grammar = build();
    expect(accepts(grammar, "[]")).toBe(false);
  });

  test(`en fazla ${GRAMMAR_MAX_CALLS} çağrı kabul edilir, fazlası reddedilir`, () => {
    const grammar = build();
    const call = '{"tool":"read_file","args":{"path":"a.ts"}}';
    const make = (n: number) => `[${Array.from({ length: n }, () => call).join(",")}]`;
    expect(GRAMMAR_MAX_CALLS).toBe(16);
    expect(accepts(grammar, make(16))).toBe(true);
    expect(accepts(grammar, make(17))).toBe(false);
  });

  test("dizi içinde boşluk ve satır sonu kabul edilir", () => {
    const grammar = build();
    const text = '[\n  {"tool":"read_file","args":{"path":"a.ts"}}\n]';
    expect(accepts(grammar, text)).toBe(true);
  });

  test("64 boşlukla ayırma kabul, 65 reddedilir", () => {
    const grammar = build();
    const base = '{"tool":"read_file","args":{"path":"a.ts"}}';
    expect(accepts(grammar, `[${base}${",".padEnd(1)}${" ".repeat(64)}${base}]`)).toBe(true);
    expect(accepts(grammar, `[${base},${" ".repeat(65)}${base}]`)).toBe(false);
  });
});

describe("tool adı beyaz listesi", () => {
  test("izinli tool kabul edilir", () => {
    const grammar = build([pathTool]);
    expect(accepts(grammar, '[{"tool":"read_file","args":{"path":"a"}}]')).toBe(true);
  });

  test("izinli olmayan tool gramerde hiç yoktur", () => {
    const grammar = build([pathTool]);
    expect(grammar).not.toContain('\\"terminal\\"');
    expect(grammar).not.toContain("call-terminal");
    expect(grammar).not.toContain("write_file");
    expect(grammar).not.toContain("call-write-file");
    expect(accepts(grammar, '[{"tool":"terminal","args":{"command":"ls"}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"write_file","args":{"path":"a","content":"b"}}]')).toBe(false);
  });
});

describe("zorunlu argümanlar", () => {
  test("zonunlu string argüman boş olamaz", () => {
    const grammar = build([pathTool]);
    expect(accepts(grammar, '[{"tool":"read_file","args":{"path":""}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"read_file","args":{}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"read_file","args":{"path":"a"}}]')).toBe(true);
  });

  test("şemadaki required sırasına göre ilk sırada gelir", () => {
    const grammar = build([writeTool]);
    expect(accepts(grammar, '[{"tool":"write_file","args":{"path":"a","content":"x"}}]')).toBe(true);
    // ters sıra kabul edilmez: zorunlu alanlar başta ve şemadaki sırada
    expect(accepts(grammar, '[{"tool":"write_file","args":{"content":"x","path":"a"}}]')).toBe(false);
  });

  test("zonunlu olmayan ek alanlar sonradan eklenebilir", () => {
    const grammar = build([pathTool]);
    expect(
      accepts(grammar, '[{"tool":"read_file","args":{"path":"a","offset":5,"limit":10}}]'),
    ).toBe(true);
    expect(accepts(grammar, '[{"tool":"read_file","args":{"path":"a","x":{"y":[1,2]}}}]')).toBe(true);
  });

  test("zonunlu olmayan türler de kendi kuralıyla gelir", () => {
    const grammar = build([cmdTool, noArgsTool]);
    expect(accepts(grammar, '[{"tool":"terminal","args":{"command":"ls -la"}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"terminal","args":{"command":""}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"terminal","args":{}}]')).toBe(false);
    // zorunlu olmayan integer sonradan gelebilir
    expect(accepts(grammar, '[{"tool":"terminal","args":{"command":"ls","timeout_ms":1000}}]')).toBe(true);
  });

  test("zorunlu integer argüman sayı olarak gelir", () => {
    const grammar = build([
      tool("list_files", {
        type: "object",
        properties: { path: { type: "string" }, depth: { type: "integer" } },
        required: ["depth"],
      }),
    ]);
    expect(accepts(grammar, '[{"tool":"list_files","args":{"depth":2}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"list_files","args":{"depth":"2"}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"list_files","args":{"depth":2,"path":"."}}]')).toBe(true);
  });

  test("zorunlu argümanı olmayan tool serbest args ile çağrılabilir", () => {
    const grammar = build([noArgsTool]);
    expect(accepts(grammar, '[{"tool":"list_files","args":{}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"list_files","args":{"path":"src","depth":2}}]')).toBe(true);
  });

  test("birden fazla zorunlu argümanın hepsi boş olamaz", () => {
    const grammar = build([writeTool]);
    expect(accepts(grammar, '[{"tool":"write_file","args":{"path":"a","content":""}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"write_file","args":{"path":"","content":"x"}}]')).toBe(false);
  });
});

describe("terminal dalları: reply ve finish", () => {
  test("tool listesi boş olsa da reply ve finish vardır", () => {
    const grammar = build([]);
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"Merhaba"}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"finish","args":{"summary":"Bitti"}}]')).toBe(true);
    expect(grammar).toContain('\\"reply\\"');
    expect(grammar).toContain('\\"finish\\"');
  });

  test("reply text zorunludur ve boş olamaz", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":""}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"reply","args":{}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"tamam"}}]')).toBe(true);
  });

  test("finish summary zorunludur ve boş olamaz", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"finish","args":{"summary":""}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"finish","args":{}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"finish","args":{"summary":"iş bitti"}}]')).toBe(true);
  });

  test("reply metni yumuşak karakterde kapanamaz", () => {
    const grammar = build();
    for (const soft of [" ", ":", "(", "[", "{", "=", ","]) {
      const text = JSON.stringify(`memory${soft}`).replace(/\\"/g, '"');
      expect(accepts(grammar, `[{"tool":"reply","args":{"text":${text}}}]`)).toBe(false);
      // karakterden sonra bir şey gelirse kapanabilir
      const ok = JSON.stringify(`memory${soft}x`).replace(/\\"/g, '"');
      expect(accepts(grammar, `[{"tool":"reply","args":{"text":${ok}}}]`)).toBe(true);
    }
  });

  test("finish summary de yumuşak karakterde kapanamaz", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"finish","args":{"summary":"fiyat: "}}]')).toBe(false);
    expect(accepts(grammar, '[{"tool":"finish","args":{"summary":"fiyat: 5"}}]')).toBe(true);
  });

  test("tırnak kaçışı ve iç tırnak reply metninde çalışır", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"stored in memory: \\"foo\\""}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"satır1\\nsatır2"}}]')).toBe(true);
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"C:\\\\Users"}}]')).toBe(true);
  });

  test("reply ve finish'den sonra serbest ek alanlar gelebilir", () => {
    const grammar = build();
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"tamam","x":1}}]')).toBe(true);
  });

  test("reply ve finish tool adı listesine dahil edilse bile tek dal kalır", () => {
    const grammar = build([
      pathTool,
      tool("reply", { type: "object", properties: { text: { type: "string" } }, required: ["text"] }),
    ]);
    const parsed = parseGbnf(grammar);
    expect(parsed.rules.has("reply-call")).toBe(true);
    expect(accepts(grammar, '[{"tool":"reply","args":{"text":"tamam"}}]')).toBe(true);
  });
});

describe("gerçek Ulaq tool'larıyla", () => {
  test("çekirdek tool listesiyle üretilen gramer geçerli ve çağrıları kabul eder", () => {
    const grammar = build([pathTool, writeTool, cmdTool, noArgsTool]);
    parseGbnf(grammar);
    expect(accepts(grammar, '[{"tool":"terminal","args":{"command":"bun test"}}]')).toBe(true);
    expect(
      accepts(
        grammar,
        '[{"tool":"write_file","args":{"path":"a.ts","content":"const x = 1;"}},{"tool":"terminal","args":{"command":"bun test"}}]',
      ),
    ).toBe(true);
    expect(
      accepts(grammar, '[{"tool":"read_file","args":{"path":"a.ts","limit":20}}]'),
    ).toBe(true);
  });

  test("gramer deterministik ve aynı girdiden aynı çıktıyı üretir", () => {
    expect(build()).toBe(build());
  });
});
