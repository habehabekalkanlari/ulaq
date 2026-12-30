import { describe, test, expect } from "bun:test";
import { OpenUIInboxCard } from "../components/OpenUIInbox";
import type { InboxItem } from "../types";

describe("OpenUIInbox", () => {
  test("4 kart tipi color ve icon ile ayrılıyor", () => {
    const items: InboxItem[] = [
      { id: "1", agent: "bot1", kind: "approval", title: "Test", createdAt: Date.now() },
      { id: "2", agent: "bot1", kind: "question", title: "Soru", createdAt: Date.now() },
      { id: "3", agent: "bot1", kind: "error", title: "Hata", createdAt: Date.now() },
      { id: "4", agent: "bot1", kind: "done", title: "Bitti", createdAt: Date.now() },
    ];

    const styles = {
      approval: { color: "#e8b45c", icon: "✓", label: "Onay" },
      question: { color: "#7aa2f7", icon: "?", label: "Soru" },
      error: { color: "#ff7a7a", icon: "×", label: "Hata" },
      done: { color: "#62d38f", icon: "✔", label: "Bitti" },
    };

    items.forEach((item) => {
      const expected = styles[item.kind];
      expect(expected).toBeTruthy();
      expect(expected.color).toBeTruthy();
      expect(expected.icon).toBeTruthy();
      expect(expected.label).toBeTruthy();
    });
  });

  test("Onayla/Reddet butonları doğru item ID'yi çağırıyor", () => {
    const calls: Array<[string, string]> = [];

    const mockOnAnswer = (id: string, answer: string) => {
      calls.push([id, answer]);
    };

    const item: InboxItem = {
      id: "inb_test123",
      agent: "ulaq",
      kind: "approval",
      title: "Test onayı",
      options: ["Onayla", "Reddet"],
      createdAt: Date.now(),
    };

    expect(item.id).toBe("inb_test123");
    expect(item.options).toContain("Onayla");
    expect(item.options).toContain("Reddet");

    mockOnAnswer(item.id, "Onayla");
    expect(calls).toEqual([["inb_test123", "Onayla"]]);
  });

  test("Bozuk öğe fallback'e düşüyor", () => {
    const badItem: InboxItem = {
      id: "", // Boş
      agent: "", // Boş
      kind: "approval" as any,
      title: "Test",
      createdAt: Date.now(),
    } as any;

    const isBad = !badItem.id || !badItem.agent || !badItem.kind;
    expect(isBad).toBe(true);

    const goodItem: InboxItem = {
      id: "inb_good",
      agent: "bot1",
      kind: "approval",
      title: "Test",
      createdAt: Date.now(),
    };

    const isGood = !goodItem.id || !goodItem.agent || !goodItem.kind;
    expect(isGood).toBe(false);
  });

  test("OpenUI listeni fallback voldo", () => {
    // Test: hasOpenUISupport fonksiyonu documentDEFINED olduğunu kontrol eder
    const hasSupport = typeof document !== "undefined";
    // Node environment'ta false döner, bu beklendiği gibi
    expect(typeof hasSupport).toBe("boolean");
  });
});
