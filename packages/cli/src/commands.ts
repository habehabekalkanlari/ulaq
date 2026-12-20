import { ApiError, UlaqClient } from "./client";
import { firstLine, formatBotStatuses, formatToolCall } from "./format";

export interface CommandIO {
  out(text: string): void;
  err(text: string): void;
}

export const defaultIO: CommandIO = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

/** Sunucu kapalıyken anlaşılır Türkçe hata (stack trace yok). */
export function formatRemoteError(err: unknown, baseUrl: string): string {
  if (err instanceof ApiError) {
    if (err.status === 0) {
      return `Ulaq sunucusuna bağlanılamadı (${baseUrl}). Sunucu kapalı olabilir; \`ulaq serve\` ile başlatın veya ULAQ_URL değerini kontrol edin.`;
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function fail(err: unknown, baseUrl: string, io: CommandIO): number {
  io.err(`Hata: ${formatRemoteError(err, baseUrl)}\n`);
  return 1;
}

export async function durumCommand(
  client: UlaqClient,
  io: CommandIO = defaultIO,
): Promise<number> {
  try {
    const [bots, approvals] = await Promise.all([
      client.listBots(),
      client.listApprovals(),
    ]);
    io.out(`${formatBotStatuses(bots, approvals)}\n`);
    return 0;
  } catch (err) {
    return fail(err, client.baseUrl, io);
  }
}

export async function onaylaCommand(
  client: UlaqClient,
  id: string,
  opts: { remember?: boolean } = {},
  io: CommandIO = defaultIO,
): Promise<number> {
  try {
    const decision = opts.remember
      ? { approved: true, remember: true }
      : { approved: true };
    await client.approve(id, decision);
    io.out(`Onay verildi: ${id}${opts.remember ? " (bu oturum için hatırlanacak)" : ""}\n`);
    return 0;
  } catch (err) {
    return fail(err, client.baseUrl, io);
  }
}

export async function reddetCommand(
  client: UlaqClient,
  id: string,
  io: CommandIO = defaultIO,
): Promise<number> {
  try {
    await client.approve(id, { approved: false });
    io.out(`Reddedildi: ${id}\n`);
    return 0;
  } catch (err) {
    return fail(err, client.baseUrl, io);
  }
}

export interface RunBotOptions {
  bot: string;
  task: string;
  autoApprove?: boolean;
  model?: string;
  sessionId?: string;
}

/** `ulaq run <bot> "<görev>"`: botu sunucu üzerinden çalıştırır ve akışı yazar. */
export async function runBotCommand(
  client: UlaqClient,
  opts: RunBotOptions,
  io: CommandIO = defaultIO,
): Promise<number> {
  let lineOpen = false;
  let exitCode = 0;
  const write = (text: string) => {
    if (!text) return;
    io.out(text);
    lineOpen = !text.endsWith("\n");
  };
  const line = (text: string) => {
    if (lineOpen) {
      io.out("\n");
      lineOpen = false;
    }
    io.out(`${text}\n`);
  };

  try {
    await client.streamChat(
      {
        message: opts.task,
        botId: opts.bot,
        autoApprove: opts.autoApprove === true,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      },
      (ev) => {
        switch (ev.type) {
          case "text_delta":
            write(typeof ev.text === "string" ? ev.text : "");
            break;
          case "reasoning_delta":
            break;
          case "tool_call_start":
            line(`[tool] ${formatToolCall(ev.name ?? "tool", ev.args ?? {})}`);
            break;
          case "tool_result": {
            const mark = ev.isError ? "✗" : "✓";
            const detail = ev.summary ?? firstLine(String(ev.output ?? ""), 140);
            line(`  ${mark} ${detail}`);
            break;
          }
          case "approval_request":
            line(`Onay gerekiyor (${ev.id}): ${ev.description ?? ev.tool ?? "araç çağrısı"}`);
            line(`  → onaylamak için: ulaq onayla ${ev.id}`);
            line(`  → reddetmek için: ulaq reddet ${ev.id}`);
            break;
          case "approval_resolved":
            line(`  onay ${ev.approved ? "verildi" : "reddedildi"} (${ev.id})`);
            break;
          case "error":
            line(`Hata: ${ev.message ?? "bilinmeyen hata"}`);
            exitCode = 1;
            break;
          case "done":
            if (lineOpen) {
              io.out("\n");
              lineOpen = false;
            }
            if (ev.stopReason === "max_turns") {
              io.out(`(tur bütçesi doldu: ${ev.turns ?? 0} tur)\n`);
            } else if (ev.stopReason === "aborted") {
              io.out("(iptal edildi)\n");
            }
            break;
          default:
            break;
        }
      },
    );
    if (lineOpen) io.out("\n");
    return exitCode;
  } catch (err) {
    if (lineOpen) {
      io.out("\n");
      lineOpen = false;
    }
    return fail(err, client.baseUrl, io);
  }
}
