/*
 * Kaynak notu: genişleyen giriş kutusu deepseek-harness'in composer'ından uyarlandı
 * (packages/client/ui-conversation/src/client/skeleton/InputBar.module.css → .scroll:
 * üst sınır, içi kaydırma ve height geçişi; packages/client/ui-primitives/src/client/
 * InlineEditor.tsx → fit: textarea'yı scrollHeight'a göre sığdır).
 * Uyarlama: Lexical yerine mevcut textarea; ölçüm scrollHeight ile, sınır ve at-max
 * sınıfı JS'de. Enter/Shift+Enter gönderim davranışı bilinçli olarak değiştirilmedi.
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { BorderBeam } from "border-beam";
import { Liquid } from "liquid-gooey";
import {
  AgentAvatar,
  avatarShadingFor,
  avatarTypeForProfile,
  ComposerVoiceBeam,
  MetalRing,
  useTabHidden,
} from "./effects";
import type { BotProfileInfo } from "../types";

export interface ComposerModel {
  id: string;
  label: string;
}

export interface ComposerProps {
  models: ComposerModel[];
  model: string;
  onModelChange(id: string): void;
  onSend(text: string, images: string[]): void;
  onStop(): void;
  streaming: boolean;
  /** Onay bekleyen iş varken yeni mesaj gönderilebilir (akış bloklamaz). */
  approvalPending?: boolean;
  /** Ayarlar paneli açıkken composer çevresindeki beam kapalıdır. */
  settingsOpen?: boolean;
  disabled?: boolean;
  /** @ mention otomatik tamamlama listesi; pasif botlar gösterilmez. */
  bots?: BotProfileInfo[];
  /** Mikrofon açık mı; VoiceBeam ve VoiceRing buna bağlı. */
  listening?: boolean;
  /** Mikrofon butonu; izin reddedilirse üst katman toast gösterir. */
  onToggleMic?: () => void;
  /** useVoiceSession akışı; VoiceBeam sesle yükselir. */
  voiceStream?: MediaStream | null;
  /** Mikrofon hatası; composer içinde uyarı olarak gösterilir. */
  micError?: string | null;
  /** "Bota gönder" ile hazırlanan taslak; otomatik gönderilmez. */
  draft?: { id: number; botId?: string; text: string } | null;
  /** Akış sırasında sağ altta gösterilen canlı durum satırı ("Working · 149 tok/s · bağlam %14"). */
  live?: string | null;
}

/** Giriş kutusunun en küçük / en büyük yüksekliği (px); sınırın üstünde içi kaydırılır. */
export const COMPOSER_MIN_HEIGHT = 24;
export const COMPOSER_MAX_HEIGHT = 200;

interface MentionToken {
  start: number;
  end: number;
  query: string;
}

function mentionTokenAt(text: string, caret: number): MentionToken | null {
  const end = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, end);
  const match = /(^|[^\p{L}\p{N}_@])@([a-zA-Z0-9_-]*)$/u.exec(before);
  if (!match) return null;
  const query = match[2].toLowerCase();
  return { start: end - query.length - 1, end, query };
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Dosya okunamadı"));
    reader.readAsDataURL(file);
  });
}

export default function Composer({
  models,
  model,
  onModelChange,
  onSend,
  onStop,
  streaming,
  approvalPending = false,
  settingsOpen = false,
  disabled,
  bots = [],
  listening = false,
  onToggleMic,
  voiceStream = null,
  micError = null,
  draft = null,
  live = null,
}: ComposerProps) {
  const hidden = useTabHidden();
  const [text, setText] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [atMax, setAtMax] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const token = mentionTokenAt(text, caret);
  const mentionQuery = token?.query ?? null;
  const mentionSuggestions =
    token && !mentionDismissed
      ? bots
          .filter((bot) => bot.enabled)
          .filter(
            (bot) =>
              !token.query ||
              bot.id.toLowerCase().startsWith(token.query) ||
              bot.name.toLocaleLowerCase("tr").includes(token.query),
          )
          .slice(0, 8)
      : [];
  const mentionOpen = mentionSuggestions.length > 0;
  const activeMention = mentionOpen
    ? Math.min(mentionIndex, mentionSuggestions.length - 1)
    : 0;

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery, token?.start]);

  // Dışarıdan hazırlanan taslak mesaj kutusuna yazılır; gönderim kullanıcıya kalır.
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    setCaret(draft.text.length);
    setAttachError(null);
    setMentionDismissed(false);
    setPlusOpen(false);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(draft.text.length, draft.text.length);
    });
  }, [draft]);

  const selectMention = (bot: BotProfileInfo) => {
    if (!token) return;
    const before = text.slice(0, token.start);
    const afterRaw = text.slice(token.end);
    const after = afterRaw.startsWith(" ") ? afterRaw.slice(1) : afterRaw;
    const insertion = `@${bot.id} `;
    const next = before + insertion + after;
    const nextCaret = before.length + insertion.length;
    setText(next);
    setCaret(nextCaret);
    setMentionDismissed(false);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  // Kutu taslakla birlikte yükseklik geçişiyle genişler/daralır; sınırda içi kaydırılır.
  // Aynı eleman yerinde kalır: taslak ve imleç korunur, yeniden ölçüm yalnız yüksekliğe dokunur.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const scrollTop = el.scrollTop;
    el.style.height = "auto";
    const next = Math.min(COMPOSER_MAX_HEIGHT, el.scrollHeight || COMPOSER_MIN_HEIGHT);
    el.style.height = `${next}px`;
    el.scrollTop = scrollTop;
    setAtMax(next >= COMPOSER_MAX_HEIGHT);
  }, [text]);

  const canSend = !disabled && (!streaming || approvalPending);

  const submit = () => {
    const trimmed = text.trim();
    if (!canSend) return;
    if (!trimmed && images.length === 0) return;
    onSend(trimmed, images);
    setText("");
    setImages([]);
    setAttachError(null);
    setCaret(0);
    setMentionDismissed(false);
    setPlusOpen(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionSuggestions.length) % mentionSuggestions.length);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent as any)?.isComposing) {
        e.preventDefault();
        selectMention(mentionSuggestions[activeMention]);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent as any)?.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setAttachError(null);
    const files = Array.from(fileList).slice(0, Math.max(0, 4 - images.length));
    const next: string[] = [];
    for (const file of files) {
      if (!file.type.startsWith("image/")) {
        setAttachError("Yalnızca görsel dosyaları eklenebilir.");
        continue;
      }
      try {
        next.push(await readAsDataUrl(file));
      } catch {
        setAttachError("Görsel okunamadı.");
      }
    }
    if (next.length > 0) setImages((prev) => [...prev, ...next].slice(0, 4));
    if (fileRef.current) fileRef.current.value = "";
    setPlusOpen(false);
  };

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };

  // Beam her zaman akar; yalnızca sekme arka plandayken duraklar.
  const beamActive = !hidden;
  return (
    <div className="composer-area">
      <ComposerVoiceBeam active={listening} stream={voiceStream}>
        <BorderBeam
          size="md"
          colorVariant="colorful"
          theme="dark"
          active={beamActive}
          duration={2.4}
          strength={1}
          brightness={1.7}
          saturation={1.5}
          glowSize={2}
          hueRange={60}
          borderRadius={16}
          className="composer-beam"
          css={`[data-beam="{id}"]::after { padding: 2px !important; }`}
        >
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {images.length > 0 && (
              <div className="attachments" aria-label="Eklenen görseller">
                {images.map((src, i) => (
                  <div className="attachment" key={i}>
                    <img src={src} alt="Eklenen görsel önizleme" />
                    <button
                      type="button"
                      className="attachment-remove"
                      aria-label="Görseli kaldır"
                      onClick={() => removeImage(i)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              aria-label="Mesaj yaz"
              placeholder="Bir şey sor, komut ver ya da görsel ekle…"
              value={text}
              rows={1}
              className={atMax ? "at-max" : undefined}
              disabled={disabled}
              onChange={(e) => {
                const value = e.target.value;
                const pos = e.target.selectionStart;
                setText(value);
                setCaret(typeof pos === "number" && pos >= 0 ? pos : value.length);
                setMentionDismissed(false);
              }}
              onClick={(e) => setCaret(e.currentTarget.selectionStart ?? text.length)}
              onKeyUp={(e) => {
                if (!["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key)) {
                  setCaret(e.currentTarget.selectionStart ?? text.length);
                }
              }}
              onKeyDown={handleKeyDown}
            />
            {mentionOpen && (
              <div className="mention-menu" role="listbox" aria-label="Bot önerileri">
                {mentionSuggestions.map((bot, index) => (
                  <button
                    key={bot.id}
                    type="button"
                    role="option"
                    aria-selected={index === activeMention}
                    aria-label={`${bot.name} (@${bot.id})`}
                    className={`mention-option${index === activeMention ? " active" : ""}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectMention(bot)}
                  >
                    <AgentAvatar
                      type={avatarTypeForProfile(bot.avatar)}
                      shading={avatarShadingFor(bot.shading)}
                      color={bot.color}
                      active={false}
                      size={20}
                      idleMs={0}
                      interactive={false}
                      label={`${bot.name} avatarı`}
                    />
                    <span className="mention-option-id">@{bot.id}</span>
                    <span className="mention-option-name">{bot.name}</span>
                  </button>
                ))}
              </div>
            )}

            {attachError && (
              <div className="attach-error" role="alert">
                {attachError}
              </div>
            )}
            {micError && (
              <div className="attach-error mic-error" role="alert">
                {micError}
              </div>
            )}

            <div className="composer-toolbar">
              <div className="composer-left">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  aria-label="Görsel dosyası seç"
                  onChange={(e) => {
                    void handleFiles(e.target.files);
                  }}
                />
                <div className="composer-plus-anchor">
                  <Liquid
                    className="composer-plus-liquid"
                    role={plusOpen ? "menu" : undefined}
                    aria-label={plusOpen ? "Ekle menüsü" : undefined}
                    fill="var(--surface-2)"
                    shadow="0 6px 18px rgba(0, 0, 0, 0.55)"
                    blur={6}
                    contrast={18}
                    waviness={1.5}
                    wavinessFreq={0.02}
                    filterPadding={32}
                  >
                    <Liquid.Item
                      x={plusOpen ? 37 : 0}
                      y={plusOpen ? -34 : 0}
                      scale={plusOpen ? 1 : 0.01}
                      transition="bouncy"
                      className="composer-plus-item composer-plus-drop"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="composer-plus-option"
                        disabled={!canSend || !plusOpen}
                        aria-hidden={!plusOpen}
                        tabIndex={plusOpen ? 0 : -1}
                        onClick={() => fileRef.current?.click()}
                      >
                        Görsel ekle
                      </button>
                    </Liquid.Item>
                    <Liquid.Item
                      x={plusOpen ? 37 : 0}
                      y={plusOpen ? -70 : 0}
                      scale={plusOpen ? 1 : 0.01}
                      transition="bouncy"
                      delay={50}
                      className="composer-plus-item composer-plus-drop"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="composer-plus-option"
                        disabled={!canSend || !plusOpen}
                        aria-hidden={!plusOpen}
                        tabIndex={plusOpen ? 0 : -1}
                        onClick={() => {
                          setPlusOpen(false);
                          textareaRef.current?.focus();
                        }}
                      >
                        Metin yaz
                      </button>
                    </Liquid.Item>
                    <Liquid.Item className="composer-plus-item">
                      <button
                        type="button"
                        className={`icon-btn attach-btn${plusOpen ? " open" : ""}`}
                        aria-label="Görsel ekle"
                        aria-expanded={plusOpen}
                        title="Ekle"
                        disabled={!canSend}
                        onClick={() => setPlusOpen((v) => !v)}
                      >
                        <span aria-hidden="true">＋</span>
                      </button>
                    </Liquid.Item>
                  </Liquid>
                </div>
                <select
                  className="model-select"
                  aria-label="Model seç"
                  value={model}
                  disabled={disabled || models.length === 0}
                  onChange={(e) => onModelChange(e.target.value)}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="composer-right">
                {live ? (
                  <span className="composer-live" role="status" aria-live="off">
                    {live}
                  </span>
                ) : (
                  <span className="composer-hint">Enter gönder · Shift+Enter yeni satır</span>
                )}
                {onToggleMic && (
                  <button
                    type="button"
                    className={`icon-btn mic-btn${listening ? " listening" : ""}`}
                    aria-label={listening ? "Dinlemeyi durdur" : "Sesle dinle"}
                    aria-pressed={listening}
                    title={listening ? "Dinlemeyi durdur" : "Sesle dinle"}
                    disabled={disabled}
                    onClick={onToggleMic}
                  >
                    <span aria-hidden="true">{listening ? "◉" : "🎙"}</span>
                  </button>
                )}
                {canSend && (
                  <MetalRing variant="circle" className="send-metal">
                    <button
                      type="submit"
                      className="send-btn"
                      aria-label="Gönder"
                      title="Gönder"
                      disabled={disabled || (!text.trim() && images.length === 0)}
                    >
                      <span aria-hidden="true">↑</span>
                    </button>
                  </MetalRing>
                )}
                {streaming && (
                  <button
                    type="button"
                    className="send-btn stop-btn"
                    aria-label="Durdur"
                    title="Durdur"
                    onClick={onStop}
                  >
                    <span aria-hidden="true">■</span>
                  </button>
                )}
              </div>
            </div>
          </form>
        </BorderBeam>
      </ComposerVoiceBeam>
    </div>
  );
}
