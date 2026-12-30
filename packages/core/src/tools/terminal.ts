import { resolve } from "node:path";
import { sandboxEnabled, scanCommand } from "../sandbox";
import type { ToolDef, ToolResult } from "../types";

const MAX_OUTPUT = 30000;

/** terminal tool: komut çalıştırır; onay zorunluluğu agent döngüsünde uygulanır. */
export const terminalTool: ToolDef = {
  name: "terminal",
  description:
    "Run a shell command on the local machine with bash -lc. Requires explicit user approval before execution. Returns exit code, stdout and stderr.",
  requiresApproval: true,
  sandbox(args, ctx) {
    if (!sandboxEnabled(ctx.config)) return null;
    const cwd = args.cwd ? resolve(ctx.cwd, String(args.cwd)) : ctx.cwd;
    return scanCommand(String(args.command ?? ""), {
      cwd,
      projectRoot: ctx.config.cwd ?? ctx.cwd,
      home: ctx.config.home,
      mode: ctx.config.sandbox?.mode ?? "normal",
    });
  },
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Çalıştırılacak bash komutu" },
      cwd: { type: "string", description: "Çalışma klasörü (varsayılan: oturum klasörü)" },
      timeout_ms: {
        type: "integer",
        description: "Zaman aşımı milisaniye (varsayılan config terminal_timeout_ms, en fazla 120000)",
      },
    },
    required: ["command"],
  },
  async execute(args, ctx): Promise<ToolResult> {
    const command = String(args.command ?? "").trim();
    if (!command) return { output: "Boş komut.", isError: true };
    const cwd = args.cwd ? resolve(ctx.cwd, String(args.cwd)) : ctx.cwd;
    const configured = Number(ctx.config?.terminalTimeoutMs) || 30000;
    const requested = args.timeout_ms !== undefined ? Number(args.timeout_ms) : configured;
    const timeoutMs = Math.min(120000, Math.max(1000, requested || configured));

    // Sandbox: agent döngüsü ayrıca tarar; tool doğrudan çağrılırsa da güvenli kal.
    if (ctx.config && sandboxEnabled(ctx.config)) {
      const scan = scanCommand(command, {
        cwd,
        projectRoot: ctx.config.cwd ?? ctx.cwd,
        home: ctx.config.home,
        mode: ctx.config.sandbox?.mode ?? "normal",
      });
      if (scan.verdict === "deny") {
        return {
          output: `Sandbox komutu engelledi: ${scan.reason}`,
          isError: true,
          summary: `sandbox engelledi: ${command.slice(0, 60)}`,
        };
      }
      if (scan.verdict === "ask" && ctx.sandboxApproved !== true) {
        return {
          output: `Sandbox onayı gerekli: ${scan.reason}. Komut çalıştırılmadı.`,
          isError: true,
          summary: "sandbox onayı gerekli",
        };
      }
    }

    if (ctx.signal?.aborted) return { output: "İptal edildi.", isError: true };

    const proc = Bun.spawn(["bash", "-lc", command], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const onAbort = () => proc.kill();
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", onAbort);

    const truncate = (s: string) =>
      s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + "\n… (çıktı kısaltıldı)" : s;

    const sections: string[] = [`exit_code: ${exitCode}`];
    if (timedOut) sections.push(`(zaman aşımı: ${timeoutMs}ms, komut sonlandırıldı)`);
    if (stdout.trim()) sections.push(`stdout:\n${truncate(stdout.trimEnd())}`);
    if (stderr.trim()) sections.push(`stderr:\n${truncate(stderr.trimEnd())}`);
    return {
      output: sections.join("\n"),
      isError: exitCode !== 0 || timedOut,
      summary: `$ ${command.length > 80 ? command.slice(0, 79) + "…" : command} → çıkış ${exitCode}${
        timedOut ? " (zaman aşımı)" : ""
      }`,
    };
  },
};
