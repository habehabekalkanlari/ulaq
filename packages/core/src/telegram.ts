import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAgent } from "./agent";
import type { UlaqConfig } from "./config";
import { errorMessage, logError } from "./log";
import type { ProviderFn } from "./provider";
import type { SessionStore } from "./sessions";
import type { ApprovalDecision, ApprovalRequest, ToolDef } from "./types";

export interface TelegramConfig {
  token: string;
  allowedUsers: string[];
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineButton[][];
}

export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(
    chatId: number | string,
    text: string,
    opts?: { replyToMessageId?: number; replyMarkup?: TelegramInlineKeyboardMarkup },
  ): Promise<TelegramMessage>;
  editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
  ): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

/** Telegram Bot API'nin HTTP istemcisi (uzun polling). */
export class TelegramBotApi implements TelegramApi {
  constructor(
    private readonly token: string,
    private readonly apiBase = "https://api.telegram.org",
  ) {}

  private async call<T>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.apiBase.replace(/\/+$/, "")}/bot${this.token}/${method}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal,
      });
    } catch (err) {
      throw new Error(`Telegram API ${method} isteği başarısız: ${errorMessage(err)}`);
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Telegram API ${method}: geçersiz yanıt (HTTP ${res.status})`);
    }
    if (!res.ok || !data?.ok) {
      throw new Error(`Telegram API ${method} hatası: ${data?.description ?? `HTTP ${res.status}`}`);
    }
    return data.result as T;
  }

  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call(
      "getUpdates",
      { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
      signal,
    );
  }

  sendMessage(
    chatId: number | string,
    text: string,
    opts?: { replyToMessageId?: number; replyMarkup?: TelegramInlineKeyboardMarkup },
  ): Promise<TelegramMessage> {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (opts?.replyToMessageId !== undefined) body.reply_to_message_id = opts.replyToMessageId;
    if (opts?.replyMarkup) body.reply_markup = opts.replyMarkup;
    return this.call("sendMessage", body);
  }

  async editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    replyMarkup?: TelegramInlineKeyboardMarkup,
  ): Promise<void> {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
    if (replyMarkup) body.reply_markup = replyMarkup;
    await this.call("editMessageText", body);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) body.text = text;
    await this.call("answerCallbackQuery", body);
  }
}

interface PendingTelegramApproval {
  chatId: string;
  description: string;
  messageId: number | null;
  resolve: (decision: ApprovalDecision) => void;
}

export interface TelegramGatewayOptions {
  config: UlaqConfig;
  store: SessionStore;
  api?: TelegramApi;
  apiBase?: string;
  provider?: ProviderFn;
  /** Uzun polling zaman aşımı (sn); varsayılan 25. */
  pollTimeoutSec?: number;
  extraTools?: ToolDef[];
}

const TELEGRAM_MAX_CHARS = 4000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Telegram gateway: izinli kullanıcıların mesajlarını aynı core agent döngüsüne verir,
 * cevabı Telegram'a döner; tool onayları inline butonlarla sorulur.
 */
export class TelegramGateway {
  readonly api: TelegramApi;
  private readonly telegram: TelegramConfig;
  private running = false;
  private abortController = new AbortController();
  private offset = 0;
  private pendingApprovals = new Map<string, PendingTelegramApproval>();
  private tasks = new Set<Promise<void>>();

  constructor(private readonly opts: TelegramGatewayOptions) {
    const tg = opts.config.telegram;
    if (!tg || !tg.token) {
      throw new Error(
        "Telegram gateway için config.yaml'da telegram.token gerekli (örn. ${ULAQ_TELEGRAM_TOKEN}).",
      );
    }
    if (!tg.allowedUsers || tg.allowedUsers.length === 0) {
      throw new Error(
        "Telegram gateway için config.yaml'da telegram.allowed_users en az bir kullanıcı id'si içermeli.",
      );
    }
    this.telegram = tg;
    this.api = opts.api ?? new TelegramBotApi(tg.token, opts.apiBase);
  }

  get isRunning(): boolean {
    return this.running;
  }

  isAllowed(userId: number | string | undefined): boolean {
    if (userId === undefined || userId === null) return false;
    return this.telegram.allowedUsers.includes(String(userId));
  }

  stop(): void {
    this.running = false;
    // Bekleyen onayları reddet ki agent döngüsü kapanabilsin
    for (const pending of this.pendingApprovals.values()) {
      pending.resolve({ approved: false, remember: false });
    }
    this.pendingApprovals.clear();
    this.abortController.abort();
  }

  /** Uzun polling döngüsü; stop() çağrılana kadar sürer. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    const pollTimeout = this.opts.pollTimeoutSec ?? 25;

    while (this.running) {
      let updates: TelegramUpdate[] = [];
      try {
        updates = await this.api.getUpdates(
          this.offset,
          pollTimeout,
          this.abortController.signal,
        );
      } catch (err) {
        if (!this.running || this.abortController.signal.aborted) break;
        logError(this.opts.config.home, "telegram", `getUpdates: ${errorMessage(err)}`);
        await sleep(1000);
        continue;
      }
      if (!this.running) break;

      for (const update of updates) {
        this.offset = Math.max(this.offset, update.update_id + 1);
        if (update.callback_query) {
          try {
            await this.handleCallbackQuery(update.callback_query);
          } catch (err) {
            logError(
              this.opts.config.home,
              "telegram",
              `callback ${update.update_id}: ${errorMessage(err)}`,
            );
          }
        } else if (update.message) {
          const message = update.message;
          const task = this.handleMessage(message)
            .catch((err) => {
              logError(
                this.opts.config.home,
                "telegram",
                `mesaj ${message.message_id}: ${errorMessage(err)}`,
              );
            })
            .finally(() => {
              this.tasks.delete(task);
            });
          this.tasks.add(task);
        }
      }
    }

    await Promise.allSettled([...this.tasks]);
  }

  private async handleMessage(msg: TelegramMessage): Promise<void> {
    const fromId = msg.from?.id;
    if (fromId === undefined || !this.isAllowed(fromId)) return; // izinsiz kullanıcıya cevap yok
    const chatId = msg.chat.id;
    const text = (msg.text ?? msg.caption ?? "").trim();
    if (!text) {
      await this.api.sendMessage(
        chatId,
        "Şu an yalnızca metin mesajlarını işleyebiliyorum.",
        { replyToMessageId: msg.message_id },
      );
      return;
    }

    const sessionId = this.getOrCreateChatSession(chatId, msg.from);
    let replyText = "";
    let error: string | undefined;
    const approvalMode = this.opts.config.approvalMode ?? "ask";
    try {
      for await (const ev of runAgent({
        config: this.opts.config,
        store: this.opts.store,
        sessionId,
        userMessage: { role: "user", content: text },
        provider: this.opts.provider,
        extraTools: this.opts.extraTools,
        autoApprove: approvalMode === "auto",
        onApproval: (req) =>
          approvalMode === "deny"
            ? Promise.resolve({ approved: false })
            : this.askApproval(chatId, msg.message_id, req),
      })) {
        if (ev.type === "text_delta") replyText += ev.text;
        else if (ev.type === "done") {
          if (ev.text) replyText = ev.text;
          if (ev.stopReason === "max_turns" && !replyText) replyText = "Tur bütçesi doldu.";
        } else if (ev.type === "error") {
          error = ev.message;
        }
      }
    } catch (err) {
      error = errorMessage(err);
    }

    let reply = replyText.trim();
    if (error) reply = reply ? `${reply}\n\nHata: ${error}` : `Hata: ${error}`;
    if (!reply) reply = "(boş yanıt)";
    await this.sendLongMessage(chatId, reply, msg.message_id);
  }

  private askApproval(
    chatId: number | string,
    replyToMessageId: number,
    req: ApprovalRequest,
  ): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      const pending: PendingTelegramApproval = {
        chatId: String(chatId),
        description: req.description,
        messageId: null,
        resolve,
      };
      this.pendingApprovals.set(req.id, pending);
      const markup: TelegramInlineKeyboardMarkup = {
        inline_keyboard: [
          [
            { text: "✅ Onayla", callback_data: `approve:${req.id}` },
            { text: "❌ Reddet", callback_data: `deny:${req.id}` },
          ],
        ],
      };
      this.api
        .sendMessage(chatId, `🔐 Onay gerekli: ${req.description}`, {
          replyToMessageId,
          replyMarkup: markup,
        })
        .then((sent) => {
          pending.messageId = sent.message_id;
        })
        .catch((err) => {
          this.pendingApprovals.delete(req.id);
          logError(
            this.opts.config.home,
            "telegram",
            `onay mesajı gönderilemedi: ${errorMessage(err)}`,
          );
          resolve({ approved: false, remember: false });
        });
    });
  }

  private async handleCallbackQuery(cb: TelegramCallbackQuery): Promise<void> {
    if (!cb.from || !this.isAllowed(cb.from.id)) return; // izinsiz kullanıcıya cevap yok
    const data = String(cb.data ?? "");
    const [action, approvalId] = data.split(":");
    if (!approvalId || (action !== "approve" && action !== "deny")) {
      try {
        await this.api.answerCallbackQuery(cb.id, "Geçersiz istek");
      } catch {
        /* yoksay */
      }
      return;
    }
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      try {
        await this.api.answerCallbackQuery(cb.id, "Onay isteği bulunamadı veya süresi doldu");
      } catch {
        /* yoksay */
      }
      return;
    }
    const callbackChatId = String(cb.message?.chat?.id ?? pending.chatId);
    if (callbackChatId !== pending.chatId) {
      try {
        await this.api.answerCallbackQuery(cb.id, "Bu onay başka sohbete ait");
      } catch {
        /* yoksay */
      }
      return;
    }

    this.pendingApprovals.delete(approvalId);
    const approved = action === "approve";
    const statusText = approved ? "✅ Onaylandı" : "❌ Reddedildi";
    const messageId = cb.message?.message_id ?? pending.messageId;
    if (messageId !== null && messageId !== undefined) {
      try {
        await this.api.editMessageText(
          cb.message?.chat?.id ?? pending.chatId,
          messageId,
          `${statusText}: ${pending.description}`,
        );
      } catch (err) {
        logError(this.opts.config.home, "telegram", `editMessageText: ${errorMessage(err)}`);
      }
    }
    try {
      await this.api.answerCallbackQuery(cb.id, approved ? "Onaylandı" : "Reddedildi");
    } catch {
      /* yoksay */
    }
    pending.resolve({ approved, remember: false });
  }

  private async sendLongMessage(
    chatId: number | string,
    text: string,
    replyToMessageId?: number,
  ): Promise<void> {
    const chunks: string[] = [];
    let rest = text;
    while (rest.length > TELEGRAM_MAX_CHARS) {
      let cut = rest.lastIndexOf("\n", TELEGRAM_MAX_CHARS);
      if (cut < TELEGRAM_MAX_CHARS / 2) cut = TELEGRAM_MAX_CHARS;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\n+/, "");
    }
    chunks.push(rest);
    for (let i = 0; i < chunks.length; i++) {
      if (!chunks[i]) continue;
      await this.api.sendMessage(
        chatId,
        chunks[i],
        i === 0 && replyToMessageId !== undefined ? { replyToMessageId } : undefined,
      );
    }
  }

  private chatMapFile(): string {
    return join(this.opts.config.home, "telegram-sessions.json");
  }

  private loadChatMap(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.chatMapFile(), "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private saveChatMap(map: Record<string, string>): void {
    try {
      const file = this.chatMapFile();
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(map, null, 2) + "\n");
    } catch (err) {
      logError(
        this.opts.config.home,
        "telegram",
        `oturum eşlemesi yazılamadı: ${errorMessage(err)}`,
      );
    }
  }

  private getOrCreateChatSession(chatId: number, from?: TelegramUser): string {
    const map = this.loadChatMap();
    const key = String(chatId);
    const existingId = map[key];
    if (existingId) {
      const existing = this.opts.store.getSession(existingId);
      if (existing) return existing.id;
    }
    const label = from?.first_name || from?.username || `sohbet ${key}`;
    const session = this.opts.store.createSession({
      title: `Telegram: ${label}`,
      model: this.opts.config.model,
    });
    map[key] = session.id;
    this.saveChatMap(map);
    return session.id;
  }
}
