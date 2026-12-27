export interface ParsedArgs {
  command:
    | "chat"
    | "serve"
    | "sessions"
    | "search"
    | "config"
    | "help"
    | "version"
    | "cron"
    | "evrim"
    | "hafiza"
    | "sandbox"
    | "mcp"
    | "gateway"
    | "durum"
    | "run"
    | "onayla"
    | "reddet";
  rest: string[];
  flags: {
    yes: boolean;
    once: boolean;
    port?: number;
    model?: string;
    session?: string;
    server?: string;
    remember?: boolean;
  };
  error?: string;
}

const COMMANDS = new Set([
  "chat",
  "serve",
  "sessions",
  "search",
  "config",
  "help",
  "version",
  "cron",
  "evrim",
  "hafiza",
  "sandbox",
  "mcp",
  "gateway",
  "durum",
  "run",
  "onayla",
  "reddet",
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: ParsedArgs["flags"] = { yes: false, once: false };
  const rest: string[] = [];
  let command: ParsedArgs["command"] | undefined;
  let error: string | undefined;

  const takeValue = (i: number, name: string): [string | undefined, number] => {
    const v = argv[i + 1];
    if (v === undefined) {
      error = `${name} bir değer bekliyor`;
      return [undefined, i];
    }
    return [v, i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--once" || arg === "-1") {
      flags.once = true;
    } else if (arg === "--hatirla" || arg === "--remember") {
      flags.remember = true;
    } else if (arg === "--help" || arg === "-h") {
      if (!command) command = "help";
    } else if (arg === "--version" || arg === "-v") {
      if (!command) command = "version";
    } else if (arg === "--port" || arg === "-p" || arg.startsWith("--port=")) {
      let raw: string | undefined;
      if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
      else [raw, i] = takeValue(i, "--port");
      if (raw !== undefined) {
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0 && n <= 65535) flags.port = n;
        else error = `Geçersiz port: ${raw}`;
      }
    } else if (arg === "--model" || arg === "-m" || arg.startsWith("--model=")) {
      let raw: string | undefined;
      if (arg.startsWith("--model=")) raw = arg.slice("--model=".length);
      else [raw, i] = takeValue(i, "--model");
      if (raw !== undefined) flags.model = raw;
    } else if (arg === "--session" || arg === "-s" || arg.startsWith("--session=")) {
      let raw: string | undefined;
      if (arg.startsWith("--session=")) raw = arg.slice("--session=".length);
      else [raw, i] = takeValue(i, "--session");
      if (raw !== undefined) flags.session = raw;
    } else if (arg === "--server" || arg.startsWith("--server=")) {
      let raw: string | undefined;
      if (arg.startsWith("--server=")) raw = arg.slice("--server=".length);
      else [raw, i] = takeValue(i, "--server");
      if (raw !== undefined) flags.server = raw.replace(/\/+$/, "");
    } else if (arg.startsWith("-") && arg !== "-") {
      error = `Bilinmeyen seçenek: ${arg}`;
    } else if (!command && COMMANDS.has(arg)) {
      command = arg as ParsedArgs["command"];
    } else {
      // komut verilmemişse serbest argümanlar sohbet başlangıç istemidir
      rest.push(arg);
    }
  }

  return { command: command ?? "chat", rest, flags, error };
}

export const HELP_TEXT = `Ulaq — yerel açık kaynak AI agent

Kullanım:
  ulaq [başlangıç istemi] [seçenekler]     Sohbet (varsayılan; sunucu yoksa başlatır)
  ulaq chat [başlangıç istemi]             Aynı
  ulaq serve                               Core sunucusunu başlat (UI + API)
  ulaq sessions                            Kayıtlı oturumları listele
  ulaq search <sorgu>                      Oturumlarda FTS5 araması yap
  ulaq config                              Çözümlenmiş yapılandırmayı göster
  ulaq cron list                           Zamanlanmış görevleri listele
  ulaq cron add <zamanlama> <prompt...>    Zamanlanmış LLM görevi ekle
  ulaq cron add <zamanlama> --script "..." Script modu: tokensız komut
  ulaq cron remove <id>                    Zamanlanmış görevi kaldır
  ulaq evrim listele                       Ders önerilerini (onay kuyruğu) listele
  ulaq evrim onayla <id>                   Ders önerisini onayla (skill dosyasına ekle)
  ulaq evrim reddet <id>                   Ders önerisini reddet
  ulaq hafiza listele                      Zamanlı hafıza kayıtlarını listele
  ulaq hafiza ara <sorgu>                  İlgili aktif bilgileri ara
  ulaq hafiza unut <id>                    Bilgiyi silmeden superseded yap
  ulaq sandbox test "<komut>"              Komutu sandbox kurallarıyla tara (çalıştırmaz)
  ulaq mcp listele                         MCP sunucularını ve araç sayılarını listele
  ulaq mcp test <sunucu>                   MCP sunucusuna bağlanıp araçlarını bas
  ulaq gateway                             Telegram gateway'ini başlat (config: telegram.token + allowed_users)
  ulaq durum                               Bot durumlarını ve bekleyen onayları göster
  ulaq run <bot> "<görev>"                 Botla tek seferlik görev çalıştır (çalışan sunucuya bağlanır)
  ulaq onayla <id>                         Bekleyen onay isteğini onayla (--hatirla: oturum boyunca hatırla)
  ulaq reddet <id>                         Bekleyen onay isteğini reddet
  ulaq help                                Bu yardımı göster

Seçenekler:
  -y, --yes            Terminal komutlarını sormadan onayla (dikkat!)
  --once               Başlangıç istemini çalıştır, cevabı yazdır ve çık
  -m, --model <id>     Model seç (~/.ulaq/config.yaml models listesi)
  -s, --session <id>   Mevcut oturuma devam et
  -p, --port <port>    Sunucu portu (varsayılan 4317)
  --server <url>       Çalışan bir sunucuya bağlan
  --hatirla            onayla komutunda bu oturum için de hatırla

Sunucu adresi: --server, yoksa ULAQ_URL ortam değişkeni, yoksa
http://127.0.0.1:<port> (config.yaml portu, varsayılan 4317).

Sohbet içi komutlar:
  /help  /new  /sessions  /session <id>  /search <sorgu>  /model [id]  /auto  /exit

Yapılandırma: ~/.ulaq/config.yaml (base_url, api_key, model, models[])
Veri: ~/.ulaq (MEMORY.md, USER.md, skills/, ulaq.db)
API anahtarı .env dosyasından gelir (ULAQ_API_KEY); koda gömülmez.
`;
