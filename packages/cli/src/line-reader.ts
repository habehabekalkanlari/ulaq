import type { Readable } from "node:stream";

/**
 * Basit satır okuyucu: TTY ve boru (pipe) girdisinde de satırları kaybetmeden sırayla verir.
 * Onay istemleri model akışı sırasında aynı girdi kuyruğundan okuyabilir.
 */
export class LineReader {
  private queue: string[] = [];
  private waiters: Array<(line: string | null) => void> = [];
  private buffer = "";
  private closed = false;

  constructor(private input: Readable) {
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => this.onData(String(chunk)));
    input.on("end", () => this.onEnd());
    input.on("close", () => this.onEnd());
  }

  private onData(text: string): void {
    this.buffer += text;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queue.push(line);
    }
  }

  private onEnd(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queue.push(line);
    }
    while (this.waiters.length > 0) this.waiters.shift()!(null);
  }

  next(prompt = ""): Promise<string | null> {
    if (prompt) process.stdout.write(prompt);
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.input.pause?.();
  }
}
