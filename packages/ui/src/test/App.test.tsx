import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../App";
import type { StoredMessage } from "../types";

interface TestState {
  sessions: any[];
  messagesBySession: Record<string, StoredMessage[]>;
  listSessionsCalls: number;
  chatBodies: any[];
  approvals: Array<{ id: string; body: any }>;
  scripts: any[][];
  pendingApproval: ((decision: any) => void) | null;
  deleted: string[];
  renamed: Array<{ id: string; title: string }>;
  configUpdates: any[];
  config: any;
  configFail: boolean;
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
    if (url === "/api/sessions" && method === "GET") {
      state.listSessionsCalls += 1;
      return jsonResponse({ sessions: state.sessions });
    }
    if (url.startsWith("/api/search")) {
      return jsonResponse({ results: [] });
    }
    if (url.startsWith("/api/approvals/") && method === "POST") {
      const id = url.split("/").pop() ?? "";
      const body = JSON.parse(init.body);
      state.approvals.push({ id, body });
      const resolve = state.pendingApproval;
      state.pendingApproval = null;
      resolve?.(body);
      return jsonResponse({ ok: true });
    }
    if (url === "/api/chat" && method === "POST") {
      const body = JSON.parse(init.body);
      state.chatBodies.push(body);
      const script = state.scripts.shift() ?? [];
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (ev: any) => {
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
            } catch {
              /* kapanmış */
            }
          };
          try {
            for (const step of script) {
              send(step);
              if (step.type === "approval_request") {
                const decision = await new Promise<any>((resolve) => {
                  state.pendingApproval = resolve;
                });
                send({
                  type: "approval_resolved",
                  id: step.id,
                  callId: step.callId,
                  approved: decision.approved,
                  remember: decision.remember,
                });
              }
            }
            controller.close();
          } catch (err) {
            controller.error(err);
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
    listSessionsCalls: 0,
    chatBodies: [],
    approvals: [],
    scripts: [],
    pendingApproval: null,
    deleted: [],
    renamed: [],
    configUpdates: [],
    config: JSON.parse(JSON.stringify(baseConfig)),
    configFail: false,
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

    // çıktıyı aç
    expect(screen.queryByText(/exit_code: 0/)).toBeNull();
    fireEvent.click(screen.getByText("terminal").closest("button")!);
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

  test("write_file artifact panelini açar; kapatınca panel kalkar", async () => {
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
    expect(within(panel).getByText("# Not")).toBeTruthy();
    expect(within(panel).getByText("/tmp/not.md")).toBeTruthy();

    fireEvent.click(within(panel).getByRole("button", { name: "Paneli kapat" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Artifact paneli" })).toBeNull(),
    );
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
    expect(screen.getByText("Bağlam sıkıştırıldı: 3 eski mesaj özetlendi.")).toBeTruthy();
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
    expect(screen.getByText("terminal")).toBeTruthy();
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

  test("sunucuya bağlanılamazsa hata gösterir ve composer devre dışı kalır", async () => {
    state.configFail = true;
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("bağlanılamadı");
    expect((screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getAllByText("Core bağlantısı yok").length).toBeGreaterThanOrEqual(1);
  });
});
