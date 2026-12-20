import { useState } from "react";
import { buildHandoffMessage } from "../handoff";
import type { Artifact, BotProfileInfo } from "../types";
import SendToBotButton from "./SendToBotButton";

export interface ArtifactPanelProps {
  artifact: Artifact | null;
  onClose(): void;
  bots?: BotProfileInfo[];
  onSendToBot?: (botId: string, draft: string) => void;
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export default function ArtifactPanel({
  artifact,
  onClose,
  bots = [],
  onSendToBot,
}: ArtifactPanelProps) {
  const [copied, setCopied] = useState(false);
  if (!artifact) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(artifact.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* pano erişimi yoksa sessizce geç */
    }
  };

  return (
    <aside className="artifact-panel" aria-label="Artifact paneli">
      <header className="artifact-header">
        <div className="artifact-titles">
          <span className="artifact-name">{fileName(artifact.path)}</span>
          <span className="artifact-path" title={artifact.path}>
            {artifact.path}
          </span>
        </div>
        <div className="artifact-actions">
          <SendToBotButton
            bots={bots}
            onSend={(botId) =>
              onSendToBot?.(
                botId,
                buildHandoffMessage({
                  kind: "file",
                  source: artifact.path,
                  content: artifact.content,
                }),
              )
            }
          />
          <button type="button" className="btn-secondary" onClick={() => void copy()}>
            {copied ? "Kopyalandı" : "Kopyala"}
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
      <pre className="artifact-content">{artifact.content}</pre>
    </aside>
  );
}
