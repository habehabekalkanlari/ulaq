import type { SpinnerState } from "./spinner";

/**
 * Durum eşlemesi: tool adı / bot / olay → spinner. Eşlemede olmayan her tool "thinking".
 * Tablolar spec'ten birebir; buradaki anahtarlar aynı zamanda fiş ve ağaç render'ında kullanılır.
 */

export const TOOL_STATES: Readonly<Record<string, SpinnerState>> = {
  web_search: "searching",
  agent_reach: "searching",
  read_file: "reading",
  list_files: "reading",
  write_file: "writing",
  exec_code: "thinking",
  delegate_task: "delegating",
  memory: "remembering",
  browser_open: "searching",
  browser_read: "searching",
  browser_snapshot: "searching",
};

/** Bot bazlı varsayılan: tool çalışmıyorken (model düşünüyor) ve subagent satırları için. */
export const BOT_STATES: Readonly<Record<string, SpinnerState>> = {
  arastirmaci: "searching",
  kodcu: "writing",
  testci: "runningTests",
  "hata-avcisi": "findingTheBug",
  elestirmen: "reviewing",
};

/** Olay → spinner. Akışta doğrudan karşılığı olmayanlar (voice_listening, idle) API'de tanımlı. */
export const EVENT_STATES: Readonly<Record<string, SpinnerState>> = {
  approval_request: "askingToRun",
  waiting_user: "waitingForYou",
  context_compacted: "compacting",
  rate_limited: "rateLimited",
  voice_listening: "listening",
  idle: "sleeping",
};

export function toolState(name: string | undefined | null): SpinnerState {
  return (name && TOOL_STATES[name]) || "thinking";
}

export function botState(botId: string | undefined | null): SpinnerState {
  return (botId && BOT_STATES[botId]) || "thinking";
}

/** Sunucuda ayrı olay yok: 429 fallback nedeninde ya da hata metninde geçer. */
export function isRateLimit(text: string | undefined | null): boolean {
  return Boolean(text && /\b429\b|rate[\s_-]?limit|too many requests/i.test(text));
}

/**
 * Alt agent ilerleme notu ("web_search: sorgu", "tur 2", "✓ özet") → durum.
 * Tool adı geçen notlar tool'un durumunu alır; diğerleri bot varsayılanı.
 */
export function subagentStateFromNote(note: string, role: string): SpinnerState {
  const name = /^([a-z0-9_]+):/.exec(note ?? "")?.[1];
  return name ? toolState(name) : botState(role);
}

function squash(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function shorten(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const quoted = (v: unknown, max = 48) => JSON.stringify(shorten(squash(String(v)), max));

/** Spinner satırı için kısa tool etiketi: en açıklayıcı argüman. */
export function describeTool(name: string, args: Record<string, unknown>): string {
  const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  if (typeof args.query === "string") return `${name} ${quoted(args.query)}`;
  if (name === "agent_reach") {
    const parts = [str(args.channel), str(args.action), str(args.target)].filter(Boolean);
    return parts.length ? `${name} ${parts.join("/")}` : name;
  }
  if (typeof args.path === "string") return `${name} ${squash(args.path)}`;
  if (typeof args.command === "string") return `${name} ${shorten(squash(args.command), 60)}`;
  if (typeof args.url === "string") return `${name} ${squash(args.url)}`;
  if (typeof args.selector === "string") return `${name} ${squash(args.selector)}`;
  if (typeof args.role === "string") return `${name} ${args.role}`;
  if (typeof args.code === "string") return `${name} ${shorten(squash(args.code.split("\n")[0]), 40)}`;
  if (typeof args.action === "string") return `${name} ${args.action}${typeof args.target === "string" ? ` ${args.target}` : ""}`;
  const argText = JSON.stringify(args);
  return argText === "{}" ? name : `${name} ${shorten(argText, 60)}`;
}
