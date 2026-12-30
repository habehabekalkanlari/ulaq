import { scanCommand, type UlaqConfig } from "@ulaq/core";

export const SANDBOX_HELP = `ulaq sandbox — komut güvenliği taraması (çalıştırmaz, sadece test eder)

Kullanım:
  ulaq sandbox test "<komut>"   Komutu tara: verdict (allow | ask | deny) + sebep basar

Kurallar:
  deny: rm -rf / veya ~, curl/wget | shell, .env/id_rsa/.ssh okuma, sudo, chmod 777,
        dd of=/dev/..., fork bomb
  ask : proje/~/.ulaq dışına rm/mv/rmdir, paket kurma (pacman/paru/npm -g),
        git push --force, servis durdurma (systemctl/pkill)
  strict modda ask kalıpları da deny olur (config: sandbox.mode)`;

export async function runSandboxCli(
  config: UlaqConfig,
  rest: string[],
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  const sub = rest[0] ?? "test";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    log(SANDBOX_HELP);
    return 0;
  }
  if (sub !== "test" && sub !== "tara") {
    err(`Bilinmeyen sandbox komutu: ${sub}. Alt komutlar: test`);
    return 1;
  }
  const command = rest.slice(1).join(" ").trim();
  if (!command) {
    err('Kullanım: ulaq sandbox test "<komut>"');
    return 1;
  }
  const result = scanCommand(command, {
    cwd: config.cwd,
    projectRoot: config.cwd,
    home: config.home,
    mode: config.sandbox?.mode ?? "normal",
  });
  log(`Verdict: ${result.verdict}`);
  log(`Sebep: ${result.reason || "-"}`);
  return 0;
}
