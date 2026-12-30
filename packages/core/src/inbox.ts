import { randomUUID } from "node:crypto";

/** Inbox satır türleri. */
export type InboxKind = "approval" | "question" | "error" | "done";

/** Tek inbox listesindeki satır. */
export interface InboxItem {
  id: string;
  agent: string;
  kind: InboxKind;
  title: string;
  options?: string[];
  createdAt: number;
  resolved?: string;
}

export type InboxEvent =
  | { type: "inbox_added"; item: InboxItem }
  | { type: "inbox_removed"; id: string };

export type InboxListener = (ev: InboxEvent) => void;

export const APPROVAL_OPTIONS = ["Onayla", "Reddet"] as const;

/** Liste sonsuz büyümesin: en eski bilgi satırları düşer. */
const MAX_ITEMS = 100;

function isWaitingKind(kind: InboxKind): boolean {
  return kind === "approval" || kind === "question";
}

function newId(): string {
  return `inb_${randomUUID().slice(0, 8)}`;
}

/**
 * Botların kullanıcıya bıraktığı tek liste: onay istekleri, sorular, hatalar
 * ve biten işler. Onay/soru satırları cevap bekler ve Promise döner; kullanıcı
 * cevaplayınca satır listeden düşer ve Promise çözülür.
 */
export class Inbox {
  private items = new Map<string, InboxItem>();
  private waiters = new Map<string, (answer: string) => void>();
  private listeners = new Set<InboxListener>();

  subscribe(fn: InboxListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(ev: InboxEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(ev);
      } catch {
        /* dinleyici hatası inbox'ı bozmaz */
      }
    }
  }

  private add(item: InboxItem): InboxItem {
    this.items.set(item.id, item);
    if (this.items.size > MAX_ITEMS) {
      for (const [id, existing] of this.items) {
        if (this.items.size <= MAX_ITEMS) break;
        if (isWaitingKind(existing.kind)) continue;
        this.items.delete(id);
      }
    }
    this.emit({ type: "inbox_added", item });
    return item;
  }

  /** En eski en üstte olacak şekilde tüm satırlar. */
  list(): InboxItem[] {
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Cevap bekleyen (onay/soru) satırlar. */
  pending(): InboxItem[] {
    return this.list().filter((i) => isWaitingKind(i.kind) && i.resolved === undefined);
  }

  pendingCount(): number {
    return this.pending().length;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Onay isteği; kullanıcı Onayla/Reddet'e basınca cevap metniyle çözülür. */
  approval(agent: string, title: string, opts: { id?: string } = {}): Promise<string> {
    const id = opts.id ?? newId();
    const item = this.add({
      id,
      agent,
      kind: "approval",
      title,
      options: [...APPROVAL_OPTIONS],
      createdAt: Date.now(),
    });
    return new Promise<string>((resolve) => this.waiters.set(item.id, resolve));
  }

  /** Soru; verilen seçeneklerden biriyle çözülür. */
  question(agent: string, title: string, options: string[]): Promise<string> {
    const clean = (Array.isArray(options) ? options : [])
      .map((o) => String(o ?? "").trim())
      .filter((o) => o.length > 0);
    const id = newId();
    const item = this.add({
      id,
      agent,
      kind: "question",
      title,
      options: clean.length > 0 ? clean : ["Tamam"],
      createdAt: Date.now(),
    });
    return new Promise<string>((resolve) => this.waiters.set(item.id, resolve));
  }

  /** Hata bildirimi; cevap beklemez. */
  error(agent: string, title: string): InboxItem {
    return this.add({
      id: newId(),
      agent,
      kind: "error",
      title,
      createdAt: Date.now(),
    });
  }

  /** Biten iş bildirimi; cevap beklemez. */
  done(agent: string, title: string): InboxItem {
    return this.add({
      id: newId(),
      agent,
      kind: "done",
      title,
      createdAt: Date.now(),
    });
  }

  /** Cevap bekleyen satırı cevaplar: satır düşer, Promise çözülür. */
  answer(id: string, answer: string): boolean {
    const waiter = this.waiters.get(id);
    const item = this.items.get(id);
    if (!waiter || !item) return false;
    item.resolved = answer;
    this.waiters.delete(id);
    this.items.delete(id);
    this.emit({ type: "inbox_removed", id });
    waiter(answer);
    return true;
  }

  /** Cevap beklemeyen bilgi satırını listeden düşürür. */
  dismiss(id: string): boolean {
    const item = this.items.get(id);
    if (!item || this.waiters.has(id)) return false;
    this.items.delete(id);
    this.emit({ type: "inbox_removed", id });
    return true;
  }
}

/** Sunucu genelinde tek inbox. */
export const inbox = new Inbox();
