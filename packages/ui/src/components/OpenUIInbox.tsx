import type { InboxItem, InboxKind } from "../types";

export interface OpenUIInboxCardProps {
  item: InboxItem;
  onAnswer?: (id: string, answer: string) => void;
  onDismiss?: (id: string) => void;
}

const KIND_STYLES: Record<InboxKind, { label: string; color: string; icon: string }> = {
  approval: { label: "Onay", color: "#e8b45c", icon: "✓" },
  question: { label: "Soru", color: "#7aa2f7", icon: "?" },
  error: { label: "Hata", color: "#ff7a7a", icon: "×" },
  done: { label: "Bitti", color: "#62d38f", icon: "✔" },
};

export function OpenUIInboxCard({ item, onAnswer, onDismiss }: OpenUIInboxCardProps) {
  const style = KIND_STYLES[item.kind];
  const isWaiting = item.kind === "approval" || item.kind === "question";
  const isResolved = item.resolved !== undefined;

  // Bozuk çıktı fallback: tüm alanları safety check
  if (!item.id || !item.agent || !item.kind) {
    return (
      <div className="openui-inbox-item openui-inbox-bad-fallback" data-fallback="true">
        <div className="openui-inbox-bad-marker">⚠</div>
        <p>Inbox verisi eksik</p>
        {onDismiss && (
          <button type="button" onClick={() => onDismiss(item.id || "unknown")}>
            Kapat
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      className="openui-inbox-item"
      data-openui-inbox-id={item.id}
      data-openui-inbox-kind={item.kind}
      style={{
        borderColor: style.color,
        color: style.color,
      }}
    >
      <div className="openui-inbox-icon" style={{ color: style.color }}>
        {style.icon}
      </div>
      <div className="openui-inbox-content">
        <div className="openui-inbox-header">
          <span className="openui-inbox-kind" style={{ color: style.color }}>
            {style.label}
          </span>
          <span className="openui-inbox-agent">{item.agent}</span>
        </div>
        <p className="openui-inbox-title">{item.title || "Başlık yok"}</p>
        {isWaiting && !isResolved ? (
          <div className="openui-inbox-actions">
            {(item.options || []).map((option) => (
              <button
                key={option}
                type="button"
                className="openui-inbox-btn openui-inbox-answer-btn"
                onClick={() => onAnswer?.(item.id, option)}
                style={{ borderColor: style.color, color: style.color }}
              >
                {option}
              </button>
            ))}
          </div>
        ) : (
          <div className="openui-inbox-footer">
            {item.resolved && (
              <span className="openui-inbox-resolved" style={{ color: style.color }}>
                {item.resolved}
              </span>
            )}
            {onDismiss && (
              <button
                type="button"
                className="openui-inbox-btn openui-inbox-dismiss-btn"
                onClick={() => onDismiss(item.id)}
              >
                Kapat
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function renderOpenUIFallback(items: InboxItem[]): JSX.Element[] {
  return items
    .filter((item) => !item.id || !item.agent || !item.kind)
    .map((item, idx) => (
      <div key={`fallback-${idx}`} className="openui-inbox-item openui-inbox-bad-fallback">
        <span>⚠ Bozuk veri</span>
      </div>
    ));
}
