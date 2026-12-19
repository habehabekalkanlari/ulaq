import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent, type RunAgentOptions } from "../agent";
import type { LearningInput } from "../learning";
import { MemoryStore } from "../memory";
import { SessionStore } from "../sessions";
import { scanSkills, type SkillEntry } from "../skills";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";
import type { UlaqConfig } from "../config";

let home: string;
let work: string;
let cleanup: () => void;
let store: SessionStore;
let config: UlaqConfig;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work);
  store = new SessionStore(":memory:");
});
afterEach(() => {
  store.close();
  cleanup();
});

async function collect(
  turns: ScriptTurn[],
  opts: Partial<RunAgentOptions> & { userText?: string } = {},
) {
  const scripted = scriptedProvider(turns);
  const sessionId = opts.sessionId ?? store.createSession({ title: "Yeni sohbet" }).id;
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    config,
    store,
    sessionId,
    userMessage:
      opts.userMessage ?? (opts.userText !== undefined ? { role: "user", content: opts.userText } : undefined),
    provider: scripted.provider,
    ...opts,
  })) {
    events.push(ev);
  }
  return { events, requests: scripted.requests, sessionId };
}

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

describe("runAgent döngüsü", () => {
  test("basit metin cevabı: streaming delta olayları, done complete, mesajlar kaydedilir", async () => {
    const { events, requests, sessionId } = await collect([{ reasoning: "düşün", text: "Merhaba! Nasıl yardımcı olabilirim?" }], {
      userText: "selam",
    });

    expect(ofType(events, "text_delta").map((e) => e.text).join("")).toBe("Merhaba! Nasıl yardımcı olabilirim?");
    expect(ofType(events, "reasoning_delta").map((e) => e.text).join("")).toBe("düşün");
    expect(ofType(events, "turn_start")).toEqual([{ type: "turn_start", turn: 1 }]);
    expect(ofType(events, "turn_end")[0]).toMatchObject({ turn: 1, finishReason: "stop" });
    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ sessionId, turns: 1, stopReason: "complete", text: "Merhaba! Nasıl yardımcı olabilirim?" });

    expect(requests).toHaveLength(1);
    expect(requests[0].messages[0].role).toBe("system");
    expect(requests[0].messages[1]).toEqual({ role: "user", content: "selam" });
    expect((requests[0].tools as any[]).map((t) => t.name)).toContain("terminal");

    const msgs = store.getMessages(sessionId);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1].content).toBe("Merhaba! Nasıl yardımcı olabilirim?");
    expect(msgs[1].reasoning).toBe("düşün");
    expect(msgs[1].reasoning).not.toBeNull();
    // oturum başlığı ilk mesajdan türetilir
    expect(store.getSession(sessionId)?.title).toBe("selam");
  });

  test("tool çağrısı: çalıştırır, sonucu modele geri verir, ikinci turda cevap alır", async () => {
    const { events, requests, sessionId } = await collect(
      [
        {
          text: "Dosyayı yazıyorum.",
          toolCalls: [{ id: "c_write", name: "write_file", arguments: { path: "notlar/a.txt", content: "içerik 42" } }],
        },
        { text: "Dosya yazıldı ve doğrulandı." },
      ],
      { userText: "a.txt oluştur" },
    );

    expect(existsSync(join(work, "notlar/a.txt"))).toBe(true);
    expect(readFileSync(join(work, "notlar/a.txt"), "utf8")).toBe("içerik 42");

    const starts = ofType(events, "tool_call_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ id: "c_write", name: "write_file", requiresApproval: false });
    const results = ofType(events, "tool_result");
    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(false);
    expect(results[0].artifact?.path).toBe(join(work, "notlar/a.txt"));
    expect(results[0].artifact?.content).toBe("içerik 42");

    // ikinci istek tool sonucunu ve assistant tool_calls'unu içerir
    expect(requests).toHaveLength(2);
    const second = requests[1].messages;
    const assistantWithCall = second.find((m) => m.role === "assistant" && m.tool_calls?.length)!;
    expect(assistantWithCall.tool_calls![0].id).toBe("c_write");
    const toolMsg = second.find((m) => m.role === "tool")!;
    expect(toolMsg.tool_call_id).toBe("c_write");
    expect(toolMsg.name).toBe("write_file");
    expect(toolMsg.content).toContain("Wrote 9 bytes");

    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ turns: 2, stopReason: "complete", text: "Dosya yazıldı ve doğrulandı." });
    expect(store.getMessages(sessionId).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  test("terminal onayı reddedilirse komut çalışmaz ve model red bilgisini alır", async () => {
    const marker = join(work, "olmamali.txt");
    const { events, requests } = await collect(
      [
        { toolCalls: [{ id: "c_term", name: "terminal", arguments: { command: `touch ${marker}` } }] },
        { text: "Anladım, çalıştırmıyorum." },
      ],
      {
        userText: "dosya oluştur",
        onApproval: async () => ({ approved: false }),
      },
    );

    expect(existsSync(marker)).toBe(false);
    const req = ofType(events, "approval_request");
    expect(req).toHaveLength(1);
    expect(req[0].tool).toBe("terminal");
    expect(req[0].description).toContain("touch");
    expect(ofType(events, "approval_resolved")[0]).toMatchObject({ approved: false });
    const result = ofType(events, "tool_result")[0];
    expect(result.isError).toBe(true);
    expect(result.output).toContain("reddetti");
    expect(result.summary).toBe("kullanıcı reddetti");

    const toolMsg = requests[1].messages.find((m) => m.role === "tool")!;
    expect(String(toolMsg.content)).toContain("reddetti");
    expect(ofType(events, "done")[0].stopReason).toBe("complete");
  });

  test("onaylanan terminal komutu çalışır; remember=true sonraki çağrıda tekrar sormaz", async () => {
    const marker = join(work, "onaylandi.txt");
    let approvals = 0;
    const { events, requests } = await collect(
      [
        { toolCalls: [{ id: "t1", name: "terminal", arguments: { command: `echo bir > ${marker}` } }] },
        { toolCalls: [{ id: "t2", name: "terminal", arguments: { command: `echo iki >> ${marker}` } }] },
        { text: "Tamam." },
      ],
      {
        userText: "yaz",
        approvedTools: new Set<string>(),
        onApproval: async () => {
          approvals += 1;
          return { approved: true, remember: true };
        },
      },
    );

    expect(approvals).toBe(1);
    expect(readFileSync(marker, "utf8")).toBe("bir\niki\n");
    expect(ofType(events, "approval_request")).toHaveLength(1);
    expect(ofType(events, "tool_result")).toHaveLength(2);
    expect(ofType(events, "tool_result").every((r) => !r.isError)).toBe(true);
    expect(requests).toHaveLength(3);
    expect(ofType(events, "done")[0]).toMatchObject({ turns: 3, stopReason: "complete" });
  });

  test("autoApprove=true onay istemeden terminal çalıştırır", async () => {
    const marker = join(work, "oto.txt");
    const { events } = await collect(
      [
        { toolCalls: [{ name: "terminal", arguments: { command: `echo oto > ${marker}` } }] },
        { text: "bitti" },
      ],
      { userText: "çalıştır", autoApprove: true, onApproval: async () => { throw new Error("çağrılmamalı"); } },
    );
    expect(existsSync(marker)).toBe(true);
    expect(ofType(events, "approval_request")).toHaveLength(0);
    expect(ofType(events, "tool_result")[0].isError).toBe(false);
  });

  test("tur bütçesi dolunca max_turns ile durur (varsayılan 25)", async () => {
    const looping: ScriptTurn[] = [
      { toolCalls: [{ name: "list_files", arguments: {} }] },
    ];
    const { events, requests, sessionId } = await collect(looping, { userText: "döngü" });
    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ turns: 25, stopReason: "max_turns" });
    expect(requests).toHaveLength(25);
    expect(ofType(events, "tool_result")).toHaveLength(25);
    expect(store.getMessages(sessionId).length).toBeGreaterThan(25);

    const small = await collect(looping, { userText: "kısa döngü", maxTurns: 3 });
    expect(ofType(small.events, "done")[0]).toMatchObject({ turns: 3, stopReason: "max_turns" });
    expect(small.requests).toHaveLength(3);
  });

  test("provider hatası error olayı üretir", async () => {
    const { events } = await collect([{ error: "sunucu çöktü" }], { userText: "selam" });
    const err = ofType(events, "error");
    expect(err).toHaveLength(1);
    expect(err[0].message).toContain("sunucu çöktü");
    expect(ofType(events, "done")).toHaveLength(0);
  });

  test("bilinmeyen tool ve bozuk argümanlar hata sonucu olarak modele döner", async () => {
    const { events, requests } = await collect(
      [
        {
          toolCalls: [
            { id: "a", name: "olmayan_tool", arguments: {} },
            { id: "b", name: "read_file", arguments: "{bozuk json" },
          ],
        },
        { text: "düzelttim" },
      ],
      { userText: "x" },
    );
    const results = ofType(events, "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0].isError).toBe(true);
    expect(results[0].output).toContain("Bilinmeyen tool");
    expect(results[1].isError).toBe(true);
    expect(results[1].output).toContain("Geçersiz tool argümanları");
    const toolMsgs = requests[1].messages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(2);
  });

  test("sistem promptu skill indeksi ve hafızayı taşır, skill gövdesini taşımaz", async () => {
    const skills: SkillEntry[] = [
      { name: "sadece-ad", description: "kısa açıklama", path: "/x.md", body: "GİZLİ_GÖVDE" },
    ];
    const memory = new MemoryStore(home);
    memory.write("memory", "HATIRLA_1");
    memory.write("user", "KULLANICI_1");
    const { requests } = await collect([{ text: "ok" }], {
      userText: "selam",
      skills,
      memory,
    });
    const sys = String(requests[0].messages[0].content);
    expect(sys).toContain("HATIRLA_1");
    expect(sys).toContain("KULLANICI_1");
    expect(sys).toContain("sadece-ad: kısa açıklama");
    expect(sys).not.toContain("GİZLİ_GÖVDE");
  });

  test("settings tool çağrısıyla sohbetten ayarlar güncellenir ve yanıt değişikliği açıklar", async () => {
    const cfg = testConfig(home, work, {
      model: "test-model",
      learning: true,
      contextLimit: 8192,
      approvalMode: "auto",
      models: [
        { id: "test-model", label: "Test Model", base_url: "http://127.0.0.1:1/v1", model: "test-model" },
        { id: "freepi", label: "FreePi", base_url: "http://127.0.0.1:1/v1", model: "freepi-1" },
      ],
    });
    const { events, requests } = await collect(
      [
        {
          toolCalls: [
            {
              id: "cfg1",
              name: "settings",
              arguments: {
                action: "update",
                model: "freepi",
                learning: false,
                contextLimit: 100000,
                approvalMode: "ask",
              },
            },
          ],
        },
        { text: "Ayarları güncelledim." },
      ],
      { userText: "modeli freepi yap, öğrenmeyi kapat, context limitini 100000 yap", config: cfg },
    );
    expect((requests[0].tools as any[]).map((t) => t.name)).toContain("settings");
    expect(String(requests[0].messages[0].content)).toContain("settings");
    const result = ofType(events, "tool_result")[0];
    expect(result.isError).toBe(false);
    expect(result.output).toContain("test-model → freepi");
    expect(cfg.model).toBe("freepi");
    expect(cfg.learning).toBe(false);
    expect(cfg.contextLimit).toBe(100000);
    expect(cfg.approvalMode).toBe("ask");
  });

  test("skill_view tool çağrısı skill gövdesini döner", async () => {
    const skills: SkillEntry[] = [
      { name: "rehber", description: "Rehber skill", path: "/r.md", body: "ADIM_1: şunu yap" },
    ];
    const { events } = await collect(
      [
        { toolCalls: [{ id: "s1", name: "skill_view", arguments: { name: "rehber" } }] },
        { text: "Rehberi okudum." },
      ],
      { userText: "rehberi uygula", skills },
    );
    const results = ofType(events, "tool_result");
    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(false);
    expect(results[0].output).toContain("ADIM_1: şunu yap");
  });

  test("memory tool çağrısı MEMORY.md dosyasını günceller, limit aşımı hatası modele gider", async () => {
    const memory = new MemoryStore(home);
    const { events, requests } = await collect(
      [
        {
          toolCalls: [
            { id: "m1", name: "memory", arguments: { action: "add", target: "user", content: "Kullanıcı Türkçe sever" } },
            { id: "m2", name: "memory", arguments: { action: "add", target: "memory", content: "x".repeat(2300) } },
          ],
        },
        { text: "kaydedildi" },
      ],
      { userText: "hatırla", memory },
    );
    expect(memory.read("user")).toContain("Kullanıcı Türkçe sever");
    const results = ofType(events, "tool_result");
    expect(results[0].isError).toBe(false);
    expect(results[1].isError).toBe(true);
    expect(results[1].output).toContain("rewrite");
    // ikinci istekte sistem promptu güncel hafızayı içerir (yeni çalıştırmada)
  });

  test("çoklu tool çağrısı sırayla çalışır ve hepsi sonuç döner", async () => {
    const { events } = await collect(
      [
        {
          toolCalls: [
            { id: "w", name: "write_file", arguments: { path: "a.txt", content: "A" } },
            { id: "r", name: "read_file", arguments: { path: "a.txt" } },
            { id: "l", name: "list_files", arguments: {} },
          ],
        },
        { text: "üçü de tamam" },
      ],
      { userText: "üç iş" },
    );
    const results = ofType(events, "tool_result");
    expect(results.map((r) => r.id)).toEqual(["w", "r", "l"]);
    expect(results[1].output).toBe("A");
    expect(results[2].output).toContain("a.txt");
  });

  test("multimodal kullanıcı mesajı olduğu gibi geçirilir ve saklanır", async () => {
    const content = [
      { type: "text" as const, text: "Bu resimde ne var?" },
      { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } },
    ];
    const { requests, sessionId } = await collect([{ text: "Bir kedi." }], {
      userMessage: { role: "user", content },
    });
    expect(requests[0].messages[1].content).toEqual(content);
    expect(store.getMessages(sessionId)[0].content).toEqual(content);
    expect(store.getSession(sessionId)?.title).toBe("Bu resimde ne var?");
  });

  test("mevcut oturum geçmişiyle devam edilir", async () => {
    const session = store.createSession({ title: "Eski sohbet" });
    store.appendMessage(session.id, { role: "user", content: "önceki soru" });
    store.appendMessage(session.id, { role: "assistant", content: "önceki cevap" });
    const { requests, events } = await collect([{ text: "yeni cevap" }], {
      sessionId: session.id,
      userText: "yeni soru",
    });
    expect(requests[0].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(requests[0].messages.map((m) => m.content)).toContain("önceki cevap");
    expect(store.getSession(session.id)?.title).toBe("Eski sohbet");
    expect(ofType(events, "session")[0].sessionId).toBe(session.id);
  });

  test("olmayan oturum error olayı verir", async () => {
    const scripted = scriptedProvider([{ text: "x" }]);
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({ config, store, sessionId: "yok", provider: scripted.provider })) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
  });
});

describe("öğrenme döngüsü (arka plan)", () => {
  test("done olayından sonra arka planda tetiklenir, geciktirmez ve transkript taşır", async () => {
    const learningConfig = testConfig(home, work, { learning: true });
    const session = store.createSession({ title: "Yeni sohbet" });
    const scripted = scriptedProvider([
      { toolCalls: [{ id: "l1", name: "list_files", arguments: {} }] },
      { text: "Cevap hazır" },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = false;
    let finished = false;
    const inputs: LearningInput[] = [];
    const runner = async (input: LearningInput) => {
      started = true;
      inputs.push(input);
      await gate;
      finished = true;
    };
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config: learningConfig,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "dosyalara bak" },
      provider: scripted.provider,
      learningRunner: runner,
    })) {
      events.push(ev);
    }
    // ana döngü bitti ama runner hâlâ beklemede: bloklanmadı
    expect(finished).toBe(false);
    expect(ofType(events, "done")[0].stopReason).toBe("complete");
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toBe(true);
    expect(finished).toBe(false);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].sessionId).toBe(session.id);
    expect(inputs[0].userText).toBe("dosyalara bak");
    expect(inputs[0].assistantText).toBe("Cevap hazır");
    expect(inputs[0].stopReason).toBe("complete");
    expect(inputs[0].transcript).toContain("User: dosyalara bak");
    expect(inputs[0].transcript).toContain("Tool list_files");
    expect(inputs[0].transcript).toContain("Assistant: Cevap hazır");
    release();
    await new Promise((r) => setTimeout(r, 5));
    expect(finished).toBe(true);
  });

  test("learning: false veya noLearning=true iken tetiklenmez", async () => {
    const calls: LearningInput[] = [];
    const runner = (input: LearningInput) => {
      calls.push(input);
      return Promise.resolve();
    };
    await collect([{ text: "cevap" }], { userText: "selam", learningRunner: runner });
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toHaveLength(0);

    const learningConfig = testConfig(home, work, { learning: true });
    const session = store.createSession({ title: "Yeni sohbet" });
    const scripted = scriptedProvider([{ text: "cevap" }]);
    for await (const _ of runAgent({
      config: learningConfig,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "x" },
      provider: scripted.provider,
      learningRunner: runner,
      noLearning: true,
    })) {
      /* tüket */
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toHaveLength(0);
  });

  test("çalıştırıcı hatası sessizce loglanır; done olayı bozulmaz, error üretilmez", async () => {
    const learningConfig = testConfig(home, work, { learning: true });
    const session = store.createSession({ title: "Yeni sohbet" });
    const scripted = scriptedProvider([{ text: "cevap" }]);
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config: learningConfig,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "selam" },
      provider: scripted.provider,
      learningRunner: () => Promise.reject(new Error("review patladı")),
    })) {
      events.push(ev);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(ofType(events, "error")).toHaveLength(0);
    expect(ofType(events, "done")).toHaveLength(1);
    const log = readFileSync(join(home, "logs", "ulaq.log"), "utf8");
    expect(log).toContain("background review error");
    expect(log).toContain("review patladı");
  });

  test("max_turns ile biten çalıştırmada da tetiklenir ve stopReason iletilir", async () => {
    const learningConfig = testConfig(home, work, { learning: true });
    const session = store.createSession({ title: "Yeni sohbet" });
    const scripted = scriptedProvider([{ toolCalls: [{ name: "list_files", arguments: {} }] }]);
    const calls: LearningInput[] = [];
    for await (const _ of runAgent({
      config: learningConfig,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "döngü" },
      provider: scripted.provider,
      maxTurns: 2,
      learningRunner: (input) => {
        calls.push(input);
        return Promise.resolve();
      },
    })) {
      /* tüket */
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toHaveLength(1);
    expect(calls[0].stopReason).toBe("max_turns");
  });
});

const results0Text = (events: AgentEvent[]) => ofType(events, "tool_result")[0]?.output;

describe("abort davranışı ve fallback sabitleme", () => {
  test("abort, bekleyen onay promise'ini hemen approved:false ile çözer (120sn beklemez) ve listener temizlenir", async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((type: string, fn: any, o?: any) => {
      if (type === "abort") added += 1;
      return originalAdd(type, fn, o);
    }) as any;
    controller.signal.removeEventListener = ((type: string, fn: any, o?: any) => {
      if (type === "abort") removed += 1;
      return originalRemove(type, fn, o);
    }) as any;

    let approvalCalls = 0;
    const started = Date.now();
    const timed = Promise.race([
      collect(
        [{ toolCalls: [{ id: "c_term", name: "terminal", arguments: { command: "echo asla" } }] }],
        {
          userText: "çalıştır",
          signal: controller.signal,
          approvalTimeoutMs: 120_000,
          onApproval: () => {
            approvalCalls += 1;
            // Kullanıcı ESC'ye bastı: onay hiç verilmez
            setTimeout(() => controller.abort(), 30);
            return new Promise<never>(() => {});
          },
        },
      ).then((r) => ({ events: r.events, sessionId: r.sessionId })),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("abort onayı beklemedi")), 3_000)),
    ]);
    const { events, sessionId } = await timed;
    const elapsed = Date.now() - started;

    expect(approvalCalls).toBe(1);
    expect(elapsed).toBeLessThan(3_000);
    expect(ofType(events, "approval_resolved")[0]).toMatchObject({ approved: false });
    const done = ofType(events, "done")[0];
    expect(done.stopReason).toBe("aborted");
    // Bekleyen onay false ile çözülünce çağrı için sentetik tool mesajı yazılır.
    const synthetic = store
      .getMessages(sessionId)
      .find((m) => m.role === "tool" && m.tool_call_id === "c_term");
    expect(synthetic).toBeTruthy();
    expect(String(synthetic!.content)).toContain("iptal edildi");
    // listener eklendi ve finally'de kaldırıldı (sızıntı yok)
    expect(added).toBe(1);
    expect(removed).toBe(1);
    expect(controller.signal.aborted).toBe(true);
  });

  test("abort sonrası çalışmamış tool çağrıları için sentetik tool mesajı yazılır, eksik cevap kalmaz", async () => {
    const controller = new AbortController();
    const { events, sessionId, requests } = await collect(
      [
        {
          toolCalls: [
            { id: "c1", name: "write_file", arguments: { path: "bir.txt", content: "1" } },
            { id: "c2", name: "write_file", arguments: { path: "iki.txt", content: "2" } },
            { id: "c3", name: "write_file", arguments: { path: "uc.txt", content: "3" } },
          ],
        },
      ],
      {
        userText: "üç dosya",
        signal: controller.signal,
        extraTools: [
          {
            name: "write_file",
            description: "testte ilk çağrıdan sonra abort",
            parameters: {},
            requiresApproval: false,
            execute: async () => {
              controller.abort();
              return { output: "yazıldı" };
            },
          },
        ],
      },
    );

    expect(results0Text(events)).toBe("yazıldı");
    expect(existsSync(join(work, "iki.txt"))).toBe(false);
    expect(existsSync(join(work, "uc.txt"))).toBe(false);

    const results = ofType(events, "tool_result");
    expect(results.map((r) => r.id)).toEqual(["c1", "c2", "c3"]);
    expect(results[1]).toMatchObject({ id: "c2", summary: "iptal edildi", isError: true });
    expect(results[1].output).toContain("iptal edildi");
    const done = ofType(events, "done")[0];
    expect(done.stopReason).toBe("aborted");
    expect(requests).toHaveLength(1);

    // transcript: her tool_call için tam bir tool cevabı var
    const msgs = store.getMessages(sessionId);
    const assistant = msgs.find((m) => m.role === "assistant" && m.tool_calls?.length)!;
    const callIds = assistant.tool_calls!.map((c) => c.id);
    expect(callIds).toEqual(["c1", "c2", "c3"]);
    const toolMsgs = msgs.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["c1", "c2", "c3"]);
    expect(toolMsgs[1].content).toContain("iptal edildi");
    expect(toolMsgs[2].content).toContain("iptal edildi");
  });

  test("fallback bir kez tetiklenince sonraki turlar doğrudan düşülen modelden devam eder", async () => {
    const config2 = testConfig(home, work, {
      base_url: "http://ana/v1",
      model: "ana",
      models: [
        { id: "ana", label: "Ana", base_url: "http://ana/v1", model: "ana-wire" },
        { id: "yedek", label: "Yedek", base_url: "http://yedek/v1", model: "yedek-wire" },
      ],
      fallback: ["yedek"],
    });
    const scripted = scriptedProvider([
      { error: "ana 429 düştü" },
      { toolCalls: [{ id: "t1", name: "list_files", arguments: {} }] },
      { text: "yedekten devam" },
    ]);
    const sessionId = store.createSession({ title: "Yeni sohbet" }).id;
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config: config2,
      store,
      sessionId,
      userMessage: { role: "user", content: "fallback sabit" },
      provider: scripted.provider,
    })) {
      events.push(ev);
    }

    expect(ofType(events, "model_fallback")).toHaveLength(1);
    expect(ofType(events, "done")[0]).toMatchObject({ stopReason: "complete", text: "yedekten devam" });
    expect(scripted.requests.map((r) => r.model)).toEqual(["ana-wire", "yedek-wire", "yedek-wire"]);
  });
});
