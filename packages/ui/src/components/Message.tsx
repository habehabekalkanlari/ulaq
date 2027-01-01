// 【entity-MIT¦canonical_name=MIT】
// Kaynak notu: Görsel arama küçük resim kartı, güvenli URL ve kırık görsel yer tutucusu
// deepseek-harness packages/client/ui-primitives/src/client/WebBlock.tsx dosyasından uyarlandı.
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import NumberFlow from "@number-flow/react";
import { BorderBeam } from "border-beam";
import { buildHandoffMessage } from "../handoff";
import Markdown from "../markdown";
import { artifactForTool, screenshotsForTool, statusLabel, toolGroupDuration, toolStepLabel } from "../history";
import {
  activityForItem,
  activityLabel,
  AgentAvatar,
  avatarShadingFor,
  avatarTypeForProfile,
  ProgressiveImage,
  StatusOrb,
  toolActivity,
  useTabHidden,
} from "./effects";
import SendToBotButton from "./SendToBotButton";
import type {
  ApprovalDecision,
  Artifact,
  AssistantItem,
  BotProfileInfo,
  ChatItem,
  UiSubagent,
  UiToolCall,
  UserItem,
  WebSearchItem,
} from "../types";

export interface MessageListProps {
  items: ChatItem[];
  onApproval(tool: UiToolCall, decision: ApprovalDecision): void | Promise<void>;
  onOpenArtifact(artifact: Artifact): void;
  bots?: BotProfileInfo[];
  /** Ses dinlenirken ana orb "listening" gösterir. */
  listening?: boolean;
  /** Mesajı başka bir botun sohbetine hazır taslak olarak gönderir. */
  onSendToBot?: (botId: string, draft: string) => void;
}

function UserBubble({
  item,
  bots,
  onSendToBot,
}: {
  item: UserItem;
  bots?: BotProfileInfo[];
  onSendToBot?: (botId: string, draft: string) => void;
}) {
  return (
    <article className="msg msg-user" aria-label="Senin mesajın">
      <div className="user-bubble">
        {item.text && <p>{item.text}</p>}
        {item.images.length > 0 && (
          <div className="user-images">
            {item.images.map((src, i) => (
              <img key={i} src={src} alt="Eklenen görsel" />
            ))}
          </div>
        )}
        {item.text.trim() && (
          <div className="msg-handoff">
            <SendToBotButton
              bots={bots ?? []}
              label="Bota gönder"
              className="btn-secondary msg-handoff-btn"
              onSend={(botId) =>
                onSendToBot?.(
                  botId,
                  buildHandoffMessage({
                    kind: "message",
                    source: "Kullanıcı",
                    content: item.text,
                  }),
                )
              }
            />
          </div>
        )}
      </div>
    </article>
  );
}

export interface ToolCardProps {
  tool: UiToolCall;
  onApproval(tool: UiToolCall, decision: ApprovalDecision): void | Promise<void>;
  onOpenArtifact(artifact: Artifact): void;
}

const TOOL_STATUS_ICON: Record<UiToolCall["status"], string> = {
  pending: "…",
  awaiting_approval: "!",
  running: "…",
  done: "✓",
  error: "✗",
  denied: "✗",
};

function formatArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/** Yalnızca http/https adreslerini kabul eder; javascript:/data: gibi şemaları reddeder. */
function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? text : undefined;
  } catch {
    return undefined;
  }
}

function SearchTileImage({
  src,
  alt,
}: {
  src: string | undefined;
  alt: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (!src || failed) {
    return <span className="tool-search-image-placeholder">Görsel yüklenemedi</span>;
  }
  return (
    <img
      className="tool-search-image"
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function SearchImageGrid({ results }: { results: WebSearchItem[] }) {
  return (
    <div className="tool-search-images" aria-label="Görsel arama sonuçları">
      {results.map((item, index) => {
        const title = item.title?.trim() || "Görsel";
        const href = safeHttpUrl(item.url);
        const src =
          safeHttpUrl(item.thumbnailUrl) ?? safeHttpUrl(item.imageUrl);
        const body = (
          <>
            <span className="tool-search-image-frame">
              <SearchTileImage src={src} alt={title} />
            </span>
            <span className="tool-search-image-caption" title={title}>
              {title}
            </span>
          </>
        );
        return (
          <div className="tool-search-image-card" key={`${item.url}-${index}`}>
            {href ? (
              <a
                className="tool-search-image-link"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {body}
              </a>
            ) : (
              <span className="tool-search-image-link">{body}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

const SPRING = { type: "spring", stiffness: 380, damping: 32 } as const;

export function ToolCard({ tool, onApproval, onOpenArtifact }: ToolCardProps) {
  const isError = tool.status === "error";
  const hidden = useTabHidden();
  const orbState = toolActivity(tool);
  const [expanded, setExpanded] = useState(isError);
  const artifact = artifactForTool(tool);
  const screenshots = screenshotsForTool(tool);
  const stepLabel = toolStepLabel(tool);
  const hasArgs = Boolean(tool.args && Object.keys(tool.args).length > 0);
  const canExpand =
    Boolean(tool.output) || Boolean(tool.description) || Boolean(tool.summary) || hasArgs;
  const searchImages =
    tool.status === "done" && tool.search
      ? tool.search.mode === "image"
        ? tool.search.results
        : tool.search.results.filter((r) => r.imageUrl || r.thumbnailUrl)
      : [];

  // Hata durumuna geçen çağrı otomatik açılır; kullanıcı yine de kapatabilir.
  useEffect(() => {
    if (tool.status === "error") setExpanded(true);
  }, [tool.status]);

  return (
    <div
      className={`tool-card tool-${tool.status}${isError ? " tool-is-error" : ""}`}
      data-status={tool.status}
      data-tool={tool.name}
    >
      <button
        type="button"
        className="tool-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        {orbState ? (
          <StatusOrb state={orbState} size={20} />
        ) : (
          <>
            <span className={`tool-dot ${tool.status}`} aria-hidden="true" />
            <span className={`tool-status-icon ${tool.status}`} aria-hidden="true">
              {TOOL_STATUS_ICON[tool.status]}
            </span>
          </>
        )}
        <span className="tool-step-label">{stepLabel}</span>
        <span className={`tool-status ${tool.status}`}>
          {statusLabel(tool.status)}
        </span>
      </button>

      {tool.note && <div className="tool-note">{tool.note}</div>}

      <AnimatePresence initial={false}>
        {canExpand && expanded && (
          <motion.div
            key="detail"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={SPRING}
            style={{ overflow: "hidden" }}
          >
            <div className="tool-detail">
              {tool.summary && <div className="tool-summary">{tool.summary}</div>}
              {hasArgs && (
                <pre className="tool-args-full" aria-label={`${tool.name} argümanları`}>
                  {formatArgs(tool.args)}
                </pre>
              )}
              {tool.output && (
                <pre className="tool-output" aria-label={`${tool.name} çıktısı`}>
                  {tool.output}
                </pre>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {searchImages.length > 0 && <SearchImageGrid results={searchImages} />}

      {tool.status === "awaiting_approval" && (
        <BorderBeam
          size="pulse-inner"
          colorVariant="colorful"
          theme="dark"
          active={!hidden}
          duration={2.2}
          strength={1}
          brightness={1.6}
          saturation={1.5}
          glowSize={1.6}
          borderRadius={10}
          className="approval-beam"
          css={`[data-beam="{id}"]::after { padding: 2px !important; }`}
        >
          <div className="approval" role="group" aria-label="Onay isteği">
            <p className="approval-desc">{tool.description ?? "Bu tool çağrısı onay bekliyor."}</p>
            <div className="approval-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={() => onApproval(tool, { approved: true })}
              >
                Onayla
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => onApproval(tool, { approved: false })}
              >
                Reddet
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onApproval(tool, { approved: true, remember: true })}
              >
                Bu oturumda hep onayla
              </button>
            </div>
          </div>
        </BorderBeam>
      )}

      {screenshots.length > 0 && tool.status === "done" && (
        <div className="tool-screenshots">
          {screenshots.map((src) => (
            <ProgressiveImage
              key={src}
              className="tool-screenshot"
              src={src}
              alt="Tarayıcı ekran görüntüsü"
            />
          ))}
        </div>
      )}

      {artifact && tool.status === "done" && (
        <div className="tool-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onOpenArtifact(artifact)}
          >
            Dosyayı aç
          </button>
        </div>
      )}
    </div>
  );
}

export interface ToolGroupProps {
  tools: UiToolCall[];
  onApproval(tool: UiToolCall, decision: ApprovalDecision): void | Promise<void>;
  onOpenArtifact(artifact: Artifact): void;
}

/**
 * Ardışık tool çağrılarını Claude/Gemini tarzı tek katlanabilir grupta toplar:
 * çalışırken açık ve canlı, sessizce bitince kendiliğinden katlanır.
 */
export function ToolGroup({ tools, onApproval, onOpenArtifact }: ToolGroupProps) {
  const active = tools.some(
    (t) => t.status === "running" || t.status === "pending" || t.status === "awaiting_approval",
  );
  const hasError = tools.some((t) => t.status === "error" || t.status === "denied");
  const [open, setOpen] = useState(active || hasError);
  const wasActive = useRef(active);

  useEffect(() => {
    if (wasActive.current && !active && !hasError) setOpen(false);
    wasActive.current = active;
  }, [active, hasError]);

  const durationMs = toolGroupDuration(tools);
  const durationText =
    durationMs === null ? null : durationMs < 1000 ? "<1 sn" : `${Math.round(durationMs / 1000)} sn`;
  const status: UiToolCall["status"] = active
    ? tools.some((t) => t.status === "awaiting_approval")
      ? "awaiting_approval"
      : "running"
    : hasError
      ? "error"
      : "done";
  const icon =
    status === "done" ? "✓" : status === "error" ? "✗" : status === "awaiting_approval" ? "!" : "…";
  const label =
    status === "running"
      ? `çalışıyor · ${tools.length} adım`
      : status === "awaiting_approval"
        ? `onay bekliyor · ${tools.length} adım`
        : status === "error"
          ? `${tools.length} adım · hata`
          : durationText !== null
            ? `${tools.length} adım · ${durationText}`
            : `${tools.length} adım`;

  return (
    <div
      className={`tool-group tool-group-${status}${open ? " open" : ""}`}
      data-status={status}
    >
      <button
        type="button"
        className="tool-group-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`tool-dot ${status}`} aria-hidden="true" />
        <span className={`tool-group-icon ${status}`} aria-hidden="true">
          {icon}
        </span>
        <span className="tool-group-label">{label}</span>
        <span className="tool-group-chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="steps"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={SPRING}
            style={{ overflow: "hidden" }}
          >
            <div className="tool-group-body">
              {tools.map((tool) => (
                <ToolCard
                  key={tool.id}
                  tool={tool}
                  onApproval={onApproval}
                  onOpenArtifact={onOpenArtifact}
                />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function SubagentCard({ subagent }: { subagent: UiSubagent }) {
  const [open, setOpen] = useState(subagent.status === "error");
  const statusText =
    subagent.status === "running" ? "çalışıyor" : subagent.status === "done" ? "bitti" : "hata";
  const summaryFirstLine =
    subagent.summary?.split("\n").find((line) => line.trim())?.trim() ??
    subagent.error?.split("\n").find((line) => line.trim())?.trim() ??
    "";
  const done = subagent.status !== "running";
  const hasDetails = Boolean(
    subagent.summary || subagent.error || subagent.note || subagent.turns !== undefined,
  );

  useEffect(() => {
    if (subagent.status === "error") setOpen(true);
  }, [subagent.status]);

  return (
    <div
      className={`subagent-card subagent-${subagent.status}`}
      data-status={subagent.status}
      aria-label={`Alt agent: ${subagent.role}`}
    >
      <div className="subagent-head">
        <AgentAvatar
          role={subagent.role}
          active={subagent.status === "running"}
          size={22}
          idleMs={60_000}
          className="subagent-avatar"
        />
        <span className="subagent-role">{subagent.role}</span>
        <span className="subagent-task" title={subagent.task}>
          {subagent.task}
        </span>
        <span className="subagent-status">{statusText}</span>
      </div>
      {subagent.status === "running" && subagent.note && (
        <div className="subagent-note">{subagent.note}</div>
      )}
      {done && summaryFirstLine && (
        <div className="subagent-summary-line" title={summaryFirstLine}>
          {subagent.status === "error" && !subagent.summary ? "hata: " : "özet: "}
          {summaryFirstLine}
        </div>
      )}
      {done && hasDetails && (
        <div className="subagent-result">
          <div className="subagent-result-head">
            {subagent.turns !== undefined && (
              <span className="subagent-meta">{subagent.turns} tur</span>
            )}
            <button
              type="button"
              className="btn-secondary subagent-toggle"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? "Özeti gizle" : "Özeti göster"}
            </button>
          </div>
          <AnimatePresence initial={false}>
            {open && (
            <motion.div
              key="detail"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={SPRING}
              style={{ overflow: "hidden" }}
            >
              <div className="subagent-detail" aria-label={`${subagent.role} ayrıntıları`}>
              <div className="subagent-detail-row">
                <span className="subagent-detail-label">görev</span>
                <span className="subagent-detail-value">{subagent.task}</span>
              </div>
              {subagent.note && (
                <div className="subagent-detail-row">
                  <span className="subagent-detail-label">son adım</span>
                  <span className="subagent-detail-value">{subagent.note}</span>
                </div>
              )}
              {subagent.error && (
                <div className="subagent-note subagent-error">{subagent.error}</div>
              )}
              {subagent.summary && (
                <pre className="subagent-summary" aria-label={`${subagent.role} özeti`}>
                  {subagent.summary}
                </pre>
              )}
              </div>
            </motion.div>
          )}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

function ReasoningBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button
        type="button"
        className="reasoning-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chevron" aria-hidden="true">
          ▶
        </span>
        <span>{open ? "Düşünceyi gizle" : "Düşünce"}</span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={SPRING}
            style={{ overflow: "hidden" }}
          >
            <div className="reasoning-body" aria-label="Model düşüncesi">
              {text}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function AssistantBlock({
  item,
  bots,
  onApproval,
  onOpenArtifact,
  listening = false,
  onSendToBot,
}: {
  item: AssistantItem;
  bots?: BotProfileInfo[];
  onApproval: MessageListProps["onApproval"];
  onOpenArtifact: MessageListProps["onOpenArtifact"];
  listening?: boolean;
  onSendToBot?: (botId: string, draft: string) => void;
}) {
  const activity = activityForItem(item, listening);
  const botId = item.botId ?? "ulaq";
  const bot = bots?.find((b) => b.id === botId);
  const botName = bot?.name ?? item.botName ?? (botId === "ulaq" ? "Ulaq" : botId);

  return (
    <article
      className={`msg msg-assistant${item.continuation ? " msg-continuation" : ""}`}
      aria-label={`${botName} cevabı`}
      data-bot-id={botId}
    >
      {item.continuation ? (
        <span className="avatar-spacer" aria-hidden="true" />
      ) : null}
      <div className="assistant-body">
        {!item.continuation && (
          <div className="assistant-head">
            <span className="avatar" aria-hidden="true">
              <AgentAvatar
                role={botId}
                type={bot ? avatarTypeForProfile(bot.avatar) : undefined}
                shading={bot ? avatarShadingFor(bot.shading) : undefined}
                color={bot?.color}
                active={Boolean(item.streaming)}
                size={24}
                idleMs={120_000}
              />
            </span>
            <span className="assistant-bot-name">{botName}</span>
          </div>
        )}
        {activity && (
          <div
            className={`agent-activity agent-activity-${activity}`}
            role="status"
            aria-live="polite"
            aria-label={activityLabel(activity)}
          >
            <StatusOrb state={activity} size={64} />
            <span className="agent-activity-label">{activityLabel(activity)}</span>
          </div>
        )}
        {item.fallbackNote && (
          <div
            className={`fallback-note${item.fallbackPaid ? " paid" : ""}`}
            role="status"
          >
            {item.fallbackNote}
          </div>
        )}
        {item.compactionNote && (
          <div className="compaction-note">{item.compactionNote}</div>
        )}
        {item.reasoning && <ReasoningBlock text={item.reasoning} />}
        {(item.text || item.streaming) && (
          <div className="msg-text">
            <Markdown text={item.text} />
            {item.streaming && (
              <span className="cursor" aria-hidden="true">
                ▍
              </span>
            )}
          </div>
        )}
        {(item.judgeResults ?? []).length > 0 && (
          <div className="judge-results" aria-label="Yargıç kararları">
            {(item.judgeResults ?? []).map((judge, idx) => (
              <div
                key={idx}
                className={`judge-badge ${judge.approved ? "approved" : "rejected"}`}
                role="status"
              >
                {judge.approved ? "Yargıç onayladı" : "Yargıç reddetti"}
                {judge.reason ? ` — ${judge.reason}` : ""}
              </div>
            ))}
          </div>
        )}
        {item.text.trim() && !item.streaming && (
          <div className="msg-handoff">
            <SendToBotButton
              bots={bots ?? []}
              label="Bota gönder"
              className="btn-secondary msg-handoff-btn"
              onSend={(botId) =>
                onSendToBot?.(
                  botId,
                  buildHandoffMessage({
                    kind: "message",
                    source: botName,
                    content: item.text,
                  }),
                )
              }
            />
          </div>
        )}
        {(item.subagents ?? []).length > 0 && (
          <div className="subagents" aria-label="Alt agentlar">
            {(item.subagents ?? []).map((s) => (
              <SubagentCard key={s.id} subagent={s} />
            ))}
          </div>
        )}
        {item.tools.length > 0 && (
          <div className="tools">
            {item.tools.length > 1 ? (
              <ToolGroup
                tools={item.tools}
                onApproval={onApproval}
                onOpenArtifact={onOpenArtifact}
              />
            ) : (
              <ToolCard
                key={item.tools[0].id}
                tool={item.tools[0]}
                onApproval={onApproval}
                onOpenArtifact={onOpenArtifact}
              />
            )}
          </div>
        )}
        {!item.streaming && item.usage && (
          <div className="msg-usage" aria-label="Token kullanımı">
            <span aria-hidden="true">↑</span>
            <NumberFlow value={item.usage.promptTokens} />
            <span aria-hidden="true">↓</span>
            <NumberFlow value={item.usage.completionTokens} />
            <span className="msg-usage-unit">token</span>
          </div>
        )}
        {item.note && <div className="msg-note">{item.note}</div>}
      </div>
    </article>
  );
}

export default function MessageList({
  items,
  onApproval,
  onOpenArtifact,
  bots,
  listening = false,
  onSendToBot,
}: MessageListProps) {
  return (
    <div className="messages" role="log" aria-label="Sohbet">
      {items.map((item) =>
        item.kind === "user" ? (
          <UserBubble key={item.id} item={item} bots={bots} onSendToBot={onSendToBot} />
        ) : (
          <AssistantBlock
            key={item.id}
            item={item}
            bots={bots}
            onApproval={onApproval}
            onOpenArtifact={onOpenArtifact}
            listening={listening}
            onSendToBot={onSendToBot}
          />
        ),
      )}
    </div>
  );
}
