import type {
  Artifact,
  AssistantItem,
  ChatItem,
  StoredMessage,
  UiToolCall,
  UserItem,
} from "./types";

export function contentToParts(content: StoredMessage["content"]): {
  text: string;
  images: string[];
} {
  if (content === null || content === undefined) return { text: "", images: [] };
  if (typeof content === "string") return { text: content, images: [] };
  const texts: string[] = [];
  const images: string[] = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image_url" && part.image_url?.url) images.push(part.image_url.url);
  }
  return { text: texts.join("\n"), images };
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** write_file gibi tool'ların artifact'ını argümanlardan (veya sonuçtan) türetir. */
export function artifactForTool(
  tool: Pick<UiToolCall, "name" | "args" | "artifact">,
): Artifact | null {
  if (tool.artifact) return tool.artifact;
  const args = tool.args ?? {};
  if (
    tool.name === "write_file" &&
    typeof args.path === "string" &&
    typeof args.content === "string"
  ) {
    return { path: args.path, content: args.content, kind: "file" };
  }
  return null;
}

/** SQLite'tan gelen mesaj geçmişini görüntüleme zaman çizelgesine çevirir. */
export function historyToItems(messages: StoredMessage[]): ChatItem[] {
  const items: ChatItem[] = [];
  let lastAssistant: AssistantItem | null = null;
  let previousKind: ChatItem["kind"] | null = null;
  let previousBotId: string | null | undefined;

  for (const msg of messages) {
    if (msg.role === "user") {
      const { text, images } = contentToParts(msg.content);
      const item: UserItem = { id: `u-${msg.id}`, kind: "user", text, images };
      items.push(item);
      lastAssistant = null;
      previousKind = "user";
      previousBotId = undefined;
      continue;
    }
    if (msg.role === "assistant") {
      const text = typeof msg.content === "string" ? msg.content : contentToParts(msg.content).text;
      const tools: UiToolCall[] = (msg.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        args: parseArgs(tc.function.arguments),
        status: "done",
      }));
      const botId = msg.bot_id ?? undefined;
      const item: AssistantItem = {
        id: `a-${msg.id}`,
        kind: "assistant",
        botId,
        text,
        reasoning: msg.reasoning ?? "",
        tools,
        // Aynı botun tool turları ara bloktur; farklı botun cevabı kendi avatarını alır.
        continuation: previousKind === "assistant" && previousBotId === botId,
      };
      items.push(item);
      lastAssistant = item;
      previousKind = "assistant";
      previousBotId = botId;
      continue;
    }
    if (msg.role === "tool" && lastAssistant) {
      const output = typeof msg.content === "string" ? msg.content : contentToParts(msg.content).text;
      let tool = lastAssistant.tools.find((t) => t.id === msg.tool_call_id);
      if (!tool) {
        tool = {
          id: msg.tool_call_id ?? `tool-${msg.id}`,
          name: msg.name ?? "tool",
          args: {},
          status: "done",
        };
        lastAssistant.tools.push(tool);
      }
      tool.output = output;
      tool.summary = output.split("\n")[0]?.slice(0, 160);
      const isError = /^exit_code: [1-9]/.test(output) || /^(Hata|Tool .* hata|Dosya bulunamadı|Klasör bulunamadı|Bilinmeyen tool|Geçersiz tool)/.test(output);
      tool.isError = isError;
      tool.status = isError ? "error" : "done";
      if (tool.name === "write_file" && tool.status === "done" && !tool.artifact) {
        const artifact = artifactForTool(tool);
        if (artifact) tool.artifact = artifact;
      }
    }
  }
  return items;
}

export function screenshotsForTool(tool: Pick<UiToolCall, "output">): string[] {
  const output = tool.output ?? "";
  const found = output.match(/\/api\/screenshots\/[A-Za-z0-9._-]+/g) ?? [];
  return [...new Set(found)];
}

export function summarizeArgs(args: Record<string, unknown>): string {
  if (!args || Object.keys(args).length === 0) return "";
  if (typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  if (typeof args.query === "string") return args.query;
  if (typeof args.name === "string") return args.name;
  try {
    const json = JSON.stringify(args);
    return json.length > 90 ? json.slice(0, 89) + "…" : json;
  } catch {
    return "";
  }
}

export function statusLabel(status: UiToolCall["status"]): string {
  switch (status) {
    case "pending":
      return "bekliyor";
    case "awaiting_approval":
      return "onay bekliyor";
    case "running":
      return "çalışıyor";
    case "done":
      return "tamamlandı";
    case "error":
      return "hata";
    case "denied":
      return "reddedildi";
  }
}

function stepHost(value: string): string {
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
      .hostname.replace(/^www\./, "");
  } catch {
    return value;
  }
}

function stepBasename(value: string): string {
  const parts = value.split("?")[0].split("/").filter(Boolean);
  return parts[parts.length - 1] ?? value;
}

function stepTrim(value: string, max = 48): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Bilinen kaynak adlarının doğru Türkçe ekleri ("Reddit'te aradı"). */
const STEP_SITES: Array<[RegExp, string]> = [
  [/reddit/i, "Reddit'te"],
  [/twitter|(^|\s)x(\s|$)/i, "X'te"],
  [/youtube/i, "YouTube'da"],
  [/github/i, "GitHub'da"],
  [/hacker|ycombinator|\bhn\b/i, "Hacker News'te"],
  [/stack\s?overflow/i, "Stack Overflow'da"],
  [/wikipedia/i, "Vikipedi'de"],
];

/** Tool çağrısını insan dilinde tek satıra indirger ("Reddit'te aradı: omarchy"). */
export function toolStepLabel(tool: Pick<UiToolCall, "name" | "args">): string {
  const name = (tool.name ?? "").toLowerCase();
  const args = (tool.args ?? {}) as Record<string, unknown>;
  const str = (key: string): string =>
    typeof args[key] === "string" ? (args[key] as string).trim() : "";

  if (name.includes("reach")) {
    const source = ["source", "site", "channel", "platform", "network"]
      .map(str)
      .find(Boolean);
    const site = source ? STEP_SITES.find(([re]) => re.test(source))?.[1] : undefined;
    const query = ["query", "q", "search", "topic", "keyword"].map(str).find(Boolean);
    if (site && query) return `${site} aradı: ${stepTrim(query)}`;
    if (query) return `Web'de aradı: ${stepTrim(query)}`;
    if (source) return `Kaynak taradı: ${stepTrim(source, 32)}`;
    return "Ağda aradı";
  }
  if (name === "web_search" || (name.includes("search") && str("query"))) {
    return `Web'de aradı: ${stepTrim(str("query"))}`;
  }
  if (name === "read_file" || name === "read" || name === "browser_read") {
    const target = str("path") || str("url");
    if (!target) return "Okudu";
    if (/^https?:\/\//i.test(target)) return `Sayfayı okudu: ${stepHost(target)}`;
    return `Okudu: ${stepBasename(target)}`;
  }
  if (name === "browser_open") {
    const url = str("url");
    return url ? `Sayfayı açtı: ${stepHost(url)}` : "Sayfa açtı";
  }
  if (name === "browser_click") {
    const target = str("selector") || str("ref") || str("text");
    return target ? `Tıkladı: ${stepTrim(target, 32)}` : "Tıkladı";
  }
  if (name === "browser_type") {
    const text = str("text") || str("value");
    return text ? `Forma yazdı: ${stepTrim(text, 32)}` : "Forma yazı yazdı";
  }
  if (name === "browser_screenshot") return "Ekran görüntüsü aldı";
  if (name === "terminal") {
    const command = str("command").split("\n")[0];
    return command ? `Çalıştırdı: ${stepTrim(command, 56)}` : "Komut çalıştırdı";
  }
  if (name === "write_file") {
    const path = str("path");
    return path ? `Yazdı: ${stepBasename(path)}` : "Dosya yazdı";
  }
  if (name === "list_files") {
    const path = str("path");
    return `Listeledi: ${path ? stepBasename(path) : "."}`;
  }
  if (name === "get_weather") {
    const city = str("city") || str("location");
    return city ? `Hava durumuna baktı: ${city}` : "Hava durumuna baktı";
  }
  if (name === "get_currency") {
    return `Kur baktı: ${str("from") || "USD"} → ${str("to") || "TRY"}`;
  }
  if (name === "get_time") return "Saate ve tarihe baktı";
  if (name === "get_system_status") return "Sistem durumuna baktı";
  if (name === "media_control") {
    const action = str("action");
    return action ? `Medyayı kontrol etti: ${action}` : "Medyayı kontrol etti";
  }
  if (name === "quick_note") return "Not aldı";
  if (name === "memory") {
    const action = str("action");
    return /search|get|list/i.test(action) ? "Hafızada aradı" : "Hafızayı güncelledi";
  }
  if (name === "skill_view") {
    const skill = str("name") || str("skill");
    return skill ? `Skill okudu: ${stepBasename(skill)}` : "Skill okudu";
  }
  if (name === "cron") return "Zamanlanmış iş yönetti";
  if (name === "settings") return "Ayarları güncelledi";
  if (name === "delegate_task") {
    const role = str("role");
    return role ? `Görevi devretti: ${role}` : "Görev devretti";
  }
  return tool.name || "Araç";
}

/** Grubun toplam süresi: ilk başlangıçtan son bitişe kadar (ms); veri yoksa null. */
export function toolGroupDuration(
  tools: Array<Pick<UiToolCall, "startedAt" | "endedAt">>,
): number | null {
  const starts = tools.map((t) => t.startedAt).filter((v): v is number => typeof v === "number");
  const ends = tools.map((t) => t.endedAt).filter((v): v is number => typeof v === "number");
  if (ends.length === 0 || starts.length === 0) return null;
  return Math.max(0, Math.max(...ends) - Math.min(...starts));
}
