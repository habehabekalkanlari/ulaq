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
