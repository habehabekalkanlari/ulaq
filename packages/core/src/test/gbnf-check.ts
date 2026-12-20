/**
 * Test amaçlı küçük GBNF denetleyicisi: üretilen gramerin geçerli olduğunu ve
 * verilen JSON metnini kabul edip etmediğini sınar. Yalnızca testlerde kullanılır;
 * üretim kodu bu dosyaya bağımlı değildir.
 *
 * Desteklenen sözdizimi: "literal" (escape'li), [char-class] (^, aralık, \x),
 * ( grup ), | alternasyon, ?, *, +, {n}, {n,}, {n,m}, kural referansı.
 */

interface Part {
  atom: Atom;
  min: number;
  max: number; // Infinity = sınırsız
}

type Atom =
  | { kind: "lit"; text: string }
  | { kind: "class"; test: (ch: string) => boolean }
  | { kind: "group"; id: number; alts: Part[][] }
  | { kind: "ref"; name: string };

export interface GbnfGrammar {
  rules: Map<string, Part[][]>;
  root: string;
  match(text: string): boolean;
}

const MAX_STEPS = 500_000;

function parseEscape(src: string, i: number): { value: string; next: number } {
  const ch = src[i];
  const simple: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    b: "\b",
    f: "\f",
    '"': '"',
    "\\": "\\",
    "/": "/",
    "[": "[",
    "]": "]",
  };
  if (ch !== undefined && ch in simple) return { value: simple[ch]!, next: i + 1 };
  if (ch === "x") {
    const hex = src.slice(i + 1, i + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error(`geçersiz \\x kaçışı: ${hex}`);
    return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 3 };
  }
  if (ch === "u") {
    const hex = src.slice(i + 1, i + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error(`geçersiz \\u kaçışı: ${hex}`);
    return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 5 };
  }
  throw new Error(`bilinmeyen kaçış: \\${String(ch)}`);
}

function parseLiteral(src: string, start: number): { text: string; next: number } {
  let i = start + 1;
  let text = "";
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') return { text, next: i + 1 };
    if (ch === "\\") {
      const esc = parseEscape(src, i + 1);
      text += esc.value;
      i = esc.next;
      continue;
    }
    text += ch;
    i += 1;
  }
  throw new Error("kapanmamış literal");
}

function parseCharClass(src: string, start: number): { test: (ch: string) => boolean; next: number } {
  let i = start + 1;
  let negate = false;
  if (src[i] === "^") {
    negate = true;
    i += 1;
  }
  const ranges: Array<[number, number]> = [];
  let first = true;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "]" && !first) {
      const test = (c: string) => {
        const code = c.codePointAt(0)!;
        const inside = ranges.some(([lo, hi]) => code >= lo && code <= hi);
        return negate ? !inside : inside;
      };
      return { test, next: i + 1 };
    }
    first = false;
    let value: string;
    if (ch === "\\") {
      const esc = parseEscape(src, i + 1);
      value = esc.value;
      i = esc.next;
    } else {
      value = ch;
      i += 1;
    }
    if (src[i] === "-" && i + 1 < src.length && src[i + 1] !== "]") {
      i += 1;
      let hiChar: string;
      if (src[i] === "\\") {
        const esc = parseEscape(src, i + 1);
        hiChar = esc.value;
        i = esc.next;
      } else {
        hiChar = src[i]!;
        i += 1;
      }
      ranges.push([value.codePointAt(0)!, hiChar.codePointAt(0)!]);
    } else {
      const code = value.codePointAt(0)!;
      ranges.push([code, code]);
    }
  }
  throw new Error("kapanmamış karakter sınıfı");
}

let groupIds = 0;

class Parser {
  private i = 0;
  constructor(private readonly src: string) {}

  parseRuleBody(): Part[][] {
    const alts = this.parseAlt();
    this.skipWs();
    if (this.i !== this.src.length) {
      throw new Error(`kural gövdesinde beklenmeyen karakter: ${this.src.slice(this.i, this.i + 20)}`);
    }
    return alts;
  }

  private skipWs() {
    while (this.i < this.src.length && /\s/.test(this.src[this.i]!)) this.i += 1;
  }

  private parseAlt(): Part[][] {
    const alts: Part[][] = [];
    let seq: Part[] = [];
    while (this.i < this.src.length) {
      this.skipWs();
      if (this.i >= this.src.length) break;
      const ch = this.src[this.i]!;
      if (ch === "|") {
        alts.push(seq);
        seq = [];
        this.i += 1;
        continue;
      }
      if (ch === ")") break;
      seq.push(this.parseRepeat(this.parseAtom()));
    }
    alts.push(seq);
    return alts;
  }

  private parseAtom(): Atom {
    this.skipWs();
    const ch = this.src[this.i];
    if (ch === undefined) throw new Error("beklenmeyen kural sonu");
    if (ch === '"') {
      const lit = parseLiteral(this.src, this.i);
      this.i = lit.next;
      return { kind: "lit", text: lit.text };
    }
    if (ch === "[") {
      const cls = parseCharClass(this.src, this.i);
      this.i = cls.next;
      return { kind: "class", test: cls.test };
    }
    if (ch === "(") {
      this.i += 1;
      const alts = this.parseAlt();
      this.skipWs();
      if (this.src[this.i] !== ")") throw new Error("kapanmamış grup");
      this.i += 1;
      groupIds += 1;
      return { kind: "group", id: groupIds, alts };
    }
    const m = /^[A-Za-z0-9_-]+/.exec(this.src.slice(this.i));
    if (m) {
      this.i += m[0].length;
      return { kind: "ref", name: m[0] };
    }
    throw new Error(`bilinmeyen atom: ${this.src.slice(this.i, this.i + 20)}`);
  }

  private parseRepeat(atom: Atom): Part {
    this.skipWs();
    const ch = this.src[this.i];
    if (ch === "?") {
      this.i += 1;
      return { atom, min: 0, max: 1 };
    }
    if (ch === "*") {
      this.i += 1;
      return { atom, min: 0, max: Infinity };
    }
    if (ch === "+") {
      this.i += 1;
      return { atom, min: 1, max: Infinity };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.i));
      if (!m) throw new Error(`geçersiz tekrar: ${this.src.slice(this.i, this.i + 12)}`);
      this.i += m[0].length;
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
      return { atom, min, max };
    }
    return { atom, min: 1, max: 1 };
  }
}

export function parseGbnf(text: string): GbnfGrammar {
  const rules = new Map<string, Part[][]>();
  const lines = text.split(/\r?\n/);
  let pending: { name: string; body: string } | null = null;
  const flush = () => {
    if (!pending) return;
    rules.set(pending.name, new Parser(pending.body).parseRuleBody());
    pending = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9_-]+)\s*::=\s*(.*)$/.exec(line);
    if (m) {
      flush();
      pending = { name: m[1]!, body: m[2]! };
    } else if (pending) {
      pending.body += ` ${line}`;
    } else {
      throw new Error(`kural dışı satır: ${line.slice(0, 40)}`);
    }
  }
  flush();

  const checkAtom = (atom: Atom) => {
    if (atom.kind === "ref" && !rules.has(atom.name)) {
      throw new Error(`tanımsız kural referansı: ${atom.name}`);
    }
    if (atom.kind === "group") {
      for (const alt of atom.alts) for (const part of alt) checkAtom(part.atom);
    }
  };
  for (const alts of rules.values()) {
    for (const alt of alts) for (const part of alt) checkAtom(part.atom);
  }

  let steps = 0;

  function matcher(input: string) {
    const memoRef = new Map<string, Set<number>>();
    const memoGroup = new Map<string, Set<number>>();

    const matchRef = (name: string, pos: number): Set<number> => {
      const key = `${name}:${pos}`;
      const cached = memoRef.get(key);
      if (cached) return cached;
      memoRef.set(key, new Set()); // döngü koruması
      const alts = rules.get(name);
      if (!alts) throw new Error(`tanımsız kural: ${name}`);
      const result = new Set<number>();
      for (const alt of alts) for (const end of matchSeq(alt, 0, pos)) result.add(end);
      memoRef.set(key, result);
      return result;
    };

    const matchSeq = (parts: Part[], index: number, pos: number): Set<number> => {
      if (index >= parts.length) return new Set([pos]);
      const out = new Set<number>();
      for (const end of matchPart(parts[index]!, pos)) {
        for (const final of matchSeq(parts, index + 1, end)) out.add(final);
      }
      return out;
    };

    const matchPart = (part: Part, pos: number): Set<number> => {
      steps += 1;
      if (steps > MAX_STEPS) throw new Error("GBNF eşleme adım sınırı aşıldı");
      const out = new Set<number>();
      if (part.min === 0) out.add(pos);
      let frontier = new Set<number>([pos]);
      for (let count = 1; count <= part.max; count += 1) {
        const next = new Set<number>();
        for (const cur of frontier) {
          for (const end of matchAtom(part.atom, cur)) next.add(end);
        }
        if (next.size === 0) break;
        let progressed = false;
        for (const end of next) {
          if (!frontier.has(end)) progressed = true;
          out.add(end);
        }
        if (!progressed) break;
        frontier = next;
      }
      return out;
    };

    const matchAtom = (atom: Atom, pos: number): Set<number> => {
      if (atom.kind === "lit") {
        if (input.startsWith(atom.text, pos)) return new Set([pos + atom.text.length]);
        return new Set();
      }
      if (atom.kind === "class") {
        if (pos < input.length && atom.test(input[pos]!)) return new Set([pos + 1]);
        return new Set();
      }
      if (atom.kind === "ref") return matchRef(atom.name, pos);
      const key = `${atom.id}:${pos}`;
      const cached = memoGroup.get(key);
      if (cached) return cached;
      const out = new Set<number>();
      for (const alt of atom.alts) for (const end of matchSeq(alt, 0, pos)) out.add(end);
      memoGroup.set(key, out);
      return out;
    };

    return matchRef("root", 0);
  }

  return {
    rules,
    root: "root",
    match(input: string): boolean {
      return matcher(input).has(input.length);
    },
  };
}

/** Test yardımcısı: gramer kabul ediyor mu? */
export function gbnfAccepts(grammar: string, input: string): boolean {
  return parseGbnf(grammar).match(input);
}
