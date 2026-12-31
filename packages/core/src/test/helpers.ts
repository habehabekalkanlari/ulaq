import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UlaqConfig } from "../config";
import type { ChatMessage, ProviderEvent } from "../types";
import type { ProviderFn } from "../agent";

export function tempDir(prefix = "ulaq-test-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testConfig(home: string, cwd: string, overrides: Partial<UlaqConfig> = {}): UlaqConfig {
  const base = {
    id: "test-model",
    label: "Test Model",
    base_url: "http://127.0.0.1:1/v1",
    model: "test-model",
  };
  return {
    home,
    cwd,
    base_url: base.base_url,
    api_key: "",
    model: "test-model",
    models: [base],
    port: 0,
    maxTurns: 25,
    subagentMaxTurns: 15,
    terminalTimeoutMs: 30_000,
    approvalMode: "ask",
    skillsDirs: [join(home, "skills")],
    skillsDisabled: [],
    learning: false,
    evolution: { enabled: false },
    memory: { enabled: false },
    sandbox: { enabled: false, mode: "normal" },
    contextLimit: 100000,
    compactionThreshold: 0.75,
    fallback: [],
    mcpServers: [],
    mcpAutoApprove: [],
    browser: "none",
    browserEnabled: false,
    browserHeadless: false,
    browserScreenshotEnabled: true,
    liveModel: "gemini-3.8-live",
    geminiApiKey: "",
    ...overrides,
  };
}

export interface ScriptToolCall {
  id?: string;
  name: string;
  arguments: string | Record<string, unknown>;
}

export interface ScriptTurn {
  text?: string;
  reasoning?: string;
  toolCalls?: ScriptToolCall[];
  finishReason?: string;
  error?: string;
  /** İlk parçadan önce bekleme süresi (ms); yavaş modeli taklit eder. */
  delayMs?: number;
}

export function chunks(s: string, size = 3): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

/** Testler için senaryolu sahte provider. */
export function scriptedProvider(turns: ScriptTurn[]): {
  provider: ProviderFn;
  requests: { messages: ChatMessage[]; tools: unknown[]; model: string; baseUrl: string }[];
} {
  const requests: { messages: ChatMessage[]; tools: unknown[]; model: string; baseUrl: string }[] = [];
  let i = 0;
  const partials: ProviderEvent[] = [];
  const provider: ProviderFn = async function* (req) {
    requests.push({
      messages: req.messages.map((m) => ({ ...m })),
      tools: req.tools,
      model: req.model,
      baseUrl: req.baseUrl,
    });
    const turn = turns[Math.min(i, turns.length - 1)];
    i++;
    if (!turn) {
      yield { type: "finish", finishReason: "stop" };
      return;
    }
    if (turn.error) throw new Error(turn.error);
    if (turn.reasoning) {
      for (const piece of chunks(turn.reasoning)) yield { type: "reasoning_delta", text: piece };
    }
    if (turn.text) {
      for (const piece of chunks(turn.text)) yield { type: "text_delta", text: piece };
    }
    (turn.toolCalls ?? []).forEach((tc, idx) => {
      const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
      const mid = Math.max(1, Math.floor(args.length / 2));
      partials.push({
        type: "tool_call",
        index: idx,
        id: tc.id ?? `call_${i}_${idx}`,
        name: tc.name,
        argumentsDelta: args.slice(0, mid),
      });
      if (args.slice(mid)) {
        partials.push({
          type: "tool_call",
          index: idx,
          argumentsDelta: args.slice(mid),
        });
      }
    });
    for (const ev of partials) yield ev;
    partials.length = 0;
    yield {
      type: "finish",
      finishReason: turn.finishReason ?? (turn.toolCalls?.length ? "tool_calls" : "stop"),
    };
  };
  return { provider, requests };
}
