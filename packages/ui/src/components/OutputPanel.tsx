import { buildHandoffMessage } from "../handoff";
import type {
  BotProfileInfo,
  JobSearchHit,
  OutputRecord,
  OutputSearchHit,
} from "../types";
import SendToBotButton from "./SendToBotButton";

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
  bots?: BotProfileInfo[];
  onSendToBot?: (botId: string, draft: string) => void;
  /** Arama paletinden seçilen iş kaydı; panelin başında gösterilir. */
  focusedJob?: JobSearchHit | null;
  /** Arama paletinden seçilen çıktı kaydı; listede yoksa eklenir ve vurgulanır. */
  focusedOutput?: OutputSearchHit | null;
}

function commandLabel(output: OutputRecord): string {
  if (output.command && output.command.trim()) return output.command.trim();
  return output.tool;
}

function formatJobDate(ms: number): string {
  try {
    return new Date(ms).toLocaleString("tr-TR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

function stripMarks(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

const JOB_STATUS_LABEL: Record<string, string> = {
  calisiyor: "çalışıyor",
  onay_bekliyor: "onay bekliyor",
  bitti: "bitti",
  hata: "hata",
  yarim_kaldi: "yarım kaldı",
  bosta: "boşta",
};

export default function OutputPanel({
  open,
  botId,
  botName,
  outputs,
  diff,
  onRefresh,
  onClose,
  bots = [],
  onSendToBot,
  focusedJob = null,
  focusedOutput = null,
}: OutputPanelProps) {
  if (!open) return null;
  const hasDiff = Boolean(diff.trim());
  const focusedRecord: OutputRecord | null = focusedOutput
    ? {
        id: focusedOutput.outputId,
        jobId: focusedOutput.jobId,
        bot: focusedOutput.botId,
        sessionId: focusedOutput.sessionId,
        tool: focusedOutput.tool,
        command: focusedOutput.command,
        output: focusedOutput.output,
        isError: focusedOutput.isError,
        createdAt: focusedOutput.createdAt,
      }
    : null;
  const displayOutputs =
    focusedRecord && !outputs.some((o) => String(o.id) === String(focusedRecord.id))
      ? [focusedRecord, ...outputs]
      : outputs;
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
        {focusedJob && (
          <section className="output-section output-focused-job" aria-label="Seçilen iş">
            <div className="output-section-head">Seçilen iş</div>
            <article className="output-job-card" data-job-id={focusedJob.jobId}>
              <header className="output-job-head">
                <span className="output-job-title">{focusedJob.task}</span>
                <span className="output-job-status">
                  {JOB_STATUS_LABEL[focusedJob.status] ?? focusedJob.status}
                </span>
              </header>
              <div className="output-job-meta">
                {focusedJob.botName} · {formatJobDate(focusedJob.date)}
              </div>
              {focusedJob.snippet && (
                <p className="output-job-snippet">{stripMarks(focusedJob.snippet)}</p>
              )}
              {focusedJob.judgeStatus && (
                <p
                  className={`output-job-judge output-job-judge-${focusedJob.judgeStatus}`}
                >
                  Yargıç: {focusedJob.judgeStatus === "onaylandi" ? "onaylandı" : "reddedildi"}
                  {focusedJob.judgeReason ? ` — ${focusedJob.judgeReason}` : ""}
                </p>
              )}
              {focusedJob.error && (
                <p className="output-job-error">{focusedJob.error}</p>
              )}
            </article>
          </section>
        )}
        <section className="output-section" aria-label="Komutlar">
          <div className="output-section-head">Komutlar</div>
          {displayOutputs.length === 0 ? (
            <p className="output-empty">Henüz komut çıktısı yok.</p>
          ) : (
            <div className="output-list">
              {displayOutputs.map((output) => {
                const isFocused = Boolean(
                  (focusedOutput && String(output.id) === String(focusedOutput.outputId)) ||
                    (focusedJob && output.jobId === focusedJob.jobId),
                );
                return (
                  <article
                    key={String(output.id)}
                    className={`output-item${output.isError ? " output-item-error" : ""}${
                      isFocused ? " output-item-focused" : ""
                    }`}
                    data-output-id={String(output.id)}
                    data-job-id={output.jobId}
                  >
                    <header className="output-item-head">
                      <code className="output-cmd">$ {commandLabel(output)}</code>
                      <SendToBotButton
                        bots={bots}
                        label="Bota gönder"
                        className="btn-secondary output-send-btn"
                        onSend={(targetBotId) =>
                          onSendToBot?.(
                            targetBotId,
                            buildHandoffMessage({
                              kind: "output",
                              source: commandLabel(output),
                              content: output.output,
                            }),
                          )
                        }
                      />
                      {output.isError && <span className="output-badge">hata</span>}
                    </header>
                    <pre className="output-text">{output.output}</pre>
                  </article>
                );
              })}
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
