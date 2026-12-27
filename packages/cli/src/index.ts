#!/usr/bin/env bun
import {
  loadConfig,
  McpManager,
  SessionStore,
  startServer,
  TelegramGateway,
  type UlaqConfig,
  type UlaqServer,
} from "@ulaq/core";
import { join } from "node:path";
import { HELP_TEXT, parseArgs, type ParsedArgs } from "./args";
import { ApiError, UlaqClient } from "./client";
import {
  durumCommand,
  onaylaCommand,
  reddetCommand,
  runBotCommand,
} from "./commands";
import { runCronCli } from "./cron-cli";
import { runEvolutionCli } from "./evolution-cli";
import { runMemoryCli } from "./memory-cli";
import { runSandboxCli } from "./sandbox-cli";
import { runMcpCli } from "./mcp-cli";
import { resolveServerAddress } from "./server-url";
import { LineReader } from "./line-reader";
import {
  firstLine,
  formatModelList,
  formatSearchResults,
  formatSessionList,
  formatToolCall,
  maskKey,
  parseApprovalAnswer,
  shortId,
} from "./format";

const VERSION = "0.1.0";

const CHAT_COMMANDS = `/help   komutları göster
/new   yeni sohbet başlat
/sessions   oturumları listele
/session <id>   oturuma geç (id öneki yeter)
/search <sorgu>   geçmişte ara
/model [id]   modeli göster / değiştir
/auto   terminal otomatik onayını aç/kapat
/exit   çık`;

function printConfig(config: UlaqConfig): void {
  const lines = [
    "Ulaq yapılandırması",
    `  home:       ${config.home}`,
    `  cwd:        ${config.cwd}`,
    `  base_url:   ${config.base_url}`,
    `  api_key:    ${maskKey(config.api_key)}`,
    `  model:      ${config.model}`,
    `  port:       ${config.port}`,
    `  maxTurns:   ${config.maxTurns}`,
    `  subagent:   ${config.subagentMaxTurns} tur`,
    `  terminal:   ${config.terminalTimeoutMs} ms`,
    `  onay:       ${config.approvalMode}`,
    `  skillsDirs: ${config.skillsDirs.join(", ")}`,
    "  models:",
    ...config.models.map(
      (m) =>
        `    - ${m.id}${m.label ? ` (${m.label})` : ""} → ${m.base_url} · model=${m.model ?? m.id}`,
    ),
  ];
  if (config.searchUrl) lines.push(`  search_url: ${config.searchUrl}`);
  lines.push(`  learning:   ${config.learning}`);
  lines.push(`  context:    limit=${config.contextLimit} eşik=${config.compactionThreshold}`);
  if (config.fallback.length > 0) lines.push(`  fallback:   ${config.fallback.join(" → ")}`);
  if (config.mcpServers.length > 0) {
    lines.push("  mcp_servers:");
    for (const s of config.mcpServers) {
      lines.push(`    - ${s.name}: ${s.command} ${s.args.join(" ")}`.trimEnd());
    }
  }
  console.log(lines.join("\n"));
}

/** Çalışan sunucuyu kullanır; yoksa bu süreçte core sunucusunu başlatır. */
async function runGateway(config: UlaqConfig): Promise<void> {
  const store = new SessionStore(join(config.home, "ulaq.db"));
  let mcp: McpManager | undefined;
  try {
    const mcpManager = new McpManager(config.mcpServers, { home: config.home });
    await mcpManager.connectAll();
    mcp = mcpManager;
    const gateway = new TelegramGateway({
      config,
      store,
      extraTools: mcpManager.toolDefs(),
    });
    const onSignal = () => gateway.stop();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    console.log("Telegram gateway çalışıyor. Durdurmak için Ctrl+C");
    console.log(`  izinli kullanıcılar: ${config.telegram?.allowedUsers.join(", ") ?? ""}`);
    await gateway.start();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  } finally {
    mcp?.close();
    store.close();
  }
}

async function ensureServer(
  config: UlaqConfig,
  portOverride?: number,
  serverFlag?: string,
): Promise<{ client: UlaqClient; local?: UlaqServer }> {
  if (serverFlag) return { client: new UlaqClient(serverFlag) };
  const envUrl = process.env.ULAQ_URL?.trim();
  if (envUrl) return { client: new UlaqClient(envUrl.replace(/\/+$/, "")) };
  const port = portOverride ?? config.port;
  if (port > 0) {
    const probe = new UlaqClient(`http://127.0.0.1:${port}`);
    try {
      const health = await probe.health();
      if (health?.ok) return { client: probe };
    } catch {
      /* sunucu yok, yerelde başlat */
    }
  }
  const local = startServer({ config, port });
  return { client: new UlaqClient(local.url), local };
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

async function runServe(config: UlaqConfig, flags: ParsedArgs["flags"]): Promise<void> {
  const s = startServer({ config, port: flags.port });
  console.log(`Ulaq sunucusu çalışıyor: ${s.url}`);
  console.log(`  model: ${config.model} (${config.base_url})`);
  console.log(`  veri:  ${config.home}`);
  console.log("  Kapatmak için Ctrl+C");
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      s.stop();
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function listSessionsCmd(client: UlaqClient): Promise<void> {
  console.log(formatSessionList(await client.listSessions()));
}

async function searchCmd(client: UlaqClient, rest: string[]): Promise<void> {
  const query = rest.join(" ").trim();
  if (!query) {
    console.error("Kullanım: ulaq search <sorgu>");
    process.exitCode = 1;
    return;
  }
  console.log(formatSearchResults(query, await client.search(query)));
}

async function runChat(
  config: UlaqConfig,
  flags: ParsedArgs["flags"],
  rest: string[],
): Promise<void> {
  const { client, local } = await ensureServer(config, flags.port, flags.server);
  const info = await client.getConfig();
  let currentModel = info.defaultModel;
  if (flags.model) {
    if (info.models.some((m) => m.id === flags.model)) {
      currentModel = flags.model;
    } else {
      console.error(
        `Uyarı: "${flags.model}" tanımlı değil. Kullanılabilir: ${info.models.map((m) => m.id).join(", ")}`,
      );
    }
  }
  let sessionId: string | null = flags.session ?? null;
  if (sessionId) {
    try {
      const detail = await client.getSession(sessionId);
      console.log(`Oturuma devam: ${detail.session.title} [${shortId(sessionId)}]`);
      currentModel = detail.session.model || currentModel;
    } catch (err) {
      console.error(`Oturum bulunamadı: ${describeError(err)}`);
      sessionId = null;
    }
  }
  let autoApprove = flags.yes;
  const isTty = Boolean(process.stdout.isTTY);
  const dim = (s: string) => (isTty ? `\x1b[2m${s}\x1b[0m` : s);

  const reader = new LineReader(process.stdin);
  const ask = (prompt: string) => reader.next(prompt);

  console.log(
    `Ulaq ${VERSION} · model: ${currentModel} · sunucu: ${client.baseUrl}${autoApprove ? " · oto-onay AÇIK" : ""}`,
  );
  console.log("Yazmaya başlayın. Komutlar için /help, çıkmak için /exit.");

  const sendMessage = async (message: string): Promise<void> => {
    let reasoningShown = false;
    let textShown = false;
    const endLine = () => {
      if (reasoningShown || textShown) {
        process.stdout.write("\n");
        reasoningShown = false;
        textShown = false;
      }
    };

    try {
      await client.streamChat(
        { sessionId, message, model: currentModel, autoApprove },
        async (ev) => {
          switch (ev.type) {
            case "session":
              if (!sessionId) sessionId = ev.sessionId;
              break;
            case "reasoning_delta":
              if (!reasoningShown) {
                process.stdout.write(dim("düşünüyor… "));
                reasoningShown = true;
              }
              process.stdout.write(dim(ev.text));
              break;
            case "text_delta":
              if (reasoningShown && !textShown) {
                process.stdout.write("\n");
                reasoningShown = false;
              }
              process.stdout.write(ev.text);
              textShown = true;
              break;
            case "tool_call_start":
              endLine();
              process.stdout.write(dim(formatToolCall(ev.name, ev.args)) + "\n");
              break;
            case "approval_request": {
              const answer = await ask(
                `  Onay gerekiyor: ${ev.description}\n  [e]vet / [h]ayır / [t]üm oturum için evet: `,
              );
              const decision = answer === null ? { approved: false } : parseApprovalAnswer(answer);
              await client.approve(ev.id, decision);
              break;
            }
            case "tool_result": {
              const mark = ev.isError ? "✗" : "✓";
              const detail = ev.summary ?? firstLine(ev.output);
              process.stdout.write(dim(`  ${mark} ${detail}`) + "\n");
              break;
            }
            case "model_fallback":
              endLine();
              process.stdout.write(
                dim(`[model] ${ev.from} → ${ev.to} (${firstLine(ev.reason, 100)})`) + "\n",
              );
              break;
            case "context_compacted":
              endLine();
              process.stdout.write(
                dim(
                  `[context] ${ev.removed} eski mesaj ${
                    ev.summarized ? "özetlendi" : "çıkarıldı"
                  } (${ev.tokensBefore}→${ev.tokensAfter} token)`,
                ) + "\n",
              );
              break;
            case "subagent_start":
              endLine();
              process.stdout.write(
                dim(`[alt-agent:${ev.role}] başladı — ${firstLine(ev.task, 100)}`) + "\n",
              );
              break;
            case "subagent_progress":
              process.stdout.write(dim(`  [${ev.role}] ${ev.note}`) + "\n");
              break;
            case "subagent_done":
              process.stdout.write(
                dim(
                  `  [${ev.role}] ${ev.ok ? "tamamlandı" : "hata"} (${ev.turns} tur): ${firstLine(
                    ev.summary ?? ev.error ?? "",
                    140,
                  )}`,
                ) + "\n",
              );
              break;
            case "done":
              endLine();
              if (ev.stopReason === "max_turns") {
                process.stdout.write(dim(`(tur bütçesi doldu: ${ev.turns} tur)\n`));
              } else if (ev.stopReason === "aborted") {
                process.stdout.write(dim("(iptal edildi)\n"));
              }
              break;
            case "error":
              endLine();
              process.stdout.write(`Hata: ${ev.message}\n`);
              break;
            default:
              break;
          }
        },
      );
    } catch (err) {
      endLine();
      process.stdout.write(`Hata: ${describeError(err)}\n`);
    }
  };

  let oneShotDone = false;
  const handleCommand = async (line: string): Promise<"exit" | void> => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    switch (cmd) {
      case "/exit":
      case "/quit":
        return "exit";
      case "/help":
        console.log(CHAT_COMMANDS);
        return;
      case "/new":
        sessionId = null;
        console.log("Yeni sohbet başladı.");
        return;
      case "/sessions":
        await listSessionsCmd(client);
        return;
      case "/session": {
        const wanted = args[0];
        if (!wanted) {
          console.log("Kullanım: /session <id>");
          return;
        }
        const sessions = await client.listSessions();
        const match = sessions.find((s) => s.id === wanted || s.id.startsWith(wanted));
        if (!match) {
          console.log(`Oturum bulunamadı: ${wanted}`);
          return;
        }
        sessionId = match.id;
        console.log(`Oturuma geçildi: ${match.title} [${shortId(match.id)}]`);
        return;
      }
      case "/search": {
        const q = args.join(" ");
        if (!q) {
          console.log("Kullanım: /search <sorgu>");
          return;
        }
        console.log(formatSearchResults(q, await client.search(q)));
        return;
      }
      case "/model": {
        if (!args[0]) {
          console.log(formatModelList(info.models, currentModel));
          return;
        }
        if (!info.models.some((m) => m.id === args[0])) {
          console.log(
            `Bilinmeyen model: ${args[0]}. Kullanılabilir: ${info.models.map((m) => m.id).join(", ")}`,
          );
          return;
        }
        currentModel = args[0];
        console.log(`Model değiştirildi: ${currentModel}`);
        return;
      }
      case "/auto":
        autoApprove = !autoApprove;
        console.log(`Otomatik onay: ${autoApprove ? "AÇIK" : "KAPALI"}`);
        return;
      default:
        console.log(`Bilinmeyen komut: ${cmd}. /help yazın.`);
    }
  };

  if (rest.length > 0) {
    await sendMessage(rest.join(" "));
    if (flags.once) {
      reader.close();
      local?.stop();
      return;
    }
  }

  while (!oneShotDone) {
    const line = await ask("› ");
    if (line === null) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("/")) {
      const result = await handleCommand(trimmed);
      if (result === "exit") break;
      continue;
    }
    await sendMessage(trimmed);
  }

  reader.close();
  local?.stop();
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "cron") {
    const config = loadConfig();
    process.exitCode = await runCronCli(config, rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "evrim") {
    const config = loadConfig();
    process.exitCode = await runEvolutionCli(config, rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "hafiza" || rawArgs[0] === "hafıza") {
    const config = loadConfig();
    process.exitCode = await runMemoryCli(config, rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "sandbox") {
    const config = loadConfig();
    process.exitCode = await runSandboxCli(config, rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "mcp") {
    const config = loadConfig();
    process.exitCode = await runMcpCli(config, rawArgs.slice(1));
    return;
  }
  const args = parseArgs(rawArgs);
  if (args.error) {
    console.error(`Hata: ${args.error}\n`);
    console.error(HELP_TEXT);
    process.exitCode = 1;
    return;
  }
  if (args.command === "help") {
    console.log(HELP_TEXT);
    return;
  }
  if (args.command === "version") {
    console.log(`ulaq ${VERSION}`);
    return;
  }

  const config = loadConfig();

  if (args.command === "config") {
    printConfig(config);
    return;
  }

  if (args.command === "serve") {
    await runServe(config, args.flags);
    return;
  }

  if (args.command === "gateway") {
    try {
      await runGateway(config);
    } catch (err) {
      console.error(`Hata: ${describeError(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (
    args.command === "durum" ||
    args.command === "run" ||
    args.command === "onayla" ||
    args.command === "reddet"
  ) {
    const url = resolveServerAddress(config, args.flags);
    const client = new UlaqClient(url);
    if (args.command === "durum") {
      process.exitCode = await durumCommand(client);
      return;
    }
    if (args.command === "onayla") {
      const id = args.rest[0]?.trim();
      if (!id) {
        console.error("Kullanım: ulaq onayla <id>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await onaylaCommand(client, id, { remember: args.flags.remember });
      return;
    }
    if (args.command === "reddet") {
      const id = args.rest[0]?.trim();
      if (!id) {
        console.error("Kullanım: ulaq reddet <id>");
        process.exitCode = 1;
        return;
      }
      process.exitCode = await reddetCommand(client, id);
      return;
    }
    const bot = args.rest[0]?.trim();
    const task = args.rest.slice(1).join(" ").trim();
    if (!bot || !task) {
      console.error('Kullanım: ulaq run <bot> "<görev>"');
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runBotCommand(client, {
      bot,
      task,
      autoApprove: args.flags.yes,
      model: args.flags.model,
      sessionId: args.flags.session,
    });
    return;
  }

  if (args.command === "sessions" || args.command === "search") {
    const { client, local } = await ensureServer(config, args.flags.port, args.flags.server);
    try {
      if (args.command === "sessions") await listSessionsCmd(client);
      else await searchCmd(client, args.rest);
    } finally {
      local?.stop();
    }
    return;
  }

  await runChat(config, args.flags, args.rest);
}

main().catch((err) => {
  console.error(`Hata: ${describeError(err)}`);
  process.exit(1);
});
