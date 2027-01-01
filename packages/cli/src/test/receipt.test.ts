import { describe, expect, test } from "bun:test";
import { formatDuration, formatReceipt, formatTokens, type ReceiptStats } from "../agent-ui/receipt";

describe("formatReceipt", () => {
  test("fiş: bot, süre, tool dökümü, alt agent, tur, token, durum", () => {
    const text = formatReceipt({
      bot: "arastirmaci",
      durationMs: 42_000,
      tools: { exec_code: 1, web_search: 3, read_file: 3 },
      subagents: [{ role: "kodcu", ok: true }, { role: "testci", ok: false }],
      turns: 4,
      stopReason: "complete",
      usage: { promptTokens: 9800, completionTokens: 2500, totalTokens: 12300 },
    });
    const expected = [
      `┌─ Ulaq fişi ${"─".repeat(41)}`,
      "│ Bot: arastirmaci",
      "│ Süre: 42sn",
      "│ Tool: 7 (read_file ×3, web_search ×3, exec_code ×1)",
      "│ Alt agent: 2 (kodcu ✓, testci ✗)",
      "│ Tur: 4",
      "│ Token: 12.3k (girdi 9.8k · çıktı 2.5k)",
      "│ Durum: tamamlandı",
      `└${"─".repeat(53)}`,
    ].join("\n");
    expect(text).toBe(expected);
  });

  test("en uzun satır kutunun genişliğini belirler; boş alt agent/token basılmaz", () => {
    const text = formatReceipt({
      bot: "ulaq",
      durationMs: 1500,
      tools: {},
      subagents: [],
      turns: 1,
      stopReason: "complete",
    });
    const lines = text.split("\n");
    expect(lines).toHaveLength(7);
    // en uzun içerik "Durum: tamamlandı" (17) → başlık 7, alt 19 çizgi
    expect(lines[0]).toBe(`┌─ Ulaq fişi ${"─".repeat(7)}`);
    expect(lines[1]).toBe("│ Bot: ulaq");
    expect(lines[2]).toBe("│ Süre: 1sn");
    expect(lines[3]).toBe("│ Tool: 0");
    expect(lines[4]).toBe("│ Tur: 1");
    expect(lines[5]).toBe("│ Durum: tamamlandı");
    expect(lines.at(-1)).toBe(`└${"─".repeat(19)}`);
    expect(lines.some((l) => l.startsWith("│ Alt agent"))).toBe(false);
    expect(lines.some((l) => l.startsWith("│ Token"))).toBe(false);
  });

  test("durum etiketleri ve hatalı tool sayısı", () => {
    const base: ReceiptStats = { bot: "kodcu", durationMs: 0, tools: {}, turns: 0, stopReason: "complete" };
    expect(formatReceipt({ ...base, stopReason: "max_turns" })).toContain("│ Durum: tur bütçesi doldu");
    expect(formatReceipt({ ...base, stopReason: "aborted" })).toContain("│ Durum: iptal edildi");
    expect(formatReceipt({ ...base, stopReason: "bilinmeyen" })).toContain("│ Durum: bilinmeyen");
    expect(formatReceipt({ ...base, tools: { terminal: 2 }, toolErrors: 1 })).toContain("│ Tool: 2 (terminal ×2; 1 hata)");
  });

  test("tool dökümü sayıya göre azalan, eşitse ada göre sıralanır", () => {
    const text = formatReceipt({
      bot: "ulaq",
      durationMs: 0,
      tools: { b_tool: 1, a_tool: 1, z_tool: 3 },
      turns: 1,
      stopReason: "complete",
    });
    expect(text).toContain("│ Tool: 5 (z_tool ×3, a_tool ×1, b_tool ×1)");
  });
});

describe("formatDuration / formatTokens", () => {
  test("süre", () => {
    expect(formatDuration(42_000)).toBe("42sn");
    expect(formatDuration(65_000)).toBe("1dk 05sn");
    expect(formatDuration(3_725_000)).toBe("1sa 2dk");
  });
  test("token", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(12300)).toBe("12.3k");
    expect(formatTokens(1500)).toBe("1.5k");
    expect(formatTokens(2_000_000)).toBe("2.0M");
    expect(formatTokens(undefined)).toBe("");
  });
});
