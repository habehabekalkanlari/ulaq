import { useCallback, useEffect, useRef, useState } from "react";
import { api, streamChat } from "./api";
import { historyToItems } from "./history";
import ArtifactPanel from "./components/ArtifactPanel";
import Composer from "./components/Composer";
import MessageList from "./components/Message";
import SettingsPanel from "./components/SettingsPanel";
import Sidebar from "./components/Sidebar";
import Suggestions from "./components/Suggestions";
import type {
  ApprovalDecision,
  Artifact,
  AssistantItem,
  ChatItem,
  ConfigUpdate,
  ServerConfig,
  SessionSummary,
  UiToolCall,
} from "./types";

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${++seq}`;

function updateLastAssistant(
  items: ChatItem[],
  fn: (item: AssistantItem) => AssistantItem,
): ChatItem[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "assistant") {
      const next = [...items];
      next[i] = fn(it);
      return next;
    }
  }
  return items;
}

export default function App() {
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [model, setModel] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await api.listSessions());
    } catch {
      /* oturum listesi sonradan yenilenir */
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await api.getConfig();
        if (cancelled) return;
        setConfig(cfg);
        setModel(cfg.defaultModel);
        await refreshSessions();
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
  }, [refreshSessions]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items]);

  const handleNew = useCallback(() => {
    if (abortRef.current) abortRef.current.abort();
    setCurrentId(null);
    setItems([]);
    setArtifact(null);
    setError(null);
    setStreaming(false);
    setSidebarOpen(false);
  }, []);

  const handleSelect = useCallback(async (id: string) => {
    if (abortRef.current) abortRef.current.abort();
    try {
      const detail = await api.getSession(id);
      setCurrentId(id);
      setItems(historyToItems(detail.messages));
      setArtifact(null);
      setError(null);
      setStreaming(false);
      setSidebarOpen(false);
    } catch (err) {
      setError(`Oturum yüklenemedi: ${(err as Error).message}`);
    }
  }, []);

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

  const handleSend = useCallback(
    async (text: string, images: string[]) => {
      if (streaming) return;
      const parts: Array<
        { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
      > = [];
      if (text) parts.push({ type: "text", text });
      for (const url of images) parts.push({ type: "image_url", image_url: { url } });
      const message = images.length > 0 ? parts : text;

      const userItem: ChatItem = { id: nextId("u"), kind: "user", text, images };
      const placeholder: AssistantItem = {
        id: nextId("a"),
        kind: "assistant",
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
      abortRef.current = controller;

      try {
        await streamChat(
          { sessionId: currentId, message, model: model || undefined },
          async (ev) => {
            switch (ev.type) {
              case "session":
                setCurrentId((prev) => prev ?? ev.sessionId);
                break;
              case "turn_start":
                if (ev.turn > 1) {
                  setItems((prev) => [
                    ...prev,
                    {
                      id: nextId("a"),
                      kind: "assistant",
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
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({ ...it, text: it.text + ev.text })),
                );
                break;
              case "reasoning_delta":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    reasoning: it.reasoning + ev.text,
                  })),
                );
                break;
              case "tool_call_start":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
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
                  })),
                );
                break;
              case "approval_request":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => {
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
                  }),
                );
                break;
              case "approval_resolved":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    tools: it.tools.map((t) =>
                      t.id === ev.callId || (t.approvalId && t.approvalId === ev.id)
                        ? { ...t, status: ev.approved ? "running" : "denied" }
                        : t,
                    ),
                  })),
                );
                break;
              case "tool_result":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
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
                  })),
                );
                if (ev.artifact) setArtifact(ev.artifact);
                break;
              case "model_fallback":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    fallbackNote: `Yedek modele geçildi: ${ev.from} → ${ev.to}`,
                  })),
                );
                break;
              case "context_compacted":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    compactionNote: ev.summarized
                      ? `Bağlam sıkıştırıldı: ${ev.removed} eski mesaj özetlendi.`
                      : `Bağlam sıkıştırıldı: ${ev.removed} eski mesaj çıkarıldı.`,
                  })),
                );
                break;
              case "subagent_start":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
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
                  })),
                );
                break;
              case "subagent_progress":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    subagents: (it.subagents ?? []).map((s) =>
                      s.id === ev.id ? { ...s, note: ev.note } : s,
                    ),
                  })),
                );
                break;
              case "subagent_done":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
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
                  })),
                );
                break;
              case "done":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    streaming: false,
                    note:
                      ev.stopReason === "max_turns"
                        ? `Tur bütçesi doldu (${ev.turns} tur).`
                        : ev.stopReason === "aborted"
                          ? "Durduruldu."
                          : undefined,
                  })),
                );
                setStreaming(false);
                void refreshSessions();
                break;
              case "error":
                setItems((prev) =>
                  updateLastAssistant(prev, (it) => ({
                    ...it,
                    streaming: false,
                    note: `Hata: ${ev.message}`,
                  })),
                );
                setError(ev.message);
                setStreaming(false);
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
          setItems((prev) =>
            updateLastAssistant(prev, (it) => ({
              ...it,
              streaming: false,
              note: `Hata: ${message}`,
            })),
          );
        }
      } finally {
        abortRef.current = null;
        setStreaming(false);
        setItems((prev) =>
          prev.map((it) =>
            it.kind === "assistant" && it.streaming ? { ...it, streaming: false } : it,
          ),
        );
      }
    },
    [streaming, currentId, model, refreshSessions],
  );

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setItems((prev) =>
      prev.map((it) =>
        it.kind === "assistant" && it.streaming
          ? { ...it, streaming: false, note: "Durduruldu." }
          : it,
      ),
    );
  }, []);

  const handleApproval = useCallback(
    async (tool: UiToolCall, decision: ApprovalDecision) => {
      if (!tool.approvalId) return;
      setItems((prev) =>
        updateLastAssistant(prev, (it) => ({
          ...it,
          tools: it.tools.map((t) =>
            t.id === tool.id
              ? { ...t, status: decision.approved ? "running" : "denied" }
              : t,
          ),
        })),
      );
      try {
        await api.approve(tool.approvalId, decision);
      } catch (err) {
        setError(`Onay gönderilemedi: ${(err as Error).message}`);
      }
    },
    [],
  );

  const handleOpenArtifact = useCallback((artifact: Artifact) => {
    setArtifact(artifact);
  }, []);

  const handleSearch = useCallback((q: string) => api.search(q), []);

  const connected = Boolean(config);

  return (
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
            <span>Ulaq</span>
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
            onClick={() => setSettingsOpen(true)}
          >
            ⚙
          </button>
        </header>

        <div className="chat-scroll" ref={scrollRef}>
          {items.length === 0 ? (
            <Suggestions
              cwd={config?.cwd}
              onPick={(prompt) => void handleSend(prompt, [])}
            />
          ) : (
            <MessageList
              items={items}
              onApproval={handleApproval}
              onOpenArtifact={handleOpenArtifact}
            />
          )}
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
          onModelChange={setModel}
          onSend={(text, images) => void handleSend(text, images)}
          onStop={handleStop}
          streaming={streaming}
          disabled={!config}
        />
      </main>

      <ArtifactPanel artifact={artifact} onClose={() => setArtifact(null)} />

      {config && (
        <SettingsPanel
          config={config}
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onSave={handleSaveSettings}
        />
      )}
    </div>
  );
}
