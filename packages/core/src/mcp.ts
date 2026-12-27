import { basename } from "node:path";
import { errorMessage, logError } from "./log";
import type { ToolDef, ToolResult } from "./types";

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** false ise sunucu devre dışıdır: süreç başlatılmaz. */
  enabled?: boolean;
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

export interface McpClientOptions {
  /** Boşta kapanma süresi (ms); varsayılan 5 dk. 0 = kapalı. */
  idleTimeoutMs?: number;
}

/** MCP sunucu süreci boşta bu süre (5 dk) kullanılmazsa kapanır. */
export const MCP_IDLE_TIMEOUT_MS = 5 * 60_000;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sanitizeToolSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "tool";
}

/** MCP stdio istemcisi: newline-delimited JSON-RPC 2.0. Süreç lazy başlar. */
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
  private connecting: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  constructor(
    readonly config: McpServerConfig,
    private readonly opts: McpClientOptions = {},
  ) {
    this.name = config.name || basename(config.command) || "mcp";
  }

  private touchIdle(): void {
    this.clearIdle();
    const ms = this.opts.idleTimeoutMs ?? MCP_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.disconnect("boşta kaldığı için kapatıldı");
    }, ms);
    (this.idleTimer as any)?.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Sunucu sürecini gerekiyorsa başlatır (lazy); çökme sonrası yeniden başlatılabilir. */
  async ensureConnected(timeoutMs = 15_000): Promise<void> {
    if (this.closed) throw new Error(`${this.name}: MCP sunucusu kapalı`);
    if (this.connected && this.proc) {
      this.touchIdle();
      return;
    }
    if (!this.connecting) {
      this.connecting = this.doConnect(timeoutMs).finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  async connect(timeoutMs = 15_000): Promise<void> {
    return this.ensureConnected(timeoutMs);
  }

  private async doConnect(timeoutMs: number): Promise<void> {
    this.disconnect("yeniden bağlanılıyor");
    this.buffer = "";
    this.stderrBuf = "";
    const seq = this.seq;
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
    void this.readLoop(this.proc.stdout as ReadableStream<Uint8Array>, seq);
    void this.drainStderr(this.proc.stderr as ReadableStream<Uint8Array>, seq);
    try {
      await this.requestRaw(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "ulaq", version: "0.1.0" },
        },
        timeoutMs,
      );
      this.notify("notifications/initialized", {});
      const listed = await this.requestRaw("tools/list", {}, timeoutMs);
      const rawTools = Array.isArray(listed?.tools) ? listed.tools : [];
      this.tools = rawTools
        .filter((t: any) => t && typeof t.name === "string")
        .map((t: any) => ({
          name: String(t.name),
          description: typeof t.description === "string" ? t.description : "",
          inputSchema: t.inputSchema ?? t.input_schema,
        }));
      this.connected = true;
      this.touchIdle();
    } catch (err) {
      const stderr = this.stderrBuf.trim();
      this.disconnect("bağlantı kurulamadı");
      throw new Error(
        `MCP bağlantısı kurulamadı (${this.name}): ${errorMessage(err)}${stderr ? ` — stderr: ${stderr.slice(-300)}` : ""}`,
      );
    }
  }

  private async readLoop(stream: ReadableStream<Uint8Array>, seq: number): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (seq !== this.seq) return;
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
    if (seq === this.seq) this.handleServerClosed("MCP sunucusu kapandı");
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>, seq: number): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (seq !== this.seq) return;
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
  }

  private handleServerClosed(reason: string): void {
    if (this.closed) return;
    this.disconnect(reason);
  }

  /** Süreci kapatır ama istemciyi kalıcı olarak kapatmaz: sonraki çağrı yeniden başlatabilir. */
  private disconnect(reason = "MCP istemcisi kapatıldı"): void {
    this.seq += 1;
    this.clearIdle();
    this.connected = false;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.name}: ${reason}`));
    }
    this.killProc();
  }

  private send(message: unknown): void {
    if (this.closed || !this.proc) {
      throw new Error(`${this.name}: MCP sunucusu kapalı`);
    }
    const stdin = this.proc.stdin as { write(chunk: string): unknown } | undefined;
    if (!stdin) throw new Error(`${this.name}: MCP stdin yok`);
    stdin.write(JSON.stringify(message) + "\n");
    if (this.connected) this.touchIdle();
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private requestRaw(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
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

  async request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    await this.ensureConnected();
    return this.requestRaw(method, params, timeoutMs);
  }

  private async callToolRaw(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ output: string; isError: boolean }> {
    const result = await this.requestRaw("tools/call", { name, arguments: args ?? {} }, timeoutMs);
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

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<{ output: string; isError: boolean }> {
    await this.ensureConnected();
    try {
      return await this.callToolRaw(name, args, timeoutMs);
    } catch (err) {
      // Açıkça kapatıldıysa ya da hata JSON-RPC ise (süreç sağlam) yeniden deneme yok.
      if (this.closed || (this.connected && this.proc)) throw err;
      // Süreç çöktü: BİR kez yeniden başlatıp tekrar dene.
      await this.ensureConnected();
      return this.callToolRaw(name, args, timeoutMs);
    }
  }

  close(): void {
    this.closed = true;
    this.connected = false;
    this.clearIdle();
    this.seq += 1;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.name}: MCP istemcisi kapatıldı`));
    }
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

export interface McpToolDefOptions {
  /** true ise (config: mcp.auto_approve) sandbox ask onayı istenmez. */
  autoApprove?: boolean;
}

/** MCP tool'larını Ulaq ToolDef'lerine çevirir; adlar mcp_<sunucu>_<araç> biçimindedir. */
export function mcpToolDefs(client: McpClient, opts: McpToolDefOptions = {}): ToolDef[] {
  const serverSlug = sanitizeToolSegment(client.name);
  return client.tools.map((tool) => {
    const exposedName = `mcp_${serverSlug}_${sanitizeToolSegment(tool.name)}`;
    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: "object", properties: {} };
    return {
      name: exposedName,
      description: `[MCP:${client.name}] ${tool.description || tool.name}`,
      parameters: schema as Record<string, unknown>,
      sandbox() {
        if (opts.autoApprove) return null;
        return {
          verdict: "ask",
          reason: `MCP aracı dış kod çalıştırır: ${client.name}/${tool.name}`,
        };
      },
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
  /** MCP istemcileri için boşta kapanma süresi (ms); varsayılan 5 dk. */
  idleTimeoutMs?: number;
  /** Sandbox ask onayından muaf sunucu adları (config: mcp.auto_approve). */
  autoApprove?: string[];
}

function serverNameOf(cfg: McpServerConfig): string {
  return cfg.name || basename(cfg.command) || "mcp";
}

function initialStatus(cfg: McpServerConfig): McpServerStatus {
  const name = serverNameOf(cfg);
  if (cfg.enabled === false) return { name, ok: false, toolCount: 0, error: "devre dışı" };
  return { name, ok: false, toolCount: 0, error: "henüz bağlanmadı" };
}

/** MCP sunucularını yönetir; etkin sunucular ilk ihtiyaçta bağlanır (lazy). */
export class McpManager {
  private clients: McpClient[] = [];
  private statusList: McpServerStatus[] = [];
  private connected = false;

  constructor(
    private configs: McpServerConfig[],
    private readonly opts: McpManagerOptions = {},
  ) {
    this.statusList = configs.map((cfg) => initialStatus(cfg));
  }

  get statuses(): McpServerStatus[] {
    return this.statusList;
  }

  async connectAll(timeoutMs: number = 15_000): Promise<McpServerStatus[]> {
    if (this.connected) return this.statusList;
    this.connected = true;
    const outcomes = await Promise.all(
      this.configs.map(async (cfg, index) => {
        if (cfg.enabled === false) {
          return {
            index,
            client: undefined,
            ok: false as const,
            status: { name: serverNameOf(cfg), ok: false, toolCount: 0, error: "devre dışı" },
          };
        }
        const client = new McpClient(cfg, { idleTimeoutMs: this.opts.idleTimeoutMs });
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
          const name = serverNameOf(cfg);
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

  /** Lazy kullanım: ilk ihtiyaçta etkin sunucuları bağlar (idempotent). */
  async ensureAll(timeoutMs: number = 15_000): Promise<McpServerStatus[]> {
    return this.connectAll(timeoutMs);
  }

  /** Ayarlar panelinden MCP listesi değişince bağlantıları yeniden kurar. */
  async reconfigure(
    configs: McpServerConfig[],
    timeoutMs: number = 15_000,
  ): Promise<McpServerStatus[]> {
    this.close();
    this.configs = configs;
    this.clients = [];
    this.statusList = configs.map((cfg) => initialStatus(cfg));
    this.connected = false;
    return this.connectAll(timeoutMs);
  }

  toolDefs(): ToolDef[] {
    const used = new Set<string>();
    const defs: ToolDef[] = [];
    for (const client of this.clients) {
      const autoApprove = Boolean(this.opts.autoApprove?.includes(client.name));
      for (const def of mcpToolDefs(client, { autoApprove })) {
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
    this.connected = false;
  }
}

export interface McpProbeRow {
  name: string;
  enabled: boolean;
  ok: boolean;
  toolCount: number;
  tools: McpToolInfo[];
  error?: string;
}

/** CLI için tek seferlik sonda: etkin sunuculara bağlanıp araçları toplar; devre dışına dokunmaz. */
export async function probeMcpServers(
  configs: McpServerConfig[],
  opts: { timeoutMs?: number } = {},
): Promise<McpProbeRow[]> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  return Promise.all(
    configs.map(async (cfg): Promise<McpProbeRow> => {
      const name = serverNameOf(cfg);
      if (cfg.enabled === false) {
        return { name, enabled: false, ok: false, toolCount: 0, tools: [], error: "devre dışı" };
      }
      const client = new McpClient(cfg, { idleTimeoutMs: 0 });
      try {
        await client.connect(timeoutMs);
        return {
          name: client.name,
          enabled: true,
          ok: true,
          toolCount: client.tools.length,
          tools: [...client.tools],
        };
      } catch (err) {
        return { name, enabled: true, ok: false, toolCount: 0, tools: [], error: errorMessage(err) };
      } finally {
        client.close();
      }
    }),
  );
}
