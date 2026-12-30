import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  SessionStore,
  contentToText,
  titleFromText,
} from "../sessions";
import { tempDir } from "./helpers";

let store: SessionStore;
let cleanupDir: () => void;
let tmpPath: string;

beforeEach(() => {
  const t = tempDir();
  cleanupDir = t.cleanup;
  tmpPath = t.dir + "/ulaq.db";
  store = new SessionStore(tmpPath);
});
afterEach(() => {
  store.close();
  cleanupDir();
});

describe("SessionStore", () => {
  test("oturum oluşturma, listeleme, yeniden adlandırma ve silme", () => {
    const s1 = store.createSession({ title: "İlk sohbet", model: "m1" });
    const s2 = store.createSession();
    expect(s1.id).not.toBe(s2.id);
    expect(s2.title).toBe("Yeni sohbet");

    let list = store.listSessions();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe(s2.id); // en yeni önce

    expect(store.renameSession(s1.id, "Yeni başlık")).toBe(true);
    expect(store.getSession(s1.id)?.title).toBe("Yeni başlık");
    expect(store.renameSession("yok", "x")).toBe(false);

    store.appendMessage(s1.id, { role: "user", content: "merhaba" });
    list = store.listSessions();
    const found = list.find((s) => s.id === s1.id)!;
    expect(found.message_count).toBe(1);

    expect(store.deleteSession(s1.id)).toBe(true);
    expect(store.getSession(s1.id)).toBeNull();
    expect(store.getMessages(s1.id)).toEqual([]);
    expect(store.deleteSession(s1.id)).toBe(false);
  });

  test("aynı milisaniyede açılan oturumlar da en yeni önce sıralanır", () => {
    const created = [
      store.createSession({ title: "s1" }),
      store.createSession({ title: "s2" }),
      store.createSession({ title: "s3" }),
      store.createSession({ title: "s4" }),
      store.createSession({ title: "s5" }),
    ];
    let list = store.listSessions();
    expect(list.map((s) => s.title)).toEqual(["s5", "s4", "s3", "s2", "s1"]);
    expect(new Set(created.map((s) => s.updated_at)).size).toBe(5);

    store.renameSession(created[0].id, "s1 güncel");
    list = store.listSessions();
    expect(list[0].title).toBe("s1 güncel");
  });

  test("mesajlar reasoning, tool_calls, tool sonuçları ve multimodal içerikle geri okunur", () => {
    const s = store.createSession({ title: "t" });
    store.appendMessage(s.id, { role: "user", content: "Dosyaya bak" });
    store.appendMessage(s.id, {
      role: "assistant",
      content: null,
      reasoning: "düşündüm",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
    });
    store.appendMessage(s.id, { role: "tool", tool_call_id: "c1", name: "read_file", content: "dosya içeriği" });
    store.appendMessage(s.id, { role: "assistant", content: "Bitti." });
    store.appendMessage(s.id, {
      role: "user",
      content: [
        { type: "text", text: "resme bak" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });

    const msgs = store.getMessages(s.id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
    expect(msgs[1].reasoning).toBe("düşündüm");
    expect(msgs[1].content).toBeNull();
    expect(msgs[1].tool_calls?.[0].function.name).toBe("read_file");
    expect(msgs[2].tool_call_id).toBe("c1");
    expect(msgs[2].name).toBe("read_file");
    expect(msgs[4].content).toEqual([
      { type: "text", text: "resme bak" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);

    const history = store.getHistory(s.id);
    expect(history[1].tool_calls).toEqual(msgs[1].tool_calls ?? undefined);
    expect(history[1].reasoning).toBe("düşündüm");
    expect(history[2].tool_call_id).toBe("c1");
  });

  test("FTS5 araması Türkçe metin, tool sonucu ve silme sonrası temizliği doğru yapar", () => {
    const s1 = store.createSession({ title: "Kedi notları" });
    const s2 = store.createSession({ title: "Köpek notları" });
    store.appendMessage(s1.id, { role: "user", content: "Bugün kediler hakkında uzun bir yazı yazdım." });
    store.appendMessage(s1.id, { role: "assistant", content: "Kediler hakkında özet: uyurlar." });
    store.appendMessage(s1.id, { role: "tool", name: "read_file", tool_call_id: "c1", content: "dosyada köpekler geçiyor" });
    store.appendMessage(s2.id, { role: "user", content: "Köpekler sadık hayvanlardır." });
    store.appendMessage(s2.id, {
      role: "user",
      content: [{ type: "text", text: "görselde kedi var" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
    });

    const kedi = store.search("kedi");
    expect(kedi.length).toBe(3);
    expect(kedi.some((r) => r.session_id === s1.id && r.snippet.includes("<mark>"))).toBe(true);
    expect(kedi.every((r) => r.session_title.length > 0)).toBe(true);

    const phrase = store.search("kediler hakkında");
    expect(phrase.length).toBeGreaterThanOrEqual(1);
    expect(phrase[0].session_id).toBe(s1.id);

    // tool sonucu da indekslenir
    expect(store.search("köpek").some((r) => r.role === "tool")).toBe(true);

    // özel karakterler çökertmez
    expect(store.search('"*/() AND OR')).toEqual([]);
    expect(store.search("   ")).toEqual([]);

    // limit
    expect(store.search("kedi", 1)).toHaveLength(1);

    // oturum silinince FTS kayıtları da gider
    store.deleteSession(s1.id);
    const after = store.search("kediler");
    expect(after).toEqual([]);
    expect(store.search("kedi").every((r) => r.session_id !== s1.id)).toBe(true);
  });

  test("yardımcılar: contentToText, titleFromText", () => {
    expect(contentToText("abc")).toBe("abc");
    expect(contentToText([{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "u" } }])).toBe("x\n[image]");
    expect(contentToText(null)).toBe("");
    expect(titleFromText("  çok   fazla \n boşluk  ")).toBe("çok fazla boşluk");
    expect(titleFromText("")).toBe("Yeni sohbet");
    const long = titleFromText("a".repeat(100));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.endsWith("…")).toBe(true);
  });

  test("diskte kalıcılık: aynı dosyayı yeniden açınca oturumlar durur", () => {
    const s = store.createSession({ title: "Kalıcı" });
    store.appendMessage(s.id, { role: "user", content: "kalıcı mesaj" });
    store.close();
    const reopened = new SessionStore(tmpPath);
    expect(reopened.getSession(s.id)?.title).toBe("Kalıcı");
    expect(reopened.getMessages(s.id)).toHaveLength(1);
    expect(reopened.search("kalıcı")).toHaveLength(1);
    reopened.close();
    // afterEach için tekrar açık bir store bırak
    store = new SessionStore(tmpPath);
  });

  test("compaction kalıcıdır: özetlenen mesajlar geçmişte tekrar gelmez", () => {
    const s = store.createSession({ title: "Sıkıştırma" });
    for (let i = 0; i < 5; i++) {
      store.appendMessage(s.id, { role: i % 2 ? "assistant" : "user", content: `mesaj ${i}` });
    }
    const ids = store.getMessages(s.id).map((m) => m.id);
    expect(store.getHistoryEntries(s.id)).toHaveLength(5);

    store.setCompaction(s.id, {
      summarizedUntil: ids[2],
      summary: "İlk üç mesajın özeti.",
      summarizedCount: 3,
    });

    const entries = store.getHistoryEntries(s.id);
    // özet mesajı + id'si işaretin üstünde kalan 2 mesaj
    expect(entries).toHaveLength(3);
    expect(entries[0].message.content).toContain("İlk üç mesajın özeti.");
    expect(entries.slice(1).map((e) => e.id)).toEqual([ids[3], ids[4]]);
    // DB'deki mesajlar silinmez: UI geçmişi tam görmeye devam eder
    expect(store.getMessages(s.id)).toHaveLength(5);

    // yeniden açınca da geçerli
    store.close();
    const reopened = new SessionStore(tmpPath);
    expect(reopened.getHistoryEntries(s.id)).toHaveLength(3);
    expect(reopened.getCompaction(s.id)?.summary).toContain("İlk üç");
    reopened.close();
    store = new SessionStore(tmpPath);
  });
});
