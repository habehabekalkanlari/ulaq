import { useEffect, useRef, useState } from "react";
import { BorderBeam } from "border-beam";
import type { ActivityInfo, BotProfileInfo, SearchResult, SessionSummary } from "../types";
import {
  AgentAvatar,
  avatarShadingFor,
  avatarTypeForProfile,
  LiquidAvatarGroup,
  LiquidItem,
  useIdleSleep,
  useTabHidden,
} from "./effects";

export interface SidebarProps {
  sessions: SessionSummary[];
  currentId: string | null;
  open: boolean;
  connected: boolean;
  onSelect(id: string): void;
  onNew(): void;
  onDelete(id: string): void;
  onRename?: (id: string, title: string) => void | Promise<void>;
  onSearch?: (query: string) => Promise<SearchResult[]>;
  /** Bot profilleri; verilirse sol panelde listelenir. */
  bots?: BotProfileInfo[];
  activeBotId?: string;
  onSelectBot?: (id: string) => void;
  /** İstemci tarafında şu an yanıt üreten botlar. */
  busyBotIds?: string[];
  /** Bot avatarının uykuya geçmeden önceki boş süre (ms); varsayılan 60s. */
  botIdleMs?: number;
  /** Aktivite sekmesi için canlı iş listesi kaynağı. */
  loadActivity?: () => Promise<ActivityInfo[]>;
  /** Aktivite yoklama aralığı (ms); varsayılan 1500. */
  activityPollMs?: number;
  /** Mobil çekmecede paneli kapatmak için (masaüstünde gizli buton). */
  onClose?: () => void;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} sn`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes} dk ${seconds} sn`;
  const hours = Math.floor(minutes / 60);
  return `${hours} sa ${minutes % 60} dk`;
}

function formatActivityTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const ACTIVITY_LABEL: Record<ActivityInfo["status"], string> = {
  running: "çalışıyor",
  done: "bitti",
  error: "hata",
  waiting_approval: "onay bekliyor",
};

function formatWhen(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
}

function BotRow({
  bot,
  selected,
  working,
  idleMs,
  onSelect,
}: {
  bot: BotProfileInfo;
  selected: boolean;
  working: boolean;
  idleMs: number;
  onSelect?: (id: string) => void;
}) {
  const hidden = useTabHidden();
  const idle = useIdleSleep(working, bot.enabled ? idleMs : 0);
  const status = !bot.enabled ? "pasif" : working ? "çalışıyor" : idle ? "uyuyor" : "boş";
  const dataStatus = !bot.enabled ? "disabled" : working ? "working" : idle ? "sleeping" : "idle";
  return (
    <button
      type="button"
      className={`bot-item${selected ? " active" : ""}${bot.enabled ? "" : " disabled"}`}
      aria-label={`Bot: ${bot.name} — ${status}`}
      aria-pressed={selected}
      disabled={!bot.enabled}
      data-bot-id={bot.id}
      data-bot-status={dataStatus}
      onClick={() => onSelect?.(bot.id)}
    >
      <AgentAvatar
        type={avatarTypeForProfile(bot.avatar)}
        shading={avatarShadingFor(bot.shading)}
        color={bot.color}
        active={working && bot.enabled}
        idleMs={bot.enabled ? idleMs : 0}
        size={24}
        label={`${bot.name} avatarı`}
      />
      <span className="bot-item-copy">
        <span className="bot-item-name">{bot.name}</span>
        <span className="bot-item-status">{status}</span>
      </span>
      <span
        className="bot-color-dot"
        style={{ backgroundColor: bot.color }}
        aria-hidden="true"
      />
      {selected && (
        <BorderBeam
          size="pulse-inner"
          colorVariant="colorful"
          theme="dark"
          active={!hidden}
          duration={2.2}
          strength={1}
          brightness={1.6}
          saturation={1.5}
          glowSize={1.6}
          borderRadius={12}
          className="bot-active-beam"
          css={`[data-beam="{id}"]::after { padding: 2px !important; }`}
          aria-hidden="true"
        >
          <span className="bot-active-beam-body" />
        </BorderBeam>
      )}
    </button>
  );
}

function stripMarks(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

export default function Sidebar({
  sessions,
  currentId,
  open,
  connected,
  onSelect,
  onNew,
  onDelete,
  onRename,
  onSearch,
  bots,
  activeBotId,
  onSelectBot,
  busyBotIds,
  botIdleMs = 60_000,
  loadActivity,
  activityPollMs = 1500,
  onClose,
}: SidebarProps) {
  const [view, setView] = useState<"chats" | "activity">("chats");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [activities, setActivities] = useState<ActivityInfo[]>([]);
  const [botActivities, setBotActivities] = useState<ActivityInfo[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const hidden = useTabHidden();

  const startRename = (s: SessionSummary) => {
    setEditingId(s.id);
    setDraftTitle(s.title);
  };

  const cancelRename = () => {
    setEditingId(null);
    setDraftTitle("");
  };

  const submitRename = (s: SessionSummary) => {
    const title = draftTitle.trim();
    const id = s.id;
    cancelRename();
    if (title && title !== s.title) void onRename?.(id, title);
  };

  useEffect(() => {
    const q = query.trim();
    if (!q || !onSearch) {
      setResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const found = await onSearch(q);
        if (!cancelled) {
          setResults(found);
          setSearching(false);
        }
      } catch {
        if (!cancelled) {
          setResults([]);
          setSearching(false);
        }
      }
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setSearching(false);
    };
  }, [query, onSearch]);

  useEffect(() => {
    if (view !== "activity") return;
    let cancelled = false;
    setNow(Date.now());
    const refresh = async () => {
      try {
        const list = loadActivity ? await loadActivity() : [];
        if (!cancelled) {
          setActivities(list);
          setActivityError(null);
        }
      } catch (err) {
        if (!cancelled) setActivityError((err as Error).message || "Aktivite yüklenemedi.");
      } finally {
        if (!cancelled) setActivityLoading(false);
      }
    };
    setActivityLoading(true);
    void refresh();
    const poll = setInterval(() => {
      void refresh();
    }, activityPollMs);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      cancelled = true;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [view, loadActivity, activityPollMs]);

  // Bot listesi görünürken çalışan işleri yokla (bot durumları için).
  const hasBots = Boolean(bots && bots.length > 0);
  useEffect(() => {
    if (!hasBots || !loadActivity) {
      setBotActivities([]);
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      try {
        const list = await loadActivity();
        if (!cancelled) setBotActivities(list);
      } catch {
        /* bot durumu yoklaması sessizce yutulur */
      }
    };
    void refresh();
    const poll = setInterval(() => void refresh(), activityPollMs);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, [hasBots, loadActivity, activityPollMs]);

  const searchActive = query.trim().length > 0;
  const visibleSessions = activeBotId
    ? sessions.filter((s) => (s.bot_id ?? "ulaq") === activeBotId)
    : sessions;
  const workingBots = new Set<string>(busyBotIds ?? []);
  for (const a of [...activities, ...botActivities]) {
    if (a.status !== "running" && a.status !== "waiting_approval") continue;
    const session = sessions.find((s) => s.id === a.sessionId);
    const botId = session ? (session.bot_id ?? "ulaq") : a.botId;
    if (botId) workingBots.add(botId);
  }

  return (
    <aside className={`sidebar${open ? " open" : ""}`} aria-label="Sohbet geçmişi">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          U
        </span>
        <span>Ulaq</span>
        <span className="badge">yerel</span>
        {onClose && (
          <button
            type="button"
            className="icon-btn sidebar-close"
            aria-label="Sohbet panelini kapat"
            title="Paneli kapat"
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>

      <button type="button" className="new-chat" onClick={onNew}>
        <span aria-hidden="true">＋</span> Yeni sohbet
      </button>

      {bots && bots.length > 0 && (
        <div className="bot-list" aria-label="Botlar">
          <LiquidAvatarGroup>
            {bots.map((bot) => {
              const selected = activeBotId === bot.id;
              return (
                <LiquidItem
                  key={bot.id}
                  x={selected ? 10 : 0}
                  y={selected ? -2 : 0}
                  transition="bouncy"
                  className="bot-liquid-item"
                >
                  <BotRow
                    bot={bot}
                    selected={selected}
                    working={workingBots.has(bot.id)}
                    idleMs={botIdleMs}
                    onSelect={onSelectBot}
                  />
                </LiquidItem>
              );
            })}
          </LiquidAvatarGroup>
        </div>
      )}

      <div className="sidebar-tabs" role="tablist" aria-label="Kenar çubuğu sekmeleri">
        <button
          type="button"
          role="tab"
          id="sidebar-tab-chats"
          aria-selected={view === "chats"}
          aria-controls="sidebar-panel-chats"
          className={`sidebar-tab${view === "chats" ? " active" : ""}`}
          onClick={() => setView("chats")}
        >
          Sohbetler
        </button>
        <button
          type="button"
          role="tab"
          id="sidebar-tab-activity"
          aria-selected={view === "activity"}
          aria-controls="sidebar-panel-activity"
          className={`sidebar-tab${view === "activity" ? " active" : ""}`}
          onClick={() => setView("activity")}
        >
          Aktivite
        </button>
      </div>

      {view === "activity" ? (
        <div
          className="activity-list"
          id="sidebar-panel-activity"
          role="tabpanel"
          aria-labelledby="sidebar-tab-activity"
        >
          {activityError && (
            <div className="activity-error" role="alert">
              {activityError}
            </div>
          )}
          {activityLoading && activities.length === 0 ? (
            <div className="session-empty">Aktivite yükleniyor…</div>
          ) : activities.length === 0 ? (
            <div className="session-empty">Henüz aktivite yok.</div>
          ) : (
            activities.map((a) => {
              const duration =
                a.status === "running" || a.status === "waiting_approval"
                  ? Math.max(0, now - a.startedAt)
                  : a.durationMs ?? Math.max(0, (a.finishedAt ?? now) - a.startedAt);
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`activity-item activity-${a.status}`}
                  aria-label={`Aktivite: ${a.title}`}
                  onClick={() => onSelect(a.sessionId)}
                >
                  <span className="activity-head">
                    <span className="activity-title">{a.title}</span>
                    <span className={`activity-status ${a.status}`}>
                      {ACTIVITY_LABEL[a.status]}
                    </span>
                  </span>
                  <span className="activity-meta">
                    başlangıç {formatActivityTime(a.startedAt)} · {formatDuration(duration)}
                  </span>
                  {a.error && <span className="activity-detail">{a.error}</span>}
                </button>
              );
            })
          )}
        </div>
      ) : (
        <>
          <div className="sidebar-search" role="search">
            <BorderBeam
              size="line"
              colorVariant="colorful"
              theme="dark"
              active={!hidden}
              duration={2.2}
              strength={1}
              brightness={1.6}
              saturation={1.5}
              glowSize={1.6}
              hueRange={60}
              borderRadius={10}
              className={searchActive ? "search-beam active" : "search-beam"}
            >
              <input
                type="search"
                aria-label="Sohbetlerde ara"
                placeholder="Sohbetlerde ara…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </BorderBeam>
            {searchActive && (
              <button
                type="button"
                className="search-clear"
                aria-label="Aramayı temizle"
                onClick={() => setQuery("")}
              >
                ×
              </button>
            )}
          </div>

          <div className="session-list" id="sidebar-panel-chats" role="tabpanel" aria-labelledby="sidebar-tab-chats">
            {searchActive ? (
              <div className="search-results" aria-label="Arama sonuçları">
                {searching && results === null ? (
                  <div className="session-empty">Aranıyor…</div>
                ) : results && results.length > 0 ? (
                  results.map((r) => (
                    <button
                      key={`${r.session_id}-${r.message_id}`}
                      type="button"
                      className="search-result"
                      onClick={() => onSelect(r.session_id)}
                    >
                      <span className="search-result-title">{r.session_title}</span>
                      <span className="search-result-snippet">{stripMarks(r.snippet)}</span>
                    </button>
                  ))
                ) : (
                  <div className="session-empty">Sonuç bulunamadı</div>
                )}
              </div>
            ) : visibleSessions.length === 0 ? (
              <div className="session-empty">Henüz sohbet yok. Yeni bir sohbet başlatın.</div>
            ) : (
              visibleSessions.map((s) => (
                <div
                  key={s.id}
                  className={`session-item${s.id === currentId ? " active" : ""}`}
                >
                  {editingId === s.id ? (
                    <form
                      className="session-rename"
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitRename(s);
                      }}
                    >
                      <input
                        className="session-rename-input"
                        aria-label="Oturum başlığı"
                        value={draftTitle}
                        autoFocus
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") cancelRename();
                        }}
                      />
                      <button
                        type="submit"
                        className="session-action session-rename-save"
                        aria-label="Kaydet"
                        title="Kaydet"
                        disabled={!draftTitle.trim()}
                      >
                        ✓
                      </button>
                      <button
                        type="button"
                        className="session-action"
                        aria-label="Vazgeç"
                        title="Vazgeç"
                        onClick={cancelRename}
                      >
                        ×
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="session-open"
                        aria-current={s.id === currentId ? "page" : undefined}
                        onClick={() => onSelect(s.id)}
                      >
                        <span className="session-title">{s.title}</span>
                        <span className="session-meta">
                          {formatWhen(s.updated_at)} · {s.message_count} mesaj
                        </span>
                      </button>
                      {onRename && (
                        <button
                          type="button"
                          className="session-rename-btn"
                          aria-label={`Yeniden adlandır: ${s.title}`}
                          title="Sohbeti yeniden adlandır"
                          onClick={(e) => {
                            e.stopPropagation();
                            startRename(s);
                          }}
                        >
                          ✎
                        </button>
                      )}
                      <button
                        type="button"
                        className="session-delete"
                        aria-label={`Sil: ${s.title}`}
                        title="Sohbeti sil"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDelete(s.id);
                        }}
                      >
                        ×
                      </button>
                    </>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}

      <div className="sidebar-footer">
        <span className={`status-dot ${connected ? "ok" : "err"}`} aria-hidden="true" />
        <span>{connected ? "Core bağlı" : "Core bağlantısı yok"}</span>
      </div>
    </aside>
  );
}
