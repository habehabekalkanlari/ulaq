import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { SandboxMode, UlaqConfig } from "./config";

export type SandboxVerdict = "allow" | "ask" | "deny";

export interface SandboxResult {
  verdict: SandboxVerdict;
  reason: string;
}

export interface SandboxScanOptions {
  cwd?: string;
  projectRoot?: string;
  /** İzinli yazma/silme kökü (~/.ulaq). */
  home?: string;
  mode?: SandboxMode;
}

/** sandbox.enabled varsayılan true; yalnızca açıkça false ise kapalıdır. */
export function sandboxEnabled(config: Pick<UlaqConfig, "sandbox">): boolean {
  return config.sandbox?.enabled !== false;
}

function stripQuotes(token: string): string {
  return token.replace(/^["']+|["']+$/g, "");
}

/** Komutu kabuk segmentlerine ve kaba token'lara böler (tırnak farkındalığıyla). */
function shellTokens(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

function segments(command: string): string[] {
  return command.split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter(Boolean);
}

const ROOT_HOME_TARGETS = new Set([
  "/",
  "/*",
  "/.",
  "~",
  "~/",
  "~/*",
  "$HOME",
  "${HOME}",
  "$HOME/",
  "${HOME}/",
  "/home",
  "/home/",
]);

/** `rm` ile kök ev dizini silme girişimi (rm -rf / veya ~). */
function isRmRecursiveForceOnRoot(command: string): boolean {
  for (const seg of segments(command)) {
    const m = /^(?:\S*\/)?rm\s+(.*)$/.exec(seg);
    if (!m) continue;
    const tokens = shellTokens(m[1]);
    let recursive = false;
    let force = false;
    let noPreserveRoot = false;
    const targets: string[] = [];
    for (const t of tokens) {
      if (t === "--") continue;
      if (t.startsWith("--")) {
        if (t === "--recursive") recursive = true;
        if (t === "--force") force = true;
        if (t === "--no-preserve-root") noPreserveRoot = true;
        continue;
      }
      if (t.startsWith("-") && t.length > 1) {
        if (/[rR]/.test(t)) recursive = true;
        if (/f/.test(t)) force = true;
        continue;
      }
      targets.push(stripQuotes(t));
    }
    if (!recursive || !force) continue;
    if (targets.some((t) => ROOT_HOME_TARGETS.has(t))) return true;
    if (noPreserveRoot && targets.includes("/")) return true;
  }
  return false;
}

const CURL_WGET_PIPE_SHELL =
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i;
const CURL_WGET_PIPE_INTERP =
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:python[0-9.]*|perl|ruby|node)\b/i;
const SHELL_SUBST_CURL =
  /(?:ba|z|da|k)?sh\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/i;
const SHELL_PROC_SUB_CURL =
  /(?:ba|z|da|k)?sh\s+<\(\s*(?:curl|wget)\b/i;

// .env, .env.local, id_rsa, ~/.ssh gibi gizli dosya erişimi (process.env gibi ifadeler hariç).
const SECRET_PATH_RE =
  /(?:^|[\s'"=<>|;&(`])(?:[^\s'"()|;&<>`]*\/)?(?:\.env(?:\.[A-Za-z0-9_-]+)?|id_rsa|id_ed25519)(?=$|[\s'"|;&<>`),])/;
const SSH_PATH_RE =
  /(?:^|[\s'"=<>|;&(`])(?:[^\s'"()|;&<>`]*\/)?\.ssh(?=$|[\s/'"|;&<>`),])/;

const SUDO_RE = /(?:^|[;&|(]\s*)(?:\S*\/)?sudo\b/;
const CHMOD_777_RE = /\bchmod\b[^\n;&|]*\s(?:0?777|0777)\b/;
const DD_DEV_RE = /\bdd\b[^\n;&|]*\bof=\/dev\//;
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{|\w+\s*\(\s*\)\s*\{[^}]*\|\s*\w+[^}]*&\s*\}/;

/** DENY kalıplarını sırayla uygular; eşleşen ilk kuralın sebebini döndürür. */
function matchDeny(command: string): string | null {
  if (FORK_BOMB_RE.test(command)) return "fork bomb tespit edildi";
  if (isRmRecursiveForceOnRoot(command)) return "rm -rf / veya ~ (kök/ev dizini silme)";
  if (
    CURL_WGET_PIPE_SHELL.test(command) ||
    CURL_WGET_PIPE_INTERP.test(command) ||
    SHELL_SUBST_CURL.test(command) ||
    SHELL_PROC_SUB_CURL.test(command)
  ) {
    return "curl/wget çıktısını shell'e pipe etme";
  }
  if (SECRET_PATH_RE.test(command) || SSH_PATH_RE.test(command)) {
    return ".env / id_rsa / .ssh gibi gizli dosyalara erişim";
  }
  if (SUDO_RE.test(command)) return "sudo kullanımı";
  if (CHMOD_777_RE.test(command)) return "chmod 777 (herkese açık izin)";
  if (DD_DEV_RE.test(command)) return "diske ham yazma (dd of=/dev/...)";
  return null;
}

function expandHomePath(token: string): string {
  const s = stripQuotes(token);
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  if (/^\$\{?HOME\}?(\/|$)/.test(s)) {
    const rest = s.replace(/^\$\{?HOME\}?/, "").replace(/^\/+/, "");
    return join(homedir(), rest);
  }
  return s;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** proje kökü / ~/.ulaq dışına rm, rmdir veya mv hedefi var mı? */
function outsideDeleteOrMove(
  command: string,
  env: { cwd: string; projectRoot: string; home: string },
): string | null {
  const roots = [resolve(env.projectRoot), resolve(env.home)];
  if (resolve(env.cwd) !== resolve(env.projectRoot)) roots.push(resolve(env.cwd));
  for (const seg of segments(command)) {
    const m = /^(?:(\S*\/)?(rm|rmdir|mv))\s+(.*)$/.exec(seg);
    if (!m) continue;
    const cmdName = m[2];
    const targets = shellTokens(m[3]).filter((t) => !t.startsWith("-"));
    for (const rawTarget of targets) {
      const abs = resolve(env.cwd, expandHomePath(rawTarget));
      if (!roots.some((r) => isWithin(r, abs))) return `${cmdName} hedefi: ${abs}`;
    }
  }
  return null;
}

/** ASK kalıplarını sırayla uygular; eşleşen ilk kuralın sebebini döndürür. */
function matchAsk(
  command: string,
  env: { cwd: string; projectRoot: string; home: string },
): string | null {
  const outside = outsideDeleteOrMove(command, env);
  if (outside) return `proje/~/.ulaq dışına silme veya taşıma (${outside})`;
  if (/\b(?:pacman|paru|yay)\b[^\n;&|]*\s(?:-Syu|-Syyu|-S\b|--sync\b)/.test(command)) {
    return "paket kurulumu (pacman/paru/yay)";
  }
  if (/\bnpm\s+(?:install|i|add)\b[^\n;&|]*\s(?:-g|--global)\b/.test(command)) {
    return "global paket kurulumu (npm -g)";
  }
  if (/\b(?:pnpm|yarn|bun)\s+(?:add|install|global)\b[^\n;&|]*\s(?:-g|--global)\b/.test(command)) {
    return "global paket kurulumu";
  }
  if (/\bgit\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?\b|\s-f\b)/.test(command)) {
    return "git push --force";
  }
  if (/\bsystemctl\s+(?:stop|restart|disable|mask|kill|reload)\b/.test(command)) {
    return "servis durdurma (systemctl)";
  }
  if (/\b(?:pkill|killall)\b/.test(command)) return "süreç sonlandırma (pkill/killall)";
  return null;
}

/**
 * Komutu sandbox kurallarıyla tarar:
 * - deny: asla çalıştırılmaz (rm -rf /|~, curl|sh, .env/.ssh okuma, sudo, chmod 777, dd of=/dev/, fork bomb),
 * - ask: mevcut onay sistemine düşer (proje dışı rm/mv, paket kurma, git push --force, servis durdurma),
 * - allow: normal çalışır. strict modda ask kalıpları da deny olur.
 */
export function scanCommand(command: string, opts: SandboxScanOptions = {}): SandboxResult {
  const raw = String(command ?? "").trim();
  if (!raw) return { verdict: "allow", reason: "" };
  const mode: SandboxMode = opts.mode === "strict" ? "strict" : "normal";
  const cwd = resolve(opts.cwd ?? process.cwd());
  const projectRoot = resolve(opts.projectRoot ?? cwd);
  const home = resolve(opts.home ?? join(homedir(), ".ulaq"));

  const deny = matchDeny(raw);
  if (deny) return { verdict: "deny", reason: deny };

  const ask = matchAsk(raw, { cwd, projectRoot, home });
  if (ask) {
    if (mode === "strict") return { verdict: "deny", reason: `strict mod: ${ask}` };
    return { verdict: "ask", reason: ask };
  }
  return { verdict: "allow", reason: "" };
}

/**
 * Yazma sınırı: hedef yalnızca proje kökü, ~/.ulaq (ve oturum cwd'si) altında olabilir;
 * dışı normal modda ask, strict modda deny olur.
 */
export function checkWritePath(target: string, opts: SandboxScanOptions = {}): SandboxResult {
  const raw = String(target ?? "").trim();
  if (!raw) return { verdict: "allow", reason: "" };
  const mode: SandboxMode = opts.mode === "strict" ? "strict" : "normal";
  const cwd = resolve(opts.cwd ?? process.cwd());
  const projectRoot = resolve(opts.projectRoot ?? cwd);
  const home = resolve(opts.home ?? join(homedir(), ".ulaq"));
  const abs = resolve(cwd, raw);
  const roots = [projectRoot, home];
  if (cwd !== projectRoot) roots.push(cwd);
  if (roots.some((root) => isWithin(root, abs))) return { verdict: "allow", reason: "" };
  const reason = `proje kökü ve ~/.ulaq dışına yazma: ${abs}`;
  if (mode === "strict") return { verdict: "deny", reason: `strict mod: ${reason}` };
  return { verdict: "ask", reason };
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export function isLocalHostname(hostname: string): boolean {
  const h = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
  return LOCAL_HOSTNAMES.has(h) || h.endsWith(".localhost");
}

/**
 * Tarayıcı URL güvenliği: yalnızca http/https kabul edilir (diğerleri deny);
 * localhost/127.0.0.1 gibi yerel adresler ask (strict'te deny) olur.
 */
export function checkBrowserUrl(rawUrl: string, opts: SandboxScanOptions = {}): SandboxResult {
  const raw = String(rawUrl ?? "").trim();
  if (!raw) return { verdict: "deny", reason: "URL boş" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { verdict: "deny", reason: `Geçersiz URL: ${raw}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { verdict: "deny", reason: "Yalnızca http/https URL'leri açılabilir." };
  }
  const mode: SandboxMode = opts.mode === "strict" ? "strict" : "normal";
  if (isLocalHostname(parsed.hostname)) {
    const reason = `yerel adres (${parsed.hostname}) — localhost/127.0.0.1 onay gerektirir`;
    if (mode === "strict") return { verdict: "deny", reason: `strict mod: ${reason}` };
    return { verdict: "ask", reason };
  }
  return { verdict: "allow", reason: "" };
}
