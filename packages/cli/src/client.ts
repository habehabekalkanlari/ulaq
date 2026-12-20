import type {
  AgentEvent,
  ApprovalDecision,
  BotProfile,
  BotStatus,
  ChatMessage,
  MessageContent,
  PendingApprovalInfo,
  SearchResult,
  SessionRow,
  SessionSummary,
  StoredMessage,
} from "@ulaq/core";

export interface ModelInfo {
  id: string;
  label: string;
  model: string;
  base_url: string;
}

export interface ServerConfig {
  name: string;
  version: string;
  defaultModel: string;
  models: ModelInfo[];
  cwd: string;
  memoryLimits: { memory: number; user: number };
}

export interface ChatRequestBody {
  sessionId?: string | null;
  message: string | MessageContent;
  model?: string;
  botId?: string;
  autoApprove?: boolean;
}

export interface BotStatusInfo extends BotProfile {
  status?: BotStatus;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Core HTTP API'sine bağlanan hafif istemci (CLI, UI ve testler aynı sözleşmeyi kullanır). */
export class UlaqClient {
  constructor(public readonly baseUrl: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, init);
    } catch (err) {
      throw new ApiError(`Sunucuya bağlanılamadı (${this.baseUrl}): ${(err as Error).message}`, 0);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = JSON.parse(text).error ?? text;
      } catch {
        /* düz metin */
      }
      throw new ApiError(message || `HTTP ${res.status}`, res.status);
    }
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async health(): Promise<{ ok: boolean; name: string; version: string }> {
    return this.request("/api/health");
  }

  getConfig(): Promise<ServerConfig> {
    return this.request("/api/config");
  }

  async listSessions(): Promise<SessionSummary[]> {
    return (await this.request<{ sessions: SessionSummary[] }>("/api/sessions")).sessions;
  }

  getSession(id: string): Promise<{ session: SessionRow; messages: StoredMessage[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`);
  }

  async deleteSession(id: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async createSession(title?: string, model?: string): Promise<SessionRow> {
    return (
      await this.post<{ session: SessionRow }>("/api/sessions", { title, model })
    ).session;
  }

  async search(query: string, limit = 20): Promise<SearchResult[]> {
    const qs = `q=${encodeURIComponent(query)}&limit=${limit}`;
    return (await this.request<{ results: SearchResult[] }>(`/api/search?${qs}`)).results;
  }

  async approve(id: string, decision: ApprovalDecision): Promise<void> {
    await this.post(`/api/approvals/${encodeURIComponent(id)}`, decision);
  }

  async listBots(): Promise<BotStatusInfo[]> {
    return (await this.request<{ bots: BotStatusInfo[] }>("/api/bots")).bots ?? [];
  }

  async listApprovals(): Promise<PendingApprovalInfo[]> {
    return (await this.request<{ approvals: PendingApprovalInfo[] }>("/api/approvals")).approvals ?? [];
  }

  /**
   * POST /api/chat SSE akışını tüketir. onEvent await edilir; böylece onay
   * gerektiğinde istemci aynı anda POST /api/approvals isteği gönderebilir.
   */
  async streamChat(
    body: ChatRequestBody,
    onEvent: (ev: any) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + "/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      throw new ApiError(`Sunucuya bağlanılamadı (${this.baseUrl}): ${(err as Error).message}`, 0);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let message = text;
      try {
        message = JSON.parse(text).error ?? text;
      } catch {
        /* düz metin */
      }
      throw new ApiError(message || `HTTP ${res.status}`, res.status);
    }
    if (!res.body) throw new ApiError("Sunucu akış gövdesi döndürmedi", res.status);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const handleLine = async (raw: string) => {
      const line = raw.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data) return;
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        return;
      }
      await onEvent(ev);
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        await handleLine(line);
      }
    }
    if (buffer.trim()) await handleLine(buffer);
  }
}

export type { AgentEvent, ChatMessage };
