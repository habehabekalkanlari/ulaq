import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { BorderBeam } from "border-beam";
import { AgentAvatar, MetalRing, avatarTypeForProfile, usePrefersReducedMotion } from "./effects";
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
}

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
}: ComposerProps) {
  const reduced = usePrefersReducedMotion();
  const [text, setText] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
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

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(200, el.scrollHeight || 24);
    el.style.height = `${next}px`;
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
        setMentionIndex(
          (i) => (i - 1 + mentionSuggestions.length) % mentionSuggestions.length,
        );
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
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !(e.nativeEvent as any)?.isComposing
    ) {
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
  };

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };

  const beamActive = streaming && !settingsOpen && !reduced;

  return (
    <div className="composer-area">
      <BorderBeam
        size="md"
        colorVariant="sunset"
        staticColors
        theme="dark"
        active={beamActive}
        duration={3.2}
        strength={0.82}
        borderRadius={16}
        className="composer-beam"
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
            if (
              !["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key)
            ) {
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
                  active={false}
                  size={20}
                  idleMs={0}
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
            <button
              type="button"
              className="icon-btn attach-btn"
              aria-label="Görsel ekle"
              title="Görsel ekle"
              disabled={!canSend}
              onClick={() => fileRef.current?.click()}
            >
              <span aria-hidden="true">＋</span>
            </button>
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
            <span className="composer-hint">Enter gönder · Shift+Enter yeni satır</span>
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
    </div>
  );
}
