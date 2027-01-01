import { useCallback, useEffect, useRef, useState } from "react";
import { MotionConfig, motion } from "motion/react";
import { api, streamChat, streamEvents } from "./api";
import { usePinnedAutoScroll } from "./lib/autoScroll";
import { historyToItems } from "./history";
import ArtifactPanel from "./components/ArtifactPanel";
import OutputPanel from "./components/OutputPanel";
import SearchPalette from "./components/SearchPalette";
import Composer from "./components/Composer";
import { useVisualViewportHeight } from "./components/viewport";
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
import InboxBadge from "./components/InboxBadge";
import Suggestions from "./components/Suggestions";
import type {
  ApprovalDecision,
  Artifact,
  AssistantItem,
  BotProfileInfo,
  BotStatus,
  BotSuggestion,
  ChatItem,
  ConfigUpdate,
  GroupedSearchHit,
  InboxItem,
  JobSearchHit,
  OutputRecord,
  OutputSearchHit,
  PendingApprovalInfo,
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
  // Mobilde klavye açılınca düzen (ve giriş kutusu) görünür alanda kalır.
  useVisualViewportHeight();
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [bots, setBots] = useState<BotProfileInfo[]>([]);
  const [botStatuses, setBotStatuses] = useState<Record<string, BotStatus>>({});
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalInfo[]>([]);
  const [pendingSuggestions, setPendingSuggestions] = useState<BotSuggestion[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [activeBotId, setActiveBotId] = useState("ulaq");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [model, setModel] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [outputPanelOpen, setOutputPanelOpen] = useState(false);
  const [outputs, setOutputs] = useState<OutputRecord[]>([]);
  const [diff, setDiff] = useState("");
  const [outputFocus, setOutputFocus] = useState<{
    job?: JobSearchHit | null;
    output?: OutputSearchHit | null;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [composerDraft, setComposerDraft] = useState<{
    id: number;
    botId: string;
    text: string;
  } | null>(null);
  const draftSeqRef = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState("general");
  const [botWave, setBotWave] = useState(0);
  const [settingsWave, setSettingsWave] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  // Alt bardaki canlı durum: "Working · 149 tok/s · bağlam %14"
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [liveTick, setLiveTick] = useState(0);
  const streamCharsRef = useRef(0);
  const streamStartRef = useRef<number | null>(null);
  // Sohbet alanı sayfa geçişi: yeni sohbet/oturum/bot değişiminde artar.
  const [pageKey, setPageKey] = useState(0);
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

  // Ctrl+K (ve macOS'ta ⌘K) her yerden arama paletini açar/kapatır.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  const refreshLiveState = useCallback(async () => {
    try {
      const approvals = await api.listApprovals();
      setPendingApprovals(approvals);
    } catch {
      /* eski sunucu onay listesi sunmuyorsa sessizce geç */
    }
    try {
      const statuses = await api.listBotStatuses();
      setBotStatuses(statuses);
    } catch {
      /* eski sunucu durum ucu yoksa sessizce geç */
    }
    try {
      setPendingSuggestions(await api.listSuggestions());
    } catch {
      /* eski sunucu öneri ucu yoksa sessizce geç */
    }
    try {
      setInboxItems(await api.listInbox());
    } catch {
      /* eski sunucu inbox ucu yoksa sessizce geç */
    }
  }, []);

  // Sunucu olay akışı: bot durumları ve onay kuyruğu anlık güncellenir.
  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const handle = (ev: any) => {
      switch (ev.type) {
        case "snapshot":
          if (ev.bots && typeof ev.bots === "object") setBotStatuses(ev.bots);
          if (Array.isArray(ev.approvals)) setPendingApprovals(ev.approvals);
          if (Array.isArray(ev.suggestions)) setPendingSuggestions(ev.suggestions);
          if (Array.isArray(ev.inbox)) setInboxItems(ev.inbox);
          break;
        case "inbox_added":
          if (ev.item && typeof ev.item.id === "string") {
            setInboxItems((prev) =>
              prev.some((i) => i.id === ev.item.id) ? prev : [...prev, ev.item],
            );
          }
          break;
        case "inbox_removed":
          if (typeof ev.id === "string") {
            setInboxItems((prev) => prev.filter((i) => i.id !== ev.id));
          }
          break;
        case "suggestion_added":
          if (ev.suggestion && typeof ev.suggestion.id === "number") {
            setPendingSuggestions((prev) =>
              prev.some((s) => s.id === ev.suggestion.id)
                ? prev
                : [ev.suggestion, ...prev],
            );
          }
          break;
        case "suggestions_updated":
          void api
            .listSuggestions()
            .then(setPendingSuggestions)
            .catch(() => {
              /* sessizce geç */
            });
          break;
        case "bot_status":
          if (typeof ev.botId === "string" && typeof ev.status === "string") {
            setBotStatuses((prev) => ({ ...prev, [ev.botId]: ev.status as BotStatus }));
          }
          break;
        case "approval_added":
          if (ev.approval && typeof ev.approval.id === "string") {
            setPendingApprovals((prev) =>
              prev.some((p) => p.id === ev.approval.id) ? prev : [...prev, ev.approval],
            );
          }
          break;
        case "approval_removed":
          if (typeof ev.id === "string") {
            setPendingApprovals((prev) => prev.filter((p) => p.id !== ev.id));
          }
          break;
        case "heartbeat":
        case "job_update":
          break;
        default:
          break;
      }
    };
    const connect = async () => {
      while (!controller.signal.aborted) {
        let connected = false;
        try {
          connected = await streamEvents(handle, controller.signal);
        } catch {
          connected = false;
        }
        if (controller.signal.aborted || !connected) break;
        await new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, 1500);
          controller.signal.addEventListener(
            "abort",
            () => {
              if (retryTimer) clearTimeout(retryTimer);
              resolve();
            },
            { once: true },
          );
        });
      }
    };
    void connect();
    return () => {
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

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
                search: ev.search ?? t.search,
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
        await Promise.all([refreshSessions(), refreshBots(), refreshLiveState()]);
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
  }, [refreshSessions, refreshBots, refreshLiveState]);

  // Aktif botun profili model seçtiyse composer seçicisini de o modele getir.
  useEffect(() => {
    if (!config) return;
    const active = bots.find((b) => b.id === activeBotId);
    if (!active) return;
    setModel(active.model || config.defaultModel);
  }, [activeBotId, bots, config]);

  // Kullanıcı alttaysa (son ~80px) akış otomatik aşağı kayar; yukarı kaydırdıysa
  // kaydırma kilitlenmez, en alta dönünce yeniden devreye girer.
  usePinnedAutoScroll(scrollRef, items);

  // Canlı durum satırı: akış bitince temizlenir, akarken ~600ms'de bir tazelenir.
  useEffect(() => {
    if (!streaming) {
      setLiveStatus(null);
      streamCharsRef.current = 0;
      streamStartRef.current = null;
      return;
    }
    const timer = setInterval(() => setLiveTick((t) => t + 1), 600);
    return () => clearInterval(timer);
  }, [streaming]);

  useEffect(() => {
    if (!streaming) return;
    const chars = streamCharsRef.current;
    const startedAt = streamStartRef.current;
    const tokens = Math.floor(chars / 4);
    const elapsedSec = startedAt ? Math.max(0.5, (Date.now() - startedAt) / 1000) : 0;
    const tps = tokens > 0 ? Math.max(1, Math.round(tokens / elapsedSec)) : 0;
    // Kaba bağlam doluluk tahmini: mesaj içerikleri + tool çıktıları / 4
    let contextChars = 0;
    let messageCount = 0;
    for (const it of items) {
      messageCount += 1;
      if (it.kind === "user") {
        contextChars += it.text.length;
      } else {
        contextChars += it.text.length + it.reasoning.length;
        for (const t of it.tools) {
          contextChars += JSON.stringify(t.args ?? {}).length + (t.output?.length ?? 0);
        }
      }
    }
    contextChars += chars; // henüz items'a düşmemiş akış
    const contextLimit = config?.contextLimit ?? 8192;
    const contextPct = Math.min(99, Math.round(((contextChars / 4 + messageCount * 4) / contextLimit) * 100));
    setLiveStatus(`Working · ${tps} tok/s · bağlam %${contextPct}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, liveTick, streaming]);

  const handleNew = useCallback(() => {
    stopVoiceSession();
    abortAllStreams();
    setCurrentId(null);
    setItems([]);
    setArtifact(null);
    setError(null);
    setSidebarOpen(false);
    setPageKey((k) => k + 1);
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
      setPageKey((k) => k + 1);
      // Avatar merkezli dalga geçişi.
      setBotWave((n) => n + 1);
    },
    [abortAllStreams, stopVoiceSession],
  );

  const handleSendToBot = useCallback(
    (botId: string, draft: string) => {
      handleSelectBot(botId);
      setSearchOpen(false);
      setOutputPanelOpen(false);
      draftSeqRef.current += 1;
      setComposerDraft({ id: draftSeqRef.current, botId, text: draft });
      const name = bots.find((b) => b.id === botId)?.name ?? botId;
      setToast(`${name} sohbetine hazırlandı; mesajı gözden geçirip gönderin.`);
    },
    [bots, handleSelectBot],
  );

  const openSettings = useCallback(() => {
    setSettingsTab("general");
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
      setPageKey((k) => k + 1);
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
      let streamSessionId = currentId;
      let botStarts = 0;
      const toolCallMeta = new Map<string, { name: string; args: Record<string, unknown> }>();
      const localAssistantIds = new Set<string>([placeholderId]);
      // Ara cümle yakalama: tool_result'tan sonra gelen ve yeni tool çağrısıyla
      // kesilen metin, ana akıştan çekilip ilgili adımın notu olur.
      let curTextLen = 0;
      let noteBuffer: string | null = null;
      let noteStartLen = 0;
      let lastToolId: string | null = null;
      let afterTool = false;

      const flushNote = () => {
        const note = noteBuffer?.trim();
        // Notun hedefi ve kesim noktası updater çalışmadan sabitlenir;
        // state updater'ları render sırasında geç çağrılır.
        const targetId = lastToolId;
        const cut = Math.min(noteStartLen, curTextLen);
        if (note && targetId) {
          updateCurrent((it) => ({
            ...it,
            text: cut < it.text.length ? it.text.slice(0, cut) : it.text,
            tools: it.tools.map((t) =>
              t.id === targetId
                ? { ...t, note: t.note ? `${t.note} ${note}` : note }
                : t,
            ),
          }));
        }
        noteBuffer = null;
        afterTool = false;
        lastToolId = null;
      };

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
                streamSessionId = ev.sessionId;
                setCurrentId((prev) => prev ?? ev.sessionId);
                break;
              case "bot_start": {
                flushNote();
                const botId = typeof ev.botId === "string" ? ev.botId : activeBotId;
                currentBotId = botId;
                setBotStatuses((prev) => ({ ...prev, [botId]: "calisiyor" }));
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
                  curTextLen = 0;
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
                const doneBotId = typeof ev.botId === "string" ? ev.botId : currentBotId;
                setBotStatuses((prev) => ({
                  ...prev,
                  [doneBotId]: ev.stopReason === "aborted" ? "hata" : "bitti",
                }));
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
                  flushNote();
                  const continuationId = nextId("a");
                  localAssistantIds.add(continuationId);
                  currentAssistantId = continuationId;
                  curTextLen = 0;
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
                if (afterTool) {
                  if (noteBuffer === null) noteStartLen = curTextLen;
                  noteBuffer = (noteBuffer ?? "") + ev.text;
                }
                curTextLen += ev.text.length;
                if (streamStartRef.current === null) streamStartRef.current = Date.now();
                streamCharsRef.current += ev.text.length;
                updateCurrent((it) => ({ ...it, text: it.text + ev.text }));
                break;
              case "reasoning_delta":
                updateCurrent((it) => ({
                  ...it,
                  reasoning: it.reasoning + ev.text,
                }));
                break;
              case "tool_call_start":
                flushNote();
                if (typeof ev.id === "string") {
                  lastToolId = ev.id;
                  toolCallMeta.set(ev.id, {
                    name: typeof ev.name === "string" ? ev.name : "",
                    args:
                      ev.args && typeof ev.args === "object" && !Array.isArray(ev.args)
                        ? ev.args
                        : {},
                  });
                }
                updateCurrent((it) => ({
                  ...it,
                  tools: [
                    ...it.tools,
                    {
                      id: ev.id,
                      name: ev.name,
                      args: ev.args ?? {},
                      status: ev.requiresApproval ? "pending" : "running",
                      startedAt: Date.now(),
                    },
                  ],
                }));
                break;
              case "approval_request":
                setBotStatuses((prev) => ({ ...prev, [currentBotId]: "onay_bekliyor" }));
                setPendingApprovals((prev) =>
                  prev.some((p) => p.id === ev.id)
                    ? prev
                    : [
                        ...prev,
                        {
                          id: ev.id,
                          sessionId: streamSessionId ?? "",
                          botId: currentBotId,
                          botName:
                            bots.find((b) => b.id === currentBotId)?.name ?? currentBotId,
                          tool: ev.tool,
                          args: ev.args ?? {},
                          description: ev.description,
                          title: ev.description,
                          createdAt: Date.now(),
                        },
                      ],
                );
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
                setPendingApprovals((prev) => prev.filter((p) => p.id !== ev.id));
                setBotStatuses((prev) => ({ ...prev, [currentBotId]: "calisiyor" }));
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
                afterTool = true;
                if (typeof ev.id === "string") lastToolId = ev.id;
                if (ev.name === "terminal") {
                  const meta = typeof ev.id === "string" ? toolCallMeta.get(ev.id) : undefined;
                  const command =
                    typeof meta?.args?.command === "string" ? meta.args.command : null;
                  const now = Date.now();
                  setOutputs((prev) => [
                    ...prev,
                    {
                      id: `local-${now}-${prev.length}`,
                      jobId: "",
                      bot: currentBotId,
                      sessionId: streamSessionId ?? null,
                      tool: "terminal",
                      command,
                      output:
                        typeof ev.output === "string"
                          ? ev.output
                          : String(ev.output ?? ""),
                      isError: Boolean(ev.isError),
                      createdAt: now,
                    },
                  ]);
                }
                if (typeof ev.diff === "string" && ev.diff) setDiff(ev.diff);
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
                      search: ev.search ?? t.search,
                      endedAt: Date.now(),
                    };
                  }),
                }));
                if (ev.artifact) setArtifact(ev.artifact);
                break;
              case "model_fallback": {
                const from = typeof ev.from === "string" ? ev.from : "?";
                const to = typeof ev.to === "string" ? ev.to : "?";
                const reason =
                  typeof ev.reason === "string" && ev.reason.trim()
                    ? ev.reason.trim()
                    : "";
                const paid = /paid/i.test(to);
                const base = paid
                  ? `⚠ Ücretli modele geçildi: ${from} → ${to}`
                  : `Yedek modele geçildi: ${from} → ${to}`;
                updateCurrent((it) => ({
                  ...it,
                  fallbackNote: reason ? `${base}. Sebep: ${reason}` : base,
                  fallbackPaid: paid,
                }));
                break;
              }
              case "context_compacted":
                updateCurrent((it) => ({
                  ...it,
                  compactionNote: `— ${ev.removed} mesaj özetlendi —`,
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
              case "judge_result":
                setBotStatuses((prev) => ({
                  ...prev,
                  [currentBotId]:
                    ev.final && !ev.approved
                      ? "yarim_kaldi"
                      : ev.approved
                        ? "bitti"
                        : prev[currentBotId] ?? "calisiyor",
                }));
                updateCurrent((it) => ({
                  ...it,
                  judgeResults: [
                    ...(it.judgeResults ?? []),
                    {
                      approved: Boolean(ev.approved),
                      reason: typeof ev.reason === "string" ? ev.reason : "",
                      final: ev.final !== false,
                      attempt: typeof ev.attempt === "number" ? ev.attempt : undefined,
                    },
                  ],
                }));
                break;
              case "done":
                setBotStatuses((prev) => ({
                  ...prev,
                  [currentBotId]: ev.stopReason === "aborted" ? "hata" : "bitti",
                }));
                updateCurrent((it) => ({
                  ...it,
                  streaming: false,
                  usage: ev.usage ?? it.usage,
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
                setBotStatuses((prev) => ({ ...prev, [currentBotId]: "hata" }));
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
    [streaming, hasPendingApproval, currentId, model, activeBotId, bots, refreshSessions],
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

  const applyApprovalToState = useCallback(
    (approvalId: string, approved: boolean) => {
      setPendingApprovals((prev) => prev.filter((p) => p.id !== approvalId));
      setItems((prev) =>
        prev.map((it) =>
          it.kind === "assistant"
            ? {
                ...it,
                tools: it.tools.map((t) =>
                  t.approvalId === approvalId
                    ? { ...t, status: approved ? "running" : "denied" }
                    : t,
                ),
              }
            : it,
        ),
      );
    },
    [],
  );

  const handleApproval = useCallback(
    async (tool: UiToolCall, decision: ApprovalDecision) => {
      if (!tool.approvalId) return;
      const approvalId = tool.approvalId;
      applyApprovalToState(approvalId, decision.approved);
      // Sesli oturumdaysa onay yanıtı WebSocket üzerinden gider.
      if (voiceRef.current?.respondApproval(approvalId, decision)) return;
      try {
        await api.approve(approvalId, decision);
      } catch (err) {
        setError(`Onay gönderilemedi: ${(err as Error).message}`);
        void refreshLiveState();
      }
    },
    [applyApprovalToState, refreshLiveState],
  );

  const handleApprovalDecision = useCallback(
    async (approvalId: string, approved: boolean, remember?: boolean) => {
      const decision: ApprovalDecision = { approved, remember };
      const pending = pendingApprovals.find((p) => p.id === approvalId);
      applyApprovalToState(approvalId, approved);
      if (pending?.botId) {
        setBotStatuses((prev) => ({ ...prev, [pending.botId!]: "calisiyor" }));
      }
      if (voiceRef.current?.respondApproval(approvalId, decision)) return;
      try {
        await api.approve(approvalId, decision);
      } catch (err) {
        setError(`Onay gönderilemedi: ${(err as Error).message}`);
        void refreshLiveState();
      }
    },
    [pendingApprovals, applyApprovalToState, refreshLiveState],
  );

  const handleInboxAnswer = useCallback(
    async (id: string, answer: string) => {
      const item = inboxItems.find((i) => i.id === id);
      // Cevap verilince bot çalışmaya döner.
      if (item?.agent) {
        setBotStatuses((prev) => ({ ...prev, [item.agent]: "calisiyor" }));
      }
      try {
        await api.answerInbox(id, answer);
        setInboxItems((prev) => prev.filter((i) => i.id !== id));
      } catch (err) {
        setError(`Inbox cevabı gönderilemedi: ${(err as Error).message}`);
        void refreshLiveState();
      }
    },
    [inboxItems, refreshLiveState],
  );

  const handleInboxDismiss = useCallback(
    async (id: string) => {
      try {
        await api.dismissInbox(id);
        setInboxItems((prev) => prev.filter((i) => i.id !== id));
      } catch (err) {
        setError(`Inbox satırı kapatılamadı: ${(err as Error).message}`);
        void refreshLiveState();
      }
    },
    [refreshLiveState],
  );

  const handleSuggestionProbe = useCallback(async (id: number) => {
    setPendingSuggestions((prev) =>
      prev.map((s) =>
        s.id === id ? { ...s, probeStatus: "running", probeReason: null } : s,
      ),
    );
    try {
      const result = await api.probeSuggestion(id);
      setPendingSuggestions((prev) =>
        prev.map((s) =>
          s.id === id
            ? {
                ...s,
                ...result.suggestion,
                botName: s.botName ?? result.suggestion.botName,
              }
            : s,
        ),
      );
    } catch (err) {
      setError(`Deneme başlatılamadı: ${(err as Error).message}`);
    } finally {
      void api
        .listSuggestions()
        .then(setPendingSuggestions)
        .catch(() => {
          /* sessizce geç */
        });
    }
  }, []);

  const handleSuggestionDecision = useCallback(async (id: number, accept: boolean) => {
    setPendingSuggestions((prev) => prev.filter((s) => s.id !== id));
    try {
      if (accept) await api.acceptSuggestion(id);
      else await api.rejectSuggestion(id);
    } catch (err) {
      setError(`Öneri kararı uygulanamadı: ${(err as Error).message}`);
    } finally {
      void api
        .listSuggestions()
        .then(setPendingSuggestions)
        .catch(() => {
          /* sessizce geç */
        });
    }
  }, []);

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

  const refreshOutputs = useCallback(async (botId: string) => {
    try {
      setOutputs(await api.listOutputs(botId));
    } catch {
      /* eski sunucu çıktı ucu sunmuyorsa sessizce geç */
    }
    try {
      setDiff(await api.getDiff());
    } catch {
      /* eski sunucu diff ucu sunmuyorsa sessizce geç */
    }
  }, []);

  useEffect(() => {
    if (!outputPanelOpen) return;
    void refreshOutputs(activeBotId);
  }, [outputPanelOpen, activeBotId, refreshOutputs]);

  const handleSearchHit = useCallback(
    (hit: GroupedSearchHit) => {
      setSearchOpen(false);
      if (hit.type === "chat") {
        void handleSelect(hit.sessionId);
        return;
      }
      if (hit.type === "memory") {
        setSettingsTab("memory");
        setSettingsOpen(true);
        return;
      }
      stopVoiceSession();
      setActiveBotId(hit.botId);
      if (hit.type === "job") {
        setOutputFocus({ job: hit, output: null });
      } else {
        setOutputFocus({ job: null, output: hit });
      }
      setOutputPanelOpen(true);
      void refreshOutputs(hit.botId);
    },
    [handleSelect, refreshOutputs, stopVoiceSession],
  );

  const toggleOutputPanel = useCallback(() => {
    setOutputPanelOpen((prev) => {
      if (!prev) setOutputFocus({});
      return !prev;
    });
  }, []);

  const handleSearch = useCallback((q: string) => api.search(q), []);
  const loadActivity = useCallback(() => api.listActivity(), []);

  const connected = Boolean(config);

  return (
    <VoiceProvider value={voice}>
      <MotionConfig reducedMotion="user">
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
          botStatuses={botStatuses}
          pendingApprovals={pendingApprovals}
          onApprovalDecision={handleApprovalDecision}
          pendingSuggestions={pendingSuggestions}
          onSuggestionProbe={handleSuggestionProbe}
          onSuggestionDecision={handleSuggestionDecision}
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
            <InboxBadge
              items={inboxItems}
              bots={bots}
              onAnswer={handleInboxAnswer}
              onDismiss={handleInboxDismiss}
            />
            <button
              type="button"
              className="icon-btn search-open-btn"
              aria-label="Her yerde ara (Ctrl+K)"
              title="Ara (Ctrl+K)"
              onClick={() => setSearchOpen(true)}
            >
              ⌕
            </button>
            <button
              type="button"
              className="icon-btn output-toggle"
              aria-label={outputPanelOpen ? "Çıktı panelini kapat" : "Çıktı panelini aç"}
              aria-pressed={outputPanelOpen}
              title="Çıktı paneli"
              onClick={toggleOutputPanel}
            >
              ▤
            </button>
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
              <motion.div
                key={pageKey}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ type: "spring", stiffness: 320, damping: 30 }}
              >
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
                    onSendToBot={handleSendToBot}
                  />
                )}
              </motion.div>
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
            draft={composerDraft}
            live={streaming ? liveStatus : null}
          />
        </main>

        <OutputPanel
          open={outputPanelOpen}
          botId={activeBotId}
          botName={bots.find((b) => b.id === activeBotId)?.name ?? activeBotId}
          outputs={outputs.filter((o) => !o.bot || o.bot === activeBotId)}
          diff={diff}
          bots={bots}
          onSendToBot={handleSendToBot}
          focusedJob={outputFocus.job ?? null}
          focusedOutput={outputFocus.output ?? null}
          onRefresh={() => void refreshOutputs(activeBotId)}
          onClose={() => {
            setOutputPanelOpen(false);
            setOutputFocus({});
          }}
        />

        <ArtifactPanel
          artifact={artifact}
          bots={bots}
          onSendToBot={handleSendToBot}
          onClose={() => setArtifact(null)}
          loadFile={api.getFile}
          saveFile={api.saveFile}
        />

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
              initialTab={settingsTab}
            />
          </WaveTransition>
        )}

        <SearchPalette
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          onSelect={handleSearchHit}
        />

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
      </MotionConfig>
    </VoiceProvider>
  );
}
