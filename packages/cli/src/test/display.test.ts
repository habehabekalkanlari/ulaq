import { describe, expect, test } from "bun:test";
import { AgentDisplay } from "../agent-ui/display";
import { uiHarness } from "./agent-ui-harness";

const approvalLines = (ev: any) => [
  `  → onaylamak için: ulaq onayla ${ev.id}`,
  `  → reddetmek için: ulaq reddet ${ev.id}`,
];

describe("AgentDisplay: TTY değil (pipe/CI)", () => {
  test("mevcut düz satırlar korunur, fiş sona basılır, kaçış kodu yok", () => {
    const h = uiHarness(false);
    const d = new AgentDisplay(h.host, { approvalLines });
    d.startRun({ bot: "kodcu" });
    const events = [
      { type: "bot_start", botId: "kodcu", botName: "Kodcu", botIndex: 0, botTotal: 1 },
      { type: "text_delta", text: "Mer" },
      { type: "text_delta", text: "haba" },
      { type: "tool_call_start", id: "c1", name: "terminal", args: { command: "echo hi" } },
      { type: "approval_request", id: "apr_5", callId: "c1", tool: "terminal", description: "Komutu çalıştır" },
      { type: "approval_resolved", id: "apr_5", callId: "c1", approved: true },
      { type: "tool_result", id: "c1", name: "terminal", output: "hi", isError: false, summary: "ok" },
      { type: "tool_call_start", id: "c2", name: "read_file", args: { path: "yok" } },
      { type: "tool_result", id: "c2", name: "read_file", output: "Dosya bulunamadı", isError: true },
      { type: "subagent_start", id: "s1", role: "testci", task: "test" },
      { type: "subagent_progress", id: "s1", role: "testci", note: "web_search: x", turn: 1 },
      { type: "subagent_done", id: "s1", role: "testci", ok: true, turns: 2, summary: "tamam" },
      { type: "done", sessionId: "s", text: "Merhaba", turns: 2, stopReason: "complete", usage: { promptTokens: 980, completionTokens: 250, totalTokens: 1230 } },
    ];
    h.advance(42_000);
    for (const ev of events) d.onEvent(ev);
    const out = h.out();
    expect(out).toContain("Merhaba");
    expect(out).toContain('[tool] terminal {"command":"echo hi"}');
    expect(out).toContain("Onay gerekiyor (apr_5): Komutu çalıştır");
    expect(out).toContain("ulaq onayla apr_5");
    expect(out).toContain("ulaq reddet apr_5");
    expect(out).toContain("  onay verildi (apr_5)");
    expect(out).toContain("  ✓ ok");
    expect(out).toContain("  ✗ Dosya bulunamadı");
    expect(out).toContain("[alt-agent:testci] başladı — test");
    expect(out).toContain("  [testci] web_search: x");
    expect(out).toContain("  [testci] tamamlandı (2 tur): tamam");
    // fişten önce ağacın son hali (✓ ve süre) bir kez basılır
    expect(out).toContain("Ulaq\n└─ testci ✓ 0sn\n┌─ Ulaq fişi");
    expect(out).toContain("┌─ Ulaq fişi");
    expect(out).toContain("│ Bot: kodcu");
    expect(out).toContain("│ Süre: 42sn");
    expect(out).toContain("│ Tool: 2 (read_file ×1, terminal ×1; 1 hata)");
    expect(out).toContain("│ Alt agent: 1 (testci ✓)");
    expect(out).toContain("│ Tur: 2");
    expect(out).toContain("│ Token: 1.2k (girdi 980 · çıktı 250)");
    expect(out).toContain("│ Durum: tamamlandı");
    // fiş kutusu kapalı: alt çizgi başlıkla aynı genişlikte
    const receiptLines = out.slice(out.indexOf("┌─ Ulaq fişi")).trimEnd().split("\n");
    expect(receiptLines.at(-1)!.length).toBe(receiptLines[0].length);
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\r");
    expect(h.timers).toHaveLength(0);
  });

  test("model fallback, context özeti ve hata satırları", () => {
    const h = uiHarness(false);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "ulaq" });
    d.onEvent({ type: "model_fallback", from: "ana", to: "yedek", reason: "HTTP 429 Too Many Requests" });
    d.onEvent({ type: "context_compacted", removed: 3, kept: 5, tokensBefore: 1000, tokensAfter: 400, summarized: true });
    d.onEvent({ type: "context_compacted", removed: 2, kept: 5, tokensBefore: 900, tokensAfter: 500, summarized: false });
    d.onEvent({ type: "error", message: "sunucu patladı" });
    const out = h.out();
    expect(out).toContain("[model] ana → yedek (HTTP 429 Too Many Requests)");
    expect(out).toContain("[context] 3 eski mesaj özetlendi (1000→400 token)");
    expect(out).toContain("[context] 2 eski mesaj çıkarıldı (900→500 token)");
    expect(out).toContain("Hata: sunucu patladı");
    // TTY değil: spinner durum satırı yok, sadece mevcut çizgiler
    expect(out).not.toContain("[rateLimited]");
    expect(out).not.toContain("[compacting]");
    expect(d.hadError).toBe(true);
  });

  test("çok botlu akışta her bot_done için ayrı fiş, son done için fiş yok", () => {
    const h = uiHarness(false);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "arastirmaci" });
    d.onEvent({ type: "bot_start", botId: "arastirmaci", botName: "Araştırmacı", botIndex: 0, botTotal: 2 });
    d.onEvent({ type: "tool_result", id: "c1", name: "web_search", output: "x", isError: false, summary: "ok" });
    d.onEvent({ type: "bot_done", sessionId: "s", text: "a", turns: 1, stopReason: "complete", botId: "arastirmaci" });
    d.onEvent({ type: "bot_start", botId: "kodcu", botName: "Kodcu", botIndex: 1, botTotal: 2 });
    d.onEvent({ type: "bot_done", sessionId: "s", text: "k", turns: 3, stopReason: "complete", botId: "kodcu" });
    d.onEvent({ type: "done", sessionId: "s", text: "a", turns: 4, stopReason: "complete" });
    const out = h.out();
    expect(out.match(/┌─ Ulaq fişi/g)).toHaveLength(2);
    expect(out).toContain("│ Bot: arastirmaci");
    expect(out).toContain("│ Bot: kodcu");
    expect(out).not.toContain("│ Bot: ulaq");
  });

  test("TTY değilken idle ve onay istemi hiçbir şey basmaz; onay istemi mevcut metni döndürür", () => {
    const h = uiHarness(false);
    const d = new AgentDisplay(h.host);
    d.idle();
    d.endIdle(5);
    expect(d.approvalPrompt({ id: "apr_1", description: "Komut çalıştır" })).toBe(
      "  Onay gerekiyor: Komut çalıştır\n  [e]vet / [h]ayır / [t]üm oturum için evet: ",
    );
    expect(h.out()).toBe("");
  });
});

describe("AgentDisplay: TTY", () => {
  test("tool çağrısı spinner satırı açar, tick yerinde günceller, sonuç satırı kapatır", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "arastirmaci" });
    d.onEvent({ type: "tool_call_start", id: "c1", name: "web_search", args: { query: "bun" } });
    expect(h.out()).toBe('\r●··· web_search "bun"\x1b[K');
    h.advance(200);
    h.tick();
    expect(h.out()).toBe('\r●··· web_search "bun"\x1b[K\r··●· web_search "bun"\x1b[K');
    d.onEvent({ type: "tool_result", id: "c1", name: "web_search", output: "uzun", isError: false, summary: "3 sonuç" });
    expect(h.out().endsWith("\r\x1b[K  ✓ 3 sonuç\n")).toBe(true);
    expect(h.timers[0].cleared).toBe(true);
    // hatalı sonuç ✗ ile kapanır
    d.onEvent({ type: "tool_call_start", id: "c2", name: "read_file", args: { path: "yok" } });
    d.onEvent({ type: "tool_result", id: "c2", name: "read_file", output: "Dosya bulunamadı", isError: true });
    expect(h.out().endsWith("\r\x1b[K  ✗ Dosya bulunamadı\n")).toBe(true);
  });

  test("onay beklerken askingToRun (y/n▌) döner, onay çizgisi kapanınca sonuç yazılır", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host, { approvalLines });
    d.startRun({ bot: "kodcu" });
    d.onEvent({ type: "tool_call_start", id: "c1", name: "terminal", args: { command: "rm x" } });
    expect(h.out()).toBe("\r◌ terminal rm x\x1b[K");
    h.writes.length = 0;
    d.onEvent({ type: "approval_request", id: "apr_5", callId: "c1", tool: "terminal", description: "Komutu çalıştır" });
    expect(h.writes.join("")).toBe(
      "\r\x1b[K" +
        "Onay gerekiyor (apr_5): Komutu çalıştır\n" +
        "  → onaylamak için: ulaq onayla apr_5\n" +
        "  → reddetmek için: ulaq reddet apr_5\n" +
        "\ry/n▌ Komutu çalıştır\x1b[K",
    );
    h.advance(500);
    h.tick();
    expect(h.out().endsWith("\ry/n  Komutu çalıştır\x1b[K")).toBe(true);
    h.writes.length = 0;
    d.onEvent({ type: "approval_resolved", id: "apr_5", callId: "c1", approved: false });
    d.onEvent({ type: "tool_result", id: "c1", name: "terminal", output: "Kullanıcı reddetti", isError: true });
    expect(h.writes.join("")).toBe("\r\x1b[K  onay reddedildi (apr_5)\n\r◌ terminal rm x\x1b[K\r\x1b[K  ✗ Kullanıcı reddetti\n");
  });

  test("alt agent ağacı canlı bölge: yeniden çizim, tick, bitince ✓ ve süre", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "ulaq" });
    d.onEvent({ type: "turn_start", turn: 1 });
    expect(h.out()).toBe("\r◌ tur 1\x1b[K");
    h.writes.length = 0;
    d.onEvent({ type: "subagent_start", id: "s1", role: "arastirmaci", task: "ara" });
    expect(h.writes.join("")).toBe("\r\x1b[K" + "Ulaq\n└─ arastirmaci (searching) ●···\n" + "\r◌ tur 1\x1b[K");
    h.advance(5000);
    h.writes.length = 0;
    d.onEvent({ type: "subagent_start", id: "s2", role: "testci", task: "test" });
    expect(h.writes.join("")).toBe("\r\x1b[K\x1b[2A\r\x1b[J" + "Ulaq\n├─ arastirmaci (searching) ··●·\n└─ testci (runningTests) ○○○○\n" + "\r○ tur 1\x1b[K");
    // tick: tüm canlı bölge yerinde yenilenir
    h.advance(100);
    h.writes.length = 0;
    h.tick();
    expect(h.writes.join("")).toBe("\r\x1b[K\x1b[3A\r\x1b[J" + "Ulaq\n├─ arastirmaci (searching) ···●\n└─ testci (runningTests) ○○○○\n" + "\r○ tur 1\x1b[K");
    // sonuç satırı ağacın üstüne yazılır, ağaç alta geri çizilir
    h.advance(7000);
    h.writes.length = 0;
    d.onEvent({ type: "subagent_done", id: "s1", role: "arastirmaci", ok: true, turns: 2, summary: "tamam" });
    expect(h.writes.join("")).toBe("\r\x1b[K\x1b[3A\r\x1b[J" + "Ulaq\n├─ arastirmaci ✓ 12sn\n└─ testci (runningTests) ○●○●\n" + "\r◉ tur 1\x1b[K");
    d.onEvent({ type: "text_delta", text: "Son" });
    expect(h.out().endsWith("\r\x1b[K\x1b[3A\r\x1b[JSon")).toBe(true);
    h.writes.length = 0;
    d.onEvent({ type: "done", sessionId: "s", text: "Son", turns: 1, stopReason: "complete" });
    const tail = h.writes.join("");
    expect(tail.startsWith("\nUlaq\n├─ arastirmaci ✓ 12sn\n└─ testci (runningTests) ○○○○\n┌─ Ulaq fişi")).toBe(true);
    expect(tail).toContain("┌─ Ulaq fişi");
    expect(tail).toContain("│ Alt agent: 2 (arastirmaci ✓, testci …)");
  });

  test("429 fallback rateLimited spinner'ı, context özeti compacting", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "ulaq" });
    d.onEvent({ type: "model_fallback", from: "ana", to: "yedek", reason: "HTTP 429" });
    expect(h.out().endsWith("\r◷ ana → yedek\x1b[K")).toBe(true);
    d.onEvent({ type: "context_compacted", removed: 3, kept: 5, tokensBefore: 1000, tokensAfter: 400, summarized: true });
    expect(h.out().endsWith("\r░░░░ 3 mesaj özetlendi\x1b[K")).toBe(true);
    d.onEvent({ type: "turn_start", turn: 2 });
    expect(h.out().endsWith("\r◌ tur 2\x1b[K")).toBe(true);
  });

  test("idle: uyku satırı, mesaj gelince satır silinir; kolon yoksa silinmez", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host, { columns: 80 });
    d.idle();
    expect(h.out()).toBe("z    boşta\n");
    d.endIdle(5); // "› selam" tek satır: boşta + istem satırı yukarı, satır sil, imleç geri
    expect(h.out()).toBe("z    boşta\n\x1b[2A\r\x1b[M\x1b[1B");
    const h2 = uiHarness(true);
    const d2 = new AgentDisplay(h2.host);
    d2.idle();
    d2.endIdle(5);
    expect(h2.out()).toBe("z    boşta\n");
  });

  test("onay istemi TTY'de y/n▌ çerçevesiyle başlar", () => {
    const d = new AgentDisplay(uiHarness(true).host);
    expect(d.approvalPrompt({ id: "apr_1", description: "Komut çalıştır" })).toBe(
      "y/n▌ Onay gerekiyor: Komut çalıştır\n  [e]vet / [h]ayır / [t]üm oturum için evet: ",
    );
  });

  test("Ctrl+C: canlı bölge temizlenir, sinyal yeniden yükseltilir", () => {
    const h = uiHarness(true);
    const d = new AgentDisplay(h.host);
    d.startRun({ bot: "ulaq" });
    d.onEvent({ type: "subagent_start", id: "s1", role: "kodcu", task: "y" });
    d.onEvent({ type: "tool_call_start", id: "c1", name: "read_file", args: { path: "a" } });
    h.writes.length = 0;
    h.signals.emit("SIGINT");
    // spinner satırı + 2 satırlık ağaç silinir
    expect(h.writes.join("")).toBe("\r\x1b[K\x1b[2A\r\x1b[J");
    expect(h.raised()).toEqual(["SIGINT"]);
    expect(d.spinning).toBe(false);
    expect(h.timers.every((t) => t.cleared)).toBe(true);
  });
});
