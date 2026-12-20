import { useCallback, useEffect, useRef, useState } from "react";
import { api, streamChat } from "./api";
import { historyToItems } from "./history";
import ArtifactPanel from "./components/ArtifactPanel";
import Composer from "./components/Composer";
import {
  BrandMark,
  ListeningRing,
  VoiceProvider,
  WaveTransition,
} from "./components/effects";
import { useGeminiVoice, type GeminiVoiceSession } from "./liveVoice";
import MessageList from "./components/Message";
import SettingsPanel from "./components/SettingsPanel";
import Sidebar from "./components/Sidebar";
import Suggestions from "./components/Suggestions";
import type {
  ApprovalDecision,
  Artifact,
  AssistantItem,
  BotProfileInfo,
  ChatItem,
  ConfigUpdate,
  ServerConfig,
  SessionSummary,
  UiToolCall,
} from "./types";

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${++seq}`;

function updateAssistantById(
  items: ChatItem[],
  id: string,
  fn: (item: AssistantItem) => AssistantItem,
): ChatItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.kind !== "assistant" || it.id !== id) return it;
    changed = true;
    return fn(it);
  });
  return changed ? next : items;
}

export default function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [bots, setBots] = useState<BotProfileInfo[]>([]);
  const [activeBotId, setActiveBotId] = useState("ulaq");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [model, setModel] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botWave, setBotWave] = useState(0);
  const [settingsWave, setSettingsWave] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const controllersRef = useRef<Set<AbortController>>(new Set());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const voiceUserIdRef = useRef<string | null>(null);
  const voiceAssistantIdRef = useRef<string | null>(null);
  const voiceRef = useRef<GeminiVoiceSession | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4200);
    return () => clearTimeout(timer);
  }, [toast]);

  const abortAllStreams = useCallback(() => {
    for (const controller of controllersRef.current) controller.abort();
    controllersRef.current.clear();
    setStreaming(false);
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await api.listSessions());
    } catch {
      /* oturum listesi sonradan yenilenir */
    }
  }, []);

  const applyBots = useCallback((list: BotProfileInfo[]) => {
    setBots(list);
    setActiveBotId((prev) => {
      if (list.some((b) => b.id === prev)) return prev;
      return list.find((b) => b.id === "ulaq")?.id ?? list[0]?.id ?? "ulaq";
    });
  }, []);

  const refreshBots = useCallback(async () => {
    try {
      applyBots(await api.listBots());
    } catch {
      /* eski sunucu veya bot ucu yoksa varsayılan ulaq ile devam et */
    }
  }, [applyBots]);

  const ensureVoiceAssistant = useCallback(
    (botId: string): string => {
      if (voiceAssistantIdRef.current) return voiceAssistantIdRef.current;
      const id = nextId("a");
      voiceAssistantIdRef.current = id;
      setItems((prev) => [
        ...prev,
        {
          id,
          kind: "assistant",
          botId,
          text: "",
          reasoning: "",
          tools: [],
          subagents: [],
          streaming: true,
        },
      ]);
      return id;
    },
    [],
  );

  const updateVoiceAssistant = useCallback(
    (fn: (item: AssistantItem) => AssistantItem) => {
      const id = voiceAssistantIdRef.current;
      if (!id) return;
      setItems((prev) => updateAssistantById(prev, id, fn));
    },
    [],
  );

  const handleVoiceEvent = useCallback(
    (ev: any) => {
      const resetTurnBubbles = () => {
        voiceUserIdRef.current = null;
        voiceAssistantIdRef.current = null;
      };
      switch (ev.type) {
        case "session":
          if (typeof ev.sessionId === "string") {
            setCurrentId((prev) => prev ?? ev.sessionId);
          }
          break;
        case "transcript": {
          const text = typeof ev.text === "string" ? ev.text : "";
          if (!text) break;
          if (ev.role === "user") {
            const userId = voiceUserIdRef.current;
            if (!userId) {
              const id = nextId("u");
              voiceUserIdRef.current = id;
              setItems((prev) => [
                ...prev,
                { id, kind: "user", text, images: [] },
              ]);
            } else {
              setItems((prev) =>
                prev.map((it) =>
                  it.kind === "user" && it.id === userId
                    ? { ...it, text: it.text + text }
                    : it,
                ),
              );
            }
          } else if (ev.role === "assistant") {
            ensureVoiceAssistant(activeBotId);
            updateVoiceAssistant((it) => ({ ...it, text: it.text + text }));
          }
          break;
        }
        case "turn_complete": {
          const userText = typeof ev.userText === "string" ? ev.userText : "";
          const assistantText = typeof ev.assistantText === "string" ? ev.assistantText : "";
          const userId = voiceUserIdRef.current;
          if (userId && userText) {
            setItems((prev) =>
              prev.map((it) =>
                it.kind === "user" && it.id === userId ? { ...it, text: userText } : it,
              ),
            );
          }
          const assistantId = voiceAssistantIdRef.current;
          if (assistantId) {
            setItems((prev) =>
              updateAssistantById(prev, assistantId, (it) => ({
                ...it,
                text: assistantText || it.text,
                streaming: false,
              })),
            );
          } else if (assistantText.trim()) {
            const id = nextId("a");
            setItems((prev) => [
              ...prev,
              {
                id,
                kind: "assistant",
                botId: activeBotId,
                text: assistantText,
                reasoning: "",
                tools: [],
                subagents: [],
                streaming: false,
              },
            ]);
          }
          resetTurnBubbles();
          void refreshSessions();
          break;
        }
        case "tool_call": {
          ensureVoiceAssistant(activeBotId);
          updateVoiceAssistant((it) => ({
            ...it,
            tools: [
              ...it.tools,
              {
                id: ev.id,
                name: ev.name,
                args: ev.args ?? {},
                status: ev.requiresApproval ? "pending" : "running",
              },
            ],
          }));
          break;
        }
        case "approval_request": {
          ensureVoiceAssistant(activeBotId);
          updateVoiceAssistant((it) => {
            const tools = [...it.tools];
            let idx = tools.findIndex((t) => t.id === ev.callId);
            if (idx < 0) idx = tools.map((t) => t.name).lastIndexOf(ev.tool);
            if (idx >= 0) {
              tools[idx] = {
                ...tools[idx],
                status: "awaiting_approval",
                approvalId: ev.id,
                description: ev.description,
              };
            }
            return { ...it, tools };
          });
          break;
        }
        case "approval_resolved":
          updateVoiceAssistant((it) => ({
            ...it,
            tools: it.tools.map((t) =>
              t.approvalId === ev.id || (ev.callId !== undefined && t.id === ev.callId)
                ? { ...t, status: ev.approved ? "running" : "denied" }
                : t,
            ),
          }));
          break;
        case "tool_result":
          updateVoiceAssistant((it) => ({
            ...it,
            tools: it.tools.map((t) => {
              if (t.id !== ev.id) return t;
              const status = ev.isError
                ? t.status === "denied"
                  ? "denied"
                  : "error"
                : "done";
              return {
                ...t,
                status,
                output: ev.output,
                summary: ev.summary,
                isError: ev.isError,
              };
            }),
          }));
          break;
        case "interrupted":
          break;
        case "error":
          setError(String(ev.message ?? "Ses oturumu hatası"));
          break;
        default:
          break;
      }
    },
    [activeBotId, ensureVoiceAssistant, refreshSessions, updateVoiceAssistant],
  );

  const voice = useGeminiVoice({
    sessionId: currentId,
    botId: activeBotId,
    onEvent: handleVoiceEvent,
  });
  voiceRef.current = voice;

  // Mikrofon hatası (izin reddi dahil) toast olarak gösterilir.
  useEffect(() => {
    if (voice.error) setToast(voice.error);
  }, [voice.error]);

  const stopVoiceSession = useCallback(() => {
    voiceRef.current?.stop();
    voiceUserIdRef.current = null;
    voiceAssistantIdRef.current = null;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await api.getConfig();
        if (cancelled) return;
        setConfig(cfg);
        setModel(cfg.defaultModel);
        await Promise.all([refreshSessions(), refreshBots()]);
      } catch (err) {
        if (!cancelled) {
          setError(
            `Ulaq core sunucusuna bağlanılamadı. Önce "ulaq serve" çalıştırın (${(err as Error).message}).`,
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshSessions, refreshBots]);

  // Aktif botun profili model seçtiyse composer seçicisini de o modele getir.
  useEffect(() => {
    if (!config) return;
    const active = bots.find((b) => b.id === activeBotId);
    if (!active) return;
    setModel(active.model || config.defaultModel);
  }, [activeBotId, bots, config]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  const handleNew = useCallback(() => {
    stopVoiceSession();
    abortAllStreams();
    setCurrentId(null);
    setItems([]);
    setArtifact(null);
    setError(null);
    setSidebarOpen(false);
  }, [abortAllStreams, stopVoiceSession]);

  const handleSelectBot = useCallback(
    (id: string) => {
      stopVoiceSession();
      abortAllStreams();
      setActiveBotId(id);
      setCurrentId(null);
      setItems([]);
      setArtifact(null);
      setError(null);
      setSidebarOpen(false);
      // Avatar merkezli dalga geçişi.
      setBotWave((n) => n + 1);
    },
    [abortAllStreams, stopVoiceSession],
  );

  const openSettings = useCallback(() => {
    setSettingsOpen(true);
    // Ayarlar açılırken yatay dalga.
    setSettingsWave((n) => n + 1);
  }, []);

  const handleSelect = useCallback(async (id: string) => {
    stopVoiceSession();
    abortAllStreams();
    try {
      const detail = await api.getSession(id);
      setCurrentId(id);
      setActiveBotId(detail.session.bot_id ?? "ulaq");
      setItems(historyToItems(detail.messages));
      setArtifact(null);
      setError(null);
      setSidebarOpen(false);
    } catch (err) {
      setError(`Oturum yüklenemedi: ${(err as Error).message}`);
    }
  }, [abortAllStreams, stopVoiceSession]);

  const handleDelete = useCallback(
    async (id: string) => {
      try {
        await api.deleteSession(id);
        if (id === currentId) {
          setCurrentId(null);
          setItems([]);
          setArtifact(null);
        }
        await refreshSessions();
      } catch (err) {
        setError(`Oturum silinemedi: ${(err as Error).message}`);
      }
    },
    [currentId, refreshSessions],
  );

  const handleRename = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      try {
        await api.renameSession(id, trimmed);
        await refreshSessions();
      } catch (err) {
        setError(`Oturum yeniden adlandırılamadı: ${(err as Error).message}`);
      }
    },
    [refreshSessions],
  );

  const handleSaveSettings = useCallback(async (patch: ConfigUpdate) => {
    const updated = await api.updateConfig(patch);
    setConfig(updated);
    setModel(updated.defaultModel);
    return updated;
  }, []);

  const hasPendingApproval = items.some(
    (it) =>
      it.kind === "assistant" &&
      it.tools.some((tool) => tool.status === "awaiting_approval"),
  );

  const handleSend = useCallback(
    async (text: string, images: string[]) => {
      // Onay bekleyen bir iş varken yeni mesaj yeni bir tur olarak çalışır.
      if (streaming && !hasPendingApproval) return;
      const parts: Array<
        { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
      > = [];
      if (text) parts.push({ type: "text", text });
      for (const url of images) parts.push({ type: "image_url", image_url: { url } });
      const message = images.length > 0 ? parts : text;

      const placeholderId = nextId("a");
      const userItem: ChatItem = { id: nextId("u"), kind: "user", text, images };
      const placeholder: AssistantItem = {
        id: placeholderId,
        kind: "assistant",
        botId: activeBotId,
        text: "",
        reasoning: "",
        tools: [],
        subagents: [],
        streaming: true,
      };
      setItems((prev) => [...prev, userItem, placeholder]);
      setStreaming(true);
      setError(null);
      setArtifact(null);

      const controller = new AbortController();
      controllersRef.current.add(controller);
      let currentAssistantId = placeholderId;
      let currentBotId = activeBotId;
      let botStarts = 0;
      const localAssistantIds = new Set<string>([placeholderId]);

      const updateCurrent = (fn: (item: AssistantItem) => AssistantItem) => {
        const targetId = currentAssistantId;
        setItems((prev) => updateAssistantById(prev, targetId, fn));
      };

      try {
        await streamChat(
          { sessionId: currentId, message, model: model || undefined, botId: activeBotId },
          async (ev) => {
            switch (ev.type) {
              case "session":
                setCurrentId((prev) => prev ?? ev.sessionId);
                break;
              case "bot_start": {
                const botId = typeof ev.botId === "string" ? ev.botId : activeBotId;
                currentBotId = botId;
                if (botStarts === 0) {
                  setItems((prev) =>
                    updateAssistantById(prev, placeholderId, (it) => ({
                      ...it,
                      botId,
                      botName: typeof ev.botName === "string" ? ev.botName : it.botName,
                    })),
                  );
                } else {
                  // Önceki botun tamamlanmamış akış imleçlerini kapat.
                  setItems((prev) =>
                    prev.map((it) =>
                      it.kind === "assistant" && localAssistantIds.has(it.id) && it.streaming
                        ? { ...it, streaming: false }
                        : it,
                    ),
                  );
                  const nextAssistantId = nextId("a");
                  localAssistantIds.add(nextAssistantId);
                  currentAssistantId = nextAssistantId;
                  setItems((prev) => [
                    ...prev,
                    {
                      id: nextAssistantId,
                      kind: "assistant",
                      botId,
                      botName: typeof ev.botName === "string" ? ev.botName : undefined,
                      text: "",
                      reasoning: "",
                      tools: [],
                      subagents: [],
                      streaming: true,
                    },
                  ]);
                }
                botStarts += 1;
                break;
              }
              case "bot_done": {
                const targetId = currentAssistantId;
                setItems((prev) =>
                  prev.map((it) => {
                    if (it.kind !== "assistant" || !localAssistantIds.has(it.id)) return it;
                    if (it.id === targetId) {
                      return {
                        ...it,
                        streaming: false,
                        note:
                          ev.stopReason === "max_turns"
                            ? `Tur bütçesi doldu (${ev.turns} tur).`
                            : ev.stopReason === "aborted"
                              ? "Durduruldu."
                              : it.note,
                      };
                    }
                    return it.streaming ? { ...it, streaming: false } : it;
                  }),
                );
                break;
              }
              case "turn_start":
                if (ev.turn > 1) {
                  const continuationId = nextId("a");
                  localAssistantIds.add(continuationId);
                  currentAssistantId = continuationId;
                  setItems((prev) => [
                    ...prev,
                    {
                      id: continuationId,
                      kind: "assistant",
                      botId: currentBotId,
                      text: "",
                      reasoning: "",
                      tools: [],
                      subagents: [],
                      streaming: true,
                      continuation: true,
                    },
                  ]);
                }
                break;
              case "text_delta":
                updateCurrent((it) => ({ ...it, text: it.text + ev.text }));
                break;
              case "reasoning_delta":
                updateCurrent((it) => ({
                  ...it,
                  reasoning: it.reasoning + ev.text,
                }));
                break;
              case "tool_call_start":
                updateCurrent((it) => ({
                  ...it,
                  tools: [
                    ...it.tools,
                    {
                      id: ev.id,
                      name: ev.name,
                      args: ev.args ?? {},
                      status: ev.requiresApproval ? "pending" : "running",
                    },
                  ],
                }));
                break;
              case "approval_request":
                updateCurrent((it) => {
                  const tools = [...it.tools];
                  let idx = tools.findIndex((t) => t.id === ev.callId);
                  if (idx < 0) {
                    idx = tools.map((t) => t.name).lastIndexOf(ev.tool);
                  }
                  if (idx >= 0) {
                    tools[idx] = {
                      ...tools[idx],
                      status: "awaiting_approval",
                      approvalId: ev.id,
                      description: ev.description,
                    };
                  }
                  return { ...it, tools };
                });
                break;
              case "approval_resolved":
                updateCurrent((it) => ({
                  ...it,
                  tools: it.tools.map((t) =>
                    t.approvalId === ev.id || (ev.callId !== undefined && t.id === ev.callId)
                      ? { ...t, status: ev.approved ? "running" : "denied" }
                      : t,
                  ),
                }));
                break;
              case "tool_result":
                updateCurrent((it) => ({
                  ...it,
                  tools: it.tools.map((t) => {
                    if (t.id !== ev.id) return t;
                    const status = ev.isError
                      ? t.status === "denied"
                        ? "denied"
                        : "error"
                      : "done";
                    return {
                      ...t,
                      status,
                      output: ev.output,
                      summary: ev.summary,
                      isError: ev.isError,
                      artifact: ev.artifact ?? t.artifact,
                    };
                  }),
                }));
                if (ev.artifact) setArtifact(ev.artifact);
                break;
              case "model_fallback":
                updateCurrent((it) => ({
                  ...it,
                  fallbackNote: `Yedek modele geçildi: ${ev.from} → ${ev.to}`,
                }));
                break;
              case "context_compacted":
                updateCurrent((it) => ({
                  ...it,
                  compactionNote: ev.summarized
                    ? `Bağlam sıkıştırıldı: ${ev.removed} eski mesaj özetlendi.`
                    : `Bağlam sıkıştırıldı: ${ev.removed} eski mesaj çıkarıldı.`,
                }));
                break;
              case "subagent_start":
                updateCurrent((it) => ({
                  ...it,
                  subagents: [
                    ...(it.subagents ?? []),
                    {
                      id: ev.id,
                      role: ev.role,
                      task: ev.task,
                      status: "running",
                      note: "başladı",
                    },
                  ],
                }));
                break;
              case "subagent_progress":
                updateCurrent((it) => ({
                  ...it,
                  subagents: (it.subagents ?? []).map((s) =>
                    s.id === ev.id ? { ...s, note: ev.note } : s,
                  ),
                }));
                break;
              case "subagent_done":
                updateCurrent((it) => ({
                  ...it,
                  subagents: (it.subagents ?? []).map((s) =>
                    s.id === ev.id
                      ? {
                          ...s,
                          status: ev.ok ? "done" : "error",
                          summary: ev.summary,
                          turns: ev.turns,
                          error: ev.error,
                          note: ev.ok ? "tamamlandı" : ev.error ?? "hata",
                        }
                      : s,
                  ),
                }));
                break;
              case "done":
                updateCurrent((it) => ({
                  ...it,
                  streaming: false,
                  note:
                    ev.stopReason === "max_turns"
                      ? `Tur bütçesi doldu (${ev.turns} tur).`
                      : ev.stopReason === "aborted"
                        ? "Durduruldu."
                        : undefined,
                }));
                void refreshSessions();
                break;
              case "error":
                updateCurrent((it) => ({
                  ...it,
                  streaming: false,
                  note: `Hata: ${ev.message}`,
                }));
                setError(ev.message);
                break;
              case "heartbeat":
                // Bağlantı canlı tutma sinyali; sessizce yoksay.
                break;
              default:
                break;
            }
          },
          controller.signal,
        );
      } catch (err) {
        const message = (err as Error).message;
        if ((err as Error).name !== "AbortError") {
          setError(message);
          updateCurrent((it) => ({
            ...it,
            streaming: false,
            note: `Hata: ${message}`,
          }));
        }
      } finally {
        controllersRef.current.delete(controller);
        setStreaming(controllersRef.current.size > 0);
        setItems((prev) =>
          prev.map((it) =>
            it.kind === "assistant" && localAssistantIds.has(it.id) && it.streaming
              ? { ...it, streaming: false }
              : it,
          ),
        );
      }
    },
    [streaming, hasPendingApproval, currentId, model, activeBotId, refreshSessions],
  );

  const handleStop = useCallback(() => {
    for (const controller of controllersRef.current) controller.abort();
    controllersRef.current.clear();
    setStreaming(false);
    setItems((prev) =>
      prev.map((it) =>
        it.kind === "assistant"
          ? {
              ...it,
              streaming: false,
              note: it.streaming ? "Durduruldu." : it.note,
              tools: it.tools.map((t) =>
                t.status === "awaiting_approval" ? { ...t, status: "denied" as const } : t,
              ),
            }
          : it,
      ),
    );
  }, []);

  const handleApproval = useCallback(
    async (tool: UiToolCall, decision: ApprovalDecision) => {
      if (!tool.approvalId) return;
      const approvalId = tool.approvalId;
      setItems((prev) =>
        prev.map((it) =>
          it.kind === "assistant"
            ? {
                ...it,
                tools: it.tools.map((t) =>
                  t.approvalId === approvalId
                    ? { ...t, status: decision.approved ? "running" : "denied" }
                    : t,
                ),
              }
            : it,
        ),
      );
      // Sesli oturumdaysa onay yanıtı WebSocket üzerinden gider.
      if (voiceRef.current?.respondApproval(approvalId, decision)) return;
      try {
        await api.approve(approvalId, decision);
      } catch (err) {
        setError(`Onay gönderilemedi: ${(err as Error).message}`);
      }
    },
    [],
  );

  const handleToggleMic = useCallback(() => {
    if (voiceRef.current?.active) {
      stopVoiceSession();
      return;
    }
    voiceUserIdRef.current = null;
    voiceAssistantIdRef.current = null;
    void voiceRef.current?.toggle();
  }, [stopVoiceSession]);

  const handleOpenArtifact = useCallback((artifact: Artifact) => {
    setArtifact(artifact);
  }, []);

  const handleSearch = useCallback((q: string) => api.search(q), []);
  const loadActivity = useCallback(() => api.listActivity(), []);

  const connected = Boolean(config);

  return (
    <VoiceProvider value={voice}>
      <div className="app">
        <Sidebar
          sessions={sessions}
          currentId={currentId}
          open={sidebarOpen}
          connected={connected}
          onSelect={(id) => void handleSelect(id)}
          onNew={handleNew}
          onDelete={(id) => void handleDelete(id)}
          onRename={handleRename}
          onSearch={handleSearch}
          loadActivity={loadActivity}
          bots={bots}
          activeBotId={activeBotId}
          onSelectBot={handleSelectBot}
          busyBotIds={streaming ? [activeBotId] : []}
          onClose={() => setSidebarOpen(false)}
        />

        <main className="main">
          <header className="topbar">
            <button
              type="button"
              className="icon-btn menu-btn"
              aria-label="Sohbet panelini aç"
              onClick={() => setSidebarOpen((v) => !v)}
            >
              ☰
            </button>
            <div className="topbar-title">
              <BrandMark />
              <span className="brand-word">Ulaq</span>
              {model && <span className="badge">{model}</span>}
            </div>
            <div className="topbar-status">
              <span className={`status-dot ${connected ? "ok" : "err"}`} aria-hidden="true" />
              <span>{connected ? "Core bağlı" : "Core bağlantısı yok"}</span>
            </div>
            <button
              type="button"
              className="icon-btn settings-btn"
              aria-label="Ayarlar"
              title="Ayarlar"
              disabled={!config}
              onClick={openSettings}
            >
              ⚙
            </button>
          </header>

          {voice.active && <ListeningRing active stream={voice.stream} />}

          <div className={`chat-scroll${voice.active ? " chat-listening" : ""}`} ref={scrollRef}>
            <WaveTransition trigger={botWave} type="center" className="phx-wave phx-wave-center">
              {items.length === 0 ? (
                <Suggestions
                  cwd={config?.cwd}
                  onPick={(prompt) => void handleSend(prompt, [])}
                />
              ) : (
                <MessageList
                  items={items}
                  bots={bots}
                  onApproval={handleApproval}
                  onOpenArtifact={handleOpenArtifact}
                  listening={voice.active}
                />
              )}
            </WaveTransition>
          </div>

          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label="Hatayı kapat"
                onClick={() => setError(null)}
              >
                ×
              </button>
            </div>
          )}

          <Composer
            models={config?.models ?? []}
            model={model}
            bots={bots}
            onModelChange={setModel}
            onSend={(text, images) => void handleSend(text, images)}
            onStop={handleStop}
            streaming={streaming}
            approvalPending={hasPendingApproval}
            settingsOpen={settingsOpen}
            disabled={!config}
            listening={voice.active}
            onToggleMic={handleToggleMic}
            voiceStream={voice.stream}
            micError={null}
          />
        </main>

        <ArtifactPanel artifact={artifact} onClose={() => setArtifact(null)} />

        {config && (
          <WaveTransition
            trigger={settingsWave}
            type="horizontal"
            className="phx-wave phx-wave-settings"
          >
            <SettingsPanel
              config={config}
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              onSave={handleSaveSettings}
              onBotsChange={applyBots}
            />
          </WaveTransition>
        )}

        {toast && (
          <div className="toast" role="status" aria-live="polite">
            <span>{toast}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Bildirimi kapat"
              onClick={() => setToast(null)}
            >
              ×
            </button>
          </div>
        )}
      </div>
    </VoiceProvider>
  );
}
