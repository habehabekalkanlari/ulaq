/*
 * Kaynak notu: atomik kaydetme ve sürüm güncesi deepseek-harness'ten uyarlandı
 * (packages/util/file-operations/src/index.ts → publish: hedefin yanında geçici dosyaya
 * yaz, fsync, eski modu koru, rename ile yerini al; writeTarget: replaceIfVersion sürümü
 * eşleşmezse "changed" reddi; packages/api/workspace-files/src/index.ts → writeBytes:
 * too-large / not-regular-file / conflict eşlemesi).
 * Uyarlama: sürüm stat demeti yerine içerik SHA-256'sı (aynı saniyedeki ve yalnız
 * metadata değişimlerini doğru ayırır); harness'ten farklı olarak tekil dosya okuma/yazımı
 * da çalışma alanı köküyle sınırlıdır (symlink dahil); eşzamanlı node:fs, dizin kilidi yok.
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** Yan panelde düzenlenebilecek en büyük dosya (bayt). */
export const MAX_EDIT_FILE_BYTES = 1024 * 1024;

/** İkili algılama için baştan taranan bayt sayısı. */
const BINARY_SNIFF_BYTES = 8000;

export type FileEditCode = "outside" | "not_found" | "directory" | "binary" | "too_large" | "conflict";

export interface EditableFile {
  /** Çalışma alanı köküne göre gerçek (symlink'i çözülmüş) mutlak yol. */
  path: string;
  content: string;
  /** İçeriğin SHA-256 özeti; çakışma denetimi için sürüm belirteci. */
  version: string;
  size: number;
}

/** Dosya okuma/kaydetme reddi; `code` HTTP durumuna eşlenir, mesaj doğrudan kullanıcıya gider. */
export class FileEditError extends Error {
  readonly code: FileEditCode;
  /** Çakışmada diskteki güncel hâl. */
  readonly current?: EditableFile;

  constructor(code: FileEditCode, message: string, current?: EditableFile) {
    super(message);
    this.name = "FileEditError";
    this.code = code;
    if (current) this.current = current;
  }
}

/** Reddi HTTP durumuna çevirir. */
export function fileEditStatus(code: FileEditCode): number {
  switch (code) {
    case "outside":
      return 403;
    case "not_found":
      return 404;
    case "binary":
      return 415;
    case "too_large":
      return 413;
    case "conflict":
      return 409;
    default:
      return 400;
  }
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function hashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Yolu çalışma alanı köküne çözer ve gerçek yolu (symlink'ler çözülmüş) kökün altında
 * doğrular. Hem `../` gibi sözdizimsel kaçış hem de dışarıyı gösteren symlink reddedilir.
 */
export function resolveWorkspacePath(root: string, rawPath: string): string {
  const abs = resolve(root, String(rawPath ?? ""));
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const outside = () =>
    new FileEditError("outside", `Çalışma alanı dışındaki dosya düzenlenemez: ${abs}`);
  // Sözdizimsel denetim: resolve() `..` bölümlerini normalleştirir.
  if (!within(realRoot, abs) && !within(resolve(root), abs)) throw outside();
  // Gerçek yol denetimi: en yakın var olan ataya kadar çık, kalan bölümleri ekle.
  let ancestor = abs;
  const tail: string[] = [];
  while (!existsSync(ancestor)) {
    tail.unshift(basename(ancestor));
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realTarget = resolve(realpathSync(ancestor), ...tail);
  if (!within(realRoot, realTarget)) throw outside();
  return realTarget;
}

function isBinary(bytes: Buffer): boolean {
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

function tooLarge(size: number): FileEditError {
  return new FileEditError(
    "too_large",
    `Dosya çok büyük: ${size} bayt (en fazla ${MAX_EDIT_FILE_BYTES} bayt)`,
  );
}

function binaryError(abs: string): FileEditError {
  return new FileEditError("binary", `İkili dosya düzenlenemez (UTF-8 metin değil): ${abs}`);
}

/** Hedef dosyayı doğrular (var, dosya, boyut) ve baytlarını döner. */
function checkedBytes(abs: string): Buffer {
  if (!existsSync(abs)) throw new FileEditError("not_found", `Dosya bulunamadı: ${abs}`);
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    throw new FileEditError("directory", `Dosya değil (klasör): ${abs}`);
  }
  if (stat.size > MAX_EDIT_FILE_BYTES) throw tooLarge(stat.size);
  return readFileSync(abs);
}

/** Düzenlemek için UTF-8 metin dosyasını okur; içerikle birlikte sürüm özetini döner. */
export function readEditableFile(root: string, rawPath: string): EditableFile {
  const abs = resolveWorkspacePath(root, rawPath);
  const bytes = checkedBytes(abs);
  if (isBinary(bytes)) throw binaryError(abs);
  return { path: abs, content: bytes.toString("utf8"), version: hashOf(bytes), size: bytes.length };
}

/** Varsayılan geçici yazma: aynı klasöre yaz, diske zorla, eski modu koru. */
function defaultWriteTempFile(target: string, tmp: string, data: Buffer): void {
  let mode = 0o644;
  try {
    mode = statSync(target).mode & 0o777;
  } catch {
    /* hedef yoksa varsayılan mod */
  }
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, mode);
  } catch {
    /* mod korunamiyorsa da içerik yazılır */
  }
}

export interface SaveDeps {
  /** Geçici dosyaya yazar; testte hataya zorlamak için değiştirilebilir. */
  writeTempFile?: (target: string, tmp: string, data: Buffer) => void;
}

/**
 * Dosyayı atomik kaydeder: önce aynı klasörde geçici dosyaya yazılır, sonra rename ile
 * hedefin yerini alır. Yazım hatasında hedef eski hâliyle durur ve artık dosya kalmaz.
 * `expectedVersion` (açılıştaki sürüm) diskteki özetle eşleşmezse çakışma reddi.
 */
export function saveEditableFile(
  root: string,
  rawPath: string,
  content: string,
  expectedVersion: string,
  deps: SaveDeps = {},
): EditableFile {
  const abs = resolveWorkspacePath(root, rawPath);
  const current = checkedBytes(abs);
  if (isBinary(current)) throw binaryError(abs);
  const data = Buffer.from(content, "utf8");
  if (data.length > MAX_EDIT_FILE_BYTES) throw tooLarge(data.length);
  const version = hashOf(current);
  if (expectedVersion !== version) {
    throw new FileEditError(
      "conflict",
      `Dosya diskte değişti: ${abs}. Güncel hâl yüklendi; üzerine yazmak için yeniden kaydet.`,
      { path: abs, content: current.toString("utf8"), version, size: current.length },
    );
  }
  const tmp = join(
    dirname(abs),
    `.${basename(abs)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    (deps.writeTempFile ?? defaultWriteTempFile)(abs, tmp, data);
    // rename aynı dosya sisteminde atomiktir: ya eski ya yeni içerik görülür.
    renameSync(tmp, abs);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* geçici dosya açılmamış olabilir */
    }
    throw err;
  }
  return { path: abs, content, version: hashOf(data), size: data.length };
}
