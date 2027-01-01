export interface Artifact {
  path: string;
  content: string;
  kind?: string;
}

/** Yan panelde düzenlenebilen dosya; `version` açılıştaki sürüm (çakışma denetimi). */
export interface EditableFileInfo {
  path: string;
  content: string;
  version: string;
  size?: number;
}

// 【entity-MIT¦canonical_name=MIT】 Web arama sonuç kartı alanları deepseek-harness
// packages/web/tool-web/src/search.ts (WebSearchMeta/WebSource) fikrinden uyarlanmıştır.
export interface WebSearchItem {
  title: string;
  url: string;
  snippet?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
}

export interface WebSearchMeta {
  mode: "web" | "image";
  results: WebSearchItem[];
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
  /** web_search gibi araçların yapısal sonuçları (görsel kartları için). */
  search?: WebSearchMeta;
  /** Adım zaman damgaları: grup süresi ("· 12 sn") için. */
  startedAt?: number;
  endedAt?: number;
  /** İki tool çağrısı arasındaki ara cümle; grup içinde küçük not olarak görünür. */
  note?: string;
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
  /** Cevabı üreten bot profili; eski kayıtlarda boşsa ulaq kabul edilir. */
  botId?: string;
  /** Profil listesinde bulunamazsa kullanılacak yedek bot adı. */
  botName?: string;
  /** Ana model hata/limit verince yedek modele geçildiğine dair not. */
  fallbackNote?: string;
  /** Geçilen model ücretli mi (adında paid geçiyor mu)? */
  fallbackPaid?: boolean;
  /** Yargıç kararları; tekrar denemede ilk red de dahil hepsi görünür. */
  judgeResults?: JudgeResultItem[];
  /** Bağlam sıkıştırıldığında eklenen bilgi notu (done olayı silmez). */
  compactionNote?: string;
  /** Aynı kullanıcı isteğine ait devam turu: avatar tekrar çizilmez. */
  continuation?: boolean;
  /** Sunucunun bildirdiği token kullanımı (canlı akışta dolar; eski kayıtlarda yok). */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface JudgeResultItem {
  approved: boolean;
  reason: string;
  final?: boolean;
  attempt?: number;
}

export type ChatItem = UserItem | AssistantItem;

export interface ModelInfo {
  id: string;
  label: string;
  model: string;
  base_url: string;
  /** config.yaml'daki ${ENV} referansının adı; anahtar değeri asla gönderilmez. */
  apiKeyEnv?: string;
  /** Anahtar değeri asla gönderilmez; yalnızca tanımlı olup olmadığı bilgisi. */
  apiKeyConfigured?: boolean;
}

export interface McpServerConfigInfo {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  envKeys?: string[];
}

export interface McpStatusInfo {
  name: string;
  ok: boolean;
  toolCount: number;
  error?: string;
}

export interface TelegramStatusInfo {
  configured: boolean;
  tokenConfigured: boolean;
  tokenEnv?: string;
  allowedUsers: string[];
  running?: boolean;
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
  baseUrl?: string;
  port?: number;
  searchUrl?: string;
  maxTurns?: number;
  subagentMaxTurns?: number;
  terminalTimeoutMs?: number;
  approvalMode?: ApprovalMode;
  /** Tarayıcı backend'i: none (kapalı) veya cloakbrowser. */
  browser?: "none" | "cloakbrowser";
  /** Tarayıcı headless modda açılsın mı (varsayılan false). */
  browserHeadless?: boolean;
  /** browser_screenshot tool'u açık mı (varsayılan true). */
  browserScreenshotEnabled?: boolean;
  /** CLOAKBROWSER_LICENSE_KEY tanımlı mı? Anahtarın kendisi asla dönmez. */
  browserLicenseConfigured?: boolean;
  /** Genel API anahtarı tanımlı mı? Anahtarın kendisi asla dönmez. */
  apiKeyConfigured?: boolean;
  apiKeyEnv?: string;
  /** Gemini Live sesli konuşma modeli. */
  liveModel?: string;
  /** Gemini API anahtarı tanımlı mı? Anahtarın kendisi asla dönmez. */
  geminiApiKeyConfigured?: boolean;
  geminiApiKeyEnv?: string;
  voice?: { available: boolean; liveModel: string };
  mcpServers?: McpServerConfigInfo[];
  mcp?: McpStatusInfo[];
  telegram?: TelegramStatusInfo;
}

export type ApprovalMode = "ask" | "auto" | "deny";

export type BotAvatarKind =
  | "clover"
  | "flower"
  | "triangle"
  | "square"
  | "blob"
  | "ghost"
  | "circle"
  | "drop"
  | "star"
  | "droid"
  | "mech"
  | "alien"
  | "hexagon"
  | "cat"
  | "cloud"
  | "pill"
  | "pebble"
  | "puddle";

export type BotAvatarShading = "fabric" | "plastic" | "crisp" | "smooth" | "flat";

export interface BotProfileInfo {
  id: string;
  name: string;
  avatar: BotAvatarKind;
  /** Kürk (fabric) ya da parlak (plastic) gibi yüzey. */
  shading?: BotAvatarShading;
  color: string;
  systemPrompt: string;
  /** Boş/null ise ana model kullanılır. */
  model: string | null;
  /** Boş ise genel fallback zinciri kullanılır. */
  fallback: string[];
  /** Boş/null ise genel onay modu kullanılır. */
  approvalMode: ApprovalMode | null;
  enabled: boolean;
  /** Profilin izin verdiği tool listesi. */
  tools: string[];
  /** Sunucudan gelen canlı bot durumu (varsa). */
  status?: BotStatus;
  /** Sade ajan durumu: working | waiting | done | error | idle. */
  state?: AgentState;
  /** Botun kalıcı ders sayısı (varsa). */
  lessonCount?: number;
  /** Kabul edilmiş kalıcı prompt eki sayısı (varsa). */
  additionsCount?: number;
  additionsLimit?: number;
  additionsFull?: boolean;
}

export type SuggestionKind = "system_prompt" | "rule" | "tool_description";

export interface BotSuggestion {
  id: number;
  botId: string;
  botName?: string;
  kind: SuggestionKind;
  text: string;
  rationale: string;
  failureType: string;
  sourceJobId: string | null;
  status: "pending" | "accepted" | "rejected";
  createdAt: number;
  decidedAt: number | null;
  probeStatus?: "running" | "approved" | "rejected" | "error" | null;
  probeReason?: string | null;
  probeAt?: number | null;
  additionsCount?: number;
  maxAdditions?: number;
  additionsFull?: boolean;
}

export interface BotAddition {
  id: number;
  botId: string;
  kind: SuggestionKind;
  text: string;
  sourceJobId: string | null;
  sourceSuggestionId: number | null;
  createdAt: number;
}

export interface BotLesson {
  id: number;
  botId: string;
  lesson: string;
  sourceJobId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotProfileInput {
  id?: string;
  name: string;
  avatar?: BotAvatarKind;
  shading?: BotAvatarShading;
  color?: string;
  systemPrompt?: string;
  model?: string | null;
  fallback?: string[];
  approvalMode?: ApprovalMode | null;
  enabled?: boolean;
  tools?: string[];
}

export type BotProfileUpdate = Partial<Omit<BotProfileInput, "id">>;

export interface ModelUpdate {
  id: string;
  label?: string;
  base_url: string;
  model?: string;
  apiKeyEnv?: string | null;
}

export interface McpServerUpdate {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
}

export interface TelegramUpdate {
  tokenEnv?: string | null;
  allowedUsers?: string[];
}

export interface ConfigUpdate {
  model?: string;
  fallback?: string[];
  contextLimit?: number;
  learning?: boolean;
  compactionThreshold?: number;
  baseUrl?: string;
  port?: number;
  searchUrl?: string | null;
  maxTurns?: number;
  subagentMaxTurns?: number;
  terminalTimeoutMs?: number;
  approvalMode?: ApprovalMode;
  browser?: "none" | "cloakbrowser";
  browserHeadless?: boolean;
  browserScreenshotEnabled?: boolean;
  apiKeyEnv?: string | null;
  models?: ModelUpdate[];
  mcpServers?: McpServerUpdate[];
  telegram?: TelegramUpdate;
}

export interface MemoryData {
  memory: string;
  user: string;
  limits: { memory: number; user: number };
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  content: string;
}

/** Skill'in kaynağı: skills/index.json, ~/.ulaq/skills ya da proje skills klasörü. */
export type SkillSource = "index" | "home" | "project";

/** GET /api/skills satırı: editör alanlarına (SkillInfo) aç/kapat ve yükleme durumu eklenir. */
export interface SkillListItem extends SkillInfo {
  /** Kalıcı anahtar (index id ya da skill adı); aç/kapat bunu kullanır. */
  id: string;
  /** Görünen ad: index'teki name, yoksa skill adı. */
  name: string;
  source: SkillSource;
  /** Bu sunucu sürecinde lazy yüklendi mi (skill_view / skill_load). */
  loaded: boolean;
  loadedAt?: string;
  /** Kapalı skill index'e girmez ve yüklenmez; config'de kalıcıdır. */
  enabled: boolean;
  /** Yüklenemezse nedeni; yoksa null. */
  error: string | null;
  /** Yalnız index'teki skill'lerde. */
  triggers?: string[];
}

/** GET /api/skills yanıtı; indexError yalnız skills/index.json bozuksa doludur. */
export interface SkillsListResponse {
  skills: SkillListItem[];
  indexError: string | null;
}

export interface CronHistoryEntryInfo {
  at: number;
  status: "ok" | "error";
  summary: string;
  error?: string;
  sessionId?: string;
}

export interface CronRunResultInfo {
  jobId: string;
  ok: boolean;
  sessionId?: string;
  output?: string;
  error?: string;
}

export interface CronJobInfo {
  id: string;
  name?: string;
  schedule: string;
  prompt?: string;
  script?: string;
  cwd?: string;
  model?: string;
  enabled: boolean;
  created_at: number;
  last_run?: number;
  last_status?: "ok" | "error";
  last_error?: string;
  session_id?: string;
  next_run?: number;
  history?: CronHistoryEntryInfo[];
}

export interface ModelTestInput {
  id?: string;
  base_url?: string;
  model?: string;
  apiKeyEnv?: string | null;
}

export interface ModelTestResult {
  ok: boolean;
  latencyMs?: number;
  model?: string;
  baseUrl?: string;
  error?: string;
}

export type BotStatus =
  | "calisiyor"
  | "onay_bekliyor"
  | "bitti"
  | "hata"
  | "bosta"
  | "yarim_kaldi";

/** Ajan kartındaki sade durum. */
export type AgentState = "working" | "waiting" | "done" | "error" | "idle";

export type InboxKind = "approval" | "question" | "error" | "done";

/** Inbox'taki tek satır. */
export interface InboxItem {
  id: string;
  agent: string;
  kind: InboxKind;
  title: string;
  options?: string[];
  createdAt: number;
  resolved?: string;
}

export interface PendingApprovalInfo {
  id: string;
  sessionId: string;
  botId?: string;
  botName?: string;
  jobId?: string;
  tool: string;
  args: Record<string, unknown>;
  description: string;
  title?: string;
  createdAt: number;
}

export type ActivityStatus = "running" | "done" | "error" | "waiting_approval";

export interface ActivityInfo {
  id: string;
  sessionId: string;
  botId?: string;
  title: string;
  task?: string;
  status: ActivityStatus;
  jobStatus?: BotStatus;
  botStatus?: BotStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  error?: string;
  outputSummary?: string;
  judgeStatus?: "onaylandi" | "reddedildi";
  judgeReason?: string;
}

/** Kalıcı komut çıktısı (terminal aracının çalıştırdığı komut ve çıktısı). */
export interface OutputRecord {
  id: number | string;
  jobId: string;
  bot: string;
  sessionId: string | null;
  tool: string;
  command: string | null;
  output: string;
  isError: boolean;
  createdAt: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  model: string | null;
  /** Oturumun ait olduğu bot profili; eski kayıtlar ulaq sayılır. */
  bot_id?: string;
  created_at: number;
  updated_at: number;
  message_count: number;
}

export interface SessionRow {
  id: string;
  title: string;
  model: string | null;
  bot_id?: string;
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
  /** Cevabı üreten bot profili; eski kayıtlar için yok/null. */
  bot_id?: string | null;
  created_at: number;
}

export interface SearchResult {
  session_id: string;
  session_title: string;
  message_id: number;
  role: string;
  snippet: string;
  created_at: number;
  bot_id?: string;
}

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

export interface JobSearchHit {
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
  status: BotStatus | string;
  startedAt: number;
  finishedAt: number | null;
  outputSummary: string | null;
  error: string | null;
  judgeStatus?: "onaylandi" | "reddedildi" | null;
  judgeReason?: string | null;
}

export interface OutputSearchHit {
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
  memoryKind: "memory" | "user";
  fileName: string;
}

export type GroupedSearchHit = ChatSearchHit | JobSearchHit | OutputSearchHit | MemorySearchHit;

export interface SearchGroups {
  chats: ChatSearchHit[];
  jobs: JobSearchHit[];
  outputs: OutputSearchHit[];
  memory: MemorySearchHit[];
}

export interface GroupedSearchResponse {
  query: string;
  engine: "fts5" | "like";
  results: SearchResult[];
  groups: SearchGroups;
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
