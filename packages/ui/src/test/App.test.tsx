import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../App";
import type { StoredMessage } from "../types";

interface TestState {
  sessions: any[];
  bots: any[];
  messagesBySession: Record<string, StoredMessage[]>;
  listSessionsCalls: number;
  chatBodies: any[];
  approvals: Array<{ id: string; body: any }>;
  scripts: any[][];
  pendingApprovals: Record<string, (decision: any) => void>;
  deleted: string[];
  renamed: Array<{ id: string; title: string }>;
  configUpdates: any[];
  config: any;
  configFail: boolean;
  searchResponse: any;
  outputs: any[];
  /** Yan panelin /api/files ile okuduğu dosyalar (yol → içerik/sürüm). */
  files: Record<string, { path: string; content: string; version: string; size: number }>;
  fileSaves: any[];
}

let state: TestState;
const originalFetch = globalThis.fetch;

const baseConfig = {
  name: "ulaq",
  version: "0.1.0",
  defaultModel: "model-a",
  models: [
    { id: "model-a", label: "Model A", model: "a", base_url: "http://x", apiKeyConfigured: true },
    { id: "model-b", label: "Model B", model: "b", base_url: "http://x", apiKeyConfigured: true },
  ],
  cwd: "/tmp/proje",
  memoryLimits: { memory: 2200, user: 1375 },
  learning: true,
  fallback: [],
  contextLimit: 8192,
  compactionThreshold: 0.75,
  apiKeyConfigured: true,
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installFetch() {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url === "/api/config" && method === "PATCH") {
      const body = JSON.parse(init.body);
      state.configUpdates.push(body);
      state.config = {
        ...state.config,
        ...(body.model !== undefined ? { defaultModel: body.model } : {}),
        ...(body.fallback !== undefined ? { fallback: body.fallback } : {}),
        ...(body.contextLimit !== undefined ? { contextLimit: body.contextLimit } : {}),
        ...(body.learning !== undefined ? { learning: body.learning } : {}),
      };
      return jsonResponse(state.config);
    }
    if (url === "/api/config") {
      if (state.configFail) throw new Error("bağlantı reddedildi");
      return jsonResponse(state.config);
    }
    if (url === "/api/bots" && method === "GET") {
      return jsonResponse({ bots: state.bots });
    }
    if (url === "/api/activity" && method === "GET") {
      return jsonResponse({ activities: [] });
    }
    if (url === "/api/sessions" && method === "GET") {
      state.listSessionsCalls += 1;
      return jsonResponse({ sessions: state.sessions });
    }
    if (url.startsWith("/api/search")) {
      return jsonResponse(state.searchResponse ?? { results: [] });
    }
    if (url.startsWith("/api/files") && method === "GET") {
      const path = decodeURIComponent(url.split("path=")[1] ?? "");
      const found = state.files[path];
      return found ? jsonResponse(found) : jsonResponse({ error: `Dosya bulunamadı: ${path}` }, 404);
    }
    if (url === "/api/files" && method === "PUT") {
      state.fileSaves.push(JSON.parse(init.body));
      return jsonResponse({ ok: true, version: "v2", size: 0 });
    }
    if (url.startsWith("/api/outputs") && state.outputs.length > 0) {
      return jsonResponse({ outputs: state.outputs });
    }
    if (url.startsWith("/api/approvals/") && method === "POST") {
      const id = url.split("/").pop() ?? "";
      const body = JSON.parse(init.body);
      state.approvals.push({ id, body });
      const resolve = state.pendingApprovals[id];
      delete state.pendingApprovals[id];
      resolve?.(body);
      return jsonResponse({ ok: true });
    }
    if (url === "/api/chat" && method === "POST") {
      const body = JSON.parse(init.body);
      state.chatBodies.push(body);
      const script = state.scripts.shift() ?? [];
      const signal = init?.signal as AbortSignal | undefined;
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (ev: any) => {
            if (closed) return;
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
            } catch {
              closed = true;
            }
          };
          const abort = () => {
            if (closed) return;
            closed = true;
            try {
              controller.error(new DOMException("Aborted", "AbortError"));
            } catch {
              /* kapanmış */
            }
          };
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener("abort", abort, { once: true });
          try {
            for (const step of script) {
              if (closed) return;
              send(step);
              if (step.type === "approval_request") {
                const decision = await new Promise<any>((resolve) => {
                  state.pendingApprovals[step.id] = resolve;
                });
                if (closed) return;
                send({
                  type: "approval_resolved",
                  id: step.id,
                  callId: step.callId,
                  approved: decision.approved,
                  remember: decision.remember,
                });
              }
            }
            if (!closed) {
              closed = true;
              controller.close();
            }
          } catch (err) {
            if (!closed) {
              closed = true;
              controller.error(err);
            }
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      if (method === "PATCH") {
        const body = JSON.parse(init.body);
        state.renamed.push({ id, title: body.title });
        const session = state.sessions.find((s) => s.id === id);
        if (!session) return jsonResponse({ error: "Oturum bulunamadı" }, 404);
        session.title = body.title;
        return jsonResponse({ session });
      }
      if (method === "DELETE") {
        state.deleted.push(id);
        state.sessions = state.sessions.filter((s) => s.id !== id);
        return jsonResponse({ ok: true });
      }
      if (method === "GET") {
        const session = state.sessions.find((s) => s.id === id);
        if (!session) return jsonResponse({ error: "Oturum bulunamadı" }, 404);
        return jsonResponse({ session, messages: state.messagesBySession[id] ?? [] });
      }
    }
    return jsonResponse({ error: "bulunamadı" }, 404);
  }) as any;
}

beforeEach(() => {
  state = {
    sessions: [
      {
        id: "eski-1",
        title: "Eski sohbet",
        model: "model-a",
        created_at: 1,
        updated_at: Date.UTC(2026, 11, 18, 10, 0),
        message_count: 2,
      },
    ],
    messagesBySession: {},
    bots: [],
    listSessionsCalls: 0,
    chatBodies: [],
    approvals: [],
    scripts: [],
    pendingApprovals: {},
    deleted: [],
    renamed: [],
    configUpdates: [],
    config: JSON.parse(JSON.stringify(baseConfig)),
    configFail: false,
    searchResponse: null,
    outputs: [],
    files: {},
    fileSaves: [],
  };
  installFetch();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function sendMessage(text: string) {
  const textarea = await screen.findByLabelText("Mesaj yaz");
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Gönder" }));
}

describe("App", () => {
  test("ilk yüklemede karşılama, oturum listesi, model seçici ve öneriler görünür", async () => {
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    expect(screen.getByText("Eski sohbet")).toBeTruthy();
    expect(screen.getByText("/tmp/proje")).toBeTruthy();
    const select = screen.getByLabelText("Model seç") as HTMLSelectElement;
    expect(select.value).toBe("model-a");
    expect(within(select).getAllByRole("option")).toHaveLength(2);
    // sayfadaki tek ':' içeren butonlar öneri kartları değildir; erişilebilir adlarıyla doğrula
    expect(screen.getByRole("button", { name: /Projeyi keşfet/ })).toBeTruthy();
    expect(screen.getAllByText("Core bağlı").length).toBeGreaterThanOrEqual(1);
  });

  test("mesaj gönderir, streaming metni ve reasoning'i gösterir, listeyi yeniler", async () => {
    state.scripts.push([
      { type: "session", sessionId: "yeni-1", title: "selam" },
      { type: "turn_start", turn: 1 },
      { type: "reasoning_delta", text: "önce " },
      { type: "reasoning_delta", text: "düşünüyorum" },
      { type: "text_delta", text: "Mer" },
      { type: "text_delta", text: "haba" },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "done", sessionId: "yeni-1", text: "Merhaba", turns: 1, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("selam");

    await screen.findByText("Merhaba");
    expect(screen.getByText("selam")).toBeTruthy();
    expect(state.chatBodies).toHaveLength(1);
    expect(state.chatBodies[0]).toMatchObject({
      sessionId: null,
      message: "selam",
      model: "model-a",
    });

    const toggle = screen.getByRole("button", { name: "Düşünce" });
    fireEvent.click(toggle);
    expect(screen.getByText("önce düşünüyorum")).toBeTruthy();

    await waitFor(() => expect(state.listSessionsCalls).toBeGreaterThanOrEqual(2));
    // model seçici hâlâ erişilebilir ve gönderim yeniden mümkün
    expect(screen.getByRole("button", { name: "Gönder" })).toBeTruthy();
  });

  test("öneri kartına tıklamak istemi doğrudan gönderir", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-oneri" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Kısa cevap" },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "done", sessionId: "s-oneri", text: "Kısa cevap", turns: 1, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(screen.getByRole("button", { name: /Projeyi keşfet/ }));
    await screen.findByText("Kısa cevap");
    expect(state.chatBodies).toHaveLength(1);
    expect(state.chatBodies[0].message).toContain("klasördeki dosyaları listele");
  });

  test("akışta alt barda canlı durum gösterilir (tok/s, bağlam %), bitince kalkar", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-live" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Merhaba dünya, bu bir akış denemesidir." },
      { type: "text_delta", text: " Devam ediyor." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-live",
        text: "Merhaba dünya, bu bir akış denemesidir. Devam ediyor.",
        turns: 1,
        stopReason: "complete",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("canlı");

    // akış sırasında canlı satır görünür: tok/s ve bağlam yüzdesi içerir
    // (React span düğümünü hint/live arasında yeniden kullandığı için düğüm
    //  referansı değil, .composer-live varlığı doğrulanır)
    await waitFor(() => {
      const live = document.querySelector(".composer-live");
      expect(live?.textContent).toMatch(/Working · \d+ tok\/s · bağlam %\d+/);
    });

    // akış bitince canlı satır kalkar, ipucu döner
    await screen.findByText("Merhaba dünya, bu bir akış denemesidir. Devam ediyor.");
    await waitFor(() =>
      expect(screen.queryByText(/tok\/s/)).toBeNull(),
    );
    expect(screen.getByText("Enter gönder · Shift+Enter yeni satır")).toBeTruthy();
  });

  test("ara cümleler grup içinde küçük not olur, ana akışta yer tutmaz", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-not" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Bakıyorum." },
      {
        type: "tool_call_start",
        id: "c1",
        name: "web_search",
        args: { query: "omarchy" },
        requiresApproval: false,
      },
      { type: "tool_result", id: "c1", name: "web_search", output: "sonuç yok" },
      { type: "text_delta", text: "Reddit kanalı boş döndü. Başka kanala bakayım." },
      {
        type: "tool_call_start",
        id: "c2",
        name: "web_search",
        args: { query: "omarchy linux" },
        requiresApproval: false,
      },
      { type: "tool_result", id: "c2", name: "web_search", output: "2 sonuç" },
      { type: "text_delta", text: "\n\nİki sonuç buldum." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-not",
        text: "İki sonuç buldum.",
        turns: 1,
        stopReason: "complete",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("ara");

    // grup: 2 adım; mock script anında aktığı için bitmiş (katlanmış) hali görülür
    await screen.findByText(/2 adım ·/);

    // adımlar insan dilli; ara cümle ana akışta değil, adımın notunda
    fireEvent.click(screen.getByRole("button", { name: /2 adım/ }));
    expect(screen.getAllByText("Web'de aradı: omarchy").length).toBe(1);
    expect(screen.getAllByText("Web'de aradı: omarchy linux").length).toBe(1);
    expect(screen.getByText("Reddit kanalı boş döndü. Başka kanala bakayım.")).toBeTruthy();
    expect(screen.getByText("İki sonuç buldum.")).toBeTruthy();
    expect(screen.queryByText(/Reddit kanalı boş döndü/)?.closest(".msg-text")).toBeNull();
  });

  test("terminal onayı: Onayla POST eder, tool kartı tamamlanır ve çıktı açılır", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-onay" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1",
        name: "terminal",
        args: { command: "echo hi" },
        requiresApproval: true,
      },
      {
        type: "approval_request",
        id: "apr1",
        callId: "c1",
        tool: "terminal",
        args: { command: "echo hi" },
        description: "Run command: echo hi",
      },
      {
        type: "tool_result",
        id: "c1",
        name: "terminal",
        output: "exit_code: 0\nstdout:\nhi",
        isError: false,
        summary: "$ echo hi → çıkış 0",
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "turn_start", turn: 2 },
      { type: "text_delta", text: "İşlem tamam." },
      { type: "turn_end", turn: 2, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-onay",
        text: "İşlem tamam.",
        turns: 2,
        stopReason: "complete",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("çalıştır");

    await screen.findByText("Run command: echo hi");
    expect(screen.getByText("onay bekliyor")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reddet" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(state.approvals).toHaveLength(1));
    expect(state.approvals[0]).toEqual({ id: "apr1", body: { approved: true } });

    await screen.findByText("tamamlandı");
    expect(screen.queryByText("Run command: echo hi")).toBeNull();

    // devam turu aynı görsel blokta birleşir (tek avatar, devam sınıfı)
    await screen.findByText("İşlem tamam.");
    const replies = document.querySelectorAll(".msg-assistant");
    expect(replies.length).toBe(2);
    expect(replies[0].querySelector(".avatar")).toBeTruthy();
    expect(replies[1].classList.contains("msg-continuation")).toBe(true);
    expect(replies[1].querySelector(".avatar-spacer")).toBeTruthy();
    expect(replies[1].querySelector(".avatar")).toBeNull();

    // çıktıyı aç (adım satırı: insan dilli etiket)
    expect(screen.queryByText(/exit_code: 0/)).toBeNull();
    fireEvent.click(screen.getByText("Çalıştırdı: echo hi").closest("button")!);
    expect(screen.getByText(/exit_code: 0/)).toBeTruthy();
    expect(screen.getByText("$ echo hi → çıkış 0")).toBeTruthy();
  });

  test("terminal onayı reddedilirse tool kartı 'reddedildi' olur", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-red" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1",
        name: "terminal",
        args: { command: "rm -rf /tmp/x" },
        requiresApproval: true,
      },
      {
        type: "approval_request",
        id: "apr2",
        callId: "c1",
        tool: "terminal",
        args: { command: "rm -rf /tmp/x" },
        description: "Run command: rm -rf /tmp/x",
      },
      {
        type: "tool_result",
        id: "c1",
        name: "terminal",
        output: "Kullanıcı bu tool çağrısını reddetti.",
        isError: true,
        summary: "kullanıcı reddetti",
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "done", sessionId: "s-red", text: "", turns: 1, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("dene");
    await screen.findByText("Run command: rm -rf /tmp/x");
    fireEvent.click(screen.getByRole("button", { name: "Reddet" }));

    await waitFor(() => expect(state.approvals).toHaveLength(1));
    expect(state.approvals[0]).toEqual({ id: "apr2", body: { approved: false } });
    await screen.findByText("reddedildi");
    expect(screen.queryByRole("button", { name: "Onayla" })).toBeNull();
  });

  test("onay beklerken yeni mesaj gönderilebilir; eski onay kartı görünür kalır ve doğru işe cevap verir", async () => {
    state.scripts.push(
      [
        { type: "session", sessionId: "s-akis" },
        { type: "turn_start", turn: 1 },
        {
          type: "tool_call_start",
          id: "c1",
          name: "terminal",
          args: { command: "echo bir" },
          requiresApproval: true,
        },
        {
          type: "approval_request",
          id: "apr-akis",
          callId: "c1",
          tool: "terminal",
          args: { command: "echo bir" },
          description: "Run command: echo bir",
        },
        {
          type: "approval_resolved",
          id: "apr-akis",
          callId: "c1",
          approved: true,
        },
        {
          type: "tool_result",
          id: "c1",
          name: "terminal",
          output: "exit_code: 0\nstdout:\nbir",
          isError: false,
          summary: "$ echo bir → çıkış 0",
        },
        { type: "turn_end", turn: 1, finishReason: "tool_calls" },
        { type: "turn_start", turn: 2 },
        { type: "text_delta", text: "Birinci tamam." },
        { type: "turn_end", turn: 2, finishReason: "stop" },
        {
          type: "done",
          sessionId: "s-akis",
          text: "Birinci tamam.",
          turns: 2,
          stopReason: "complete",
        },
      ],
      [
        { type: "session", sessionId: "s-akis" },
        { type: "turn_start", turn: 1 },
        { type: "text_delta", text: "İkinci cevap." },
        { type: "turn_end", turn: 1, finishReason: "stop" },
        {
          type: "done",
          sessionId: "s-akis",
          text: "İkinci cevap.",
          turns: 1,
          stopReason: "complete",
        },
      ],
    );
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("birinci istek");

    await screen.findByText("Run command: echo bir");
    expect(screen.getByRole("button", { name: "Onayla" })).toBeTruthy();
    // Onay beklerken composer gönderime açık (Durdur da mevcut)
    expect(screen.getByRole("button", { name: "Gönder" })).toBeTruthy();

    await sendMessage("ikinci istek");
    await screen.findByText("İkinci cevap.");
    await waitFor(() => expect(state.chatBodies).toHaveLength(2));
    expect(state.chatBodies[1]).toMatchObject({
      sessionId: "s-akis",
      message: "ikinci istek",
    });
    // İkinci mesaj yeni tur olarak çalışırken eski onay kartı hâlâ görünür
    expect(screen.getByText("Run command: echo bir")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Onayla" })).toBeTruthy();
    expect(screen.getByText("birinci istek")).toBeTruthy();
    expect(screen.getByText("ikinci istek")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(state.approvals).toHaveLength(1));
    expect(state.approvals[0]).toEqual({ id: "apr-akis", body: { approved: true } });
    await screen.findByText("Birinci tamam.");
    expect(screen.queryByText("Run command: echo bir")).toBeNull();
  });

  test("aynı oturumda birden fazla bekleyen onay ayrı kartlarda görünür ve cevaplar doğru karta gider", async () => {
    const makeScript = (command: string, approvalId: string, reply: string) => [
      { type: "session", sessionId: "s-coklu" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1", // aynı call id farklı akışlarda çakışabilir
        name: "terminal",
        args: { command },
        requiresApproval: true,
      },
      {
        type: "approval_request",
        id: approvalId,
        callId: "c1",
        tool: "terminal",
        args: { command },
        description: `Run command: ${command}`,
      },
      {
        type: "approval_resolved",
        id: approvalId,
        callId: "c1",
        approved: true,
      },
      {
        type: "tool_result",
        id: "c1",
        name: "terminal",
        output: `exit_code: 0\nstdout:\n${reply}`,
        isError: false,
        summary: `$ ${command} → çıkış 0`,
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "text_delta", text: reply },
      {
        type: "done",
        sessionId: "s-coklu",
        text: reply,
        turns: 1,
        stopReason: "complete",
      },
    ];
    state.scripts.push(
      makeScript("echo bir", "apr-m1", "Bir bitti."),
      makeScript("echo iki", "apr-m2", "İki bitti."),
    );
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("birinci iş");
    await screen.findByText("Run command: echo bir");
    await sendMessage("ikinci iş");

    await screen.findByText("Run command: echo iki");
    const groups = screen.getAllByRole("group", { name: "Onay isteği" });
    expect(groups).toHaveLength(2);
    expect(groups[0].textContent).toContain("Run command: echo bir");
    expect(groups[1].textContent).toContain("Run command: echo iki");

    // Önce ikinci kartı onayla: yalnızca ikinci akışın onayı POST edilmeli
    fireEvent.click(within(groups[1]).getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(state.approvals).toHaveLength(1));
    expect(state.approvals[0]).toEqual({ id: "apr-m2", body: { approved: true } });
    await screen.findByText("İki bitti.");
    // İkinci kart kapandı, birinci kart hâlâ onay bekliyor
    expect(screen.getAllByRole("group", { name: "Onay isteği" })).toHaveLength(1);
    expect(screen.getByText("Run command: echo bir")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(state.approvals).toHaveLength(2));
    expect(state.approvals[1]).toEqual({ id: "apr-m1", body: { approved: true } });
    await screen.findByText("Bir bitti.");
    expect(screen.queryByRole("group", { name: "Onay isteği" })).toBeNull();
  });

  test("onay beklerken Durdur: bekleyen kart reddedilir, akış kapanır ve yeni mesaj yazılabilir", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-durdur" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1",
        name: "terminal",
        args: { command: "echo dur" },
        requiresApproval: true,
      },
      {
        type: "approval_request",
        id: "apr-durdur",
        callId: "c1",
        tool: "terminal",
        args: { command: "echo dur" },
        description: "Run command: echo dur",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("durdur testi");
    await screen.findByText("Run command: echo dur");

    fireEvent.click(screen.getByRole("button", { name: "Durdur" }));
    await screen.findByText("Durduruldu.");
    expect(screen.queryByRole("button", { name: "Onayla" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Durdur" })).toBeNull();
    expect(screen.getByText("reddedildi")).toBeTruthy();
    expect(state.approvals).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Gönder" })).toBeTruthy();
  });

  test("write_file artifact panelini açar; içeriği diskten yükler, Kaydet /api/files'a yazar, kapatınca panel kalkar", async () => {
    state.files = { "/tmp/not.md": { path: "/tmp/not.md", content: "# Not", version: "v1", size: 5 } };
    state.scripts.push([
      { type: "session", sessionId: "s-yaz" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1",
        name: "write_file",
        args: { path: "/tmp/not.md", content: "# Not" },
        requiresApproval: false,
      },
      {
        type: "tool_result",
        id: "c1",
        name: "write_file",
        output: "Wrote 5 bytes to /tmp/not.md",
        isError: false,
        summary: "not.md yazıldı",
        artifact: { path: "/tmp/not.md", content: "# Not", kind: "file" },
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "text_delta", text: "Dosya yazıldı." },
      { type: "done", sessionId: "s-yaz", text: "Dosya yazıldı.", turns: 2, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("dosya yaz");

    const panel = await screen.findByRole("complementary", { name: "Artifact paneli" });
    expect(within(panel).getByText("not.md")).toBeTruthy();
    expect(within(panel).getByText("/tmp/not.md")).toBeTruthy();
    // Panel artifact içeriği yerine dosyayı diskten okur ve düzenleyicide gösterir.
    const editor = (await within(panel).findByLabelText("Dosya içeriği")) as HTMLTextAreaElement;
    expect(editor.value).toBe("# Not");

    fireEvent.change(editor, { target: { value: "# Not (düzenlendi)" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(state.fileSaves).toEqual([
        { path: "/tmp/not.md", content: "# Not (düzenlendi)", version: "v1" },
      ]),
    );
    await within(panel).findByText("Kaydedildi");

    fireEvent.click(within(panel).getByRole("button", { name: "Paneli kapat" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Artifact paneli" })).toBeNull(),
    );
  });

  test("çıktı paneli açılıp kapanır; terminal çıktısını ve renklendirilmiş git diff'i gösterir", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-cikti" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "c1",
        name: "terminal",
        args: { command: "echo merhaba" },
        requiresApproval: false,
      },
      {
        type: "tool_result",
        id: "c1",
        name: "terminal",
        output: "exit_code: 0\nstdout:\nmerhaba",
        isError: false,
        summary: "$ echo merhaba → çıkış 0",
        diff: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-eski satir\n+yeni satir\n",
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "text_delta", text: "Komut tamam." },
      { type: "done", sessionId: "s-cikti", text: "Komut tamam.", turns: 2, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    // Kapalıyken panel yok, mevcut arayüz normal çalışır.
    expect(screen.queryByRole("complementary", { name: "Çıktı paneli" })).toBeNull();
    await sendMessage("komut çalıştır");
    await screen.findByText("Komut tamam.");

    fireEvent.click(screen.getByRole("button", { name: "Çıktı panelini aç" }));
    const panel = await screen.findByRole("complementary", { name: "Çıktı paneli" });
    expect(within(panel).getByText("$ echo merhaba")).toBeTruthy();
    expect(within(panel).getByText(/exit_code: 0/)).toBeTruthy();

    const add = panel.querySelector(".diff-add");
    expect(add?.textContent).toBe("+yeni satir");
    const del = panel.querySelector(".diff-del");
    expect(del?.textContent).toBe("-eski satir");
    expect(panel.querySelector(".diff-hunk")?.textContent).toContain("@@ -1 +1 @@");
    expect(panel.querySelector(".diff-meta")?.textContent).toContain("diff --git");
    expect(panel.querySelector(".diff-file")?.textContent).toContain("--- a/a.txt");

    fireEvent.click(within(panel).getByRole("button", { name: "Paneli kapat" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Çıktı paneli" })).toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Gönder" })).toBeTruthy();
  });

  test("model_fallback olayı hangi modele geçildiğini gösterir ve done sonrası kalır", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-fb" },
      { type: "turn_start", turn: 1 },
      { type: "model_fallback", from: "ana", to: "yedek", reason: "ana 429", turn: 1 },
      { type: "text_delta", text: "Yedekten cevap." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "done", sessionId: "s-fb", text: "Yedekten cevap.", turns: 1, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("selam");

    await screen.findByText("Yedekten cevap.");
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Yedek modele geçildi: ana → yedek");
    expect(status.textContent).toContain("Sebep: ana 429");
  });

  test("ücretli modele fallback uyarısı daha belirgin gösterilir", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-paid" },
      { type: "turn_start", turn: 1 },
      {
        type: "model_fallback",
        from: "freepi",
        to: "sandbase-paid",
        reason: "sağlayıcı 429",
        turn: 1,
      },
      { type: "text_delta", text: "Ücretli modelden cevap." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-paid",
        text: "Ücretli modelden cevap.",
        turns: 1,
        stopReason: "complete",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("selam");

    await screen.findByText("Ücretli modelden cevap.");
    const status = screen.getByRole("status");
    expect(status.textContent).toContain(
      "Ücretli modele geçildi: freepi → sandbase-paid. Sebep: sağlayıcı 429",
    );
    expect(document.querySelector(".fallback-note.paid")).toBeTruthy();
  });

  test("yargıç kararı cevabın altında rozet olarak görünür; ilk ret de kalır", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-judge" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "tamamlandı" },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-judge",
        text: "tamamlandı",
        turns: 1,
        stopReason: "complete",
      },
      {
        type: "judge_result",
        approved: false,
        reason: "dosya kanıtı yok",
        final: false,
        attempt: 1,
      },
      {
        type: "judge_result",
        approved: true,
        reason: "dosya diskte doğrulandı",
        final: true,
        attempt: 2,
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("dosya işi");

    await screen.findByText("tamamlandı");
    expect(screen.getByText("Yargıç reddetti — dosya kanıtı yok")).toBeTruthy();
    expect(screen.getByText("Yargıç onayladı — dosya diskte doğrulandı")).toBeTruthy();
  });

  test("context_compacted olayı notu gösterir ve done sonrası kalır", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-cmp" },
      { type: "turn_start", turn: 1 },
      {
        type: "context_compacted",
        removed: 3,
        kept: 4,
        tokensBefore: 1200,
        tokensAfter: 500,
        summarized: true,
      },
      { type: "text_delta", text: "Devam ediyorum." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      { type: "done", sessionId: "s-cmp", text: "Devam ediyorum.", turns: 1, stopReason: "complete" },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("devam");

    await screen.findByText("Devam ediyorum.");
    expect(screen.getByText("— 3 mesaj özetlendi —")).toBeTruthy();
  });

  test("subagent olayları UI kartını günceller (çalışıyor → bitti + özet)", async () => {
    state.scripts.push([
      { type: "session", sessionId: "s-sub" },
      { type: "turn_start", turn: 1 },
      {
        type: "tool_call_start",
        id: "d1",
        name: "delegate_task",
        args: { role: "elestirmen", task: "src dosyalarını incele" },
        requiresApproval: false,
      },
      { type: "subagent_start", id: "sub1", role: "elestirmen", task: "src dosyalarını incele" },
      { type: "subagent_progress", id: "sub1", role: "elestirmen", note: "read_file: src/a.ts" },
      {
        type: "tool_result",
        id: "d1",
        name: "delegate_task",
        output: "### [1] elestirmen\nBlocker yok",
        isError: false,
        summary: "1 alt agent tamamlandı",
      },
      {
        type: "subagent_done",
        id: "sub1",
        role: "elestirmen",
        ok: true,
        summary: "Blocker yok",
        turns: 2,
      },
      { type: "turn_end", turn: 1, finishReason: "tool_calls" },
      { type: "turn_start", turn: 2 },
      { type: "text_delta", text: "İnceleme tamamlandı." },
      { type: "turn_end", turn: 2, finishReason: "stop" },
      {
        type: "done",
        sessionId: "s-sub",
        text: "İnceleme tamamlandı.",
        turns: 2,
        stopReason: "complete",
      },
    ]);
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("incele");

    await screen.findByText("İnceleme tamamlandı.");
    expect(screen.getByText("elestirmen")).toBeTruthy();
    expect(screen.getByText("src dosyalarını incele")).toBeTruthy();
    expect(screen.getByText("bitti")).toBeTruthy();
    expect(screen.getByText("2 tur")).toBeTruthy();
    expect(screen.queryByText("Blocker yok")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Özeti göster" }));
    expect(screen.getByText("Blocker yok")).toBeTruthy();
  });

  test("geçmiş oturumu yükler (reasoning ve tool kartlarıyla)", async () => {
    state.messagesBySession["eski-1"] = [
      {
        id: 1,
        session_id: "eski-1",
        role: "user",
        content: "eski soru",
        reasoning: null,
        tool_calls: null,
        tool_call_id: null,
        name: null,
        created_at: 1,
      },
      {
        id: 2,
        session_id: "eski-1",
        role: "assistant",
        content: null,
        reasoning: "eski düşünce",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "terminal", arguments: '{"command":"ls"}' },
          },
        ],
        tool_call_id: null,
        name: null,
        created_at: 2,
      },
      {
        id: 3,
        session_id: "eski-1",
        role: "tool",
        content: "exit_code: 0\nstdout:\na.txt",
        reasoning: null,
        tool_calls: null,
        tool_call_id: "c1",
        name: "terminal",
        created_at: 3,
      },
      {
        id: 4,
        session_id: "eski-1",
        role: "assistant",
        content: "eski cevap",
        reasoning: null,
        tool_calls: null,
        tool_call_id: null,
        name: null,
        created_at: 4,
      },
    ];
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(screen.getByRole("button", { name: /^Eski sohbet/ }));

    await screen.findByText("eski cevap");
    expect(screen.getByText("eski soru")).toBeTruthy();
    expect(screen.getByText("Çalıştırdı: ls")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Düşünce" });
    fireEvent.click(toggle);
    expect(screen.getByText("eski düşünce")).toBeTruthy();
  });

  test("oturum silme: DELETE atılır, liste güncellenir", async () => {
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(screen.getByRole("button", { name: "Sil: Eski sohbet" }));
    await waitFor(() => expect(state.deleted).toEqual(["eski-1"]));
    await screen.findByText(/Henüz sohbet yok/);
  });

  test("oturum yeniden adlandırma: PATCH atılır ve liste güncellenir", async () => {
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(screen.getByRole("button", { name: "Yeniden adlandır: Eski sohbet" }));
    const input = screen.getByLabelText("Oturum başlığı") as HTMLInputElement;
    expect(input.value).toBe("Eski sohbet");
    fireEvent.change(input, { target: { value: "Yeni başlık" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() =>
      expect(state.renamed).toEqual([{ id: "eski-1", title: "Yeni başlık" }]),
    );
    await screen.findByText("Yeni başlık");
    expect(state.listSessionsCalls).toBeGreaterThanOrEqual(2);
  });

  test("ayarlar paneli: değerler /api/config'den gelir, kaydet PATCH atar ve model güncellenir", async () => {
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(screen.getByRole("button", { name: "Ayarlar" }));

    expect(screen.getByRole("dialog", { name: "Ayarlar" })).toBeTruthy();
    expect((screen.getByLabelText("Varsayılan model") as HTMLSelectElement).value).toBe("model-a");
    expect((screen.getByLabelText("Bağlam sınırı (context_limit)") as HTMLInputElement).value).toBe(
      "8192",
    );
    expect((screen.getByLabelText("Öğrenme döngüsü") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("tanımlı")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Varsayılan model"), { target: { value: "model-b" } });
    fireEvent.change(screen.getByLabelText("Yedek modele ekle"), { target: { value: "model-a" } });
    fireEvent.change(screen.getByLabelText("Bağlam sınırı (context_limit)"), {
      target: { value: "4096" },
    });
    fireEvent.click(screen.getByLabelText("Öğrenme döngüsü"));
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() =>
      expect(state.configUpdates).toEqual([
        {
          model: "model-b",
          fallback: ["model-a"],
          contextLimit: 4096,
          learning: false,
        },
      ]),
    );
    await screen.findByText("Ayarlar kaydedildi.");
    // kaydedilen model hem ayarlarda hem composer model seçicide geçerli
    expect((screen.getByLabelText("Varsayılan model") as HTMLSelectElement).value).toBe("model-b");
    expect((screen.getByLabelText("Model seç") as HTMLSelectElement).value).toBe("model-b");
  });

  test("mobil çekmece: menü butonu açar, kapat butonu kapatır", async () => {
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    const sidebar = document.querySelector(".sidebar")!;
    expect(sidebar.classList.contains("open")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Sohbet panelini aç" }));
    expect(sidebar.classList.contains("open")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Sohbet panelini kapat" }));
    expect(sidebar.classList.contains("open")).toBe(false);
  });

  test("bot listesi: bot seçimi oturumları filtreler, yeni sohbet botId ve profil modeliyle gider", async () => {
    state.bots = [
      {
        id: "ulaq",
        name: "Ulaq",
        avatar: "droid",
        color: "#e5484d",
        systemPrompt: "Ana prompt",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "Kod promptu",
        model: "model-b",
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
    ];
    state.sessions = [
      {
        id: "s-ulaq",
        title: "Ana sohbet",
        model: "model-a",
        bot_id: "ulaq",
        created_at: 1,
        updated_at: Date.UTC(2026, 11, 18, 10, 0),
        message_count: 1,
      },
      {
        id: "s-kod",
        title: "Kod sohbeti",
        model: "model-b",
        bot_id: "kodcu",
        created_at: 2,
        updated_at: Date.UTC(2026, 11, 18, 11, 0),
        message_count: 1,
      },
    ];
    state.scripts.push([
      { type: "session", sessionId: "yeni-kod", title: "selam kodcu" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Kod cevabı." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "yeni-kod",
        text: "Kod cevabı.",
        turns: 1,
        stopReason: "complete",
      },
    ]);

    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await screen.findByRole("button", { name: "Bot: Kodcu — boş" });

    // Varsayılan/aktif bot ulaq iken yalnızca ulaq oturumları listelenir.
    expect(screen.getByText("Ana sohbet")).toBeTruthy();
    expect(screen.queryByText("Kod sohbeti")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Bot: Kodcu — boş" }));
    await waitFor(() => expect(screen.getByText("Kod sohbeti")).toBeTruthy());
    expect(screen.queryByText("Ana sohbet")).toBeNull();
    expect((screen.getByLabelText("Model seç") as HTMLSelectElement).value).toBe("model-b");

    await sendMessage("selam kodcu");
    await screen.findByText("Kod cevabı.");
    expect(state.chatBodies).toHaveLength(1);
    expect(state.chatBodies[0]).toMatchObject({
      sessionId: null,
      message: "selam kodcu",
      botId: "kodcu",
      model: "model-b",
    });

    // Ulaq botuna dönünce model varsayılana döner ve ulaq oturumları görünür.
    fireEvent.click(screen.getByRole("button", { name: "Bot: Ulaq — boş" }));
    await waitFor(() => expect(screen.getByText("Ana sohbet")).toBeTruthy());
    expect(screen.queryByText("Kod sohbeti")).toBeNull();
    expect((screen.getByLabelText("Model seç") as HTMLSelectElement).value).toBe("model-a");
  });

  test("grup sohbeti: mention edilen botlar sırayla kendi avatar ve adlarıyla görünür", async () => {
    state.bots = [
      {
        id: "ulaq",
        name: "Ulaq",
        avatar: "droid",
        color: "#e5484d",
        systemPrompt: "Ana prompt",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "Kod promptu",
        model: "model-b",
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "elestirmen",
        name: "Eleştirmen",
        avatar: "alien",
        color: "#a1a7b0",
        systemPrompt: "Eleştiri promptu",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "pasif",
        name: "Pasif Bot",
        avatar: "ghost",
        color: "#9aa0aa",
        systemPrompt: "",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: false,
      },
    ];
    state.scripts.push([
      { type: "bot_start", botId: "kodcu", botName: "Kodcu", botIndex: 0, botTotal: 2 },
      { type: "session", sessionId: "grup-1", title: "birlikte bakın" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Kod cevabı." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "bot_done",
        sessionId: "grup-1",
        text: "Kod cevabı.",
        turns: 1,
        stopReason: "complete",
        botId: "kodcu",
      },
      { type: "bot_start", botId: "elestirmen", botName: "Eleştirmen", botIndex: 1, botTotal: 2 },
      { type: "session", sessionId: "grup-1", title: "birlikte bakın" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Eleştiri cevabı." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "bot_done",
        sessionId: "grup-1",
        text: "Eleştiri cevabı.",
        turns: 1,
        stopReason: "complete",
        botId: "elestirmen",
      },
      {
        type: "done",
        sessionId: "grup-1",
        text: "Eleştiri cevabı.",
        turns: 2,
        stopReason: "complete",
      },
    ]);

    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await sendMessage("@kodcu @elestirmen birlikte bakın");
    await screen.findByText("Eleştiri cevabı.");

    expect(state.chatBodies).toHaveLength(1);
    expect(state.chatBodies[0]).toMatchObject({
      sessionId: null,
      message: "@kodcu @elestirmen birlikte bakın",
      botId: "ulaq",
    });

    const replies = document.querySelectorAll(".msg-assistant");
    expect(replies).toHaveLength(2);
    expect(replies[0].classList.contains("msg-continuation")).toBe(false);
    expect(replies[0].getAttribute("data-bot-id")).toBe("kodcu");
    expect(replies[0].querySelector(".assistant-bot-name")?.textContent).toBe("Kodcu");
    expect(
      replies[0]
        .querySelector(".assistant-head .avatar .agent-avatar")
        ?.getAttribute("data-avatar-type"),
    ).toBe("mech");
    expect(replies[0].textContent).toContain("Kod cevabı.");

    expect(replies[1].classList.contains("msg-continuation")).toBe(false);
    expect(replies[1].getAttribute("data-bot-id")).toBe("elestirmen");
    expect(replies[1].querySelector(".assistant-bot-name")?.textContent).toBe("Eleştirmen");
    expect(
      replies[1]
        .querySelector(".assistant-head .avatar .agent-avatar")
        ?.getAttribute("data-avatar-type"),
    ).toBe("alien");
    expect(replies[1].textContent).toContain("Eleştiri cevabı.");
  });

  test("composer @ otomatik tamamlaması pasif botu dışlar ve mention'ı mesaja ekler", async () => {
    state.bots = [
      {
        id: "ulaq",
        name: "Ulaq",
        avatar: "droid",
        color: "#e5484d",
        systemPrompt: "Ana prompt",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "Kod promptu",
        model: "model-b",
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "pasif",
        name: "Pasif Bot",
        avatar: "ghost",
        color: "#9aa0aa",
        systemPrompt: "",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: false,
      },
    ];
    state.scripts.push([
      { type: "bot_start", botId: "kodcu", botName: "Kodcu", botIndex: 0, botTotal: 1 },
      { type: "session", sessionId: "mention-1", title: "@kodcu merhaba" },
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Kodcu cevabı." },
      { type: "turn_end", turn: 1, finishReason: "stop" },
      {
        type: "done",
        sessionId: "mention-1",
        text: "Kodcu cevabı.",
        turns: 1,
        stopReason: "complete",
      },
    ]);

    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await screen.findByRole("button", { name: "Bot: Kodcu — boş" });

    const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    textarea.setSelectionRange(1, 1);
    fireEvent.click(textarea);
    const menu = await screen.findByRole("listbox", { name: "Bot önerileri" });
    expect(within(menu).getAllByRole("option").map((o) => o.getAttribute("aria-label"))).toEqual([
      "Ulaq (@ulaq)",
      "Kodcu (@kodcu)",
    ]);
    expect(within(menu).queryByRole("option", { name: /Pasif Bot/ })).toBeNull();

    fireEvent.click(within(menu).getByRole("option", { name: "Kodcu (@kodcu)" }));
    expect(textarea.value).toBe("@kodcu ");
    fireEvent.change(textarea, { target: { value: "@kodcu merhaba" } });
    fireEvent.click(screen.getByRole("button", { name: "Gönder" }));

    await screen.findByText("Kodcu cevabı.");
    expect(state.chatBodies).toHaveLength(1);
    expect(state.chatBodies[0]).toMatchObject({
      message: "@kodcu merhaba",
      botId: "ulaq",
    });
    const reply = document.querySelector(".msg-assistant")!;
    expect(reply.getAttribute("data-bot-id")).toBe("kodcu");
    expect(reply.querySelector(".assistant-bot-name")?.textContent).toBe("Kodcu");
  });

  test("geçmişten yüklenen grup oturumunda her bot cevabı kendi kimliğiyle görünür", async () => {
    state.bots = [
      {
        id: "ulaq",
        name: "Ulaq",
        avatar: "droid",
        color: "#e5484d",
        systemPrompt: "Ana prompt",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "Kod promptu",
        model: "model-b",
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "elestirmen",
        name: "Eleştirmen",
        avatar: "alien",
        color: "#a1a7b0",
        systemPrompt: "Eleştiri promptu",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
    ];
    state.sessions = [
      {
        id: "s-grup",
        title: "Grup sohbeti",
        model: "model-a",
        bot_id: "ulaq",
        created_at: 1,
        updated_at: Date.UTC(2026, 11, 18, 10, 0),
        message_count: 3,
      },
    ];
    const baseMsg = {
      session_id: "s-grup",
      reasoning: null,
      tool_calls: null,
      tool_call_id: null,
      name: null,
      created_at: 1,
    };
    state.messagesBySession["s-grup"] = [
      {
        ...baseMsg,
        id: 1,
        role: "user",
        content: "@kodcu @elestirmen bakın",
        bot_id: null,
      },
      {
        ...baseMsg,
        id: 2,
        role: "assistant",
        content: "Kod cevabı.",
        bot_id: "kodcu",
      },
      {
        ...baseMsg,
        id: 3,
        role: "assistant",
        content: "Eleştiri cevabı.",
        bot_id: "elestirmen",
      },
    ];

    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    fireEvent.click(await screen.findByRole("button", { name: /^Grup sohbeti/ }));
    await screen.findByText("Kod cevabı.");

    const replies = document.querySelectorAll(".msg-assistant");
    expect(replies).toHaveLength(2);
    expect(replies[0].classList.contains("msg-continuation")).toBe(false);
    expect(replies[0].getAttribute("data-bot-id")).toBe("kodcu");
    expect(replies[0].querySelector(".assistant-bot-name")?.textContent).toBe("Kodcu");
    expect(replies[1].classList.contains("msg-continuation")).toBe(false);
    expect(replies[1].getAttribute("data-bot-id")).toBe("elestirmen");
    expect(replies[1].querySelector(".assistant-bot-name")?.textContent).toBe("Eleştirmen");
  });

  test("sunucuya bağlanılamazsa hata gösterir ve composer devre dışı kalır", async () => {
    state.configFail = true;
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("bağlanılamadı");
    expect((screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getAllByText("Core bağlantısı yok").length).toBeGreaterThanOrEqual(1);
  });

  test("Ctrl+K arama paleti açılır; gruplu sonuçtan iş seçilince çıktı paneli kaydı gösterir", async () => {
    state.searchResponse = {
      query: "kedi",
      engine: "fts5",
      results: [],
      groups: {
        chats: [],
        jobs: [
          {
            type: "job",
            id: "job:j1",
            title: "Kedinin işi",
            snippet: "kedi işi özeti",
            date: Date.UTC(2026, 0, 2, 3, 4),
            botId: "ulaq",
            botName: "Ulaq",
            jobId: "j1",
            sessionId: null,
            task: "Kedinin işi",
            status: "bitti",
            startedAt: Date.UTC(2026, 0, 2, 3, 4),
            finishedAt: null,
            outputSummary: null,
            error: null,
          },
        ],
        outputs: [],
        memory: [],
      },
    };
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByLabelText("Her yerde ara");
    expect(screen.getByRole("dialog", { name: "Arama paleti" })).toBeTruthy();
    fireEvent.change(input, { target: { value: "kedi" } });
    await screen.findByText("Kedinin işi");
    fireEvent.click(screen.getByRole("button", { name: /Kedinin işi/ }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Arama paleti" })).toBeNull());
    const panel = screen.getByLabelText("Çıktı paneli");
    expect(within(panel).getByText("Kedinin işi")).toBeTruthy();
    expect(within(panel).getByText(/kedi işi özeti/)).toBeTruthy();
  });

  test("Ctrl+K arama sonucundan sohbet seçilince o oturum açılır", async () => {
    state.searchResponse = {
      query: "eski",
      engine: "fts5",
      results: [],
      groups: {
        chats: [
          {
            type: "chat",
            id: "chat:eski-1:1",
            title: "Eski sohbet",
            snippet: "eski mesaj içeriği",
            date: Date.UTC(2026, 0, 2, 3, 4),
            botId: "ulaq",
            botName: "Ulaq",
            sessionId: "eski-1",
            sessionTitle: "Eski sohbet",
            messageId: 1,
            role: "user",
          },
        ],
        jobs: [],
        outputs: [],
        memory: [],
      },
    };
    const baseMsg = {
      session_id: "eski-1",
      reasoning: null,
      tool_calls: null,
      tool_call_id: null,
      name: null,
      created_at: 1,
    };
    state.messagesBySession["eski-1"] = [
      { ...baseMsg, id: 1, role: "user", content: "eski mesaj içeriği", bot_id: null },
      { ...baseMsg, id: 2, role: "assistant", content: "eski cevap", bot_id: "ulaq" },
    ];
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.change(await screen.findByLabelText("Her yerde ara"), {
      target: { value: "eski" },
    });
    await screen.findByText("Eski sohbet", { selector: ".search-palette-title" });
    const dialog = screen.getByRole("dialog", { name: "Arama paleti" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Eski sohbet/ }));
    await screen.findByText("eski cevap");
  });

  test("çıktı panelinden Bota gönder botu değiştirir ve taslağı kutuya yazar, göndermez", async () => {
    state.bots = [
      {
        id: "ulaq",
        name: "Ulaq",
        avatar: "droid",
        color: "#e5484d",
        systemPrompt: "",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
      {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      },
    ];
    state.outputs = [
      {
        id: 1,
        jobId: "j1",
        bot: "ulaq",
        sessionId: null,
        tool: "terminal",
        command: "echo merhaba",
        output: "merhaba dünya",
        isError: false,
        createdAt: Date.UTC(2026, 0, 2, 3, 4),
      },
    ];
    render(<App />);
    await screen.findByText("Merhaba. Bugün ne kuralım?");
    await screen.findByRole("button", { name: "Bot: Kodcu — boş" });

    fireEvent.click(screen.getByRole("button", { name: "Çıktı panelini aç" }));
    const panel = await screen.findByLabelText("Çıktı paneli");
    await within(panel).findByText("$ echo merhaba");

    fireEvent.click(within(panel).getByRole("button", { name: "Bota gönder" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Kodcu/ }));

    await waitFor(() => {
      const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
      expect(textarea.value).toContain("Komut çıktısı: echo merhaba");
      expect(textarea.value).toContain("merhaba dünya");
    });
    expect(state.chatBodies).toHaveLength(0);
    await screen.findByText(/Kodcu sohbetine hazırlandı/);
  });

});
