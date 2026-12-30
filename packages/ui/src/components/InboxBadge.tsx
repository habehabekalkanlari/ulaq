import { useMemo, useState } from "react";
import type { BotProfileInfo, InboxItem, InboxKind } from "../types";

export interface InboxBadgeProps {
  items: InboxItem[];
  /** Ajan adını çözmek için bot profilleri. */
  bots?: BotProfileInfo[];
  /** Cevap bekleyen satırı cevaplar. */
  onAnswer?: (id: string, answer: string) => void | Promise<void>;
  /** Cevap beklemeyen bilgi satırını kapatır. */
  onDismiss?: (id: string) => void | Promise<void>;
}

const KIND_LABEL: Record<InboxKind, string> = {
  approval: "Onay",
  question: "Soru",
  error: "Hata",
  done: "Bitti",
};

function isWaiting(item: InboxItem): boolean {
  return (item.kind === "approval" || item.kind === "question") && item.resolved === undefined;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Üstteki Inbox rozeti: bekleyen sayısı ve açılır tek liste (en eski en üstte). */
export default function InboxBadge({ items, bots, onAnswer, onDismiss }: InboxBadgeProps) {
  const [open, setOpen] = useState(false);
  // En eski en üstte.
  const sorted = useMemo(
    () => [...items].sort((a, b) => a.createdAt - b.createdAt),
    [items],
  );
  const pending = sorted.filter(isWaiting).length;
  const agentName = (agent: string) =>
    bots?.find((b) => b.id === agent)?.name ?? agent;

  return (
    <div className="inbox-wrap">
      <button
        type="button"
        className={`icon-btn inbox-btn${pending > 0 ? " has-pending" : ""}`}
        aria-label={`Inbox${pending > 0 ? ` (${pending} bekliyor)` : ""}`}
        aria-expanded={open}
        title="Inbox"
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">✉</span>
        {pending > 0 && (
          <span className="inbox-badge" data-pending={pending}>
            {pending}
          </span>
        )}
      </button>
      {open && (
        <div className="inbox-panel" role="region" aria-label="Inbox listesi">
          <div className="inbox-head">
            <span>Inbox</span>
            <span className="approval-count">{pending}</span>
          </div>
          {sorted.length === 0 ? (
            <div className="inbox-empty">Inbox boş.</div>
          ) : (
            sorted.map((item) => {
              const waiting = isWaiting(item);
              return (
                <div
                  key={item.id}
                  className={`inbox-item inbox-kind-${item.kind}`}
                  data-inbox-id={item.id}
                  data-inbox-kind={item.kind}
                >
                  <div className="inbox-meta">
                    <span className="inbox-agent">{agentName(item.agent)}</span>
                    <span className={`inbox-kind inbox-kind-label-${item.kind}`}>
                      {KIND_LABEL[item.kind] ?? item.kind}
                    </span>
                    <span className="inbox-time">{formatTime(item.createdAt)}</span>
                  </div>
                  <p className="inbox-title">{item.title}</p>
                  {waiting ? (
                    <div className="inbox-actions">
                      {(item.options ?? []).map((option) => (
                        <button
                          key={option}
                          type="button"
                          className="approval-btn inbox-option"
                          aria-label={`Cevapla: ${option}`}
                          onClick={() => void onAnswer?.(item.id, option)}
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="inbox-actions">
                      {item.resolved && (
                        <span className="inbox-resolved">{item.resolved}</span>
                      )}
                      <button
                        type="button"
                        className="approval-btn"
                        aria-label={`Inbox satırını kapat: ${item.title}`}
                        onClick={() => void onDismiss?.(item.id)}
                      >
                        Kapat
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
