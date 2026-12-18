import { CronStore, cronFilePath, formatCronList, parseSchedule, type UlaqConfig } from "@ulaq/core";

export interface CronAddArgs {
  schedule?: string;
  prompt?: string;
  script?: string;
  name?: string;
  model?: string;
  cwd?: string;
  error?: string;
}

export const CRON_HELP = `ulaq cron — zamanlanmış görevler (~/.ulaq/cron.json)

Kullanım:
  ulaq cron list                             Görevleri listele
  ulaq cron add <zamanlama> <prompt...>      LLM görevi ekle (aynı agent döngüsünden geçer)
  ulaq cron add <zamanlama> --script "komut" Script modu: tokensız, komutu çalıştırır, sonucu oturum olarak kaydeder
  ulaq cron remove <id>                      Görevi kaldır (id öneki yeter)

Zamanlamalar: "30dk", "2sa", "1g", "her gun 09:00" veya 5 alanlı cron ifadesi ("*/15 * * * *").

Seçenekler:
  --schedule <ifade>   Zamanlamayı bayrakla ver
  --prompt <metin>     LLM görevi
  --script <komut>     Script görevi
  --name <ad>          Kısa ad
  --model <id>         Prompt görevi için model
  --cwd <klasör>       Çalışma klasörü`;

export function parseCronAddArgs(args: string[]): CronAddArgs {
  const out: CronAddArgs = {};
  const positionals: string[] = [];
  const valueFlags = new Set(["--schedule", "--prompt", "--script", "--name", "--model", "--cwd"]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (valueFlags.has(arg)) {
      const value = args[i + 1];
      if (value === undefined) {
        out.error = `${arg} bir değer bekliyor`;
        return out;
      }
      i += 1;
      (out as any)[arg.slice(2)] = value;
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      const flag = arg.slice(0, idx);
      if (!valueFlags.has(flag)) {
        out.error = `Bilinmeyen seçenek: ${flag}`;
        return out;
      }
      (out as any)[flag.slice(2)] = arg.slice(idx + 1);
    } else if (arg.startsWith("-") && arg !== "-") {
      out.error = `Bilinmeyen seçenek: ${arg}`;
      return out;
    } else {
      positionals.push(arg);
    }
  }

  if (!out.schedule && positionals.length > 0) out.schedule = positionals.shift();
  if (positionals.length > 0) {
    if (out.prompt || out.script) {
      out.error = `Beklenmeyen argüman: ${positionals.join(" ")}`;
      return out;
    }
    out.prompt = positionals.join(" ");
  }
  return out;
}

export async function runCronCli(
  config: UlaqConfig,
  rest: string[],
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  const sub = rest[0] ?? "list";
  const store = new CronStore(cronFilePath(config));

  if (sub === "help" || sub === "--help" || sub === "-h") {
    log(CRON_HELP);
    return 0;
  }
  if (sub === "list") {
    log(formatCronList(store.list()));
    return 0;
  }
  if (sub === "remove" || sub === "rm") {
    const id = rest[1];
    if (!id) {
      err("Kullanım: ulaq cron remove <id>");
      return 1;
    }
    const removed = store.remove(id);
    if (!removed) {
      err(`Görev bulunamadı: ${id}`);
      return 1;
    }
    log(`Kaldırıldı: ${removed.id} (${removed.name ?? removed.prompt ?? removed.script ?? ""})`);
    return 0;
  }
  if (sub === "add") {
    const parsed = parseCronAddArgs(rest.slice(1));
    if (parsed.error) {
      err(`Hata: ${parsed.error}`);
      return 1;
    }
    if (!parsed.schedule) {
      err("Kullanım: ulaq cron add <zamanlama> <prompt...> | --script <komut>");
      return 1;
    }
    try {
      parseSchedule(parsed.schedule);
    } catch (e) {
      err(`Hata: ${(e as Error).message}`);
      return 1;
    }
    try {
      const job = store.add({
        schedule: parsed.schedule,
        prompt: parsed.prompt,
        script: parsed.script,
        name: parsed.name,
        model: parsed.model,
        cwd: parsed.cwd,
      });
      log(
        `Eklendi: ${job.id} · ${job.schedule} · ${job.prompt ? "prompt" : "script"}: ${(
          job.name ?? job.prompt ?? job.script ?? ""
        ).slice(0, 80)}`,
      );
      return 0;
    } catch (e) {
      err(`Hata: ${(e as Error).message}`);
      return 1;
    }
  }
  err(`Bilinmeyen cron komutu: ${sub}. Alt komutlar: list, add, remove`);
  return 1;
}
