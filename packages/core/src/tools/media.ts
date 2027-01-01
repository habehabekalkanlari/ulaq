import { execFileSync } from "node:child_process";
import type { ToolDef, ToolResult } from "../types";

function runCmd(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", timeout: 4000 }).trim();
}

export const mediaTool: ToolDef = {
  name: "media_control",
  consequential: true,
  description:
    "CachyOS üzerinde çalan müziği kontrol eder (oynat/durdur, sonraki/önceki şarkı, çalan şarkı bilgisi) ve PipeWire sistem ses seviyesini ayarlar (yüzde olarak ses ayarla, artır, azalt, sessize al).",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        description:
          "Yapılacak işlem: play_pause, next, previous, status, set_volume, volume_up, volume_down, mute_toggle",
      },
      value: {
        type: "number",
        description:
          "Ses ayarı için yüzde değeri (ör. set_volume için 0-100 arası, volume_up/down için artış miktarı; varsayılan 10).",
      },
    },
    required: ["action"],
  },
  async execute(args): Promise<ToolResult> {
    const action = String(args.action ?? "").trim();
    const value = Number(args.value);
    const pct = Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 10;

    try {
      switch (action) {
        case "play_pause":
          runCmd("playerctl", ["play-pause"]);
          return { output: "Müzik oynatma/duraklatma değiştirildi.", summary: "play-pause" };
        case "next":
          runCmd("playerctl", ["next"]);
          return { output: "Sonraki şarkıya geçildi.", summary: "next" };
        case "previous":
          runCmd("playerctl", ["previous"]);
          return { output: "Önceki şarkıya geçildi.", summary: "previous" };
        case "status": {
          const status = runCmd("playerctl", ["status"]);
          let meta = "";
          try {
            meta = runCmd("playerctl", ["metadata", "--format", "{{artist}} - {{title}}"]);
          } catch {
            /* metadata yoksa boş geç */
          }
          const out = meta ? `${status}: ${meta}` : status;
          return { output: out, summary: out };
        }
        case "set_volume": {
          const level = Number.isFinite(value) ? pct : 50;
          runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", `${level}%`]);
          return { output: `Ses seviyesi %${level} olarak ayarlandı.`, summary: `ses %${level}` };
        }
        case "volume_up":
          runCmd("wpctl", ["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", `${pct}%+`]);
          return { output: `Ses %${pct} artırıldı.`, summary: `ses +%${pct}` };
        case "volume_down":
          runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", `${pct}%-`]);
          return { output: `Ses %${pct} azaltıldı.`, summary: `ses -%${pct}` };
        case "mute_toggle":
          runCmd("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"]);
          return { output: "Ses kapatma/açma (mute) durumu değiştirildi.", summary: "mute toggle" };
        default:
          return {
            output: `Geçersiz medya işlemi: ${action}`,
            isError: true,
            summary: "geçersiz işlem",
          };
      }
    } catch (err) {
      return {
        output: `Medya komutu çalıştırılamadı: ${(err as Error).message}`,
        isError: true,
        summary: "medya hatası",
      };
    }
  },
};
