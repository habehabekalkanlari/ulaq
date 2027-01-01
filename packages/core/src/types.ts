import type { CompletionRequest } from "./provider";

export type Role = "system" | "user" | "assistant" | "tool";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type ContentPart = TextPart | ImagePart;
export type MessageContent = string | ContentPart[] | null;

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: Role;
  content?: MessageContent;
  reasoning?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /** Mesajı üreten bot profili (yalnızca depolama/UI içindir; sağlayıcıya gönderilmez). */
  bot_id?: string | null;
}

export interface Artifact {
  path: string;
  content: string;
  kind: "file";
}

// 【entity-MIT¦canonical_name=MIT】 Web arama sonuç kartı alanları deepseek-harness
// packages/web/tool-web/src/search.ts (WebSearchMeta/WebSource) fikrinden uyarlanmıştır.
export interface WebSearchItem {
  title: string;
  /** Kaynak sayfa URL'si. */
  url: string;
  snippet?: string;
  /** Görsel arama sonucunun tam görsel URL'si (http/https). */
  imageUrl?: string;
  /** Görsel arama sonucunun küçük resim URL'si (http/https). */
  thumbnailUrl?: string;
  width?: number;
  height?: number;
}

export interface WebSearchMeta {
  mode: "web" | "image";
  results: WebSearchItem[];
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  summary?: string;
  artifact?: Artifact;
  /** Yapısal arama sonuçları (kart/küçük resim ve exec_code köprüsü için). */
  search?: WebSearchMeta;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  description: string;
}

export interface ApprovalDecision {
  approved: boolean;
  remember?: boolean;
}

export type SubagentUiEvent =
  | { type: "subagent_start"; id: string; role: string; task: string; label?: string }
  | { type: "subagent_progress"; id: string; role: string; note: string; turn?: number }
  | {
      type: "subagent_done";
      id: string;
      role: string;
      ok: boolean;
      summary: string;
      turns: number;
      error?: string;
    };

export interface ToolContext {
  cwd: string;
  sessionId: string;
  /** Çağrıyı çalıştıran bot profili (tarayıcı context'i bot başına ayrılır). */
  botId?: string | null;
  config: import("./config").UlaqConfig;
  requestApproval(req: ApprovalRequest): Promise<ApprovalDecision>;
  signal?: AbortSignal;
  /** Ana agent'ın provider'ı; delegate_task gibi tool'lar alt agent çalıştırırken kullanır. */
  provider?: (req: CompletionRequest) => AsyncGenerator<ProviderEvent>;
  model?: string;
  autoApprove?: boolean;
  approvedTools?: Set<string>;
  skills?: import("./skills").SkillEntry[];
  memory?: import("./memory").MemoryStore;
  /** Tool çalışırken ana agent olay akışına ek olay gönderir (ör. subagent_start). */
  emit?: (ev: SubagentUiEvent) => void;
  /** Sandbox "ask" kararı kullanıcı onayıyla geçildiyse agent döngüsü true yapar. */
  sandboxApproved?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  requiresApproval?: boolean;
  /**
   * Salt-okunur, yan etkisiz tool (arama, okuma, durum sorgusu). Codemode'da model
   * yazdığı kodun içinden çağrılabilecek tool'lar bu bayraktan türer; bayrak yoksa
   * varsayılan "kod dışı"dır.
   */
  readOnly?: boolean;
  /**
   * Yan etkili işlem (yazma, silme, zamanlama, ayar, gönderme, alt agent). Onay akışını
   * etkilemez; yalnızca sınıflandırma içindir: bu tool'lar exec_code içinden çağrılamaz.
   * Args'a göre değişen işlemler için predikat verilebilir (ör. memory: read hariç).
   */
  consequential?: boolean | ((args: Record<string, unknown>) => boolean);
  /**
   * Çalıştırma öncesi güvenlik taraması. deny → tool hiç çalıştırılmaz, sebep modele döner;
   * ask → normal onay kurallarından bağımsız olarak kullanıcı onayı zorunlu olur.
   */
  sandbox?(args: Record<string, any>, ctx: ToolContext): import("./sandbox").SandboxResult | null;
  /**
   * Onay ekranında gösterilecek insan-okur açıklama. Verilmezse agent'ın
   * genel açıklaması kullanılır. Tarayıcı tool'ları hedef öğe/sayfa önizlemesi
   * üretmek için bunu kullanır.
   */
  describe?(args: Record<string, any>, ctx: ToolContext): string | Promise<string>;
  execute(args: Record<string, any>, ctx: ToolContext): Promise<ToolResult>;
}

export interface ProviderEventBase {
  type: "text_delta" | "reasoning_delta" | "finish";
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "tool_call";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: "finish";
      finishReason: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
