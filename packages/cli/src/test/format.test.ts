import { describe, expect, test } from "bun:test";
import {
  firstLine,
  formatBotStatuses,
  formatModelList,
  formatSearchResults,
  formatSessionList,
  formatToolCall,
  maskKey,
  parseApprovalAnswer,
  shortId,
} from "../format";

describe("format yardımcıları", () => {
  test("maskKey anahtarı gizler", () => {
    expect(maskKey("")).toBe("(boş)");
    expect(maskKey(undefined)).toBe("(boş)");
    expect(maskKey("kısa")).toBe("****");
    expect(maskKey("sk-1234567890abcdef")).not.toContain("1234567890");
    expect(maskKey("sk-1234567890abcdef")).toContain("19 karakter");
  });

  test("formatSessionList boş ve dolu listeyi yazar", () => {
    expect(formatSessionList([])).toContain("Henüz oturum yok");
    const out = formatSessionList([
      {
        id: "12345678-abcd",
        title: "İlk sohbet",
        model: "m",
        created_at: 0,
        updated_at: Date.UTC(2026, 11, 18, 10, 30),
        message_count: 4,
      },
    ]);
    expect(out).toContain("ID");
    expect(out).toContain("12345678");
    expect(out).toContain("İlk sohbet");
    expect(out).toContain("4");
  });

  test("formatSearchResults snippet işaretlerini temizler", () => {
    expect(formatSearchResults("abc", [])).toContain("sonuç bulunamadı");
    const out = formatSearchResults("kedi", [
      {
        session_id: "abcdef123456",
        session_title: "Kedi notu",
        message_id: 1,
        role: "user",
        snippet: "bugün <mark>kedi</mark> gördüm",
        created_at: Date.UTC(2026, 0, 2, 3, 4),
      },
    ]);
    expect(out).toContain("1 sonuç");
    expect(out).toContain("abcdef12");
    expect(out).toContain("bugün kedi gördüm");
    expect(out).not.toContain("<mark>");
  });

  test("formatModelList geçerli modeli işaretler", () => {
    const out = formatModelList(
      [
        { id: "a", label: "A model" },
        { id: "b", label: "b" },
      ],
      "b",
    );
    expect(out.split("\n")[0]).toBe("  a — A model");
    expect(out.split("\n")[1]).toBe("* b");
  });

  test("formatToolCall ve firstLine kısaltır", () => {
    expect(formatToolCall("list_files", {})).toBe("[tool] list_files");
    expect(formatToolCall("terminal", { command: "ls" })).toBe('[tool] terminal {"command":"ls"}');
    expect(formatToolCall("x", { a: "y".repeat(300) }).length).toBeLessThan(180);
    expect(firstLine("\n\n  ilk satır  \nikinci")).toBe("ilk satır");
    expect(firstLine("a".repeat(500)).length).toBeLessThanOrEqual(160);
    expect(shortId("1234567890")).toBe("12345678");
    expect(shortId("abc")).toBe("abc");
  });

  test("parseApprovalAnswer e/h/t cevaplarını yorumlar", () => {
    expect(parseApprovalAnswer("e")).toEqual({ approved: true });
    expect(parseApprovalAnswer(" EVET ")).toEqual({ approved: true });
    expect(parseApprovalAnswer("yes")).toEqual({ approved: true });
    expect(parseApprovalAnswer("t")).toEqual({ approved: true, remember: true });
    expect(parseApprovalAnswer("hepsi")).toEqual({ approved: true, remember: true });
    expect(parseApprovalAnswer("h")).toEqual({ approved: false });
    expect(parseApprovalAnswer("")).toEqual({ approved: false });
  });

  test("formatBotStatuses bot durumlarını ve bekleyen onayları yazar", () => {
    const empty = formatBotStatuses(
      [{ id: "ulaq", name: "Ulaq", status: "bosta", enabled: true } as any],
      [],
    );
    expect(empty).toContain("Ulaq — boşta");
    expect(empty).toContain("Bekleyen onay yok.");
    const withApproval = formatBotStatuses(
      [
        { id: "kodcu", name: "Kodcu", status: "calisiyor", enabled: true } as any,
        { id: "eski", name: "Eski", status: "bosta", enabled: false } as any,
      ],
      [
        {
          id: "apr_1",
          sessionId: "s1",
          botId: "kodcu",
          botName: "Kodcu",
          tool: "terminal",
          args: {},
          description: "echo hi",
          createdAt: Date.UTC(2026, 0, 2, 3, 4),
        },
      ],
    );
    expect(withApproval).toContain("Kodcu — çalışıyor");
    expect(withApproval).toContain("(pasif)");
    expect(withApproval).toContain("Bekleyen onaylar (1):");
    expect(withApproval).toContain("apr_1");
    expect(withApproval).toContain("ulaq onayla apr_1");
    expect(withApproval).toContain("ulaq reddet apr_1");
  });

});
