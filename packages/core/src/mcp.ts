import { basename } from "node:path";
import { errorMessage, logError } from "./log";
import type { ToolDef, ToolResult } from "./types";

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema?: unknown;
}

export interface McpServerStatus {
  name: string;
  ok: boolean;
  toolCount: number;
  error?: string;
}

export interface McpConnectOptions {
  /** initialize + tools/list için toplam zaman aşımı (ms). */
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sanitizeToolSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "tool";
}

/** MCP stdio istemcisi: newline-delimited JSON-RPC 2.0. */
export class McpClient {
  readonly name: string;
  tools: McpToolInfo[] = [];
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = "";
  private stderrBuf = "";
  private closed = false;
  private connected = false;

  constructor(readonly config: McpServerConfig) {
    this.name = config.name || basename(config.command) || "mcp";
  }

  async connect(timeoutMs = 15_000): Promise<void> {
    if (this.connected) return;
    const argv = [this.config.command, ...(this.config.args ?? [])];
    try {
      this.proc = Bun.spawn(argv, {
        cwd: this.config.cwd ?? process.cwd(),
        env: { ...process.env, ...(this.config.env ?? {}) },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      throw new Error(`MCP sunucusu başlatılamadı (${this.name}): ${errorMessage(err)}`);
    }
    void this.readLoop(this.proc.stdout as ReadableStream<Uint8Array>);
    void this.drainStderr(this.proc.stderr as ReadableStream<Uint8Array>);
    try {
      await this.request(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "ulaq", version: "0.1.0" },
        },
        timeoutMs,
      );
      this.notify("notifications/initialized", {});
      const listed = await this.request("tools/list", {}, timeoutMs);
      const rawTools = Array.isArray(listed?.tools) ? listed.tools : [];
      this.tools = rawTools
        .filter((t: any) => t && typeof t.name === "string")
        .map((t: any) => ({
          name: String(t.name),
          description: typeof t.description === "string" ? t.description : "",
          inputSchema: t.inputSchema ?? t.input_schema,
        }));
      this.connected = true;
    } catch (err) {
      this.close();
      const stderr = this.stderrBuf.trim();
      throw new Error(
        `MCP bağlantısı kurulamadı (${this.name}): ${errorMessage(err)}${
          stderr ? ` — stderr: ${stderr.slice(-300)}` : ""
        }`,
      );
    }
  }

  private async readLoop(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (line) this.handleLine(line);
        }
      }
    } catch {
      /* akış kapanmış */
    }
    this.handleServerClosed("MCP sunucusu kapandı");
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.stderrBuf = (this.stderrBuf + decoder.decode(value, { stream: true })).slice(-2000);
      }
    } catch {
      /* yoksay */
    }
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg?.id === "number" && this.pending.has(msg.id)) {
      const pending = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const message = msg.error?.message ?? JSON.stringify(msg.error);
        pending.reject(new Error(`MCP hatası (${this.name}): ${message}`));
      } else {
        pending.resolve(msg.result);
      }
    }
    // Sunucudan gelen bildirimler/istekler yok sayılır.
  }

  private handleServerClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    const stderr = this.stderrBuf.trim();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${this.name}: ${reason}${stderr ? ` (${stderr.slice(-200)})` : ""}`));
    }
    this.pending.clear();
  }

  private send(message: unknown): void {
    if (this.closed || !this.proc) {
      throw new Error(`${this.name}: MCP sunucusu kapalı`);
    }
    const stdin = this.proc.stdin as { write(chunk: string): unknown } | undefined;
    if (!stdin) throw new Error(`${this.name}: MCP stdin yok`);
    stdin.write(JSON.stringify(message) + "\n");
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.closed || !this.proc) {
      return Promise.reject(new Error(`${this.name}: MCP sunucusu kapalı`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP isteği zaman aşımı (${this.name}/${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      (timer as any).unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<{ output: string; isError: boolean }> {
    const result = await this.request("tools/call", { name, arguments: args ?? {} }, timeoutMs);
    const content: any[] = Array.isArray(result?.content) ? result.content : [];
    const parts: string[] = [];
    for (const item of content) {
      if (!item) continue;
      if (item.type === "text") parts.push(String(item.text ?? ""));
      else if (item.type === "image") parts.push(`[görsel: ${item.mimeType ?? "image"}]`);
      else if (item.type === "resource") parts.push(`[kaynak: ${item.resource?.uri ?? ""}]`);
      else parts.push(JSON.stringify(item));
    }
    let output = parts.filter((p) => p !== "").join("\n");
    if (!output && result?.structuredContent !== undefined) {
      output = JSON.stringify(result.structuredContent);
    }
    if (!output && result !== undefined) output = JSON.stringify(result);
    return { output: output || "(boş sonuç)", isError: Boolean(result?.isError) };
  }

  close(): void {
    if (this.closed) {
      this.killProc();
      return;
    }
    this.closed = true;
    this.connected = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${this.name}: MCP istemcisi kapatıldı`));
    }
    this.pending.clear();
    this.killProc();
  }

  private killProc(): void {
    try {
      this.proc?.kill();
    } catch {
      /* zaten kapanmış */
    }
    this.proc = null;
  }
}

/** MCP tool'larını Ulaq ToolDef'lerine çevirir; adlar sunucu adıyla isimlendirilir. */
export function mcpToolDefs(client: McpClient): ToolDef[] {
  const serverSlug = sanitizeToolSegment(client.name);
  return client.tools.map((tool) => {
    const exposedName = `mcp__${serverSlug}__${sanitizeToolSegment(tool.name)}`;
    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: "object", properties: {} };
    return {
      name: exposedName,
      description: `[MCP:${client.name}] ${tool.description || tool.name}`,
      parameters: schema as Record<string, unknown>,
      async execute(args): Promise<ToolResult> {
        try {
          const result = await client.callTool(tool.name, args ?? {});
          return {
            output: result.output,
            isError: result.isError,
            summary: `mcp: ${client.name}/${tool.name}`,
          };
        } catch (err) {
          return {
            output: `MCP tool hatası (${client.name}/${tool.name}): ${errorMessage(err)}`,
            isError: true,
            summary: `mcp hata: ${client.name}/${tool.name}`,
          };
        }
      },
    };
  });
}

export interface McpManagerOptions {
  home?: string;
  log?: (message: string) => void;
}

/** Tüm MCP sunucularını başlangıçta bağlar; başarısız sunucular loglanıp atlanır. */
export class McpManager {
  private clients: McpClient[] = [];
  private statusList: McpServerStatus[] = [];
  private connected = false;

  constructor(
    private configs: McpServerConfig[],
    private readonly opts: McpManagerOptions = {},
  ) {}

  get statuses(): McpServerStatus[] {
    return this.statusList;
  }

  async connectAll(timeoutMs: number = 15_000): Promise<McpServerStatus[]> {
    if (this.connected) return this.statusList;
    this.connected = true;
    const outcomes = await Promise.all(
      this.configs.map(async (cfg, index) => {
        const client = new McpClient(cfg);
        try {
          await client.connect(timeoutMs);
          const status: McpServerStatus = {
            name: client.name,
            ok: true,
            toolCount: client.tools.length,
          };
          return { index, client, ok: true as const, status };
        } catch (err) {
          client.close();
          const message = errorMessage(err);
          const name = cfg.name || cfg.command;
          if (this.opts.log) this.opts.log(`${name}: ${message}`);
          if (this.opts.home) logError(this.opts.home, "mcp", `${name}: ${message}`);
          const status: McpServerStatus = { name, ok: false, toolCount: 0, error: message };
          return { index, client: undefined, ok: false as const, status };
        }
      }),
    );
    outcomes.sort((a, b) => a.index - b.index);
    this.clients = outcomes
      .filter((o): o is typeof o & { client: McpClient } => o.ok && Boolean(o.client))
      .map((o) => o.client);
    this.statusList = outcomes.map((o) => o.status);
    return this.statusList;
  }

  /** Ayarlar panelinden MCP listesi değişince bağlantıları yeniden kurar. */
  async reconfigure(
    configs: McpServerConfig[],
    timeoutMs: number = 15_000,
  ): Promise<McpServerStatus[]> {
    this.close();
    this.configs = configs;
    this.clients = [];
    this.statusList = [];
    this.connected = false;
    return this.connectAll(timeoutMs);
  }

  toolDefs(): ToolDef[] {
    const used = new Set<string>();
    const defs: ToolDef[] = [];
    for (const client of this.clients) {
      for (const def of mcpToolDefs(client)) {
        let name = def.name;
        let suffix = 2;
        while (used.has(name)) name = `${def.name}_${suffix++}`;
        used.add(name);
        defs.push(name === def.name ? def : { ...def, name });
      }
    }
    return defs;
  }

  close(): void {
    for (const client of this.clients) client.close();
    this.clients = [];
  }
}
