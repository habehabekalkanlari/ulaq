import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { compactionInsertText } from "./context";
import type { ChatMessage, MessageContent } from "./types";

export interface SessionRow {
  id: string;
  title: string;
  model: string | null;
  bot_id: string;
  created_at: number;
  updated_at: number;
}

export interface SessionSummary extends Omit<SessionRow, "bot_id"> {
  /** Eski kayıtlar/istemciler için opsiyonel; çalışma zamanında her zaman döner. */
  bot_id?: string;
  message_count: number;
}

export interface StoredMessage {
  id: number;
  session_id: string;
  role: ChatMessage["role"];
  content: MessageContent;
  reasoning: string | null;
  tool_calls: ChatMessage["tool_calls"] | null;
  tool_call_id: string | null;
  name: string | null;
  /** Cevabı üreten bot profili; kullanıcı/eski kayıtlar için null. */
  bot_id: string | null;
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

export function contentToText(content: MessageContent | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .map((p) => (p.type === "text" ? p.text : "[image]"))
    .join("\n");
}

export function titleFromText(text: string, max = 64): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "Yeni sohbet";
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT,
  bot_id TEXT NOT NULL DEFAULT 'ulaq',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT,
  reasoning TEXT,
  tool_calls TEXT,
  tool_call_id TEXT,
  name TEXT,
  bot_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
CREATE TABLE IF NOT EXISTS compaction (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  summarized_until INTEGER NOT NULL,
  summary TEXT NOT NULL,
  summarized_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

const FTS_SCHEMA = `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  role,
  session_id UNINDEXED,
  message_id UNINDEXED
);`;

function escapeLike(token: string): string {
  return token.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** LIKE araması için kısa bir eşleşme özeti üretir. */
export function makeSnippet(text: string, query: string, radius = 60): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const lower = clean.toLocaleLowerCase("tr");
  const tokens = (query.toLocaleLowerCase("tr").match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean);
  let idx = lower.indexOf(query.trim().toLocaleLowerCase("tr"));
  let len = query.trim().length;
  if (idx < 0) {
    for (const token of tokens) {
      idx = lower.indexOf(token);
      if (idx >= 0) {
        len = token.length;
        break;
      }
    }
  }
  if (idx < 0) {
    return clean.length > radius * 2 ? `${clean.slice(0, radius * 2 - 1)}…` : clean;
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(clean.length, idx + len + radius);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

/** SQLite + FTS5 oturum ve mesaj deposu. */
export class SessionStore {
  readonly db: Database;
  /** FTS5 sanal tablosu kullanılabilir mi (yoksa LIKE yedeği kullanılır). */
  ftsAvailable = false;
  private lastTs = 0;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // Eski veritabanlarına bot_id sütununu ekle (mevcut oturumlar ulaq sayılır).
    const cols = this.db.query("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "bot_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN bot_id TEXT NOT NULL DEFAULT 'ulaq'");
    }
    const messageCols = this.db.query("PRAGMA table_info(messages)").all() as Array<{
      name: string;
    }>;
    if (!messageCols.some((c) => c.name === "bot_id")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN bot_id TEXT");
    }
    // FTS5 destekleniyorsa indeksi kur; desteklenmiyorsa arama LIKE ile yapılır.
    try {
      this.db.exec(FTS_SCHEMA);
      this.ftsAvailable = true;
      try {
        this.db.exec(
          `INSERT INTO messages_fts (content, role, session_id, message_id)
           SELECT content, role, session_id, id FROM messages
           WHERE content IS NOT NULL AND content != ''
             AND id NOT IN (SELECT message_id FROM messages_fts)`,
        );
      } catch {
        /* eski/bozuk indeks onarılamadı */
      }
    } catch {
      this.ftsAvailable = false;
    }
  }

  /** Aynı milisaniyede yapılan yazımlarda sıralamayı belirlemek için tek düze zaman. */
  private nextTimestamp(): number {
    const now = Math.max(Date.now(), this.lastTs + 1);
    this.lastTs = now;
    return now;
  }

  createSession(
    opts: { id?: string; title?: string; model?: string; botId?: string } = {},
  ): SessionRow {
    const now = this.nextTimestamp();
    const id = opts.id ?? crypto.randomUUID();
    const title = (opts.title ?? "Yeni sohbet").trim() || "Yeni sohbet";
    const botId = (opts.botId ?? "").trim() || "ulaq";
    this.db
      .query(
        "INSERT INTO sessions (id, title, model, bot_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, title, opts.model ?? null, botId, now, now);
    return {
      id,
      title,
      model: opts.model ?? null,
      bot_id: botId,
      created_at: now,
      updated_at: now,
    };
  }

  getSession(id: string): SessionRow | null {
    return (
      (this.db
        .query(
          "SELECT id, title, model, bot_id, created_at, updated_at FROM sessions WHERE id = ?",
        )
        .get(id) as SessionRow | null) ?? null
    );
  }

  listSessions(botId?: string): SessionSummary[] {
    if (botId) {
      return this.db
        .query(
          `SELECT s.id, s.title, s.model, s.bot_id, s.created_at, s.updated_at,
                  (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
           FROM sessions s
           WHERE s.bot_id = ?
           ORDER BY s.updated_at DESC, s.created_at DESC, s.rowid DESC`,
        )
        .all(botId) as SessionSummary[];
    }
    return this.db
      .query(
        `SELECT s.id, s.title, s.model, s.bot_id, s.created_at, s.updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s
         ORDER BY s.updated_at DESC, s.created_at DESC, s.rowid DESC`,
      )
      .all() as SessionSummary[];
  }

  renameSession(id: string, title: string): boolean {
    const res = this.db
      .query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
      .run(title.trim() || "Yeni sohbet", this.nextTimestamp(), id);
    return res.changes > 0;
  }

  deleteSession(id: string): boolean {
    if (this.ftsAvailable) {
      try {
        this.db.query("DELETE FROM messages_fts WHERE session_id = ?").run(id);
      } catch {
        /* FTS temizliği başarısız olsa da mesajlar silinir */
      }
    }
    this.db.query("DELETE FROM messages WHERE session_id = ?").run(id);
    const res = this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
    return res.changes > 0;
  }

  appendMessage(sessionId: string, msg: ChatMessage): StoredMessage {
    const now = Date.now();
    const content =
      msg.content === undefined || msg.content === null
        ? null
        : typeof msg.content === "string"
          ? msg.content
          : JSON.stringify(msg.content);
    const toolCalls = msg.tool_calls?.length ? JSON.stringify(msg.tool_calls) : null;
    const botId = msg.bot_id ?? null;
    const res = this.db
      .query(
        `INSERT INTO messages (session_id, role, content, reasoning, tool_calls, tool_call_id, name, bot_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        msg.role,
        content,
        msg.reasoning ?? null,
        toolCalls,
        msg.tool_call_id ?? null,
        msg.name ?? null,
        botId,
        now,
      );
    const id = Number(res.lastInsertRowid);
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, sessionId);

    const text = contentToText(msg.content);
    if (text.trim() && this.ftsAvailable) {
      try {
        this.db
          .query("INSERT INTO messages_fts (content, role, session_id, message_id) VALUES (?, ?, ?, ?)")
          .run(text, msg.role, sessionId, id);
      } catch {
        /* FTS yazılamadı; LIKE araması yine de bulur */
      }
    }

    return {
      id,
      session_id: sessionId,
      role: msg.role,
      content: msg.content ?? null,
      reasoning: msg.reasoning ?? null,
      tool_calls: msg.tool_calls ?? null,
      tool_call_id: msg.tool_call_id ?? null,
      name: msg.name ?? null,
      bot_id: botId,
      created_at: now,
    };
  }

  getMessages(sessionId: string): StoredMessage[] {
    const rows = this.db
      .query(
        `SELECT id, session_id, role, content, reasoning, tool_calls, tool_call_id, name, bot_id, created_at
         FROM messages WHERE session_id = ? ORDER BY id ASC`,
      )
      .all(sessionId) as any[];
    return rows.map((r) => this.decodeRow(r));
  }

  /** Ham ChatMessage listesi (sağlayıcıya gönderilecek geçmiş). */
  getHistory(sessionId: string): ChatMessage[] {
    return this.getHistoryEntries(sessionId).map((e) => e.message);
  }

  /** Özetlenmiş eski mesajların yerine tek özet mesajı koyar; kalan mesajlar id'leriyle döner. */
  getHistoryEntries(sessionId: string): Array<{ id: number; message: ChatMessage }> {
    const rows = this.getMessages(sessionId);
    const comp = this.getCompaction(sessionId);
    const kept = comp ? rows.filter((m) => m.id > comp.summarizedUntil) : rows;
    const toMessage = (m: StoredMessage): ChatMessage => {
      const out: ChatMessage = { role: m.role, content: m.content };
      if (m.reasoning) out.reasoning = m.reasoning;
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      if (m.name) out.name = m.name;
      return out;
    };
    const entries = kept.map((m) => ({ id: m.id, message: toMessage(m) }));
    if (comp && comp.summarizedCount > 0) {
      entries.unshift({
        id: comp.summarizedUntil,
        message: { role: "user", content: compactionInsertText(comp.summary) },
      });
    }
    return entries;
  }

  /** Oturumun kalıcı sıkıştırma durumu; yoksa null. */
  getCompaction(sessionId: string): {
    summarizedUntil: number;
    summary: string;
    summarizedCount: number;
  } | null {
    const row = this.db
      .query(
        "SELECT summarized_until, summary, summarized_count FROM compaction WHERE session_id = ?",
      )
      .get(sessionId) as
      | { summarized_until: number; summary: string; summarized_count: number }
      | undefined;
    if (!row) return null;
    return {
      summarizedUntil: row.summarized_until,
      summary: row.summary,
      summarizedCount: row.summarized_count,
    };
  }

  /** Sıkıştırma durumunu kalıcılaştırır: aynı mesajlar bir daha özetlenmez. */
  setCompaction(
    sessionId: string,
    state: { summarizedUntil: number; summary: string; summarizedCount: number },
  ): void {
    this.db
      .query(
        `INSERT INTO compaction (session_id, summarized_until, summary, summarized_count, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           summarized_until = excluded.summarized_until,
           summary = excluded.summary,
           summarized_count = excluded.summarized_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        state.summarizedUntil,
        state.summary,
        state.summarizedCount,
        this.nextTimestamp(),
      );
  }

  /** Mesaj içeriklerinde arar: FTS5 varsa FTS5, yoksa LIKE. */
  search(query: string, limit = 20): SearchResult[] {
    const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (tokens.length === 0) return [];
    if (this.ftsAvailable) {
      const ftsQuery = tokens
        .map((t) => `content:"${t.replace(/"/g, '""')}"*`)
        .join(" AND ");
      try {
        return this.db
          .query(
            `SELECT f.session_id AS session_id,
                    s.title AS session_title,
                    f.message_id AS message_id,
                    m.role AS role,
                    snippet(messages_fts, 0, '<mark>', '</mark>', '…', 12) AS snippet,
                    m.created_at AS created_at,
                    COALESCE(m.bot_id, s.bot_id, 'ulaq') AS bot_id
             FROM messages_fts f
             JOIN messages m ON m.id = f.message_id
             JOIN sessions s ON s.id = f.session_id
             WHERE messages_fts MATCH ?
             ORDER BY m.created_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, limit) as SearchResult[];
      } catch {
        /* FTS sorgusu başarısızsa LIKE'a düş */
      }
    }
    return this.searchLike(query, limit);
  }

  /** FTS5 yoksa/başarısızsa LIKE tabanlı mesaj araması. */
  searchLike(query: string, limit = 20): SearchResult[] {
    const tokens = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLocaleLowerCase("tr"));
    if (tokens.length === 0) return [];
    const clauses = tokens
      .map(() => `LOWER(COALESCE(m.content, '')) LIKE ? ESCAPE '\\'`)
      .join(" AND ");
    const params = tokens.map((t) => `%${escapeLike(t)}%`);
    try {
      const rows = this.db
        .query(
          `SELECT m.session_id AS session_id,
                  s.title AS session_title,
                  m.id AS message_id,
                  m.role AS role,
                  m.content AS raw_content,
                  m.created_at AS created_at,
                  COALESCE(m.bot_id, s.bot_id, 'ulaq') AS bot_id
           FROM messages m
           JOIN sessions s ON s.id = m.session_id
           WHERE ${clauses}
           ORDER BY m.created_at DESC
           LIMIT ?`,
        )
        .all(...params, limit) as any[];
      return rows.map((r) => ({
        session_id: r.session_id,
        session_title: r.session_title,
        message_id: r.message_id,
        role: r.role,
        snippet: makeSnippet(contentToText(r.raw_content), query),
        created_at: r.created_at,
        bot_id: r.bot_id,
      }));
    } catch {
      return [];
    }
  }

  private decodeRow(r: any): StoredMessage {
    let content: MessageContent = r.content;
    if (typeof r.content === "string" && r.content.startsWith("[")) {
      try {
        const parsed = JSON.parse(r.content);
        if (Array.isArray(parsed)) content = parsed;
      } catch {
        /* düz metin olarak kalır */
      }
    }
    return {
      id: r.id,
      session_id: r.session_id,
      role: r.role,
      content,
      reasoning: r.reasoning,
      tool_calls: r.tool_calls ? JSON.parse(r.tool_calls) : null,
      tool_call_id: r.tool_call_id,
      name: r.name,
      bot_id: r.bot_id ?? null,
      created_at: r.created_at,
    };
  }

  close(): void {
    this.db.close();
  }
}
