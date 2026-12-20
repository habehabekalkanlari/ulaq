import type { OutputRecord } from "../types";

type DiffLineKind = "meta" | "file" | "hunk" | "add" | "del" | "context";

/** Bir git diff satırını renklendirme sınıfına ayırır (kütüphanesiz). */
export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("diff --git")) return "meta";
  if (
    line.startsWith("index ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("old mode") ||
    line.startsWith("new mode") ||
    line.startsWith("similarity index") ||
    line.startsWith("dissimilarity index") ||
    line.startsWith("rename from") ||
    line.startsWith("rename to") ||
    line.startsWith("Binary files") ||
    line.startsWith("\\ No newline")
  ) {
    return "meta";
  }
  if (line.startsWith("--- ") || line.startsWith("+++ ")) return "file";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

export function DiffView({ diff }: { diff: string }) {
  const lines = diff.replace(/\n$/, "").split("\n");
  return (
    <div className="output-diff" aria-label="Git diff">
      {lines.map((line, index) => {
        const kind = classifyDiffLine(line);
        return (
          <div
            key={index}
            className={`diff-line diff-${kind}`}
            data-diff-kind={kind}
          >
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

export interface OutputPanelProps {
  open: boolean;
  botId: string;
  botName: string;
  outputs: OutputRecord[];
  diff: string;
  onRefresh?: () => void;
  onClose: () => void;
}

function commandLabel(output: OutputRecord): string {
  if (output.command && output.command.trim()) return output.command.trim();
  return output.tool;
}

export default function OutputPanel({
  open,
  botId,
  botName,
  outputs,
  diff,
  onRefresh,
  onClose,
}: OutputPanelProps) {
  if (!open) return null;
  const hasDiff = Boolean(diff.trim());
  return (
    <aside className="output-panel" aria-label="Çıktı paneli">
      <header className="output-header">
        <div className="output-titles">
          <span className="output-title">{botName} çıktıları</span>
          <span className="output-subtitle" title={botId}>
            {botId}
          </span>
        </div>
        <div className="output-actions">
          <button
            type="button"
            className="btn-secondary"
            aria-label="Çıktıları yenile"
            title="Yenile"
            onClick={() => onRefresh?.()}
          >
            Yenile
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Paneli kapat"
            title="Kapat"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      <div className="output-body">
        <section className="output-section" aria-label="Komutlar">
          <div className="output-section-head">Komutlar</div>
          {outputs.length === 0 ? (
            <p className="output-empty">Henüz komut çıktısı yok.</p>
          ) : (
            <div className="output-list">
              {outputs.map((output) => (
                <article
                  key={String(output.id)}
                  className={`output-item${output.isError ? " output-item-error" : ""}`}
                >
                  <header className="output-item-head">
                    <code className="output-cmd">$ {commandLabel(output)}</code>
                    {output.isError && <span className="output-badge">hata</span>}
                  </header>
                  <pre className="output-text">{output.output}</pre>
                </article>
              ))}
            </div>
          )}
        </section>

        {hasDiff && (
          <section className="output-section" aria-label="Değişiklikler">
            <div className="output-section-head">Değişiklikler (git diff)</div>
            <DiffView diff={diff} />
          </section>
        )}
      </div>
    </aside>
  );
}
