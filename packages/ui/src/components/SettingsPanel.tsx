import { useEffect, useState, type FormEvent } from "react";
import type { ConfigUpdate, ServerConfig } from "../types";

export interface SettingsPanelProps {
  config: ServerConfig;
  open: boolean;
  onClose(): void;
  onSave(patch: ConfigUpdate): Promise<ServerConfig | void>;
}

export default function SettingsPanel({
  config,
  open,
  onClose,
  onSave,
}: SettingsPanelProps) {
  const [model, setModel] = useState(config.defaultModel);
  const [fallback, setFallback] = useState<string[]>([]);
  const [contextLimit, setContextLimit] = useState("8192");
  const [learning, setLearning] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Panel her açıldığında formu sunucudaki güncel yapılandırmadan doldur.
  useEffect(() => {
    if (!open) return;
    const primary = config.defaultModel;
    setModel(primary);
    setFallback(
      (config.fallback ?? []).filter(
        (id) => id !== primary && config.models.some((m) => m.id === id),
      ),
    );
    setContextLimit(String(config.contextLimit ?? 8192));
    setLearning(config.learning !== false);
    setSaving(false);
    setSaved(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const changeModel = (id: string) => {
    setModel(id);
    setFallback((prev) => prev.filter((x) => x !== id));
    setSaved(false);
  };

  const availableFallback = config.models.filter(
    (m) => m.id !== model && !fallback.includes(m.id),
  );

  const addFallback = (id: string) => {
    if (!id || id === model || fallback.includes(id)) return;
    setFallback((prev) => [...prev, id]);
    setSaved(false);
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= fallback.length) return;
    setFallback((prev) => {
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setSaved(false);
  };

  const removeFallback = (id: string) => {
    setFallback((prev) => prev.filter((x) => x !== id));
    setSaved(false);
  };

  const selectedModel = config.models.find((m) => m.id === model);
  const apiKeyConfigured = Boolean(
    selectedModel?.apiKeyConfigured ?? config.apiKeyConfigured,
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const n = Number(contextLimit);
    if (!Number.isInteger(n) || n < 1) {
      setError("Bağlam sınırı pozitif bir tam sayı olmalı.");
      setSaved(false);
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await onSave({ model, fallback, contextLimit: n, learning });
      setSaved(true);
    } catch (err) {
      setError((err as Error).message || "Ayarlar kaydedilemedi.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="settings-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Ayarlar"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="settings-header">
          <div>
            <h2>Ayarlar</h2>
            <p>Değişiklikler ~/.ulaq/config.yaml dosyasına yazılır.</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Ayarları kapat"
            title="Kapat"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <form className="settings-form" onSubmit={handleSubmit} noValidate>
          <div className="settings-body">
            <div className="settings-field">
              <label htmlFor="settings-model" className="settings-label">
                Varsayılan model
              </label>
              <select
                id="settings-model"
                className="settings-select"
                value={model}
                onChange={(e) => changeModel(e.target.value)}
              >
                {config.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label ?? m.id}
                  </option>
                ))}
              </select>
              <p className="settings-hint">
                Yeni sohbetlerde ve varsayılan isteklerde kullanılır.
              </p>
            </div>

            <div className="settings-field">
              <span id="settings-fallback-label" className="settings-label">
                Fallback zinciri
              </span>
              <p className="settings-hint">
                Ana model hata verirse sırayla denenecek modeller.
              </p>
              {fallback.length === 0 ? (
                <div className="fallback-empty">Yedek model yok.</div>
              ) : (
                <ol
                  className="fallback-list"
                  aria-labelledby="settings-fallback-label"
                >
                  {fallback.map((id, index) => {
                    const info = config.models.find((m) => m.id === id);
                    const label = info?.label ?? id;
                    return (
                      <li key={id} className="fallback-item">
                        <span className="fallback-order">{index + 1}</span>
                        <span className="fallback-name">
                          {label}
                          {label !== id && (
                            <span className="fallback-id"> ({id})</span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Yukarı taşı: ${id}`}
                          title="Yukarı taşı"
                          disabled={index === 0}
                          onClick={() => moveFallback(index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Aşağı taşı: ${id}`}
                          title="Aşağı taşı"
                          disabled={index === fallback.length - 1}
                          onClick={() => moveFallback(index, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Kaldır: ${id}`}
                          title="Kaldır"
                          onClick={() => removeFallback(id)}
                        >
                          ×
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
              {availableFallback.length > 0 && (
                <select
                  className="settings-select"
                  aria-label="Yedek modele ekle"
                  value=""
                  onChange={(e) => addFallback(e.target.value)}
                >
                  <option value="">Model ekle…</option>
                  {availableFallback.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label ?? m.id}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="settings-field">
              <label htmlFor="settings-context-limit" className="settings-label">
                Bağlam sınırı (context_limit)
              </label>
              <input
                id="settings-context-limit"
                className="settings-input"
                type="number"
                min={1}
                step={1}
                value={contextLimit}
                onChange={(e) => {
                  setContextLimit(e.target.value);
                  setSaved(false);
                }}
              />
              <p className="settings-hint">
                Yaklaşık token sınırı; aşılmaya yaklaşınca eski turlar özetlenir.
              </p>
            </div>

            <div className="settings-field settings-toggle-row">
              <div className="settings-toggle-copy">
                <label htmlFor="settings-learning" className="settings-label">
                  Öğrenme döngüsü
                </label>
                <p className="settings-hint">
                  Tur sonrası arka planda hafıza ve skill incelemesi yapılır.
                </p>
              </div>
              <input
                id="settings-learning"
                className="settings-switch"
                type="checkbox"
                role="switch"
                aria-checked={learning}
                checked={learning}
                onChange={(e) => {
                  setLearning(e.target.checked);
                  setSaved(false);
                }}
              />
            </div>

            <div className="settings-field settings-readonly">
              <div className="settings-readonly-head">
                <span className="settings-label">API anahtarı</span>
                <span
                  className={`settings-pill${apiKeyConfigured ? " ok" : ""}`}
                  aria-label={`API anahtarı: ${apiKeyConfigured ? "tanımlı" : "tanımlı değil"}`}
                >
                  {apiKeyConfigured ? "tanımlı" : "tanımlı değil"}
                </span>
              </div>
              <p className="settings-hint">
                Anahtar değeri güvenlik için arayüzde gösterilmez.
              </p>
            </div>
          </div>

          <footer className="settings-footer">
            {error && (
              <div className="settings-error" role="alert">
                {error}
              </div>
            )}
            {saved && (
              <div className="settings-saved" role="status">
                Ayarlar kaydedildi.
              </div>
            )}
            <div className="settings-actions">
              <button type="button" className="btn-secondary" onClick={onClose}>
                Vazgeç
              </button>
              <button type="submit" className="btn-primary" disabled={saving}>
                {saving ? "Kaydediliyor…" : "Kaydet"}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}
