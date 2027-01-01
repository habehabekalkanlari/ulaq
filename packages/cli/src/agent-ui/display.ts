import { botState, describeTool, isRateLimit, subagentStateFromNote, toolState } from "./agent-state";
import { firstLine, formatToolCall } from "../format";
import { formatReceipt, type ReceiptUsage } from "./receipt";
import {
  CLEAR_LINE,
  SPINNERS,
  Spinner,
  processSignals,
  type SpinnerHost,
  type SpinnerState,
} from "./spinner";
import { SubagentTree } from "./subagent-tree";

export { resolveTty } from "./spinner";

/** En hızlı spinner 100ms: ağaç varken tüm canlı bölge bu hızla yenilenir. */
const FASTEST_INTERVAL = Math.min(...Object.values(SPINNERS).map((s) => s.interval));
/** Etkileşimli istem "› " iki kolon. */
const PROMPT_COLUMNS = 2;

export interface DisplayOptions {
  /** `ulaq run` gibi etkileşimsiz akışta onay satırlarının altına eklenen ipuçları. */
  approvalLines?: (ev: any) => string[];
  /** Uyku satırını silmek için terminal genişliği (bilinmiyorsa satır silinmez). */
  columns?: number;
}

/** Gerçek process için host: stdout'a yazar, gerçek zamanlayıcı/saat/sinyal. */
export function displayHost(write: (text: string) => void, tty: boolean): SpinnerHost {
  return { write, tty, now: Date.now, signals: processSignals };
}

/** Sinyalsiz ve zamanlayıcısız host: Spinner kendi başına tick/Ctrl+C yapmaz, AgentDisplay yönetir. */
function passiveHost(host: SpinnerHost): SpinnerHost {
  return { ...host, setInterval: () => null, clearInterval: () => {}, signals: undefined };
}

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Agent olay akışını terminale yazar. TTY'de spinner satırı + alt agent ağacı canlı bölgede
 * yerinde yeniden çizilir; TTY değilse mevcut düz satırlar birebir korunur. Her iki modda
 * görev bitince fiş basılır.
 */
export class AgentDisplay {
  private spinner: Spinner;
  private tree = new SubagentTree();
  private bot = "ulaq";
  private startedAt = 0;
  private tools: Record<string, number> = {};
  private toolErrors = 0;
  private turns = 0;
  private usage: ReceiptUsage | undefined;
  private pending: ToolCall | null = null;
  private textOpen = false;
  private treeOnScreen = 0;
  private spinnerOnScreen = false;
  private idleOpen = false;
  private receipts = 0;
  private errors = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private timerMs = 0;
  private listening = false;

  constructor(
    private readonly host: SpinnerHost,
    private readonly opts: DisplayOptions = {},
  ) {
    this.spinner = new Spinner(passiveHost(host));
  }

  get hadError(): boolean {
    return this.errors > 0;
  }

  get spinning(): boolean {
    return this.spinner.active;
  }

  private get tty(): boolean {
    return this.host.tty;
  }

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private write(text: string): void {
    if (text) this.host.write(text);
  }

  /** Yeni mesaj/koşu: istatistikler ve ağaç sıfırlanır, süre başlar. */
  startRun(opts: { bot?: string } = {}): void {
    this.bot = opts.bot ?? "ulaq";
    this.startedAt = this.now();
    this.resetStats();
    this.tree = new SubagentTree();
  }

  private resetStats(): void {
    this.tools = {};
    this.toolErrors = 0;
    this.turns = 0;
    this.usage = undefined;
    this.pending = null;
  }

  // --- canlı bölge (TTY) ---

  private eraseLive(): void {
    if (!this.tty) return;
    if (this.spinnerOnScreen) this.write(`\r${CLEAR_LINE}`);
    if (this.treeOnScreen > 0) this.write(`\x1b[${this.treeOnScreen}A\r\x1b[J`);
    this.spinnerOnScreen = false;
    this.treeOnScreen = 0;
  }

  private paint(): void {
    if (!this.tty) return;
    if (this.tree.size > 0) {
      const lines = this.tree.lines(
        (state, elapsed) => {
          const spec = SPINNERS[state];
          return spec.frames[Math.floor(elapsed / spec.interval) % spec.frames.length];
        },
        this.now(),
      );
      this.write(`${lines.join("\n")}\n`);
      this.treeOnScreen = lines.length;
    }
    if (this.spinner.active) {
      this.spinner.repaint();
      this.spinnerOnScreen = true;
    }
  }

  private repaint(): void {
    if (!this.tty) return;
    if (this.spinnerOnScreen && this.treeOnScreen === 0 && this.tree.size === 0) {
      this.spinner.repaint(); // ucuz yol: yalnızca spinner satırı
      return;
    }
    this.eraseLive();
    this.paint();
  }

  private syncTimer(): void {
    const need = this.tty && (this.spinner.active || this.tree.size > 0);
    if (!need) {
      this.stopTimer();
      return;
    }
    const spinnerMs = this.spinner.active ? this.spinner.interval : FASTEST_INTERVAL;
    const ms = this.tree.size > 0 ? Math.min(FASTEST_INTERVAL, spinnerMs) : spinnerMs;
    if (this.timer !== null && this.timerMs === ms) return;
    this.stopTimer();
    this.timer = (this.host.setInterval ?? setInterval)(() => this.repaint(), ms) as ReturnType<typeof setInterval>;
    this.timerMs = ms;
    (this.timer as { unref?: () => void } | null)?.unref?.();
    if (!this.listening) {
      this.host.signals?.once("SIGINT", this.onInterrupt);
      this.listening = true;
    }
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    const clear = this.host.clearInterval ?? ((t: unknown) => clearInterval(t as ReturnType<typeof setInterval>));
    clear(this.timer);
    this.timer = null;
    this.timerMs = 0;
    if (this.listening) {
      this.host.signals?.removeListener("SIGINT", this.onInterrupt);
      this.listening = false;
    }
  }

  /** Ctrl+C: canlı bölgeyi sil, zamanlayıcıyı durdur, sinyali yeniden yükselt (varsayılan davranış korunur). */
  private onInterrupt = (): void => {
    this.listening = false;
    this.eraseLive();
    this.spinner.reset();
    this.tree = new SubagentTree();
    this.stopTimer();
    this.host.signals?.raise("SIGINT");
  };

  // --- yazma ---

  /** Akıyan metin (cevap/reasoning): canlı bölgeyi kaldırıp yazmaya başlar. */
  text(delta: string): void {
    if (!delta) return;
    if (this.tty && (this.spinnerOnScreen || this.treeOnScreen > 0)) {
      this.eraseLive();
      this.spinner.reset();
      this.stopTimer();
    }
    this.write(delta);
    this.textOpen = true;
  }

  endText(): void {
    if (!this.textOpen) return;
    this.textOpen = false;
    this.write("\n");
  }

  private commit(text: string): void {
    this.endText();
    this.eraseLive();
    this.write(`${text}\n`);
    this.paint();
    this.syncTimer();
  }

  /** Etkin spinner'ı durdurup satırını siler (stop() \r\x1b[K yazar); commit öncesi kullanılır. */
  private hideSpinner(): void {
    if (this.spinner.active) {
      this.spinner.stop();
      this.spinnerOnScreen = false;
    }
  }

  private setState(state: SpinnerState, label: string): void {
    if (!this.tty) return;
    this.spinner.setState(state, label);
    this.spinnerOnScreen = true;
    this.syncTimer();
  }

  /** Etkileşimli mod: boşta uyku satırı (statik; kullanıcı yazarken imleç oynamaz). */
  idle(): void {
    if (!this.tty || this.idleOpen) return;
    this.endText();
    this.write(`${SPINNERS.sleeping.frames[0]} boşta\n`);
    this.idleOpen = true;
  }

  /** Uyku satırını siler; inputLength = kullanıcının girdiği satır uzunluğu (satır taşması hesabı için). */
  endIdle(inputLength = 0): void {
    if (!this.tty || !this.idleOpen) return;
    this.idleOpen = false;
    const columns = this.opts.columns ?? 0;
    if (!columns) return;
    const promptRows = 1 + Math.floor((PROMPT_COLUMNS + Math.max(0, inputLength)) / columns);
    this.write(`\x1b[${promptRows + 1}A\r\x1b[M\x1b[${promptRows}B`);
  }

  /** Etkileşimli onay istemi: TTY'de y/n▌ çerçevesiyle, değilse mevcut metin. */
  approvalPrompt(ev: { id?: string; description?: string; tool?: string }): string {
    const body = `Onay gerekiyor: ${ev.description ?? ev.tool ?? "araç çağrısı"}\n  [e]vet / [h]ayır / [t]üm oturum için evet: `;
    return this.tty ? `${SPINNERS.askingToRun.frames[0]} ${body}` : `  ${body}`;
  }

  /** Etkileşimli onay öncesi canlı bölgeyi kaldırır (istem satırı spinner'ın üzerine yazılmasın). */
  suspend(): void {
    this.endText();
    this.eraseLive();
    this.spinner.reset();
    this.stopTimer();
  }

  // --- olaylar ---

  onEvent(ev: any): void {
    switch (ev?.type) {
      case "text_delta":
        this.text(typeof ev.text === "string" ? ev.text : "");
        break;
      case "bot_start":
        this.bot = ev.botId ?? this.bot;
        this.setState(botState(this.bot), String(ev.botName ?? this.bot));
        break;
      case "turn_start":
        this.turns = Math.max(this.turns, Number(ev.turn) || 0);
        this.setState(botState(this.bot), `tur ${ev.turn}`);
        break;
      case "tool_call_start":
        this.pending = { id: ev.id ?? "", name: String(ev.name ?? ""), args: ev.args ?? {} };
        if (this.tty) this.setState(toolState(ev.name), describeTool(this.pending.name, this.pending.args));
        else this.commit(formatToolCall(this.pending.name, this.pending.args));
        break;
      case "tool_result": {
        const mark = ev.isError ? "✗" : "✓";
        const detail = ev.summary ?? firstLine(String(ev.output ?? ""), 140);
        const name = String(ev.name ?? this.pending?.name ?? "tool");
        this.tools[name] = (this.tools[name] ?? 0) + 1;
        if (ev.isError) this.toolErrors += 1;
        this.hideSpinner();
        this.commit(`  ${mark} ${detail}`);
        this.syncTimer();
        break;
      }
      case "approval_request":
        this.hideSpinner();
        this.commit(`Onay gerekiyor (${ev.id}): ${ev.description ?? ev.tool ?? "araç çağrısı"}`);
        for (const line of this.opts.approvalLines?.(ev) ?? []) this.commit(line);
        this.setState("askingToRun", String(ev.description ?? ev.tool ?? "onay"));
        break;
      case "approval_resolved":
        this.hideSpinner();
        this.commit(`  onay ${ev.approved ? "verildi" : "reddedildi"} (${ev.id})`);
        if (this.pending) {
          this.setState(toolState(this.pending.name), describeTool(this.pending.name, this.pending.args));
        }
        break;
      case "model_fallback":
        this.hideSpinner();
        this.commit(`[model] ${ev.from} → ${ev.to} (${firstLine(String(ev.reason ?? ""), 100)})`);
        if (isRateLimit(ev.reason)) this.setState("rateLimited", `${ev.from} → ${ev.to}`);
        break;
      case "context_compacted":
        this.hideSpinner();
        this.commit(
          `[context] ${ev.removed} eski mesaj ${ev.summarized ? "özetlendi" : "çıkarıldı"} (${ev.tokensBefore}→${ev.tokensAfter} token)`,
        );
        this.setState("compacting", `${ev.removed} mesaj özetlendi`);
        break;
      case "subagent_start":
        this.tree.start({ id: ev.id, role: ev.role, task: ev.task, parentId: ev.parentId }, this.now());
        if (this.tty) {
          this.endText();
          this.repaint();
          this.syncTimer();
        } else {
          this.commit(`[alt-agent:${ev.role}] başladı — ${firstLine(String(ev.task ?? ""), 100)}`);
        }
        break;
      case "subagent_progress":
        this.tree.setState(ev.id, subagentStateFromNote(String(ev.note ?? ""), String(ev.role ?? "")));
        if (this.tty) {
          this.endText();
          this.repaint();
          this.syncTimer();
        } else {
          this.commit(`  [${ev.role}] ${ev.note}`);
        }
        break;
      case "subagent_done":
        this.tree.done(ev.id, Boolean(ev.ok), this.now());
        if (this.tty) {
          this.endText();
          this.repaint();
          this.syncTimer();
        } else {
          const summary = firstLine(String(ev.summary ?? ev.error ?? ""), 140);
          this.commit(`  [${ev.role}] ${ev.ok ? "tamamlandı" : "hata"} (${ev.turns} tur): ${summary}`);
        }
        break;
      case "done":
      case "bot_done":
        this.finishRun(ev);
        break;
      case "error":
        this.errors += 1;
        this.hideSpinner();
        this.commit(`Hata: ${ev.message ?? "bilinmeyen hata"}`);
        this.stopTimer();
        break;
      default:
        break;
    }
  }

  /** Akış sonunda açık metni kapatır, canlı bölgeyi kaldırır. */
  finish(): void {
    this.endText();
    this.eraseLive();
    this.spinner.reset();
    this.stopTimer();
  }

  private finishRun(ev: any): void {
    this.endText();
    if (this.tty) {
      // Ağacın son hali (✓/✗ satırları) ekranda kalır; yalnızca spinner satırı silinir.
      if (this.spinnerOnScreen) this.write(`\r${CLEAR_LINE}`);
      this.spinnerOnScreen = false;
      this.spinner.reset();
      this.treeOnScreen = 0;
      this.stopTimer();
    }
    if (ev.type === "done" && this.receipts > 0) return; // çok botlu: bot_done fişleri zaten basıldı
    // Ağaç ekranda yoksa (cevap metni akırken gizlenmiş olabilir) son hali bir kez basılır.
    if (this.tree.size > 0) {
      this.write(`${this.tree.lines((state) => SPINNERS[state].frames[0], this.now()).join("\n")}\n`);
    }
    if (ev.stopReason === "max_turns") this.write(`(tur bütçesi doldu: ${ev.turns ?? 0} tur)\n`);
    else if (ev.stopReason === "aborted") this.write("(iptal edildi)\n");
    this.turns = Number(ev.turns ?? this.turns) || 0;
    this.usage = ev.usage;
    this.write(
      `${formatReceipt({
        bot: ev.botId ?? this.bot,
        durationMs: this.now() - this.startedAt,
        tools: this.tools,
        toolErrors: this.toolErrors,
        subagents: this.tree.summary(),
        turns: this.turns,
        stopReason: String(ev.stopReason ?? "complete"),
        usage: this.usage,
      })}\n`,
    );
    this.receipts += 1;
    if (ev.type === "bot_done") {
      this.bot = "ulaq";
      this.tree = new SubagentTree();
      this.resetStats();
    }
  }
}
