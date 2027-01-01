import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgent, type AgentEvent } from "../agent";
import { AppendRejectedError, SessionStore, defaultAppendGuard, type BeforeAppendHook } from "../sessions";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";

let home: string;
let work: string;
let cleanup: () => void;
let store: SessionStore;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  store = new SessionStore(":memory:");
});
afterEach(() => cleanup());

describe("before-append: kayıt yazılmadan önce doğrulama", () => {
  test("reddedilen kayıt günlüğe yazılmıyor", () => {
    const s = store.createSession({ title: "günlük" });
    store.appendMessage(s.id, { role: "user", content: "temiz kayıt" });
    const off = store.onBeforeAppend((sid, msg) =>
      typeof msg.content === "string" && msg.content.includes("gizli") ? "yasak içerik" : null,
    );
    let err: unknown;
    try {
      store.appendMessage(s.id, { role: "user", content: "bu gizli" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppendRejectedError);
    expect((err as AppendRejectedError).reason).toBe("yasak içerik");
    expect((err as Error).message).toContain("yasak içerik");
    expect((err as Error).message).toContain(s.id);
    // hiçbir iz yok: mesaj, sayaç, arama
    expect(store.getMessages(s.id).map((m) => m.content)).toEqual(["temiz kayıt"]);
    expect(store.listSessions().find((x) => x.id === s.id)!.message_count).toBe(1);
    expect(store.search("gizli").map((r) => r.session_id)).not.toContain(s.id);
    // kanca kapatılınca aynı kayıt yazılır
    off();
    store.appendMessage(s.id, { role: "user", content: "bu gizli" });
    expect(store.getMessages(s.id)).toHaveLength(2);
  });

  test("kabul edilen kayıt eskisi gibi yazılıyor", () => {
    const s = store.createSession({ title: "günlük" });
    const seen: Array<{ sid: string; role: string }> = [];
    store.onBeforeAppend((sid, msg) => {
      seen.push({ sid, role: msg.role });
      return undefined; // kabul
    });
    const before = store.getSession(s.id)!.updated_at;
    const stored = store.appendMessage(s.id, {
      role: "assistant",
      content: "cevap",
      reasoning: "düşünce",
      tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }],
      bot_id: "kodcu",
    });
    expect(stored.role).toBe("assistant");
    expect(stored.content).toBe("cevap");
    expect(stored.reasoning).toBe("düşünce");
    expect(stored.tool_calls).toHaveLength(1);
    expect(stored.bot_id).toBe("kodcu");
    expect(store.getSession(s.id)!.updated_at).toBeGreaterThanOrEqual(before);
    expect(store.search("cevap").map((r) => r.message_id)).toEqual([stored.id]);
    expect(seen).toEqual([{ sid: s.id, role: "assistant" }]);
    expect(store.getMessages(s.id)[0]).toMatchObject({ id: stored.id, session_id: s.id, content: "cevap" });
  });

  test("varsayılan kanca boş/bozuk kaydı reddeder; iptal edilebilir", () => {
    const s = store.createSession();
    const rejects = (msg: any, reason: string) => {
      let err: unknown;
      try {
        store.appendMessage(s.id, msg);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AppendRejectedError);
      expect((err as Error).message).toContain(reason);
    };
    rejects({ role: "assistant", content: "" }, "boş");
    rejects({ role: "assistant", content: "   " }, "boş");
    rejects({ role: "user", content: null }, "boş");
    rejects({ role: "user", content: undefined }, "boş");
    rejects({ role: "yok_rol", content: "x" }, "rol");
    rejects({ role: "assistant", content: "x", tool_calls: "bozuk" }, "tool_calls");
    rejects({ role: "assistant", content: null, tool_calls: [{ id: "c1", function: { arguments: "{}" } }] }, "tool_calls");
    rejects({ role: "tool", content: "sonuç" }, "tool_call_id");
    expect(store.getMessages(s.id)).toEqual([]);
    // yapısal olarak tam ama içeriği boş tool cevabı kabul edilir (model tool cevabı bekler)
    const ok = store.appendMessage(s.id, { role: "tool", tool_call_id: "c9", name: "t", content: "" });
    expect(ok.role).toBe("tool");
    // yalnız reasoning ya da yalnız tool_calls olan asistan kaydı kabul edilir
    expect(store.appendMessage(s.id, { role: "assistant", content: null, reasoning: "düşünce" }).id).toBeGreaterThan(ok.id);
    expect(
      store.appendMessage(s.id, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] }).role,
    ).toBe("assistant");
    // varsayılan kanca kapatılırsa boş kayıt yazılır (kullanıcı kendi politikasını kurar)
    const off = store.disableDefaultAppendGuard();
    expect(store.appendMessage(s.id, { role: "user", content: "" }).content).toBe("");
    off();
    rejects({ role: "user", content: "" }, "boş");
  });

  test("silinmiş olmayan oturuma yazım net hata verir (SQLite FK hatası değil)", () => {
    let err: unknown;
    try {
      store.appendMessage("yok-session", { role: "user", content: "x" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppendRejectedError);
    expect((err as Error).message).toContain("Oturum bulunamadı");
    expect((err as Error).message).not.toContain("FOREIGN KEY");
  });

  test("kanca Error dönerse aynen fırlar; kayıt sırasında ilk reddi veren kazanan (bail)", () => {
    const s = store.createSession();
    const boom = new Error("özel sebep");
    store.onBeforeAppend(() => null);
    const off = store.onBeforeAppend(() => boom);
    let late = 0;
    store.onBeforeAppend(() => {
      late += 1;
      return "geç kalan";
    });
    expect(() => store.appendMessage(s.id, { role: "user", content: "x" })).toThrow(boom);
    expect(late).toBe(0); // ilk red sonrası kancalar çalışmaz
    off();
    try {
      store.appendMessage(s.id, { role: "user", content: "x" });
      throw new Error("reddedilmedi");
    } catch (e) {
      expect((e as AppendRejectedError).reason).toBe("geç kalan");
    }
  });

  test("toplu yazımda biri reddederse hepsi reddedilir (ya hep ya hiç)", () => {
    const s = store.createSession();
    store.onBeforeAppend((_sid, msg) => (msg.content === "kötü" ? "kötü kayıt" : null));
    expect(() =>
      store.appendMessages(s.id, [
        { role: "user", content: "iyi 1" },
        { role: "assistant", content: "kötü" },
        { role: "assistant", content: "iyi 2" },
      ]),
    ).toThrow(AppendRejectedError);
    expect(store.getMessages(s.id)).toEqual([]);
    const stored = store.appendMessages(s.id, [
      { role: "user", content: "iyi 1" },
      { role: "assistant", content: "iyi 2" },
    ]);
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(store.getMessages(s.id).map((m) => m.content)).toEqual(["iyi 1", "iyi 2"]);
  });

  test("kanca içinden yeniden append reddedilir (yeniden giriş)", () => {
    const s = store.createSession();
    let inner: unknown;
    store.onBeforeAppend((sid, msg) => {
      if (msg.content === "dış") {
        try {
          store.appendMessage(sid, { role: "user", content: "iç" });
        } catch (e) {
          inner = e;
        }
      }
      return null;
    });
    store.appendMessage(s.id, { role: "user", content: "dış" });
    expect(inner).toBeInstanceOf(AppendRejectedError);
    expect((inner as Error).message).toContain("yeniden");
    expect(store.getMessages(s.id).map((m) => m.content)).toEqual(["dış"]);
  });

  test("defaultAppendGuard saf fonksiyon: oturum yoksa reddi", () => {
    expect(defaultAppendGuard({ exists: true }, { role: "user", content: "x" })).toBeNull();
    expect(defaultAppendGuard({ exists: false }, { role: "user", content: "x" })).toContain("Oturum bulunamadı");
  });
});

describe("before-append: agent döngüsü akışı bozmaz", () => {
  async function collect(turns: ScriptTurn[], hook?: BeforeAppendHook) {
    const config = testConfig(home, work);
    if (hook) store.onBeforeAppend(hook);
    const scripted = scriptedProvider(turns);
    const session = store.createSession({ title: "Yeni sohbet" });
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "görev" },
      provider: scripted.provider,
      noLearning: true,
    })) {
      events.push(ev);
    }
    const done = events.find((e) => e.type === "done") as Extract<AgentEvent, { type: "done" }>;
    const error = events.find((e) => e.type === "error") as Extract<AgentEvent, { type: "error" }> | undefined;
    return { events, done, error, session, scripted };
  }

  test("kanca asistan kaydını reddederse koşu yine tamamlanır, hata olayı yok, kayıt yazılmaz", async () => {
    const { done, error, session } = await collect(
      [{ toolCalls: [{ name: "echo", arguments: {} }] }, { text: "son cevap" }],
      (_sid, msg) => (msg.role === "assistant" ? "asistan kaydı kapalı" : null),
    );
    expect(error).toBeUndefined();
    expect(done.stopReason).toBe("complete");
    expect(done.text).toBe("son cevap");
    // kullanıcı ve tool kayıtları durur; asistan kayıtları yok
    expect(store.getMessages(session.id).map((m) => m.role)).toEqual(["user", "tool"]);
  });

  test("koşu sırasında oturum silinirse yazımlar net hatayla atlanır, koşu çökmez", async () => {
    const config = testConfig(home, work);
    const scripted = scriptedProvider([{ text: "geç cevap" }]);
    const session = store.createSession({ title: "silinecek" });
    const inner = scripted.provider;
    let deleted = false;
    const provider = async function* (req: any) {
      for await (const ev of inner(req)) {
        if (!deleted) {
          deleted = true;
          store.deleteSession(session.id); // model cevap verirken oturum silindi
        }
        yield ev;
      }
    };
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({ config, store, sessionId: session.id, userMessage: { role: "user", content: "x" }, provider, noLearning: true })) {
      events.push(ev);
    }
    expect(deleted).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect((events.find((e) => e.type === "done") as Extract<AgentEvent, { type: "done" }>).stopReason).toBe("complete");
    expect(store.getSession(session.id)).toBeNull();
  });

  test("mevcut onay davranışı değişmez: kanca onay akışına karışmaz", async () => {
    let asked = 0;
    const { events } = await collect(
      [{ toolCalls: [{ name: "terminal", arguments: { command: "echo onay" } }] }, { text: "tamam" }],
      (_sid, msg) => (msg.content === "yasak" ? "yasak" : null),
    );
    for (const e of events) if (e.type === "approval_request") asked += 1;
    expect(asked).toBe(1);
    expect(events.some((e) => e.type === "approval_resolved")).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});
