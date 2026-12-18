import { useEffect, useState } from "react";
import type { SearchResult, SessionSummary } from "../types";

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
  /** Mobil çekmecede paneli kapatmak için (masaüstünde gizli buton). */
  onClose?: () => void;
}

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
  onClose,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");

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

  const searchActive = query.trim().length > 0;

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

      <div className="sidebar-search" role="search">
        <input
          type="search"
          aria-label="Sohbetlerde ara"
          placeholder="Sohbetlerde ara…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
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

      <div className="session-list">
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
        ) : sessions.length === 0 ? (
          <div className="session-empty">Henüz sohbet yok. Yeni bir sohbet başlatın.</div>
        ) : (
          sessions.map((s) => (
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

      <div className="sidebar-footer">
        <span className={`status-dot ${connected ? "ok" : "err"}`} aria-hidden="true" />
        <span>{connected ? "Core bağlı" : "Core bağlantısı yok"}</span>
      </div>
    </aside>
  );
}
