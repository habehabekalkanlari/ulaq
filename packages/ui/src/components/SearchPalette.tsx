import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "motion/react";
import { api } from "../api";
import type {
  GroupedSearchHit,
  GroupedSearchResponse,
  SearchGroups,
} from "../types";

export interface SearchPaletteProps {
  open: boolean;
  onClose(): void;
  onSelect(hit: GroupedSearchHit): void;
  /** Testlerde sahte arama sağlamak için; yoksa API kullanılır. */
  onSearch?: (query: string) => Promise<GroupedSearchResponse>;
  debounceMs?: number;
}

const EMPTY_GROUPS: SearchGroups = { chats: [], jobs: [], outputs: [], memory: [] };

function formatSearchDate(ms: number): string {
  try {
    return new Date(ms).toLocaleString("tr-TR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

function Snippet({ text }: { text: string }) {
  const clean = text.replace(/<\/?mark>/g, "");
  return <span className="search-palette-snippet">{clean}</span>;
}

const GROUP_META: Array<{ key: keyof SearchGroups; label: string }> = [
  { key: "chats", label: "Sohbet" },
  { key: "jobs", label: "İşler" },
  { key: "outputs", label: "Çıktılar" },
  { key: "memory", label: "Hafıza" },
];

export default function SearchPalette({
  open,
  onClose,
  onSelect,
  onSearch,
  debounceMs = 220,
}: SearchPaletteProps) {
  const [query, setQuery] = useState("");
  const [data, setData] = useState<GroupedSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setData(null);
    setError(null);
    setLoading(false);
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    const timer = setTimeout(async () => {
      try {
        const res = onSearch ? await onSearch(trimmed) : await api.searchAll(trimmed);
        if (cancelled) return;
        const groups = res.groups ?? EMPTY_GROUPS;
        setData({
          query: res.query ?? trimmed,
          engine: res.engine ?? "fts5",
          results: res.results ?? [],
          groups: {
            chats: groups.chats ?? [],
            jobs: groups.jobs ?? [],
            outputs: groups.outputs ?? [],
            memory: groups.memory ?? [],
          },
        });
      } catch (err) {
        if (cancelled) return;
        setData(null);
        setError((err as Error).message || String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, debounceMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, onSearch, debounceMs]);

  const flat = useMemo<Array<{ hit: GroupedSearchHit; group: string }>>(() => {
    if (!data) return [];
    const out: Array<{ hit: GroupedSearchHit; group: string }> = [];
    for (const meta of GROUP_META) {
      for (const hit of data.groups[meta.key] as GroupedSearchHit[]) {
        out.push({ hit, group: meta.label });
      }
    }
    return out;
  }, [data]);

  useEffect(() => {
    setActiveIndex(0);
  }, [data]);

  if (!open) return null;

  const total = flat.length;
  const hasQuery = query.trim().length > 0;
  const noResults = hasQuery && !loading && !error && data !== null && total === 0;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (total > 0) setActiveIndex((i) => (i + 1) % total);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (total > 0) setActiveIndex((i) => (i - 1 + total) % total);
      return;
    }
    if (e.key === "Enter") {
      const chosen = flat[activeIndex];
      if (chosen) {
        e.preventDefault();
        onSelect(chosen.hit);
      }
    }
  };

  let itemCounter = -1;
  return (
    <motion.div
      className="search-palette-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
    >
      <motion.div
        className="search-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Arama paleti"
        initial={{ opacity: 0, scale: 0.96, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 360, damping: 28 }}
      >
        <div className="search-palette-head">
          <span className="search-palette-icon" aria-hidden="true">
            ⌕
          </span>
          <input
            ref={inputRef}
            type="search"
            className="search-palette-input"
            aria-label="Her yerde ara"
            placeholder="Sohbet, iş, çıktı ve hafızada ara… (Ctrl+K)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className="icon-btn search-palette-close"
            aria-label="Aramayı kapat"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="search-palette-body">
          {!hasQuery && (
            <p className="search-palette-empty" role="status">
              Aramak için yazmaya başlayın.
            </p>
          )}
          {hasQuery && loading && (
            <p className="search-palette-empty" role="status">
              Aranıyor…
            </p>
          )}
          {hasQuery && error && (
            <p className="search-palette-error" role="alert">
              Arama yapılamadı: {error}
            </p>
          )}
          {noResults && (
            <p className="search-palette-empty" role="status">
              &quot;{query.trim()}&quot; için sonuç bulunamadı.
            </p>
          )}
          {hasQuery && !loading && !error && data && total > 0 && (
            <div className="search-palette-groups">
              {GROUP_META.map((meta) => {
                const hits = data.groups[meta.key] as GroupedSearchHit[];
                if (hits.length === 0) return null;
                return (
                  <section
                    key={meta.key}
                    className="search-palette-group"
                    aria-label={`${meta.label} sonuçları`}
                  >
                    <div className="search-palette-group-head">
                      <span>{meta.label}</span>
                      <span className="search-palette-count">{hits.length}</span>
                    </div>
                    {hits.map((hit) => {
                      itemCounter += 1;
                      const idx = itemCounter;
                      return (
                        <button
                          key={hit.id}
                          type="button"
                          className={`search-palette-item${idx === activeIndex ? " active" : ""}`}
                          data-kind={hit.type}
                          aria-current={idx === activeIndex ? "true" : undefined}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => onSelect(hit)}
                        >
                          <span className="search-palette-item-top">
                            <span className="search-palette-title">{hit.title}</span>
                            <span className="search-palette-meta">
                              {hit.botName} · {formatSearchDate(hit.date)}
                            </span>
                          </span>
                          <Snippet text={hit.snippet} />
                        </button>
                      );
                    })}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}
