import type {
  ActivityInfo,
  ApprovalDecision,
  BotAddition,
  BotLesson,
  BotProfileInfo,
  BotSuggestion,
  BotProfileInput,
  BotProfileUpdate,
  BotStatus,
  ChatMessagePart,
  ConfigUpdate,
  CronJobInfo,
  CronRunResultInfo,
  GroupedSearchResponse,
  MemoryData,
  ModelTestInput,
  ModelTestResult,
  InboxItem,
  OutputRecord,
  PendingApprovalInfo,
  SearchGroups,
  SearchResult,
  ServerConfig,
  SessionRow,
  SessionSummary,
  SkillInfo,
  SkillListItem,
  SkillsListResponse,
  EditableFileInfo,
  StoredMessage,
} from "./types";

export const API_BASE: string =
  ((import.meta as any).env?.VITE_CORE_URL as string | undefined) ?? "";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_BASE + path, init);
  } catch (err) {
    throw new ApiError(`Sunucuya bağlanılamadı: ${(err as Error).message}`, 0);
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
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError("Sunucu yanıtı JSON değil", res.status);
  }
}

export interface ChatRequest {
  sessionId?: string | null;
  message: string | ChatMessagePart[];
  model?: string;
  /** Sohbet edilecek bot profili; boşsa ulaq kullanılır. */
  botId?: string;
  autoApprove?: boolean;
}

/**
 * POST /api/chat SSE akışını tüketir. onEvent await edilir; onay gerektiğinde
 * arayüz aynı anda POST /api/approvals çağrısı yapabilir.
 */
export async function streamChat(
  body: ChatRequest,
  onEvent: (ev: any) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(API_BASE + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") return;
    throw new ApiError(`Sunucuya bağlanılamadı: ${(err as Error).message}`, 0);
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

export interface LiveEvent {
  type: string;
  [key: string]: any;
}

/**
 * GET /api/events SSE akışını tüketir (bot durumu, onay kuyruğu, iş güncellemeleri).
 * Sunucu eski sürümse (404) sessizce döner.
 */
export async function streamEvents(
  onEvent: (ev: LiveEvent) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(API_BASE + "/api/events", {
      headers: { accept: "text/event-stream" },
      signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") return false;
    throw err;
  }
  if (!res.ok || !res.body) return false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = async (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    try {
      await onEvent(JSON.parse(data));
    } catch {
      /* bozuk olay yoksayılır */
    }
  };
  try {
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
  } catch (err) {
    if ((err as Error).name !== "AbortError") throw err;
  }
  return true;
}

export const api = {
  getConfig: () => request<ServerConfig>("/api/config"),

  updateConfig(patch: ConfigUpdate): Promise<ServerConfig> {
    return request<ServerConfig>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
  },

  testModel(input: ModelTestInput): Promise<ModelTestResult> {
    return request<ModelTestResult>("/api/config/models/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  },

  getMemory(): Promise<MemoryData> {
    return request<MemoryData>("/api/memory");
  },

  saveMemory(patch: { memory?: string; user?: string }): Promise<MemoryData> {
    return request<MemoryData>("/api/memory", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
  },

  async getSkills(): Promise<SkillsListResponse> {
    return request<SkillsListResponse>("/api/skills");
  },

  async listSkills(): Promise<SkillListItem[]> {
    return (await api.getSkills()).skills;
  },

  async saveSkill(name: string, content: string): Promise<SkillInfo> {
    return (
      await request<{ skill: SkillInfo }>(`/api/skills/${encodeURIComponent(name)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content }),
      })
    ).skill;
  },

  /** Skill'i açar/kapatır; durum config'e kalıcı yazılır, core index'i ve yüklemeyi uygular. */
  async setSkillEnabled(id: string, enabled: boolean): Promise<SkillListItem> {
    return (
      await request<{ skill: SkillListItem }>(`/api/skills/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
    ).skill;
  },

  async listCron(): Promise<CronJobInfo[]> {
    return (await request<{ jobs: CronJobInfo[] }>("/api/cron")).jobs;
  },

  async deleteCron(id: string): Promise<void> {
    await request(`/api/cron/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async runCron(id: string): Promise<{ job: CronJobInfo; result: CronRunResultInfo }> {
    return request(`/api/cron/${encodeURIComponent(id)}/run`, { method: "POST" });
  },

  async listBots(): Promise<BotProfileInfo[]> {
    return (await request<{ bots: BotProfileInfo[] }>("/api/bots")).bots;
  },

  async createBot(input: BotProfileInput): Promise<BotProfileInfo> {
    return (
      await request<{ bot: BotProfileInfo }>("/api/bots", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      })
    ).bot;
  },

  async updateBot(id: string, patch: BotProfileUpdate): Promise<BotProfileInfo> {
    return (
      await request<{ bot: BotProfileInfo }>(`/api/bots/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      })
    ).bot;
  },

  async deleteBot(id: string): Promise<void> {
    await request(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async listBotLessons(id: string): Promise<BotLesson[]> {
    return (
      await request<{ botId: string; lessons: BotLesson[] }>(
        `/api/bots/${encodeURIComponent(id)}/lessons`,
      )
    ).lessons;
  },

  async deleteBotLesson(botId: string, lessonId: number): Promise<void> {
    await request(
      `/api/bots/${encodeURIComponent(botId)}/lessons/${encodeURIComponent(String(lessonId))}`,
      { method: "DELETE" },
    );
  },

  async listSuggestions(): Promise<BotSuggestion[]> {
    return (await request<{ suggestions: BotSuggestion[] }>("/api/suggestions")).suggestions ?? [];
  },

  async acceptSuggestion(id: number): Promise<{ addition: BotAddition }> {
    return request(
      `/api/suggestions/${encodeURIComponent(String(id))}/accept`,
      { method: "POST" },
    );
  },

  async rejectSuggestion(id: number): Promise<void> {
    await request(`/api/suggestions/${encodeURIComponent(String(id))}/reject`, {
      method: "POST",
    });
  },

  async probeSuggestion(id: number): Promise<{ suggestion: BotSuggestion }> {
    return request(`/api/suggestions/${encodeURIComponent(String(id))}/probe`, {
      method: "POST",
    });
  },

  async listBotAdditions(
    id: string,
  ): Promise<{ additions: BotAddition[]; limit: number; full: boolean }> {
    return request(`/api/bots/${encodeURIComponent(id)}/additions`);
  },

  async deleteBotAddition(botId: string, additionId: number): Promise<void> {
    await request(
      `/api/bots/${encodeURIComponent(botId)}/additions/${encodeURIComponent(String(additionId))}`,
      { method: "DELETE" },
    );
  },

  async listActivity(): Promise<ActivityInfo[]> {
    return (await request<{ activities: ActivityInfo[] }>("/api/activity")).activities;
  },

  async listApprovals(): Promise<PendingApprovalInfo[]> {
    const data = await request<{ approvals: PendingApprovalInfo[] }>("/api/approvals");
    return data.approvals ?? [];
  },

  async listInbox(): Promise<InboxItem[]> {
    const data = await request<{ items: InboxItem[] }>("/api/inbox");
    return data.items ?? [];
  },

  async answerInbox(id: string, answer: string): Promise<void> {
    await request(`/api/inbox/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer }),
    });
  },

  async dismissInbox(id: string): Promise<void> {
    await request(`/api/inbox/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismiss: true }),
    });
  },

  async listBotStatuses(): Promise<Record<string, BotStatus>> {
    const data = await request<{ statuses: Record<string, BotStatus> }>("/api/bot-status");
    return data.statuses ?? {};
  },

  async listOutputs(botId?: string, sessionId?: string): Promise<OutputRecord[]> {
    const params = new URLSearchParams();
    if (botId) params.set("botId", botId);
    if (sessionId) params.set("sessionId", sessionId);
    const query = params.toString();
    const data = await request<{ outputs: OutputRecord[] }>(
      `/api/outputs${query ? `?${query}` : ""}`,
    );
    return data.outputs ?? [];
  },

  async getDiff(): Promise<string> {
    const data = await request<{ diff: string }>("/api/diff");
    return data.diff ?? "";
  },

  async listSessions(botId?: string): Promise<SessionSummary[]> {
    const query = botId ? `?botId=${encodeURIComponent(botId)}` : "";
    return (await request<{ sessions: SessionSummary[] }>(`/api/sessions${query}`)).sessions;
  },

  getSession(id: string): Promise<{ session: SessionRow; messages: StoredMessage[] }> {
    return request(`/api/sessions/${encodeURIComponent(id)}`);
  },

  async renameSession(id: string, title: string): Promise<SessionRow> {
    return (
      await request<{ session: SessionRow }>(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      })
    ).session;
  },

  async deleteSession(id: string): Promise<void> {
    await request(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  async createSession(title?: string, model?: string, botId?: string): Promise<SessionRow> {
    return (
      await request<{ session: SessionRow }>("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, model, ...(botId ? { botId } : {}) }),
      })
    ).session;
  },

  async search(query: string, limit = 20): Promise<SearchResult[]> {
    return (
      await request<{ results: SearchResult[] }>(
        `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
      )
    ).results;
  },

  async searchAll(query: string, limit = 10): Promise<GroupedSearchResponse> {
    const data = await request<Partial<GroupedSearchResponse>>(
      `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
    const groups = data.groups ?? ({} as Partial<SearchGroups>);
    return {
      query: data.query ?? query,
      engine: data.engine ?? "fts5",
      results: data.results ?? [],
      groups: {
        chats: groups.chats ?? [],
        jobs: groups.jobs ?? [],
        outputs: groups.outputs ?? [],
        memory: groups.memory ?? [],
      },
    };
  },

  async approve(id: string, decision: ApprovalDecision): Promise<void> {
    await request(`/api/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(decision),
    });
  },

  /** Çalışma alanındaki UTF-8 dosyayı düzenlemek için okur (kaçış/ikili/büyük dosya reddedilir). */
  getFile(path: string): Promise<EditableFileInfo> {
    return request(`/api/files?path=${encodeURIComponent(path)}`);
  },

  /** Açılış sürümüyle kaydeder; diskte değiştiyse ApiError(409) fırlatır. */
  async saveFile(path: string, content: string, version: string): Promise<EditableFileInfo> {
    const saved = await request<{ version: string; size: number }>(`/api/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, content, version }),
    });
    return { path, content, version: saved.version, size: saved.size };
  },
};
