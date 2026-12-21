import { statSync } from "node:fs";
import { getBot, listBots } from "./bots";
import type { UlaqConfig } from "./config";
import type { JobRecord, JobStore } from "./jobs";
import { MemoryStore, memoryFileName, type MemoryKind } from "./memory";
import { makeSnippet, type SearchResult, type SessionStore } from "./sessions";

export type SearchEngine = "fts5" | "like";

export interface ChatSearchHit {
  type: "chat";
  id: string;
  title: string;
  snippet: string;
  date: number;
  botId: string;
  botName: string;
  sessionId: string;
  sessionTitle: string;
  messageId: number;
  role: string;
}

export interface JobSearchItem {
  type: "job";
  id: string;
  title: string;
  snippet: string;
  date: number;
  botId: string;
  botName: string;
  jobId: string;
  sessionId: string | null;
  task: string;
  status: JobRecord["status"];
  startedAt: number;
  finishedAt: number | null;
  outputSummary: string | null;
  error: string | null;
  judgeStatus: JobRecord["judgeStatus"];
  judgeReason: JobRecord["judgeReason"];
}

export interface OutputSearchItem {
  type: "output";
  id: string;
  title: string;
  snippet: string;
  date: number;
  botId: string;
  botName: string;
  outputId: number;
  jobId: string;
  sessionId: string | null;
  tool: string;
  command: string | null;
  output: string;
  isError: boolean;
  createdAt: number;
}

export interface MemorySearchHit {
  type: "memory";
  id: string;
  title: string;
  snippet: string;
  date: number;
  botId: string;
  botName: string;
  memoryKind: MemoryKind;
  fileName: string;
}

export type GroupedSearchHit = ChatSearchHit | JobSearchItem | OutputSearchItem | MemorySearchHit;

export interface SearchGroups {
  chats: ChatSearchHit[];
  jobs: JobSearchItem[];
  outputs: OutputSearchItem[];
  memory: MemorySearchHit[];
}

export interface GroupedSearchResult {
  query: string;
  engine: SearchEngine;
  /** Eski düz sohbet sonuçları (CLI/UI uyumluluğu için korunur). */
  results: SearchResult[];
  groups: SearchGroups;
}

export interface SearchAllInput {
  query: string;
  limit?: number;
  config: UlaqConfig;
  sessions: SessionStore;
  jobs: JobStore;
  memory: MemoryStore;
}

function botNameFor(config: UlaqConfig, botId: string): string {
  if (botId === "hafiza") return "Hafıza";
  const bot = getBot(config, botId);
  if (bot) return bot.name;
  if (botId === "ulaq") return "Ulaq";
  return listBots(config).find((b) => b.id === botId)?.name ?? botId;
}

function tokensOf(query: string): string[] {
  return (query.toLocaleLowerCase("tr").match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean);
}

function lineMatches(line: string, query: string, tokens: string[]): boolean {
  const lower = line.toLocaleLowerCase("tr");
  const full = query.trim().toLocaleLowerCase("tr");
  if (full && lower.includes(full)) return true;
  if (tokens.length === 0) return false;
  return tokens.every((t) => lower.includes(t));
}

function fileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Date.now();
  }
}

/** Hafıza dosyalarını (MEMORY.md, USER.md) satır bazında arar. */
export function searchMemory(
  config: UlaqConfig,
  memory: MemoryStore,
  query: string,
  limit = 20,
): MemorySearchHit[] {
  const tokens = tokensOf(query);
  if (tokens.length === 0) return [];
  const hits: MemorySearchHit[] = [];
  for (const kind of ["memory", "user"] as const) {
    const content = memory.read(kind);
    if (!content.trim()) continue;
    const fileName = memoryFileName(kind);
    const date = fileMtimeMs(memory.file(kind));
    const lines = content.split(/\r?\n/);
    let index = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (lineMatches(trimmed, query, tokens)) {
        hits.push({
          type: "memory",
          id: `memory:${kind}:${index}`,
          title: fileName,
          snippet: makeSnippet(trimmed, query),
          date,
          botId: "hafiza",
          botName: botNameFor(config, "hafiza"),
          memoryKind: kind,
          fileName,
        });
        if (hits.length >= limit) return hits;
      }
      index += 1;
    }
  }
  return hits;
}

/**
 * Sohbet, iş, komut çıktısı ve hafıza dosyalarında gruplu arama yapar.
 * SQLite FTS5 kullanılabilirse FTS5, aksi halde LIKE yedeği kullanılır.
 */
export function searchAll(input: SearchAllInput): GroupedSearchResult {
  const { query, config, sessions, jobs, memory } = input;
  const limit = Math.max(1, Math.min(50, input.limit ?? 20));
  const trimmed = query.trim();
  const engine: SearchEngine =
    sessions.ftsAvailable || jobs.ftsAvailable ? "fts5" : "like";
  if (!trimmed) {
    return {
      query,
      engine,
      results: [],
      groups: { chats: [], jobs: [], outputs: [], memory: [] },
    };
  }

  const rawChats = sessions.search(trimmed, limit);
  const chats: ChatSearchHit[] = rawChats.map((r) => {
    const botId = r.bot_id ?? "ulaq";
    return {
      type: "chat",
      id: `chat:${r.session_id}:${r.message_id}`,
      title: r.session_title,
      snippet: r.snippet,
      date: r.created_at,
      botId,
      botName: botNameFor(config, botId),
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      messageId: r.message_id,
      role: r.role,
    };
  });

  const jobHits = jobs.searchJobs(trimmed, limit);
  const jobItems: JobSearchItem[] = jobHits.map(({ job, snippet }) => ({
    type: "job",
    id: `job:${job.id}`,
    title: job.task,
    snippet,
    date: job.startedAt,
    botId: job.bot,
    botName: botNameFor(config, job.bot),
    jobId: job.id,
    sessionId: job.sessionId,
    task: job.task,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    outputSummary: job.outputSummary,
    error: job.error,
    judgeStatus: job.judgeStatus,
    judgeReason: job.judgeReason,
  }));

  const outputHits = jobs.searchOutputs(trimmed, limit);
  const outputItems: OutputSearchItem[] = outputHits.map(({ output, snippet }) => {
    const title = output.command?.trim() || output.tool;
    return {
      type: "output",
      id: `output:${output.id}`,
      title,
      snippet,
      date: output.createdAt,
      botId: output.bot,
      botName: botNameFor(config, output.bot),
      outputId: output.id,
      jobId: output.jobId,
      sessionId: output.sessionId,
      tool: output.tool,
      command: output.command,
      output: output.output,
      isError: output.isError,
      createdAt: output.createdAt,
    };
  });

  const memoryItems = searchMemory(config, memory, trimmed, limit);

  return {
    query,
    engine,
    results: rawChats,
    groups: {
      chats,
      jobs: jobItems,
      outputs: outputItems,
      memory: memoryItems,
    },
  };
}


