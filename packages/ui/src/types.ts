export interface Artifact {
  path: string;
  content: string;
  kind?: string;
}

export interface UiToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "pending" | "awaiting_approval" | "running" | "done" | "error" | "denied";
  approvalId?: string;
  description?: string;
  output?: string;
  summary?: string;
  isError?: boolean;
  artifact?: Artifact;
}

export interface UserItem {
  id: string;
  kind: "user";
  text: string;
  images: string[];
}

export interface UiSubagent {
  id: string;
  role: string;
  task: string;
  status: "running" | "done" | "error";
  note?: string;
  summary?: string;
  turns?: number;
  error?: string;
}

export interface AssistantItem {
  id: string;
  kind: "assistant";
  text: string;
  reasoning: string;
  tools: UiToolCall[];
  subagents?: UiSubagent[];
  note?: string;
  streaming?: boolean;
  /** Ana model hata/limit verince yedek modele geçildiğine dair not. */
  fallbackNote?: string;
  /** Bağlam sıkıştırıldığında eklenen bilgi notu (done olayı silmez). */
  compactionNote?: string;
  /** Aynı kullanıcı isteğine ait devam turu: avatar tekrar çizilmez. */
  continuation?: boolean;
}

export type ChatItem = UserItem | AssistantItem;

export interface ModelInfo {
  id: string;
  label: string;
  model: string;
  base_url: string;
  /** Anahtar değeri asla gönderilmez; yalnızca tanımlı olup olmadığı bilgisi. */
  apiKeyConfigured?: boolean;
}

export interface ServerConfig {
  name: string;
  version: string;
  defaultModel: string;
  models: ModelInfo[];
  cwd: string;
  memoryLimits: { memory: number; user: number };
  learning?: boolean;
  fallback?: string[];
  contextLimit?: number;
  compactionThreshold?: number;
  /** Genel API anahtarı tanımlı mı? Anahtarın kendisi asla dönmez. */
  apiKeyConfigured?: boolean;
}

export interface ConfigUpdate {
  model?: string;
  fallback?: string[];
  contextLimit?: number;
  learning?: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  model: string | null;
  created_at: number;
  updated_at: number;
  message_count: number;
}

export interface SessionRow {
  id: string;
  title: string;
  model: string | null;
  created_at: number;
  updated_at: number;
}

export interface ToolCallWire {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface StoredMessage {
  id: number;
  session_id: string;
  role: "system" | "user" | "assistant" | "tool";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >
    | null;
  reasoning: string | null;
  tool_calls: ToolCallWire[] | null;
  tool_call_id: string | null;
  name: string | null;
  created_at: number;
}

export interface SearchResult {
  session_id: string;
  session_title: string;
  message_id: number;
  role: string;
  snippet: string;
  created_at: number;
}

export interface ApprovalDecision {
  approved: boolean;
  remember?: boolean;
}

export interface ChatMessagePart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string };
}
