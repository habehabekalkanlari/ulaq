import { describe, expect, test } from "bun:test";
import {
  compactMessages,
  estimateMessageTokens,
  estimateTokens,
} from "../context";
import type { ChatMessage } from "../types";

function msg(role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role, content, ...extra };
}

function history(count: number, prefix = "MESAJ"): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    out.push(msg(i % 2 === 0 ? "user" : "assistant", `${prefix}_${i} ` + "x".repeat(120)));
  }
  return out;
}

describe("estimateTokens", () => {
  test("metin uzunluğu ve mesaj yüküyle artar; araç çağrılarını sayar", () => {
    const short = msg("user", "kısa");
    const long = msg("user", "x".repeat(400));
    expect(estimateMessageTokens(long)).toBeGreaterThan(estimateMessageTokens(short));
    const withCall = msg("assistant", "", {
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) },
        },
      ],
    });
    expect(estimateMessageTokens(withCall)).toBeGreaterThan(estimateMessageTokens(msg("assistant", "")));
    expect(estimateTokens([short, long])).toBe(
      estimateMessageTokens(short) + estimateMessageTokens(long),
    );
  });
});

describe("compactMessages", () => {
  test("sınır altındaysa mesajlara dokunmaz", async () => {
    const messages = [msg("system", "SİSTEM SABİT"), ...history(4)];
    let called = 0;
    const result = await compactMessages({
      messages,
      summarize: async () => {
        called += 1;
        return "ÖZET";
      },
      options: { contextLimit: 1_000_000, threshold: 0.75 },
    });
    expect(result.compacted).toBe(false);
    expect(result.messages).toBe(messages);
    expect(called).toBe(0);
  });

  test("az mesaj varsa (sistem + 2) sıkıştırmaz", async () => {
    const messages = [msg("system", "SİSTEM"), msg("user", "x".repeat(1000)), msg("assistant", "y".repeat(1000))];
    const result = await compactMessages({
      messages,
      summarize: async () => "ÖZET",
      options: { contextLimit: 10, threshold: 0.5 },
    });
    expect(result.compacted).toBe(false);
  });

  test("eski turları özetler, sistem mesajını ve son mesajları korur", async () => {
    const system = msg("system", "SİSTEM SABİT + HAFIZA");
    const oldHistory = history(10, "ESKI");
    const messages = [system, ...oldHistory];
    let seenOld: ChatMessage[] = [];
    const result = await compactMessages({
      messages,
      summarize: async (old) => {
        seenOld = old;
        return "KISACA ÖZET";
      },
      options: { contextLimit: 50, threshold: 0.5, keepRecent: 4 },
    });

    expect(result.compacted).toBe(true);
    expect(seenOld).toHaveLength(6);
    expect(seenOld[0].content).toContain("ESKI_0");
    expect(seenOld[5].content).toContain("ESKI_5");

    expect(result.removedCount).toBe(6);
    expect(result.keptCount).toBe(4);
    expect(result.summarized).toBe(true);
    expect(result.summary).toBe("KISACA ÖZET");
    expect(result.summaryError).toBeUndefined();

    expect(result.messages[0]).toBe(system);
    expect(result.messages[0].content).toBe("SİSTEM SABİT + HAFIZA");
    expect(result.messages[1]).toMatchObject({ role: "user" });
    expect(String(result.messages[1].content)).toContain("Önceki konuşmanın özeti");
    expect(String(result.messages[1].content)).toContain("KISACA ÖZET");
    expect(result.messages.slice(2)).toEqual(oldHistory.slice(6));
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
  });

  test("kesim noktası tool sonucunun ortasında kalmaz: assistant tool_calls + tool birlikte kalır", async () => {
    const system = msg("system", "SİSTEM");
    const user = msg("user", "u ".repeat(100));
    const assistantCall = msg("assistant", "", {
      tool_calls: [
        { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
      ],
    });
    const tool = msg("tool", "dosya içeriği ".repeat(50), { tool_call_id: "c1", name: "read_file" });
    const messages = [system, user, assistantCall, tool];

    let seenOld: ChatMessage[] = [];
    const result = await compactMessages({
      messages,
      summarize: async (old) => {
        seenOld = old;
        return "ÖZET";
      },
      options: { contextLimit: 20, threshold: 0.5, keepRecent: 1 },
    });
    expect(result.compacted).toBe(true);
    expect(seenOld).toEqual([user]);
    expect(result.keptCount).toBe(2);
    expect(result.messages[0]).toBe(system);
    expect(result.messages[2]).toBe(assistantCall);
    expect(result.messages[3]).toBe(tool);
  });

  test("özet üretilemezse eski turlar özetsiz çıkarılır, sistem ve yeniler korunur", async () => {
    const system = msg("system", "SİSTEM");
    const oldHistory = history(7);
    const messages = [system, ...oldHistory];
    const result = await compactMessages({
      messages,
      summarize: async () => {
        throw new Error("özet modeli patladı");
      },
      options: { contextLimit: 50, threshold: 0.5, keepRecent: 3 },
    });
    expect(result.compacted).toBe(true);
    expect(result.summarized).toBe(false);
    expect(result.summary).toBeUndefined();
    expect(result.summaryError).toContain("özet modeli patladı");
    expect(result.messages[0]).toBe(system);
    expect(String(result.messages[1].content)).toContain("özet üretilemedi");
    expect(result.messages.slice(2)).toEqual(oldHistory.slice(4));
    expect(result.removedCount).toBe(4);
    expect(result.keptCount).toBe(3);
  });

  test("boş özet also başarısız sayılır", async () => {
    const messages = [msg("system", "S"), ...history(6)];
    const result = await compactMessages({
      messages,
      summarize: async () => "   ",
      options: { contextLimit: 20, threshold: 0.5, keepRecent: 2 },
    });
    expect(result.compacted).toBe(true);
    expect(result.summarized).toBe(false);
    expect(result.summaryError).toContain("Özet boş döndü");
  });

  test("sadece önceki özet kesime takıldıysa yeniden özetlemez (her tur tetiklenme engeli)", async () => {
    // İlk sıkıştırma: [sistem, özet, ...son 6] kalyor
    const first = await compactMessages({
      messages: [msg("system", "SİSTEM"), ...history(20)],
      summarize: async () => "İLK ÖZET",
      options: { contextLimit: 10, threshold: 0.1 },
    });
    expect(first.compacted).toBe(true);
    const inserted = first.messages[1];
    expect(inserted.content).toContain("İLK ÖZET");

    // İkinci çağrıda yeni mesaj yok: previousSummary tek başına kesime takılırsa dokunma
    let called = 0;
    const second = await compactMessages({
      messages: first.messages,
      summarize: async () => {
        called += 1;
        return "YENİ ÖZET";
      },
      options: { contextLimit: 10, threshold: 0.1 },
      previousSummary: inserted,
    });
    expect(second.compacted).toBe(false);
    expect(called).toBe(0);
    expect(second.messages).toBe(first.messages);
  });

  test("önceki özet + yeni mesajlar birlikte katlanır ve removed sayısı yeni mesajları sayar", async () => {
    const first = await compactMessages({
      messages: [msg("system", "SİSTEM"), ...history(20)],
      summarize: async () => "İLK ÖZET",
      options: { contextLimit: 10, threshold: 0.1 },
    });
    const inserted = first.messages[1];
    // sonuca 3 yeni mesaj eklendi; eşik yine aşıyor
    const grown = [...first.messages, ...history(3, "YENI")];
    const second = await compactMessages({
      messages: grown,
      summarize: async (old) => `KATLANMIŞ(${old.some((m) => m === inserted) ? "özet-dahil" : "özet-yok"}:${old.length})`,
      options: { contextLimit: 10, threshold: 0.1 },
      previousSummary: inserted,
    });
    expect(second.compacted).toBe(true);
    // removed: kesime takılan kept'ler (özet mesajı sayılmaz)
    expect(second.removedCount).toBe(3);
    expect(second.summary).toContain("özet-dahil");
    expect(second.inserted?.content).toContain("KATLANMIŞ");
  });

  test("tokensAfter sıkıştırmadan sonra eşiğin altına iner (token hesabı güncel)", async () => {
    const result = await compactMessages({
      messages: [msg("system", "SİSTEM SABİT"), ...history(30)],
      summarize: async () => "kısa özet",
      options: { contextLimit: 1000, threshold: 0.7, keepRecent: 4 },
    });
    expect(result.compacted).toBe(true);
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
    expect(result.tokensAfter).toBeLessThanOrEqual(1000 * 0.7 + estimateTokens([msg("system", "SİSTEM SABİT")]));
  });
});
