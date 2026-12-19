import { useEffect, useRef, useState } from "react";
import { BorderBeam } from "border-beam";
import { MetalRing, usePrefersReducedMotion } from "./effects";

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
}: ComposerProps) {
  const reduced = usePrefersReducedMotion();
  const [text, setText] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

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
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !(e.nativeEvent as any)?.isComposing
            ) {
              e.preventDefault();
              submit();
            }
          }}
        />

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
