import { ApiError, UlaqClient } from "./client";
import { AgentDisplay, displayHost, resolveTty } from "./agent-ui/display";
import { formatBotStatuses } from "./format";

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

/** `run` için çıktı modu; verilmezse yalnızca gerçek stdout TTY sayılır (captureIo hep düz metin). */
export interface RunCommandUi {
  tty?: boolean;
}

/**
 * `ulaq run <bot> "<görev>"`: botu sunucu üzerinden çalıştırır ve akışı yazar.
 * TTY'de cli-kit spinner'ları + alt agent ağacı, görev sonunda fiş; pipe/CI'de düz satırlar + fiş.
 */
export async function runBotCommand(
  client: UlaqClient,
  opts: RunBotOptions,
  io: CommandIO = defaultIO,
  ui: RunCommandUi = {},
): Promise<number> {
  const tty = ui.tty ?? (io === defaultIO && resolveTty(process.stdout));
  const display = new AgentDisplay(displayHost(io.out, tty), {
    approvalLines: (ev) => [
      `  → onaylamak için: ulaq onayla ${ev.id}`,
      `  → reddetmek için: ulaq reddet ${ev.id}`,
    ],
  });
  display.startRun({ bot: opts.bot });

  try {
    await client.streamChat(
      {
        message: opts.task,
        botId: opts.bot,
        autoApprove: opts.autoApprove === true,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      },
      (ev) => display.onEvent(ev),
    );
    display.finish();
    return display.hadError ? 1 : 0;
  } catch (err) {
    display.finish();
    return fail(err, client.baseUrl, io);
  }
}
