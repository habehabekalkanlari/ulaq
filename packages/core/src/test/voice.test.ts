import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBot } from "../bots";
import { startServer, type UlaqServer } from "../server";
import { fileTools } from "../tools/files";
import {
  LiveVoiceBridge,
  base64ToBytes,
  bytesToBase64,
  buildLiveSetup,
  resolveGeminiLiveConfig,
  toGeminiSchema,
  toolNeedsVoiceApproval,
  type GeminiSocket,
} from "../voice";
import { tempDir, testConfig } from "./helpers";

class FakeGeminiSocket implements GeminiSocket {
  sent: string[] = [];
  closed = false;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.onclose?.({ code: 1000, reason: "test" });
  }

  emitOpen(): void {
    this.onopen?.({});
  }

  emitMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  emitClose(code: number, reason: string): void {
    this.closed = true;
    this.onclose?.({ code, reason });
  }

  emitError(detail: unknown): void {
    this.onerror?.(detail);
  }

  messages(): any[] {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeout = 2500): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = fn();
    if (value) return value;
    await Bun.sleep(10);
  }
  throw new Error("waitFor zaman aşımı");
}

function setupBridge(opts: {
  cwd: string;
  sessionId?: string;
  geminiApiKey?: string;
  liveModel?: string;
  tools?: ReturnType<typeof fileTools>;
  store?: any;
  botId?: string;
  systemPrompt?: string;
}) {
  const home = opts.cwd;
  const config = testConfig(home, opts.cwd, {
    geminiApiKey: opts.geminiApiKey ?? "test-key",
    liveModel: opts.liveModel ?? "gemini-3.8-live",
  });
  const gemini = new FakeGeminiSocket();
  const clientText: string[] = [];
  const clientBinary: Uint8Array[] = [];
  const fakeStore: any = {
    messages: [] as any[],
    appendMessage(_sessionId: string, message: any) {
      fakeStore.messages.push(message);
      return message;
    },
  };
  const store = opts.store ?? fakeStore;
  const bridge = new LiveVoiceBridge({
    config,
    sessionId: opts.sessionId ?? "ses-oturum",
    systemPrompt: opts.systemPrompt ?? "Sen sesli bir asistansın.",
    tools: opts.tools ?? [],
    store,
    botId: opts.botId ?? "ulaq",
    sendToClient: (payload) => {
      if (typeof payload === "string") clientText.push(payload);
      else clientBinary.push(payload);
    },
    connectGemini: () => gemini,
  });
  const clientEvents = () => clientText.map((raw) => JSON.parse(raw));
  return { bridge, gemini, clientText, clientBinary, clientEvents, store, config };
}

describe("Gemini Live yapılandırması ve setup", () => {
  test("anahtar yoksa anlaşılır hata verir, varsayılan model gemini-3.8-live olur", () => {
    const { dir, cleanup } = tempDir();
    try {
      const noKey = testConfig(dir, dir);
      expect(() => resolveGeminiLiveConfig(noKey)).toThrow(/GEMINI_API_KEY/);

      const withKey = testConfig(dir, dir, { geminiApiKey: "secret-test-key" });
      const cfg = resolveGeminiLiveConfig(withKey);
      expect(cfg.model).toBe("gemini-3.8-live");
      expect(cfg.url).toContain("generativelanguage.googleapis.com");
      expect(cfg.url).toContain("BidiGenerateContent?key=secret-test-key");

      const custom = resolveGeminiLiveConfig(
        testConfig(dir, dir, { geminiApiKey: "k", liveModel: "models/gemini-3.8-live" }),
      );
      expect(custom.model).toBe("gemini-3.8-live");
    } finally {
      cleanup();
    }
  });

  test("setup mesajı model, sistem promptu, native audio ve tool şemalarını içerir", () => {
    const { dir, cleanup } = tempDir();
    try {
      const config = testConfig(dir, dir, { geminiApiKey: "k" });
      const setup = buildLiveSetup({
        model: config.liveModel,
        systemPrompt: "BOT PROMPTU",
        tools: fileTools(),
      }) as any;
      expect(setup.setup.model).toBe("models/gemini-3.8-live");
      expect(setup.setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
      expect(setup.setup.responseModalities).toBeUndefined();
      expect(setup.setup.systemInstruction.parts[0].text).toBe("BOT PROMPTU");
      expect(setup.setup.inputAudioTranscription).toEqual({});
      expect(setup.setup.outputAudioTranscription).toEqual({});
      const decls = setup.setup.tools[0].functionDeclarations;
      const read = decls.find((d: any) => d.name === "read_file");
      expect(read.parameters.type).toBe("OBJECT");
      expect(read.parameters.properties.path.type).toBe("STRING");
      expect(read.parameters.required).toEqual(["path"]);
    } finally {
      cleanup();
    }
  });

  test("tool şemaları Gemini'nin kabul etmediği alanları (additionalProperties, $schema vb.) temizler", () => {
    const schema = toGeminiSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      title: "Args",
      default: {},
      properties: {
        path: {
          type: "string",
          description: "Dosya yolu",
          $schema: "x",
          additionalProperties: true,
          default: "a.txt",
        },
        count: { type: "integer", minimum: 1, exclusiveMinimum: 0 },
        items: {
          type: "array",
          items: { type: "string", $id: "x", pattern: "^a" },
        },
      },
      required: ["path"],
    }) as any;
    expect(schema).toEqual({
      type: "OBJECT",
      properties: {
        path: { type: "STRING", description: "Dosya yolu" },
        count: { type: "INTEGER" },
        items: { type: "ARRAY", items: { type: "STRING" } },
      },
      required: ["path"],
    });
  });

  test("okuma tool'ları onaysız, yazma/silme/riskli işler onaylı", () => {
    const tools = new Map(fileTools().map((t) => [t.name, t]));
    expect(toolNeedsVoiceApproval("read_file", tools.get("read_file")!, { path: "a" })).toBe(false);
    expect(toolNeedsVoiceApproval("list_files", tools.get("list_files")!, {})).toBe(false);
    expect(toolNeedsVoiceApproval("write_file", tools.get("write_file")!, { path: "a", content: "x" })).toBe(true);

    const terminal = {
      name: "terminal",
      description: "",
      parameters: {},
      requiresApproval: true,
      execute: async () => ({ output: "" }),
    };
    expect(toolNeedsVoiceApproval("terminal", terminal, { command: "rm -rf x" })).toBe(true);

    const memory = {
      name: "memory",
      description: "",
      parameters: {},
      execute: async () => ({ output: "" }),
    };
    expect(toolNeedsVoiceApproval("memory", memory, { action: "read", target: "user" })).toBe(false);
    expect(toolNeedsVoiceApproval("memory", memory, { action: "add", target: "user" })).toBe(true);
    expect(toolNeedsVoiceApproval("cron", memory, { action: "list" })).toBe(false);
    expect(toolNeedsVoiceApproval("cron", memory, { action: "remove" })).toBe(true);
  });
});

describe("LiveVoiceBridge WebSocket ve ses akışı (mock)", () => {
  test("16kHz PCM gönderir, 24kHz PCM sesi iletir, transkripti kaydeder, barge-in'i iletir", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const { bridge, gemini, clientEvents, clientBinary, store } = setupBridge({ cwd: dir });
      bridge.start();
      gemini.emitOpen();
      const setup = gemini.messages()[0];
      expect(setup.setup.model).toBe("models/gemini-3.8-live");
      expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
      expect(setup.setup.systemInstruction.parts[0].text).toBe("Sen sesli bir asistansın.");

      // Setup tamamlanmadan gelen ses kuyruğa alınır.
      const micBytes = new Uint8Array([1, 2, 3, 4]);
      bridge.handleClientBinary(micBytes);
      expect(gemini.sent).toHaveLength(1);
      gemini.emitMessage({ setupComplete: {} });
      expect(clientEvents().some((e) => e.type === "ready")).toBe(true);
      await waitFor(() => gemini.messages().find((m) => m.realtimeInput));
      const audioMsg = gemini.messages().find((m) => m.realtimeInput?.audio);
      expect(audioMsg.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
      expect(base64ToBytes(audioMsg.realtimeInput.audio.data)).toEqual(micBytes);

      // Gemini'den gelen 24kHz PCM sesi ham bayt olarak istemciye iletilir.
      const outBytes = new Uint8Array([9, 8, 7, 6, 5, 4]);
      gemini.emitMessage({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  data: bytesToBase64(outBytes),
                  mimeType: "audio/pcm;rate=24000",
                },
              },
            ],
          },
        },
      });
      expect(clientBinary).toHaveLength(1);
      expect(clientBinary[0]).toEqual(outBytes);

      // Barge-in: interrupted olayı istemciye gider.
      gemini.emitMessage({ serverContent: { interrupted: true } });
      expect(clientEvents().some((e) => e.type === "interrupted")).toBe(true);

      // Transkriptler istemciye akar ve tur sonunda oturuma yazılır.
      gemini.emitMessage({
        serverContent: {
          inputTranscription: { text: "Merhaba" },
          outputTranscription: { text: "Buyurun" },
        },
      });
      gemini.emitMessage({ serverContent: { turnComplete: true } });
      const transcripts = clientEvents().filter((e) => e.type === "transcript");
      expect(transcripts).toEqual([
        { type: "transcript", role: "user", text: "Merhaba", delta: true },
        { type: "transcript", role: "assistant", text: "Buyurun", delta: true },
      ]);
      const done = clientEvents().find((e) => e.type === "turn_complete");
      expect(done).toMatchObject({ userText: "Merhaba", assistantText: "Buyurun" });
      expect(store.messages.map((m: any) => [m.role, m.content])).toEqual([
        ["user", "Merhaba"],
        ["assistant", "Buyurun"],
      ]);

      bridge.close();
      expect(gemini.closed).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("Gemini kapanınca kod+sebep loglanır, anahtar loglanmaz ve istemciye iletilir", () => {
    const { dir, cleanup } = tempDir();
    try {
      const secret = "super-secret-key-123";
      const { bridge, gemini, clientEvents } = setupBridge({
        cwd: dir,
        geminiApiKey: secret,
      });
      bridge.start();
      gemini.emitOpen();
      gemini.emitMessage({ setupComplete: {} });
      gemini.emitClose(1008, "INVALID_ARGUMENT: responseModalities key=other-secret");

      const closed = clientEvents().find((e) => e.type === "closed");
      expect(closed).toMatchObject({
        type: "closed",
        code: 1008,
        reason: "INVALID_ARGUMENT: responseModalities key=other-secret",
        beforeSetup: false,
      });
      expect(closed.message).toContain("responseModalities");
      expect(closed.message).toContain("1008");

      const logPath = join(dir, "logs", "ulaq.log");
      expect(existsSync(logPath)).toBe(true);
      const log = readFileSync(logPath, "utf8");
      expect(log).toContain("Gemini Live WebSocket kapandı");
      expect(log).toContain("code=1008");
      expect(log).toContain("INVALID_ARGUMENT: responseModalities");
      expect(log).not.toContain(secret);
      expect(log).not.toContain("other-secret");
    } finally {
      cleanup();
    }
  });

  test("setupComplete gelmeden kapanırsa ayrı hata olarak raporlanır", () => {
    const { dir, cleanup } = tempDir();
    try {
      const { bridge, gemini, clientEvents } = setupBridge({ cwd: dir });
      bridge.start();
      gemini.emitOpen();
      gemini.emitClose(1007, "Invalid JSON payload");

      const closed = clientEvents().find((e) => e.type === "closed");
      expect(closed).toMatchObject({
        type: "closed",
        code: 1007,
        beforeSetup: true,
      });
      expect(closed.message).toContain("setupComplete gelmeden kapandı");
      expect(closed.message).toContain("Invalid JSON payload");

      const log = readFileSync(join(dir, "logs", "ulaq.log"), "utf8");
      expect(log).toContain("setup tamamlanmadan kapandı");
      expect(log).toContain("code=1007");
      expect(log).toContain("Invalid JSON payload");
    } finally {
      cleanup();
    }
  });

  test("Gemini hata olayı loglanır ve anahtar maskelenir", () => {
    const { dir, cleanup } = tempDir();
    try {
      const secret = "another-secret-key";
      const { bridge, gemini, clientEvents } = setupBridge({
        cwd: dir,
        geminiApiKey: secret,
      });
      bridge.start();
      gemini.emitOpen();
      gemini.emitError({
        message: `connect failed ${secret} wss://x/?key=abc123`,
      });
      const err = clientEvents().find((e) => e.type === "error");
      expect(err.message).toContain("Gemini Live bağlantı hatası");
      expect(err.message).not.toContain(secret);
      expect(err.message).not.toContain("abc123");
      const log = readFileSync(join(dir, "logs", "ulaq.log"), "utf8");
      expect(log).toContain("Gemini Live WebSocket hata olayı");
      expect(log).not.toContain(secret);
      expect(log).not.toContain("abc123");
    } finally {
      cleanup();
    }
  });

  test("okuma tool'u onaysız çalışır, yazma tool'u onay kartından geçer", async () => {
    const { dir, cleanup } = tempDir();
    try {
      writeFileSync(join(dir, "notlar.txt"), "gizli bilgi 42");
      const { bridge, gemini, clientEvents } = setupBridge({
        cwd: dir,
        tools: fileTools(),
        store: { appendMessage: () => ({} as any) },
      });
      bridge.start();
      gemini.emitOpen();
      gemini.emitMessage({ setupComplete: {} });

      // Okuma: onay istenmeden çalışır ve sonuç Gemini'ye toolResponse olarak döner.
      gemini.emitMessage({
        toolCall: {
          functionCalls: [{ id: "c_read", name: "read_file", args: { path: "notlar.txt" } }],
        },
      });
      const readResponse = await waitFor(() =>
        gemini.messages().find((m) => m.toolResponse?.functionResponses?.[0]?.id === "c_read"),
      );
      expect(readResponse.toolResponse.functionResponses[0].response.result).toContain("gizli bilgi 42");
      expect(clientEvents().some((e) => e.type === "approval_request")).toBe(false);
      const readResult = clientEvents().find((e) => e.type === "tool_result" && e.id === "c_read");
      expect(readResult).toMatchObject({ name: "read_file", isError: false });

      // Yazma: onay kartı gider; onay gelmeden dosya yazılmaz.
      gemini.emitMessage({
        toolCall: {
          functionCalls: [
            {
              id: "c_write",
              name: "write_file",
              args: { path: "yeni.txt", content: "sesle yazildi" },
            },
          ],
        },
      });
      const approval = await waitFor(() =>
        clientEvents().find((e) => e.type === "approval_request" && e.callId === "c_write"),
      );
      expect(approval.tool).toBe("write_file");
      expect(existsSync(join(dir, "yeni.txt"))).toBe(false);
      expect(
        gemini.messages().some((m) => m.toolResponse?.functionResponses?.[0]?.id === "c_write"),
      ).toBe(false);

      bridge.handleClientText(
        JSON.stringify({ type: "approval_response", id: approval.id, approved: true }),
      );
      const writeResponse = await waitFor(() =>
        gemini.messages().find((m) => m.toolResponse?.functionResponses?.[0]?.id === "c_write"),
      );
      expect(writeResponse.toolResponse.functionResponses[0].response.result).toContain("yeni.txt");
      expect(readFileSync(join(dir, "yeni.txt"), "utf8")).toBe("sesle yazildi");
      expect(
        clientEvents().some(
          (e) => e.type === "approval_resolved" && e.id === approval.id && e.approved === true,
        ),
      ).toBe(true);

      // Reddedilen yazma dosyaya dokunmaz.
      gemini.emitMessage({
        toolCall: {
          functionCalls: [
            {
              id: "c_write2",
              name: "write_file",
              args: { path: "red.txt", content: "olmamali" },
            },
          ],
        },
      });
      const approval2 = await waitFor(() =>
        clientEvents().find((e) => e.type === "approval_request" && e.callId === "c_write2"),
      );
      bridge.handleClientText(
        JSON.stringify({ type: "approval_response", id: approval2.id, approved: false }),
      );
      const deniedResponse = await waitFor(() =>
        gemini.messages().find((m) => m.toolResponse?.functionResponses?.[0]?.id === "c_write2"),
      );
      expect(deniedResponse.toolResponse.functionResponses[0].response.error).toBeTruthy();
      expect(existsSync(join(dir, "red.txt"))).toBe(false);

      bridge.close();
    } finally {
      cleanup();
    }
  });
});

describe("Sunucu /api/voice/live WebSocket ucu (mock Gemini)", () => {
  let app: UlaqServer | null = null;
  let cleanupFn: (() => void) | null = null;

  afterEach(() => {
    try {
      app?.stop();
    } catch {
      /* yoksay */
    }
    app = null;
    try {
      cleanupFn?.();
    } catch {
      /* yoksay */
    }
    cleanupFn = null;
  });

  test("real WebSocket istemcisi ile ses, transkript ve onaylı tool akışı", async () => {
    const homeTmp = tempDir("ulaq-voice-home-");
    const workTmp = tempDir("ulaq-voice-cwd-");
    cleanupFn = () => {
      homeTmp.cleanup();
      workTmp.cleanup();
    };
    const config = testConfig(homeTmp.dir, workTmp.dir, {
      geminiApiKey: "test-key",
      liveModel: "gemini-3.8-live",
    });
    createBot(config, {
      id: "sesbot",
      name: "Ses Botu",
      systemPrompt: "VOZ BOT PROMPTU",
      tools: ["read_file", "write_file", "list_files"],
    });

    const sockets: FakeGeminiSocket[] = [];
    app = startServer({
      config,
      port: 0,
      cron: false,
      mcp: false,
      uiDistDir: join(workTmp.dir, "ui-dist"),
      approvalTimeoutMs: 3000,
      geminiConnect: () => {
        const socket = new FakeGeminiSocket();
        sockets.push(socket);
        return socket;
      },
    });

    const events: any[] = [];
    const binaries: Uint8Array[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/api/voice/live?botId=sesbot`);
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => {
      if (typeof event.data === "string") events.push(JSON.parse(event.data));
      else binaries.push(new Uint8Array(event.data as ArrayBuffer));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket açılamadı"));
    });

    const sessionEvent = await waitFor(() => events.find((e) => e.type === "session"));
    expect(sessionEvent.sessionId).toBeTruthy();
    expect(sessionEvent.botId).toBe("sesbot");

    const gemini = await waitFor(() => sockets[0]);
    gemini.emitOpen();
    const setup = await waitFor(() => gemini.messages().find((m) => m.setup));
    expect(setup.setup.model).toBe("models/gemini-3.8-live");
    expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    const systemText = setup.setup.systemInstruction.parts[0].text as string;
    expect(systemText).toContain("VOZ BOT PROMPTU");

    gemini.emitMessage({ setupComplete: {} });
    await waitFor(() => events.find((e) => e.type === "ready"));

    // Mikrofon PCM'si (16kHz) Gemini'ye gider.
    const micBytes = new Uint8Array([11, 12, 13, 14]);
    ws.send(micBytes);
    const audioMsg = await waitFor(() => gemini.messages().find((m) => m.realtimeInput?.audio));
    expect(audioMsg.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(base64ToBytes(audioMsg.realtimeInput.audio.data)).toEqual(micBytes);

    // Gemini'nin 24kHz PCM sesi istemciye ham bayt olarak gelir.
    const pcmBytes = new Uint8Array([21, 22, 23, 24]);
    gemini.emitMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: bytesToBase64(pcmBytes), mimeType: "audio/pcm;rate=24000" } }],
        },
      },
    });
    const played = await waitFor(() => binaries[0]);
    expect(played).toEqual(pcmBytes);

    // Transkript balonları ve barge-in olayı.
    gemini.emitMessage({
      serverContent: {
        inputTranscription: { text: "dosyayı yaz" },
        outputTranscription: { text: "tamam" },
      },
    });
    gemini.emitMessage({ serverContent: { interrupted: true } });
    gemini.emitMessage({ serverContent: { turnComplete: true } });
    await waitFor(() => events.find((e) => e.type === "turn_complete"));
    expect(events.find((e) => e.type === "interrupted")).toBeTruthy();
    expect(
      events
        .filter((e) => e.type === "transcript")
        .map((e) => [e.role, e.text]),
    ).toEqual([
      ["user", "dosyayı yaz"],
      ["assistant", "tamam"],
    ]);

    // Yazma tool'u onay kartı ister; onay WebSocket'ten gelir.
    gemini.emitMessage({
      toolCall: {
        functionCalls: [
          {
            id: "call_w",
            name: "write_file",
            args: { path: "voicenotes.txt", content: "merhaba" },
          },
        ],
      },
    });
    const approval = await waitFor(() =>
      events.find((e) => e.type === "approval_request" && e.callId === "call_w"),
    );
    ws.send(JSON.stringify({ type: "approval_response", id: approval.id, approved: true }));
    const toolResponse = await waitFor(() =>
      gemini.messages().find((m) => m.toolResponse?.functionResponses?.[0]?.id === "call_w"),
    );
    expect(toolResponse.toolResponse.functionResponses[0].response.result).toContain(
      "voicenotes.txt",
    );
    expect(readFileSync(join(workTmp.dir, "voicenotes.txt"), "utf8")).toBe("merhaba");

    // Transkript oturuma kaydedildi.
    const stored = app.store.getMessages(sessionEvent.sessionId);
    expect(stored.map((m) => [m.role, m.content])).toEqual([
      ["user", "dosyayı yaz"],
      ["assistant", "tamam"],
    ]);

    ws.close();
  });

  test("API anahtarı yoksa /api/voice/live 400 döner", async () => {
    const homeTmp = tempDir("ulaq-voice-home-");
    const workTmp = tempDir("ulaq-voice-cwd-");
    cleanupFn = () => {
      homeTmp.cleanup();
      workTmp.cleanup();
    };
    const config = testConfig(homeTmp.dir, workTmp.dir);
    app = startServer({
      config,
      port: 0,
      cron: false,
      mcp: false,
      uiDistDir: join(workTmp.dir, "ui-dist"),
    });
    const res = await fetch(`http://127.0.0.1:${app.port}/api/voice/live`, {
      headers: { upgrade: "websocket" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("GEMINI_API_KEY");
  });
});
