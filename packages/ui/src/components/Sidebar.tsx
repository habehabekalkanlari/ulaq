import { useEffect, useRef, useState } from "react";
import { BorderBeam } from "border-beam";
import type {
  ActivityInfo,
  AgentState,
  BotProfileInfo,
  BotStatus,
  BotSuggestion,
  SuggestionKind,
  PendingApprovalInfo,
  SearchResult,
  SessionSummary,
} from "../types";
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
  /** Sunucudan gelen canlı bot durumları (botId → durum). */
  botStatuses?: Record<string, BotStatus>;
  /** Onay bekleyen işlerin tek listesi. */
  pendingApprovals?: PendingApprovalInfo[];
  /** Onay listesinden onay/red kararı. */
  onApprovalDecision?: (id: string, approved: boolean, remember?: boolean) => void | Promise<void>;
  /** Onay bekleyen prompt/kural önerileri. */
  pendingSuggestions?: BotSuggestion[];
  /** Öneri kartından izole deneme başlatma. */
  onSuggestionProbe?: (id: number) => void | Promise<void>;
  /** Öneri kartından kabul/red kararı. */
  onSuggestionDecision?: (id: number, accept: boolean) => void | Promise<void>;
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

export const BOT_STATUS_LABEL: Record<BotStatus, string> = {
  calisiyor: "çalışıyor",
  onay_bekliyor: "onay bekliyor",
  bitti: "bitti",
  hata: "hata",
  bosta: "boş",
  yarim_kaldi: "yarım kaldı",
};

/** Eski Türkçe durumun sade ajan durumu karşılığı. */
export const AGENT_STATE_BY_STATUS: Record<BotStatus, AgentState> = {
  calisiyor: "working",
  onay_bekliyor: "waiting",
  bitti: "done",
  hata: "error",
  bosta: "idle",
  yarim_kaldi: "error",
};

const BOT_STATUS_BY_AGENT_STATE: Record<AgentState, BotStatus> = {
  working: "calisiyor",
  waiting: "onay_bekliyor",
  done: "bitti",
  error: "hata",
  idle: "bosta",
};

const SUGGESTION_KIND_LABEL: Record<SuggestionKind, string> = {
  system_prompt: "Sistem promptu eki",
  rule: "Kural",
  tool_description: "Araç açıklaması",
};

const ACTIVITY_TO_BOT_STATUS: Record<ActivityInfo["status"], BotStatus> = {
  running: "calisiyor",
  done: "bitti",
  error: "hata",
  waiting_approval: "onay_bekliyor",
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
  state,
  idleMs,
  onSelect,
}: {
  bot: BotProfileInfo;
  selected: boolean;
  working: boolean;
  state: BotStatus;
  idleMs: number;
  onSelect?: (id: string) => void;
}) {
  const hidden = useTabHidden();
  const active = bot.enabled && (state === "calisiyor" || state === "onay_bekliyor");
  const idle = useIdleSleep(active || working, bot.enabled ? idleMs : 0);
  const status = !bot.enabled ? "pasif" : BOT_STATUS_LABEL[state];
  const dataStatus = !bot.enabled
    ? "disabled"
    : state === "calisiyor" || working
      ? "working"
      : state === "onay_bekliyor"
        ? "waiting_approval"
        : idle
          ? "sleeping"
          : "idle";
  const awaiting = bot.enabled && state === "onay_bekliyor";
  const agentState: AgentState = bot.enabled ? AGENT_STATE_BY_STATUS[state] : "idle";
  return (
    <button
      type="button"
      className={`bot-item${selected ? " active" : ""}${bot.enabled ? "" : " disabled"}${
        awaiting ? " awaiting-approval" : ""
      }`}
      aria-label={`Bot: ${bot.name} — ${status}`}
      aria-pressed={selected}
      disabled={!bot.enabled}
      data-bot-id={bot.id}
      data-bot-status={dataStatus}
      data-bot-state={bot.enabled ? state : "disabled"}
      data-agent-state={agentState}
      onClick={() => onSelect?.(bot.id)}
    >
      <AgentAvatar
        type={avatarTypeForProfile(bot.avatar)}
        shading={avatarShadingFor(bot.shading)}
        color={bot.color}
        active={active}
        idleMs={bot.enabled ? idleMs : 0}
        size={24}
        label={`${bot.name} avatarı`}
      />
      <span className="bot-item-copy">
        <span className="bot-item-name">{bot.name}</span>
        <span className="bot-item-status">{status}</span>
      </span>
      <span
        className={`bot-color-dot bot-status-dot bot-status-${bot.enabled ? state : "bosta"} bot-state-dot bot-state-${agentState}`}
        data-bot-state={bot.enabled ? state : "disabled"}
        title={status}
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
  botStatuses,
  pendingApprovals,
  onApprovalDecision,
  pendingSuggestions = [],
  onSuggestionProbe,
  onSuggestionDecision,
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
  const awaitingBots = new Set<string>();
  const finishedStatusByBot = new Map<string, BotStatus>();
  const resolveActivityBot = (a: ActivityInfo): string | undefined => {
    const session = sessions.find((s) => s.id === a.sessionId);
    return session ? (session.bot_id ?? "ulaq") : a.botId;
  };
  const allActivities = [...activities, ...botActivities];
  for (const p of pendingApprovals ?? []) {
    if (p.botId) awaitingBots.add(p.botId);
  }
  for (const a of allActivities) {
    const botId = resolveActivityBot(a);
    if (!botId) continue;
    const state = a.jobStatus ?? ACTIVITY_TO_BOT_STATUS[a.status];
    if (state === "onay_bekliyor") {
      awaitingBots.add(botId);
      continue;
    }
    if (state === "calisiyor") {
      workingBots.add(botId);
      continue;
    }
    if (!finishedStatusByBot.has(botId)) finishedStatusByBot.set(botId, state);
  }
  // Explicit sunucu durumu varsa en günceli odur.
  for (const [botId, state] of Object.entries(botStatuses ?? {})) {
    if (state === "onay_bekliyor") {
      awaitingBots.add(botId);
      workingBots.delete(botId);
    } else if (state === "calisiyor") {
      workingBots.add(botId);
      awaitingBots.delete(botId);
    } else {
      awaitingBots.delete(botId);
      workingBots.delete(botId);
      if (state === "bitti" || state === "hata" || state === "yarim_kaldi") {
        finishedStatusByBot.set(botId, state);
      } else if (state === "bosta") {
        finishedStatusByBot.delete(botId);
      }
    }
  }
  const botState = (bot: BotProfileInfo): BotStatus => {
    if (!bot.enabled) return "bosta";
    if (awaitingBots.has(bot.id)) return "onay_bekliyor";
    if (workingBots.has(bot.id)) return "calisiyor";
    const finished = finishedStatusByBot.get(bot.id);
    if (finished) return finished;
    if (botStatuses && bot.id in botStatuses) return "bosta";
    if (bot.state) return BOT_STATUS_BY_AGENT_STATE[bot.state] ?? "bosta";
    return bot.status ?? "bosta";
  };
  const orderedBots = (bots ?? [])
    .map((bot, index) => ({ bot, index, state: botState(bot) }))
    .sort((a, b) => {
      const rank = (s: BotStatus) => (s === "onay_bekliyor" ? 0 : s === "calisiyor" ? 1 : 2);
      const diff = rank(a.state) - rank(b.state);
      return diff !== 0 ? diff : a.index - b.index;
    });
  const approvals = pendingApprovals ?? [];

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
            {orderedBots.map(({ bot, state }) => {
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
                    state={state}
                    idleMs={botIdleMs}
                    onSelect={onSelectBot}
                  />
                </LiquidItem>
              );
            })}
          </LiquidAvatarGroup>
        </div>
      )}

      {approvals.length > 0 && (
        <div className="approval-queue" aria-label="Onay bekleyen işler">
          <div className="approval-queue-head">
            <span>Onay bekleyen işler</span>
            <span className="approval-count">{approvals.length}</span>
          </div>
          {approvals.map((approval) => {
            const botName =
              bots?.find((b) => b.id === approval.botId)?.name ??
              approval.botName ??
              approval.botId ??
              "Bot";
            const label = approval.description || approval.tool;
            return (
              <div
                key={approval.id}
                className="approval-item"
                data-approval-id={approval.id}
              >
                <div className="approval-copy">
                  <span className="approval-bot">{botName}</span>
                  <span className="approval-desc" title={label}>
                    {`${botName} · ${label}`}
                  </span>
                </div>
                <div className="approval-actions">
                  <button
                    type="button"
                    className="approval-btn approval-approve"
                    aria-label={`Onayla: ${label}`}
                    onClick={() => void onApprovalDecision?.(approval.id, true)}
                  >
                    Onayla
                  </button>
                  <button
                    type="button"
                    className="approval-btn approval-deny"
                    aria-label={`Reddet: ${label}`}
                    onClick={() => void onApprovalDecision?.(approval.id, false)}
                  >
                    Reddet
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pendingSuggestions.length > 0 && (
        <div className="suggestion-queue" aria-label="Öneri kuyruğu">
          <div className="approval-queue-head">
            <span>Öneri kuyruğu</span>
            <span className="approval-count">{pendingSuggestions.length}</span>
          </div>
          {pendingSuggestions.map((suggestion) => {
            const botName =
              suggestion.botName ??
              bots?.find((b) => b.id === suggestion.botId)?.name ??
              suggestion.botId;
            const kindLabel =
              SUGGESTION_KIND_LABEL[suggestion.kind] ?? suggestion.kind;
            return (
              <div
                key={suggestion.id}
                className="suggestion-item"
                data-suggestion-id={suggestion.id}
              >
                <div className="suggestion-meta">
                  <span className="suggestion-bot">{botName}</span>
                  <span className="suggestion-kind">{kindLabel}</span>
                </div>
                <p className="suggestion-text">{suggestion.text}</p>
                <p className="suggestion-rationale">Gerekçe: {suggestion.rationale}</p>
                {suggestion.probeStatus === "running" && (
                  <p className="suggestion-probe running">Deneniyor…</p>
                )}
                {(suggestion.probeStatus === "approved" ||
                  suggestion.probeStatus === "rejected") && (
                  <p className={`suggestion-probe ${suggestion.probeStatus}`}>
                    Denendi: yargıç{" "}
                    {suggestion.probeStatus === "approved" ? "onayladı" : "reddetti"}
                    {suggestion.probeReason ? ` — ${suggestion.probeReason}` : ""}
                  </p>
                )}
                {suggestion.probeStatus === "error" && (
                  <p className="suggestion-probe error">
                    Deneme yapılamadı: {suggestion.probeReason ?? "bilinmeyen hata"}
                  </p>
                )}
                {suggestion.additionsFull && (
                  <p className="suggestion-limit">
                    Prompt ekleri sınırı dolu ({suggestion.additionsCount}/
                    {suggestion.maxAdditions}); yeni öneri üretilmiyor.
                  </p>
                )}
                <div className="suggestion-actions">
                  <button
                    type="button"
                    className="approval-btn suggestion-probe-btn"
                    aria-label={`Öneriyi dene: ${suggestion.text}`}
                    disabled={suggestion.probeStatus === "running"}
                    onClick={() => void onSuggestionProbe?.(suggestion.id)}
                  >
                    {suggestion.probeStatus === "running" ? "Deneniyor…" : "Dene"}
                  </button>
                  <button
                    type="button"
                    className="approval-btn approval-approve"
                    aria-label={`Öneriyi kabul et: ${suggestion.text}`}
                    onClick={() => void onSuggestionDecision?.(suggestion.id, true)}
                  >
                    Kabul
                  </button>
                  <button
                    type="button"
                    className="approval-btn approval-deny"
                    aria-label={`Öneriyi reddet: ${suggestion.text}`}
                    onClick={() => void onSuggestionDecision?.(suggestion.id, false)}
                  >
                    Reddet
                  </button>
                </div>
              </div>
            );
          })}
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
              const state = a.jobStatus ?? ACTIVITY_TO_BOT_STATUS[a.status];
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`activity-item activity-${a.status} activity-state-${state}`}
                  aria-label={`Aktivite: ${a.title}`}
                  onClick={() => onSelect(a.sessionId)}
                >
                  <span className="activity-head">
                    <span className="activity-title">{a.title}</span>
                    <span className={`activity-status ${a.status} bot-status-${state}`}>
                      {BOT_STATUS_LABEL[state]}
                    </span>
                  </span>
                  <span className="activity-meta">
                    başlangıç {formatActivityTime(a.startedAt)} · {formatDuration(duration)}
                  </span>
                  {a.judgeStatus && (
                    <span
                      className={`activity-judge activity-judge-${a.judgeStatus}`}
                      title={a.judgeReason ?? undefined}
                    >
                      Yargıç: {a.judgeStatus === "onaylandi" ? "onaylandı" : "reddedildi"}
                      {a.judgeReason ? ` — ${a.judgeReason}` : ""}
                    </span>
                  )}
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
