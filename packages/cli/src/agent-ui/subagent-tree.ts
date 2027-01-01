import { botState } from "./agent-state";
import { formatDuration } from "./receipt";
import type { SpinnerState } from "./spinner";

export { formatDuration } from "./receipt";

/** Bir alt agent (delegate_task) düğümü; parentId ile iç içe zincir kurulabilir. */
export interface SubagentNode {
  id: string;
  role: string;
  task: string;
  parentId: string | null;
  state: SpinnerState;
  startedAt: number;
  endedAt: number | null;
  ok: boolean | null;
}

export type FrameOf = (state: SpinnerState, elapsedMs: number) => string;

const plainFrame: FrameOf = (state) => state;

/**
 * delegate_task zincirinin ağaç modeli. Core bugün alt agent'lara delegate_task vermediği için
 * akışta iç içe olay üretilmez; parentId geldiğinde ağaç onu destekler.
 *
 *   Ulaq
 *   ├─ arastirmaci (searching) ●···
 *   │  └─ kodcu (writing) █
 *   └─ testci (runningTests) ○●○●
 */
export class SubagentTree {
  private nodes = new Map<string, SubagentNode>();

  start(ev: { id: string; role: string; task?: string; parentId?: string | null }, now: number = Date.now()): void {
    const existing = this.nodes.get(ev.id);
    if (existing) {
      existing.role = ev.role;
      existing.task = ev.task ?? existing.task;
      existing.state = botState(ev.role);
      return;
    }
    const parent = ev.parentId && this.nodes.has(ev.parentId) ? ev.parentId : null;
    this.nodes.set(ev.id, {
      id: ev.id,
      role: ev.role,
      task: ev.task ?? "",
      parentId: parent,
      state: botState(ev.role),
      startedAt: now,
      endedAt: null,
      ok: null,
    });
  }

  /** Bitmiş düğümün durumu değişmez; bilinmeyen id yok sayılır. */
  setState(id: string, state: SpinnerState): void {
    const node = this.nodes.get(id);
    if (node && node.endedAt === null) node.state = state;
  }

  done(id: string, ok: boolean, now: number = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.endedAt = now;
    node.ok = ok;
  }

  get size(): number {
    return this.nodes.size;
  }

  /** Fiş için özet: her alt agent ve durumu (bitmemişse ok null). */
  summary(): Array<{ role: string; ok: boolean | null }> {
    return [...this.nodes.values()].map((n) => ({ role: n.role, ok: n.ok }));
  }

  /** Ağacın satır sayısı ("Ulaq" kökü dahil); boşsa 0. */
  get height(): number {
    return this.nodes.size === 0 ? 0 : this.lines(plainFrame).length;
  }

  /** Ağacı metne çevirir; frameOf(state, geçenMs) her düğümün o anki frame'ini verir. */
  lines(frameOf: FrameOf = plainFrame, now: number = Date.now()): string[] {
    if (this.nodes.size === 0) return [];
    const ordered = [...this.nodes.values()];
    const render = (n: SubagentNode) =>
      n.endedAt !== null
        ? `${n.role} ${n.ok ? "✓" : "✗"} ${formatDuration(n.endedAt - n.startedAt)}`
        : `${n.role} (${n.state}) ${frameOf(n.state, now - n.startedAt)}`;
    const out = ["Ulaq"];
    const renderChildren = (parentId: string | null, prefix: string) => {
      const children = ordered.filter((n) => n.parentId === parentId);
      children.forEach((child, i) => {
        const last = i === children.length - 1;
        out.push(`${prefix}${last ? "└─ " : "├─ "}${render(child)}`);
        renderChildren(child.id, `${prefix}${last ? "   " : "│  "}`);
      });
    };
    renderChildren(null, "");
    return out;
  }
}
