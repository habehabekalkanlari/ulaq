import { Component, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { SkillListItem, SkillsListResponse } from "../types";

export interface SkillsPanelProps {
  getSkills?: () => Promise<SkillsListResponse>;
  setSkillEnabled?: (id: string, enabled: boolean) => Promise<SkillListItem>;
}

type RowStatus = "loaded" | "pending" | "error";

const STATUS_LABEL: Record<RowStatus, string> = {
  loaded: "Yüklü",
  pending: "Bekliyor",
  error: "Hata",
};

const SOURCE_LABEL: Record<SkillListItem["source"], string> = {
  index: "index",
  home: "~/.ulaq",
  project: "proje",
};

const text = (value: unknown): string => (value == null ? "" : String(value));

/**
 * Tek satırın render hatası paneli devirmesin: hatalı satır yerinde mesaj gösterir,
 * diğer skill'ler listelenmeye devam eder. Hata konsola yazılır (sessizce yutulmaz).
 */
class SkillRowBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error("Skill satırı gösterilemedi", error);
  }

  render() {
    if (this.state.failed) {
      return (
        <li className="skill-row skill-row-broken" role="alert">
          Skill satırı gösterilemedi; diğer skill'ler etkilenmez.
        </li>
      );
    }
    return this.props.children;
  }
}

function formatTime(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function matchesQuery(skill: SkillListItem, q: string): boolean {
  if (!q) return true;
  const haystack = [
    skill.name,
    skill.id,
    skill.description,
    skill.path,
    ...(Array.isArray(skill.triggers) ? skill.triggers : []),
  ]
    .map(text)
    .join("\n")
    .toLocaleLowerCase("tr-TR");
  return q
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

interface SkillRowProps {
  skill: SkillListItem;
  /** Toggle başarısız olursa satırda gösterilecek hata. */
  toggleError?: string;
  toggling: boolean;
  onToggle: (skill: SkillListItem) => void;
}

function SkillRow({ skill, toggleError, toggling, onToggle }: SkillRowProps) {
  const id = text(skill.id) || text(skill.name);
  const name = text(skill.name) || id;
  const description = text(skill.description) || "Açıklama yok";
  const path = text(skill.path);
  const error = toggleError || text(skill.error) || null;
  const status: RowStatus = error ? "error" : skill.loaded ? "loaded" : "pending";
  const loadedAt = skill.loaded ? formatTime(skill.loadedAt) : null;
  const triggers = Array.isArray(skill.triggers) ? skill.triggers.map(text).filter(Boolean) : [];
  const source = SOURCE_LABEL[skill.source] ?? text(skill.source);

  return (
    <li
      className={`skill-row${skill.enabled ? "" : " off"}`}
      data-skill-id={id}
      data-status={status}
    >
      <div className="skill-row-main">
        <div className="skill-row-head">
          <span className={`skill-dot ${status}`} aria-hidden="true" />
          <span className={`skill-status ${status}`}>{STATUS_LABEL[status]}</span>
          <span className="skill-name" title={name !== id ? `${name} (${id})` : id}>
            {name}
          </span>
          {name !== id && <span className="skill-chip">{id}</span>}
          <span className="skill-chip">{source}</span>
          {!skill.enabled && <span className="skill-chip off">kapalı</span>}
        </div>
        <p className="skill-desc">{description}</p>
        {(path || triggers.length > 0 || loadedAt) && (
          <div className="skill-meta">
            {path && (
              <span className="skill-path" title={path}>
                {path}
              </span>
            )}
            {triggers.length > 0 && <span className="skill-triggers">{triggers.join(", ")}</span>}
            {loadedAt && <span className="skill-time">{loadedAt}</span>}
          </div>
        )}
        {error && (
          <div className="skill-row-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <input
        type="checkbox"
        role="switch"
        className="settings-switch"
        aria-label={`${name} skill'ini aç/kapat`}
        aria-checked={skill.enabled === true}
        checked={skill.enabled === true}
        disabled={toggling}
        onChange={() => onToggle(skill)}
      />
    </li>
  );
}

/**
 * Skill listesi paneli (Ayarlar > Skill'ler): arama, yenile, her satırda
 * ad/açıklama/yüklü-bekliyor durumu ve aç/kapat anahtarı.
 * Liste gelmezse ya da tek satır bozuksa panel ayakta kalır, hata yerinde görünür.
 */
export default function SkillsPanel({
  getSkills = api.getSkills,
  setSkillEnabled = api.setSkillEnabled,
}: SkillsPanelProps) {
  const [items, setItems] = useState<SkillListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [toggleErrors, setToggleErrors] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getSkills();
      setItems(Array.isArray(res?.skills) ? res.skills.filter(Boolean) : []);
      setIndexError(text(res?.indexError) || null);
    } catch (err) {
      // Liste alınamadı: panel ayakta kalır, son başarılı liste ve yenile butonu korunur.
      setError((err as Error)?.message || "Skill listesi alınamadı");
    } finally {
      setLoading(false);
    }
  }, [getSkills]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (skill: SkillListItem) => {
    const id = text(skill.id) || text(skill.name);
    const next = skill.enabled !== true;
    setTogglingId(id);
    setToggleErrors((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    try {
      const updated = await setSkillEnabled(id, next);
      setItems((prev) => prev.map((s) => ((text(s.id) || text(s.name)) === id ? { ...s, ...updated } : s)));
    } catch (err) {
      setToggleErrors((prev) => ({
        ...prev,
        [id]: (err as Error)?.message || "Skill durumu kaydedilemedi",
      }));
    } finally {
      setTogglingId(null);
    }
  };

  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("tr-TR");
    if (!q) return items;
    // Eşleştirme sırasında patlayan kayıt satır olarak kalsın; hatasını satır sınırı (boundary) gösterir.
    return items.filter((skill) => {
      try {
        return matchesQuery(skill, q);
      } catch {
        return true;
      }
    });
  }, [items, query]);

  const loadedCount = items.filter((s) => s?.enabled !== false && s?.loaded === true).length;

  return (
    <div className="skills-panel">
      <div className="skills-toolbar">
        <input
          type="search"
          className="settings-input skills-search"
          aria-label="Skill ara"
          placeholder="Skill ara…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          // Formda tek metin alanı: Enter örtük submit tetiklemesin (config kaydı yapılır).
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
        />
        <span className="skills-count">
          {query ? `${visible.length}/${items.length}` : `${items.length} skill · ${loadedCount} yüklü`}
        </span>
        <button
          type="button"
          className="btn-secondary"
          aria-label="Skill listesini yenile"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? "Yükleniyor…" : "Yenile"}
        </button>
      </div>
      <p className="settings-hint">
        Skill'ler lazy yüklenir: ajan kullanana kadar bekliyor durumunda kalır. Kapatılan skill
        index'e girmez ve yüklenmez; ayar ~/.ulaq/config.yaml dosyasına yazılır.
      </p>

      {error && (
        <div className="settings-error" role="alert">
          Skill listesi alınamadı: {error}
        </div>
      )}
      {indexError && (
        <div className="settings-error" role="alert">
          skills/index.json okunamadı: {indexError}
        </div>
      )}

      {loading && items.length === 0 && <div className="settings-hint">Skill'ler yükleniyor…</div>}
      {!loading && !error && items.length === 0 && (
        <div className="fallback-empty">Tanımlı skill yok.</div>
      )}
      {items.length > 0 && visible.length === 0 && (
        <div className="fallback-empty">"{query}" ile eşleşen skill yok.</div>
      )}

      {visible.length > 0 && (
        <ul className="skills-list" aria-label="Skill listesi">
          {visible.map((skill, idx) => {
            const id = text(skill?.id) || text(skill?.name) || `satir-${idx}`;
            return (
              <SkillRowBoundary key={id}>
                <SkillRow
                  skill={skill}
                  toggling={togglingId === id}
                  toggleError={toggleErrors[id]}
                  onToggle={(s) => void handleToggle(s)}
                />
              </SkillRowBoundary>
            );
          })}
        </ul>
      )}
    </div>
  );
}
