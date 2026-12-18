import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runAgent, type AgentEvent } from "../agent";
import { buildFallbackChain, type UlaqConfig } from "../config";
import { MemoryStore } from "../memory";
import { SessionStore } from "../sessions";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import { startMockProvider, type MockProvider } from "./mock-provider";
import type { ChatMessage } from "../types";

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
afterEach(() => {
  store.close();
  cleanup();
});

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

function twoModelConfig(overrides: Partial<UlaqConfig> = {}): UlaqConfig {
  return testConfig(home, work, {
    base_url: "http://ana/v1",
    model: "ana",
    models: [
      { id: "ana", label: "Ana", base_url: "http://ana/v1", model: "ana-wire" },
      { id: "yedek", label: "Yedek", base_url: "http://yedek/v1", model: "yedek-wire" },
    ],
    fallback: ["yedek"],
    ...overrides,
  });
}

async function collect(
  config: UlaqConfig,
  turns: Parameters<typeof scriptedProvider>[0],
  opts: { sessionId?: string; userMessage?: ChatMessage; systemPrompt?: string } = {},
) {
  const scripted = scriptedProvider(turns);
  const sessionId = opts.sessionId ?? store.createSession({ title: "Yeni sohbet" }).id;
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    config,
    store,
    sessionId,
    userMessage: opts.userMessage ?? { role: "user", content: "merhaba" },
    provider: scripted.provider,
    systemPrompt: opts.systemPrompt,
  })) {
    events.push(ev);
  }
  return { events, requests: scripted.requests, sessionId };
}

describe("buildFallbackChain", () => {
  test("ana modeli başa koyar; bilinmeyen, tekrar eden ve aynı uç noktayı eler", () => {
    const config = twoModelConfig({
      fallback: ["yok-boyle", "yedek", "ana", "yedek"],
    });
    const chain = buildFallbackChain(config, "ana");
    expect(chain.map((m) => m.id)).toEqual(["ana", "yedek"]);
    expect(chain[0]).toMatchObject({ baseUrl: "http://ana/v1", model: "ana-wire" });
    expect(chain[1]).toMatchObject({ baseUrl: "http://yedek/v1", model: "yedek-wire" });

    const dupConfig = testConfig(home, work, {
      model: "ana",
      models: [
        { id: "ana", label: "Ana", base_url: "http://x/v1", model: "m" },
        { id: "yedek", label: "Yedek", base_url: "http://x/v1", model: "m" },
      ],
      fallback: ["yedek"],
    });
    expect(buildFallbackChain(dupConfig, "ana").map((m) => m.id)).toEqual(["ana"]);
  });

  test("fallback boşsa yalnız ana model", () => {
    const config = twoModelConfig({ fallback: [] });
    expect(buildFallbackChain(config, "ana").map((m) => m.id)).toEqual(["ana"]);
    expect(buildFallbackChain(config, "yedek").map((m) => m.id)).toEqual(["yedek"]);
  });
});

describe("model fallback (agent)", () => {
  test("ana model hata verince sıradaki modele geçer, olay yayar ve cevabı kaydeder", async () => {
    const config = twoModelConfig();
    const { events, requests, sessionId } = await collect(config, [
      { error: "ana sağlayıcı 429 limit" },
      { text: "yedek cevap" },
    ]);

    const fallbacks = ofType(events, "model_fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]).toMatchObject({ from: "ana", to: "yedek", turn: 1 });
    expect(fallbacks[0].reason).toContain("429");

    expect(ofType(events, "error")).toHaveLength(0);
    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ text: "yedek cevap", turns: 1, stopReason: "complete" });
    expect(events.filter((e) => e.type === "text_delta").map((e: any) => e.text).join("")).toBe(
      "yedek cevap",
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ baseUrl: "http://ana/v1", model: "ana-wire" });
    expect(requests[1]).toMatchObject({ baseUrl: "http://yedek/v1", model: "yedek-wire" });

    const msgs = store.getMessages(sessionId);
    expect(msgs.at(-1)).toMatchObject({ role: "assistant", content: "yedek cevap" });
    // başarısız denemeden kalan metin yok
    expect(msgs.filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  test("sonraki turda da fallback zinciri kullanılır (araç çağrısı sonrası)", async () => {
    const config = twoModelConfig();
    const { events, requests } = await collect(config, [
      { toolCalls: [{ id: "l1", name: "list_files", arguments: {} }] },
      { error: "ana ikinci turda düştü" },
      { text: "yedekten devam" },
    ]);
    const fallbacks = ofType(events, "model_fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]).toMatchObject({ from: "ana", to: "yedek", turn: 2 });
    expect(ofType(events, "done")[0].text).toBe("yedekten devam");
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({ baseUrl: "http://yedek/v1", model: "yedek-wire" });
  });

  test("tüm modeller başarısızsa model_fallback sonrası error olayı yayar", async () => {
    const config = twoModelConfig();
    const { events, requests } = await collect(config, [
      { error: "ana hata" },
      { error: "yedek hata" },
    ]);
    expect(ofType(events, "model_fallback")).toHaveLength(1);
    const errors = ofType(events, "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("yedek hata");
    expect(ofType(events, "done")).toHaveLength(0);
    expect(requests).toHaveLength(2);
  });

  test("fallback yoksa hata doğrudan döner, tek istek atılır", async () => {
    const config = twoModelConfig({ fallback: [] });
    const { events, requests } = await collect(config, [
      { error: "ana hata" },
      { text: "kullanılmamalı" },
    ]);
    expect(ofType(events, "model_fallback")).toHaveLength(0);
    expect(ofType(events, "error")[0].message).toContain("ana hata");
    expect(requests).toHaveLength(1);
  });

  test("gerçek HTTP sağlayıcılarıyla fallback: birincil 500, ikincil SSE cevabı", async () => {
    const primary = startMockProvider([{ error: "primary limit aşıldı" }]);
    const fallback = startMockProvider([{ text: "yedek HTTP cevabı" }]);
    try {
      const config = testConfig(home, work, {
        base_url: primary.url,
        model: "ana",
        models: [
          { id: "ana", label: "Ana", base_url: primary.url, model: "ana-wire" },
          { id: "yedek", label: "Yedek", base_url: fallback.url, model: "yedek-wire" },
        ],
        fallback: ["yedek"],
      });
      const session = store.createSession({ title: "Yeni sohbet" });
      const events: AgentEvent[] = [];
      for await (const ev of runAgent({
        config,
        store,
        sessionId: session.id,
        userMessage: { role: "user", content: "selam" },
      })) {
        events.push(ev);
      }
      expect(ofType(events, "model_fallback")[0]).toMatchObject({ from: "ana", to: "yedek" });
      const deltas = events.filter((e) => e.type === "text_delta").map((e: any) => e.text);
      expect(deltas.join("")).toBe("yedek HTTP cevabı");
      expect(ofType(events, "done")[0]).toMatchObject({ stopReason: "complete", text: "yedek HTTP cevabı" });
      expect(primary.requests).toHaveLength(1);
      expect(fallback.requests).toHaveLength(1);
      expect(fallback.requests[0].model).toBe("yedek-wire");
      expect(primary.requests[0].model).toBe("ana-wire");
    } finally {
      primary.stop();
      fallback.stop();
    }
  });
});

describe("context sıkıştırma özeti fallback zinciri", () => {
  test("özet çağrısı ana modelde 429 verirse fallback modelle özetlenir", async () => {
    const config = twoModelConfig({ contextLimit: 100, compactionThreshold: 0.5 });
    new MemoryStore(home).write("memory", "MEMORY_KILIT korunmalı.");
    const session = store.createSession({ title: "Yeni sohbet" });
    for (let i = 0; i < 8; i++) {
      const content = i < 3 ? `ESKI_${i} ` + "x".repeat(140) : `YENI_${i} ` + "y".repeat(80);
      store.appendMessage(session.id, { role: i % 2 === 0 ? "user" : "assistant", content });
    }

    // 1) ana modelde özet hatası, 2) yedek modelde özet, 3) ana tur cevabı
    const { events, requests } = await collect(
      config,
      [{ error: "ana 429 limit" }, { text: "ÖZET: kilit bilgi korundu" }, { text: "Son cevap" }],
      { sessionId: session.id },
    );

    const compacted = ofType(events, "context_compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]).toMatchObject({ removed: 3, summarized: true });
    expect(compacted[0].summaryError).toBeUndefined();

    expect(requests.map((r) => r.model)).toEqual(["ana-wire", "yedek-wire", "ana-wire"]);
    expect(String(requests[1].messages[1].content)).toContain("ESKI_0");
    expect(String(requests[2].messages[1].content)).toContain("ÖZET: kilit bilgi korundu");
    expect(ofType(events, "done")[0].text).toBe("Son cevap");
  });
});

describe("context sıkıştırma (agent)", () => {
  const MARKERS_OLD = ["ESKI_0", "ESKI_1", "ESKI_2"];

  function seedSession(config: UlaqConfig): string {
    new MemoryStore(home).write("memory", "MEMORY_KILIT bilgisi korunmalı.");
    const session = store.createSession({ title: "Yeni sohbet" });
    const history: ChatMessage[] = [];
    for (let i = 0; i < 8; i++) {
      const isOld = i < 3;
      const content = isOld ? `ESKI_${i} ` + "x".repeat(140) : `YENI_${i} ` + "y".repeat(80);
      history.push({ role: i % 2 === 0 ? "user" : "assistant", content });
      store.appendMessage(session.id, history[i]);
    }
    return session.id;
  }

  test("eşik aşılınca eski turlar özetlenir; sistem promptu ve hafıza sabit kalır", async () => {
    const config = testConfig(home, work, { contextLimit: 100, compactionThreshold: 0.5 });
    const sessionId = seedSession(config);
    const { events, requests } = await collect(
      config,
      [{ text: "ÖZET: kilit bilgi korundu" }, { text: "Son cevap" }],
      { sessionId, userMessage: { role: "user", content: "son soru" } },
    );

    const compacted = ofType(events, "context_compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]).toMatchObject({ removed: 3, kept: 6, summarized: true });
    expect(compacted[0].tokensAfter).toBeLessThan(compacted[0].tokensBefore);
    expect(compacted[0].summaryError).toBeUndefined();

    expect(requests).toHaveLength(2);
    // 1) özet çağrısı: kısa, toolsuz, eski mesajları içerir
    const summaryReq = requests[0];
    expect(summaryReq.messages).toHaveLength(2);
    expect(String(summaryReq.messages[0].content)).toContain("You compress earlier");
    expect(String(summaryReq.messages[1].content)).toContain("ESKI_0");
    expect((summaryReq.tools as any[]).length).toBe(0);

    // 2) ana çağrı: sistem promptu + hafıza aynı, özet + son 6 mesaj var, eskiler yok
    const mainReq = requests[1];
    const system = String(mainReq.messages[0].content);
    expect(mainReq.messages[0].role).toBe("system");
    expect(system).toContain("You are Ulaq, a local");
    expect(system).toContain("MEMORY_KILIT");
    expect(system).not.toContain("You compress earlier");
    expect(mainReq.messages).toHaveLength(8); // 1 sistem + 1 özet + 6 korunan
    expect(mainReq.messages[1]).toMatchObject({ role: "user" });
    expect(String(mainReq.messages[1].content)).toContain("Önceki konuşmanın özeti");
    expect(String(mainReq.messages[1].content)).toContain("ÖZET: kilit bilgi korundu");
    for (const marker of MARKERS_OLD) {
      expect(mainReq.messages.some((m) => String(m.content ?? "").includes(marker))).toBe(false);
    }
    expect(mainReq.messages.some((m) => String(m.content ?? "").includes("YENI_3"))).toBe(true);
    expect(mainReq.messages.at(-1)).toEqual({ role: "user", content: "son soru" });

    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ text: "Son cevap", stopReason: "complete" });
    expect(store.getMessages(sessionId).at(-1)).toMatchObject({
      role: "assistant",
      content: "Son cevap",
    });
  });

  test("özet modeli hata verirse eski turlar özetsiz çıkarılır ve cevap yine tamamlanır", async () => {
    const config = testConfig(home, work, { contextLimit: 100, compactionThreshold: 0.5 });
    const sessionId = seedSession(config);
    const { events, requests } = await collect(
      config,
      [{ error: "özet modeli çöktü" }, { text: "Yine cevap" }],
      { sessionId, userMessage: { role: "user", content: "son soru" } },
    );

    const compacted = ofType(events, "context_compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]).toMatchObject({ removed: 3, kept: 6, summarized: false });
    expect(compacted[0].summaryError).toContain("özet modeli çöktü");

    expect(ofType(events, "error")).toHaveLength(0);
    expect(ofType(events, "done")[0]).toMatchObject({ text: "Yine cevap", stopReason: "complete" });
    expect(requests).toHaveLength(2);
    const mainReq = requests[1];
    expect(String(mainReq.messages[0].content)).toContain("MEMORY_KILIT");
    expect(mainReq.messages).toHaveLength(8);
    expect(String(mainReq.messages[1].content)).toContain("özet üretilemedi");
    for (const marker of MARKERS_OLD) {
      expect(mainReq.messages.some((m) => String(m.content ?? "").includes(marker))).toBe(false);
    }
  });

  test("sınırın altındaysa özet çağrısı yapılmaz", async () => {
    const config = testConfig(home, work); // contextLimit 100000
    const sessionId = store.createSession({ title: "Yeni sohbet" }).id;
    const { events, requests } = await collect(config, [{ text: "normal cevap" }], { sessionId });
    expect(ofType(events, "context_compacted")).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });
});

// MockProvider tipi kullanımı
const _m: MockProvider | null = null;
void _m;
