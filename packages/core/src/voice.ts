import { randomUUID } from "node:crypto";
import {
  DEFAULT_LIVE_MODEL,
  GEMINI_LIVE_WS_URL,
  type UlaqConfig,
} from "./config";
import { errorMessage, logError } from "./log";
import type { MemoryStore } from "./memory";
import type { SessionStore } from "./sessions";
import type { SkillEntry } from "./skills";
import type { ApprovalDecision, ToolContext, ToolDef } from "./types";

/**
 * Gemini Live WebSocket'i ile aynı callback yüzeyini paylaşan soket.
 * Üretimde global WebSocket, testlerde sahte soket kullanılır.
 */
export interface GeminiSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen?: ((ev: any) => void) | null;
  onmessage?: ((ev: any) => void) | null;
  onclose?: ((ev: any) => void) | null;
  onerror?: ((ev: any) => void) | null;
}

export interface GeminiLiveConnection {
  apiKey: string;
  model: string;
  url: string;
}

/** Config/ortamdan Gemini Live anahtarını ve modelini çözer; anahtar koda gömülmez. */
export function resolveGeminiLiveConfig(config: UlaqConfig): GeminiLiveConnection {
  const apiKey = (config.geminiApiKey ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "Gemini API anahtarı tanımlı değil. .env dosyasına GEMINI_API_KEY ekleyin veya config.yaml içinde gemini_api_key: ${GEMINI_API_KEY} kullanın.",
    );
  }
  const model = normalizeLiveModel(config.liveModel);
  return {
    apiKey,
    model,
    url: `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`,
  };
}

export function normalizeLiveModel(value?: string): string {
  const raw = (value ?? "").trim() || DEFAULT_LIVE_MODEL;
  return raw.startsWith("models/") ? raw.slice(7) : raw;
}

const GEMINI_SCHEMA_TYPES: Record<string, string> = {
  object: "OBJECT",
  string: "STRING",
  number: "NUMBER",
  integer: "INTEGER",
  boolean: "BOOLEAN",
  array: "ARRAY",
};

/** JSON Schema'yı Gemini function declaration şemasına çevirir (büyük harf tipler). */
export function toGeminiSchema(schema: any): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "OBJECT", properties: {} };
  }
  const rawType = String(schema.type ?? (schema.properties ? "object" : "string")).toLowerCase();
  const out: Record<string, unknown> = {
    type: GEMINI_SCHEMA_TYPES[rawType] ?? "STRING",
  };
  if (schema.description) out.description = String(schema.description);
  if (Array.isArray(schema.enum)) out.enum = schema.enum.map(String);
  if (schema.properties && typeof schema.properties === "object") {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema.properties)) {
      properties[key] = toGeminiSchema(value);
    }
    out.properties = properties;
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required.map(String);
  }
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.nullable === true) out.nullable = true;
  return out;
}

export function toGeminiFunctionDeclarations(tools: ToolDef[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters),
  }));
}

export function buildLiveSetup(opts: {
  model: string;
  systemPrompt: string;
  tools: ToolDef[];
}): Record<string, unknown> {
  const model = normalizeLiveModel(opts.model);
  const setup: Record<string, unknown> = {
    model: `models/${model}`,
    generationConfig: { responseModalities: ["AUDIO"] },
    systemInstruction: { parts: [{ text: opts.systemPrompt }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
  if (opts.tools.length > 0) {
    setup.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(opts.tools) }];
  }
  return { setup };
}

/**
 * Sesli modda onay gerektiren işler: yazma/silme/ayar değiştirme ve riskli
 * terminal/tarayıcı işlemleri. Okuma işlemleri onaysız çalışır.
 */
// TODO: Aşağıdaki elle liste ToolDef.consequential bayrağıyla birleştirilecek.
// Bilinçli ertelendi: bayrak media_control ve delegate_task'ı da yan etkili saydığı için
// birleştirme sesli modda yeni onay soruları doğurur; davranış değişikliği ayrı kararla yapılacak.
export function toolNeedsVoiceApproval(
  name: string,
  tool: ToolDef,
  args: Record<string, unknown>,
): boolean {
  if (tool.requiresApproval) return true;
  if (name === "write_file") return true;
  const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  if (name === "memory") return action !== "" && action !== "read";
  if (name === "cron") return action !== "" && action !== "list";
  if (name === "settings") return action !== "" && action !== "get";
  return false;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function base64ToBytes(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, "base64"));
}

function toText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data ?? "");
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/** Varsayılan bağlantı: global WebSocket ile Gemini Live'a bağlanır. */
function defaultGeminiConnect(url: string): GeminiSocket {
  return new WebSocket(url) as unknown as GeminiSocket;
}

export interface LiveVoiceBridgeOptions {
  config: UlaqConfig;
  sessionId: string;
  systemPrompt: string;
  tools: ToolDef[];
  store?: SessionStore;
  botId?: string | null;
  memory?: MemoryStore;
  skills?: SkillEntry[];
  approvedTools?: Set<string>;
  /** Tarayıcıya olay/mesaj gönderir (JSON metin veya ham PCM baytları). */
  sendToClient: (data: string | Uint8Array) => void;
  /** Testlerde sahte Gemini soketi bağlamak için. */
  connectGemini?: (url: string) => GeminiSocket;
  approvalTimeoutMs?: number;
  /** Oturum kapanınca çağrılır. */
  onClosed?: () => void;
}

/**
 * Bir tarayıcı WebSocket'i ile Gemini Live arasında köprü kurar:
 * - Mikrofon PCM'sini (16kHz) Gemini'ye iletir.
 * - Gemini'nin 24kHz PCM sesini tarayıcıya iletir.
 * - Transkriptleri istemciye ve oturuma taşır.
 * - Function calling isteklerini Ulaq tool'larına çevirir; riskli işler için
 *   tarayıcıya onay kartı isteği gönderir.
 */
export class LiveVoiceBridge {
  private opts: LiveVoiceBridgeOptions;
  private gemini: GeminiSocket | null = null;
  private ready = false;
  private closed = false;
  private readonly abort = new AbortController();
  private readonly toolMap: Map<string, ToolDef>;
  private readonly connection: GeminiLiveConnection;
  private readonly pendingApprovals = new Map<string, (d: ApprovalDecision) => void>();
  private readonly pendingAudio: string[] = [];
  private userTranscript = "";
  private assistantTranscript = "";

  constructor(opts: LiveVoiceBridgeOptions) {
    this.opts = opts;
    this.toolMap = new Map(opts.tools.map((tool) => [tool.name, tool]));
    this.connection = resolveGeminiLiveConfig(opts.config);
  }

  get model(): string {
    return this.connection.model;
  }

  start(): void {
    if (this.gemini) return;
    const connect = this.opts.connectGemini ?? defaultGeminiConnect;
    const socket = connect(this.connection.url);
    this.gemini = socket;
    socket.onopen = () => {
      if (this.closed || this.gemini !== socket) return;
      this.sendSetup();
    };
    socket.onmessage = (ev) => {
      if (this.closed || this.gemini !== socket) return;
      this.handleGeminiMessage(ev?.data);
    };
    socket.onerror = (ev) => {
      if (this.closed || this.gemini !== socket) return;
      const detail = this.describeErrorEvent(ev);
      logError(this.opts.config.home, "voice", `Gemini Live WebSocket hata olayı: ${detail}`);
      this.sendJson({
        type: "error",
        message: detail ? `Gemini Live bağlantı hatası: ${detail}` : "Gemini Live bağlantı hatası.",
      });
    };
    socket.onclose = (ev) => {
      if (this.gemini !== socket) return;
      const code = typeof ev?.code === "number" ? ev.code : undefined;
      const reason = typeof ev?.reason === "string" ? ev.reason : "";
      const beforeSetup = !this.ready;
      const summary = this.describeClose(code, reason);
      const logLine = `Gemini Live WebSocket kapandı: code=${code ?? "?"} reason=${this.redact(reason) || "(yok)"}`;
      logError(this.opts.config.home, "voice", logLine);
      if (beforeSetup) {
        logError(
          this.opts.config.home,
          "voice",
          `Gemini Live setup tamamlanmadan kapandı (setupComplete gelmedi): ${summary}`,
        );
      }
      this.sendJson({
        type: "closed",
        code,
        reason: reason || undefined,
        beforeSetup,
        message: beforeSetup
          ? `setupComplete gelmeden kapandı: ${summary}`
          : summary,
      });
      this.close(false);
    };
  }

  /** API anahtarını log/metinden temizler. */
  private redact(text: string): string {
    const key = this.connection.apiKey;
    let out = text;
    if (key) out = out.split(key).join("***");
    return out.replace(/\b((?:api_)?key=)[^&\s"']+/gi, "$1***");
  }

  private describeErrorEvent(ev: any): string {
    const raw =
      ev?.message ?? ev?.error?.message ?? ev?.reason ?? (ev?.type ? String(ev.type) : "");
    return this.redact(String(raw ?? "")).trim();
  }

  private describeClose(code: number | undefined, reason: string): string {
    const parts: string[] = [];
    if (reason.trim()) parts.push(this.redact(reason.trim()));
    if (typeof code === "number") parts.push(`kod ${code}`);
    return parts.length > 0 ? parts.join(" · ") : "sebep bildirilmedi";
  }

  private sendSetup(): void {
    const socket = this.gemini;
    if (!socket) return;
    try {
      socket.send(
        JSON.stringify(
          buildLiveSetup({
            model: this.connection.model,
            systemPrompt: this.opts.systemPrompt,
            tools: this.opts.tools,
          }),
        ),
      );
    } catch (err) {
      this.sendJson({ type: "error", message: `Gemini Live setup gönderilemedi: ${errorMessage(err)}` });
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    try {
      this.opts.sendToClient(JSON.stringify(payload));
    } catch {
      /* istemci kapanmış */
    }
  }

  private sendToGemini(payload: Record<string, unknown>): void {
    if (this.closed || !this.gemini) return;
    try {
      this.gemini.send(JSON.stringify(payload));
    } catch {
      /* soket kapalı */
    }
  }

  private sendAudioToGemini(base64: string, mimeType = "audio/pcm;rate=16000"): void {
    if (!base64) return;
    const payload = { realtimeInput: { audio: { data: base64, mimeType } } };
    if (!this.ready) {
      this.pendingAudio.push(JSON.stringify(payload));
      if (this.pendingAudio.length > 200) this.pendingAudio.shift();
      return;
    }
    this.sendToGemini(payload);
  }

  /** Tarayıcıdan gelen metin mesajları: audio (base64), text, approval_response, close. */
  handleClientText(raw: string): void {
    if (this.closed) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "audio":
        if (typeof msg.data === "string") {
          this.sendAudioToGemini(msg.data, typeof msg.mimeType === "string" ? msg.mimeType : undefined);
        }
        break;
      case "text":
        if (typeof msg.text === "string" && msg.text.trim()) {
          if (this.ready) this.sendToGemini({ realtimeInput: { text: msg.text } });
        }
        break;
      case "approval_response":
        this.resolveApproval(String(msg.id ?? ""), {
          approved: msg.approved === true,
          remember: msg.remember === true,
        });
        break;
      case "close":
        this.close();
        break;
      default:
        break;
    }
  }

  /** Tarayıcıdan gelen ham 16kHz PCM baytları. */
  handleClientBinary(data: Uint8Array): void {
    if (this.closed || data.byteLength === 0) return;
    this.sendAudioToGemini(bytesToBase64(data));
  }

  handleGeminiMessage(raw: unknown): void {
    if (this.closed) return;
    const text = toText(raw);
    if (!text) return;
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.setupComplete) {
      this.ready = true;
      this.sendJson({ type: "ready", model: this.connection.model });
      while (this.pendingAudio.length > 0) {
        const queued = this.pendingAudio.shift()!;
        if (!this.closed && this.gemini) {
          try {
            this.gemini.send(queued);
          } catch {
            /* soket kapalı */
          }
        }
      }
      return;
    }

    if (msg.serverContent) {
      this.handleServerContent(msg.serverContent);
    }

    if (msg.toolCall) {
      void this.handleToolCall(msg.toolCall);
    }

    if (msg.goAway) {
      this.sendJson({ type: "go_away" });
    }
  }

  private handleServerContent(content: any): void {
    if (!content || typeof content !== "object") return;
    const parts = content.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const inline = part?.inlineData;
        if (inline?.data && typeof inline.data === "string") {
          try {
            const audio = base64ToBytes(inline.data);
            if (audio.byteLength > 0) this.opts.sendToClient(audio);
          } catch {
            /* bozuk base64 yoksay */
          }
        } else if (typeof part?.text === "string" && part.text) {
          this.assistantTranscript += part.text;
          this.sendJson({ type: "transcript", role: "assistant", text: part.text, delta: true });
        }
      }
    }

    const input = content.inputTranscription;
    if (input && typeof input.text === "string" && input.text) {
      this.userTranscript += input.text;
      this.sendJson({ type: "transcript", role: "user", text: input.text, delta: true });
    }

    const output = content.outputTranscription;
    if (output && typeof output.text === "string" && output.text) {
      this.assistantTranscript += output.text;
      this.sendJson({ type: "transcript", role: "assistant", text: output.text, delta: true });
    }

    if (content.interrupted) {
      // Barge-in: tarayıcı çalan sesi hemen keser.
      this.sendJson({ type: "interrupted" });
    }

    if (content.turnComplete) {
      this.finalizeTurn();
    }
  }

  private finalizeTurn(): void {
    const userText = this.userTranscript.trim();
    const assistantText = this.assistantTranscript.trim();
    this.userTranscript = "";
    this.assistantTranscript = "";
    this.sendJson({
      type: "turn_complete",
      userText,
      assistantText,
    });
    if (!this.opts.store) return;
    try {
      if (userText) {
        this.opts.store.appendMessage(this.opts.sessionId, {
          role: "user",
          content: userText,
        });
      }
      if (assistantText) {
        this.opts.store.appendMessage(this.opts.sessionId, {
          role: "assistant",
          content: assistantText,
          bot_id: this.opts.botId ?? null,
        });
      }
    } catch {
      /* oturum kaydı başarısız olsa da ses akışı devam eder */
    }
  }

  private async handleToolCall(toolCall: any): Promise<void> {
    const calls: any[] = Array.isArray(toolCall?.functionCalls) ? toolCall.functionCalls : [];
    if (calls.length === 0) return;
    const responses: Record<string, unknown>[] = [];

    for (const call of calls) {
      if (this.closed) return;
      const id = typeof call?.id === "string" && call.id ? call.id : `call_${randomUUID()}`;
      const name = typeof call?.name === "string" ? call.name : "";
      const args: Record<string, unknown> =
        call?.args && typeof call.args === "object" && !Array.isArray(call.args)
          ? (call.args as Record<string, unknown>)
          : {};
      const tool = this.toolMap.get(name);
      const risky = tool ? toolNeedsVoiceApproval(name, tool, args) : false;
      const remembered = Boolean(this.opts.approvedTools?.has(name));
      const needsApproval = Boolean(tool) && risky && !remembered;

      this.sendJson({
        type: "tool_call",
        id,
        name,
        args,
        requiresApproval: needsApproval,
      });

      let output = "";
      let isError = false;
      let summary: string | undefined;
      let approved = true;

      if (!tool) {
        output = `Bilinmeyen tool: ${name}. Mevcut tool'lar: ${[...this.toolMap.keys()].join(", ")}`;
        isError = true;
      } else {
        if (needsApproval) {
          const approvalId = `apr_${randomUUID()}`;
          let description = `Run tool ${name} with ${JSON.stringify(args).slice(0, 200)}`;
          if (typeof tool.describe === "function") {
            try {
              const custom = await tool.describe(args, this.toolContext());
              if (custom && custom.trim()) description = custom;
            } catch {
              /* genel açıklama kalır */
            }
          }
          this.sendJson({
            type: "approval_request",
            id: approvalId,
            callId: id,
            tool: name,
            args,
            description,
          });
          const decision = await this.waitForApproval(approvalId);
          this.sendJson({
            type: "approval_resolved",
            id: approvalId,
            callId: id,
            approved: decision.approved,
            remember: decision.remember,
          });
          approved = decision.approved;
          if (approved && decision.remember) {
            this.opts.approvedTools?.add(name);
          }
        }

        if (!approved) {
          output = "Kullanıcı bu tool çağrısını reddetti. İşlem çalıştırılmadı.";
          isError = true;
          summary = "kullanıcı reddetti";
        } else if (this.closed) {
          return;
        } else {
          try {
            const result = await tool.execute(args, this.toolContext());
            output = result.output;
            isError = Boolean(result.isError);
            summary = result.summary;
          } catch (err) {
            output = `Tool çalıştırılırken hata: ${errorMessage(err)}`;
            isError = true;
          }
        }
      }

      if (this.closed) return;

      this.sendJson({
        type: "tool_result",
        id,
        name,
        output,
        isError,
        summary,
      });

      const clipped = output.length > 8000 ? `${output.slice(0, 8000)}\n… (kısaltıldı)` : output;
      responses.push({
        id,
        name,
        response: isError ? { error: clipped } : { result: clipped },
      });
    }

    if (!this.closed && responses.length > 0) {
      this.sendToGemini({ toolResponse: { functionResponses: responses } });
    }
  }

  private toolContext(): ToolContext {
    return {
      cwd: this.opts.config.cwd,
      sessionId: this.opts.sessionId,
      botId: this.opts.botId ?? null,
      config: this.opts.config,
      requestApproval: async () => ({ approved: false }),
      signal: this.abort.signal,
      memory: this.opts.memory,
      skills: this.opts.skills,
    };
  }

  private waitForApproval(id: string): Promise<ApprovalDecision> {
    const timeoutMs = this.opts.approvalTimeoutMs ?? 120_000;
    return new Promise<ApprovalDecision>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (decision: ApprovalDecision) => {
        if (timer) clearTimeout(timer);
        resolve(decision);
      };
      timer = setTimeout(() => {
        this.pendingApprovals.delete(id);
        finish({ approved: false });
      }, timeoutMs);
      this.pendingApprovals.set(id, (decision) => {
        finish(decision);
      });
    });
  }

  private resolveApproval(id: string, decision: ApprovalDecision): void {
    const resolver = this.pendingApprovals.get(id);
    if (!resolver) return;
    this.pendingApprovals.delete(id);
    resolver(decision);
  }

  close(notifyGemini = true): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    for (const resolver of this.pendingApprovals.values()) {
      resolver({ approved: false });
    }
    this.pendingApprovals.clear();
    this.pendingAudio.length = 0;
    const socket = this.gemini;
    this.gemini = null;
    if (notifyGemini && socket) {
      try {
        socket.close();
      } catch {
        /* zaten kapalı */
      }
    }
    try {
      this.opts.onClosed?.();
    } catch {
      /* yoksay */
    }
  }
}
