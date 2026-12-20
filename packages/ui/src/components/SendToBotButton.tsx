import { useEffect, useRef, useState } from "react";
import type { BotProfileInfo } from "../types";

export interface SendToBotButtonProps {
  bots: BotProfileInfo[];
  onSend(botId: string): void;
  label?: string;
  className?: string;
  /** Test/erişilebilirlik için menü etiketi. */
  menuLabel?: string;
}

/** "Bota gönder" düğmesi ve bot seçici menü. */
export default function SendToBotButton({
  bots,
  onSend,
  label = "Bota gönder",
  className = "btn-secondary",
  menuLabel = "Bota gönder",
}: SendToBotButtonProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const enabled = bots.filter((bot) => bot.enabled);

  return (
    <div className="send-to-bot" ref={rootRef}>
      <button
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </button>
      {open && (
        <div className="send-to-bot-menu" role="menu" aria-label={menuLabel}>
          {enabled.length === 0 ? (
            <span className="send-to-bot-empty">Etkin bot yok</span>
          ) : (
            enabled.map((bot) => (
              <button
                key={bot.id}
                type="button"
                role="menuitem"
                className="send-to-bot-option"
                onClick={() => {
                  setOpen(false);
                  onSend(bot.id);
                }}
              >
                <span className="send-to-bot-name">{bot.name}</span>
                <span className="send-to-bot-id">@{bot.id}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
