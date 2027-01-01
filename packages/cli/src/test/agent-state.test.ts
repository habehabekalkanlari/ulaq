import { describe, expect, test } from "bun:test";
import {
  BOT_STATES,
  EVENT_STATES,
  TOOL_STATES,
  botState,
  describeTool,
  isRateLimit,
  subagentStateFromNote,
  toolState,
} from "../agent-ui/agent-state";
import { SPINNER_STATES } from "../agent-ui/spinner";

describe("durum eşlemesi: tool adı → spinner", () => {
  test("spec tablosu birebir", () => {
    expect(TOOL_STATES).toEqual({
      web_search: "searching",
      agent_reach: "searching",
      read_file: "reading",
      list_files: "reading",
      write_file: "writing",
      exec_code: "thinking",
      delegate_task: "delegating",
      memory: "remembering",
      browser_open: "searching",
      browser_read: "searching",
      browser_snapshot: "searching",
    });
    expect(toolState("web_search")).toBe("searching");
    expect(toolState("browser_read")).toBe("searching");
    expect(toolState("exec_code")).toBe("thinking");
    expect(toolState("memory")).toBe("remembering");
  });

  test("eşlemede olmayan tool → thinking", () => {
    expect(toolState("terminal")).toBe("thinking");
    expect(toolState("cron")).toBe("thinking");
    expect(toolState("yok_araç")).toBe("thinking");
    expect(toolState("")).toBe("thinking");
  });
});

describe("durum eşlemesi: bot varsayılanı", () => {
  test("bes bot + bilinmeyen", () => {
    expect(BOT_STATES).toEqual({
      arastirmaci: "searching",
      kodcu: "writing",
      testci: "runningTests",
      "hata-avcisi": "findingTheBug",
      elestirmen: "reviewing",
    });
    expect(botState("arastirmaci")).toBe("searching");
    expect(botState("kodcu")).toBe("writing");
    expect(botState("testci")).toBe("runningTests");
    expect(botState("hata-avcisi")).toBe("findingTheBug");
    expect(botState("elestirmen")).toBe("reviewing");
    expect(botState("ulaq")).toBe("thinking");
    expect(botState(undefined)).toBe("thinking");
  });
});

describe("durum eşlemesi: olaylar", () => {
  test("onay, kullanıcı, özet, rate limit, ses, boşta", () => {
    expect(EVENT_STATES).toEqual({
      approval_request: "askingToRun",
      waiting_user: "waitingForYou",
      context_compacted: "compacting",
      rate_limited: "rateLimited",
      voice_listening: "listening",
      idle: "sleeping",
    });
    for (const state of Object.values(EVENT_STATES)) expect(SPINNER_STATES).toContain(state);
  });

  test("isRateLimit: 429 ve rate limit ifadeleri; diğer HTTP hataları değil", () => {
    expect(isRateLimit("429 Too Many Requests")).toBe(true);
    expect(isRateLimit("HTTP 429")).toBe(true);
    expect(isRateLimit("rate limit exceeded, retry later")).toBe(true);
    expect(isRateLimit("RATE-LIMIT")).toBe(true);
    expect(isRateLimit("400 Bad Request")).toBe(false);
    expect(isRateLimit("connection refused")).toBe(false);
    expect(isRateLimit("")).toBe(false);
    expect(isRateLimit(undefined)).toBe(false);
  });

  test("subagent ilerleme notundan durum: tool adı eşleşirse tool durumu, değilse bot varsayılanı", () => {
    expect(subagentStateFromNote("web_search: bun docs", "arastirmaci")).toBe("searching");
    expect(subagentStateFromNote("write_file: a.ts", "kodcu")).toBe("writing");
    expect(subagentStateFromNote("read_file: src/x.ts", "testci")).toBe("reading");
    expect(subagentStateFromNote("exec_code: return 1", "ulaq")).toBe("thinking");
    expect(subagentStateFromNote("terminal: ls", "kodcu")).toBe("thinking"); // eşleşmeyen tool → thinking
    expect(subagentStateFromNote("tur 2", "testci")).toBe("runningTests");
    expect(subagentStateFromNote("✓ ok", "elestirmen")).toBe("reviewing");
    expect(subagentStateFromNote("✗ hata", "hata-avcisi")).toBe("findingTheBug");
    expect(subagentStateFromNote("başladı", "yok-bot")).toBe("thinking");
  });
});

describe("describeTool: spinner etiketi", () => {
  test("en açıklayıcı argümanı kısaca gösterir", () => {
    expect(describeTool("web_search", { query: "bun docs" })).toBe('web_search "bun docs"');
    expect(describeTool("agent_reach", { channel: "github", action: "search", target: "ulaq" })).toBe(
      "agent_reach github/search/ulaq",
    );
    expect(describeTool("read_file", { path: "src/a.ts" })).toBe("read_file src/a.ts");
    expect(describeTool("list_files", {})).toBe("list_files");
    expect(describeTool("write_file", { path: "p.txt" })).toBe("write_file p.txt");
    expect(describeTool("terminal", { command: "echo selam" })).toBe("terminal echo selam");
    expect(describeTool("delegate_task", { role: "kodcu", task: "uzun görev" })).toBe("delegate_task kodcu");
    expect(describeTool("exec_code", { code: "const a = 1;\nreturn a" })).toBe("exec_code const a = 1;");
    expect(describeTool("browser_open", { url: "https://x.example/y" })).toBe("browser_open https://x.example/y");
    expect(describeTool("browser_click", { selector: "#ok" })).toBe("browser_click #ok");
    expect(describeTool("memory", { action: "add", target: "memory" })).toBe("memory add memory");
    expect(describeTool("settings", { action: "update", model: "freepi" })).toBe("settings update");
    expect(describeTool("yok", { a: 1 })).toBe('yok {"a":1}');
  });

  test("uzun değerler kısalır, etiket tek satırdır", () => {
    const long = describeTool("write_file", { path: "p", content: "x".repeat(100) });
    expect(long).toBe("write_file p");
    const cmd = describeTool("terminal", { command: "echo " + "y".repeat(200) });
    expect(cmd.length).toBeLessThan(80);
    expect(cmd.endsWith("…")).toBe(true);
    expect(describeTool("web_search", { query: "satır1\nsatır2" })).toBe('web_search "satır1 satır2"');
  });
});
