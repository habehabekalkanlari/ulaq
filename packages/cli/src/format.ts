import type { SearchResult, SessionSummary } from "@ulaq/core";

export function maskKey(key: string | undefined | null): string {
  if (!key) return "(boş)";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 3)}…${key.slice(-2)} (${key.length} karakter)`;
}

export function formatDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function formatSessionList(sessions: SessionSummary[]): string {
  if (sessions.length === 0) return "Henüz oturum yok. `ulaq` ile yeni bir sohbet başlatın.";
  const lines = ["ID       MESAJ  GÜNCELLENDİ          BAŞLIK"];
  for (const s of sessions) {
    lines.push(
      `${shortId(s.id).padEnd(8)} ${String(s.message_count).padStart(5)}  ${formatDate(s.updated_at)}  ${s.title}`,
    );
  }
  return lines.join("\n");
}

export function formatSearchResults(query: string, results: SearchResult[]): string {
  if (results.length === 0) return `"${query}" için sonuç bulunamadı.`;
  const blocks = results.map((r) => {
    const clean = r.snippet.replace(/<\/?mark>/g, "");
    return `[${shortId(r.session_id)}] ${r.session_title} · ${r.role} · ${formatDate(r.created_at)}\n  ${clean}`;
  });
  return `${results.length} sonuç ("${query}"):\n\n${blocks.join("\n\n")}`;
}

export function formatModelList(
  models: { id: string; label: string }[],
  current: string,
): string {
  return models
    .map((m) => `${m.id === current ? "*" : " "} ${m.id}${m.label && m.label !== m.id ? ` — ${m.label}` : ""}`)
    .join("\n");
}

export function formatToolCall(name: string, args: Record<string, unknown>): string {
  let argText = JSON.stringify(args);
  if (argText === "{}") argText = "";
  if (argText.length > 160) argText = argText.slice(0, 159) + "…";
  return `[tool] ${name}${argText ? " " + argText : ""}`;
}

export function firstLine(text: string, max = 160): string {
  const line = (text.split("\n").find((l) => l.trim().length > 0) ?? "").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function parseApprovalAnswer(answer: string): { approved: boolean; remember?: boolean } {
  const a = answer.trim().toLowerCase();
  if (["e", "evet", "y", "yes"].includes(a)) return { approved: true };
  if (["t", "tümü", "hepsi", "a", "always"].includes(a)) return { approved: true, remember: true };
  return { approved: false };
}
