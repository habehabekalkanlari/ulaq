import { execFileSync } from "node:child_process";
import os from "node:os";
import type { ToolDef, ToolResult } from "../types";

function safeExec(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 4000 }).trim();
  } catch {
    return "";
  }
}

export const systemStatusTool: ToolDef = {
  name: "get_system_status",
  readOnly: true,
  description:
    "CachyOS bilgisayarın anlık CPU yükü, RAM/swap kullanımı, boş disk alanı ve (varsa) işlemci sıcaklığı bilgilerini Türkçe özetler.",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
  async execute(): Promise<ToolResult> {
    try {
      const totalMemGb = (os.totalmem() / 1024 ** 3).toFixed(1);
      const freeMemGb = (os.freemem() / 1024 ** 3).toFixed(1);
      const usedMemGb = ((os.totalmem() - os.freemem()) / 1024 ** 3).toFixed(1);
      const load = os.loadavg().map((v) => v.toFixed(2)).join(", ");
      const uptimeHours = (os.uptime() / 3600).toFixed(1);

      const disk = safeExec("df", ["-h", "/"])
        .split("\n")[1]
        ?.replace(/\s+/g, " ")
        .trim();

      const sensorsRaw = safeExec("sensors", []);
      const tempMatch = sensorsRaw.match(/(?:Package id 0|Tctl|Core 0):\s*\+?([\d.]+°C)/i);
      const tempLine = tempMatch ? `Sıcaklık: ${tempMatch[1]}` : "";

      const parts = [
        `RAM: ${usedMemGb} / ${totalMemGb} GB kullanımda (${freeMemGb} GB boş)`,
        `CPU yük ortalaması (1/5/15 dk): ${load}`,
        `Çalışma süresi: ${uptimeHours} saat`,
        disk ? `Disk (/): ${disk}` : "",
        tempLine,
      ].filter(Boolean);

      const output = parts.join("\n");
      return { output, summary: `RAM ${usedMemGb}/${totalMemGb} GB` };
    } catch (err) {
      return {
        output: `Sistem durumu alınamadı: ${(err as Error).message}`,
        isError: true,
        summary: "sistem hatası",
      };
    }
  },
};
