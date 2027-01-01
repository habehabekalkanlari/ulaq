import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FileEditError,
  MAX_EDIT_FILE_BYTES,
  readEditableFile,
  resolveWorkspacePath,
  saveEditableFile,
} from "../file-editor";
import { startServer, type UlaqServer } from "../server";
import { tempDir, testConfig } from "./helpers";

let root: string;
let outside: string;
let cleanup: () => void;

beforeEach(() => {
  const a = tempDir("ulaq-ws-");
  const b = tempDir("ulaq-dis-");
  root = a.dir;
  outside = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  mkdirSync(join(root, "notlar"));
  writeFileSync(join(outside, "gizli.txt"), "dışarıdaki gizli");
});
afterEach(() => cleanup());

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FileEditError);
    return (err as FileEditError).code;
  }
  throw new Error("hata fırlatılmadı");
}

function message(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("hata fırlatılmadı");
}

describe("resolveWorkspacePath: yalnız çalışma alanı içinde", () => {
  test("göreli ve mutlak yol çalışma alanına çözülür", () => {
    expect(resolveWorkspacePath(root, "notlar/a.md")).toBe(join(root, "notlar/a.md"));
    expect(resolveWorkspacePath(root, join(root, "notlar", "a.md"))).toBe(join(root, "notlar/a.md"));
    expect(resolveWorkspacePath(root, "./notlar/../notlar/b.md")).toBe(join(root, "notlar/b.md"));
  });

  test("../ ile dışarı kaçış reddedilir", () => {
    expect(code(() => resolveWorkspacePath(root, "../gizli.txt"))).toBe("outside");
    expect(code(() => resolveWorkspacePath(root, "notlar/../../gizli.txt"))).toBe("outside");
    expect(code(() => resolveWorkspacePath(root, outside))).toBe("outside");
    expect(code(() => resolveWorkspacePath(root, join(outside, "gizli.txt")))).toBe("outside");
    // benzer adlı kardeş klasör de dışarıdır (önek karşılaştırması yetmez)
    expect(code(() => resolveWorkspacePath(root, `${root}-evil/x.txt`))).toBe("outside");
    expect(message(() => resolveWorkspacePath(root, "../gizli.txt"))).toContain("Çalışma alanı dışındaki");
  });

  test("çalışma alanı içindeki symlink dışarıyı gösteriyorsa reddedilir", () => {
    symlinkSync(join(outside, "gizli.txt"), join(root, "link.txt"));
    expect(code(() => resolveWorkspacePath(root, "link.txt"))).toBe("outside");
    // içeride kalan symlink kabul edilir
    writeFileSync(join(root, "notlar", "gercek.md"), "merhaba");
    symlinkSync(join(root, "notlar", "gercek.md"), join(root, "link2.md"));
    expect(resolveWorkspacePath(root, "link2.md")).toBe(join(root, "notlar/gercek.md"));
  });
});

describe("readEditableFile: ikili ve büyük dosya reddedilir", () => {
  test("UTF-8 metni içerik, sürüm ve boyutla döner", () => {
    writeFileSync(join(root, "notlar", "a.md"), "# Başlık\nİçerik");
    const file = readEditableFile(root, "notlar/a.md");
    expect(file.content).toBe("# Başlık\nİçerik");
    expect(file.path).toBe(join(root, "notlar/a.md"));
    expect(file.size).toBe(Buffer.byteLength("# Başlık\nİçerik"));
    expect(file.version).toBe(createHash("sha256").update("# Başlık\nİçerik").digest("hex"));
  });

  test("NUL içeren ya da UTF-8 olmayan dosya ikili sayılır, net mesaj verir", () => {
    writeFileSync(join(root, "resim.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    expect(code(() => readEditableFile(root, "resim.bin"))).toBe("binary");
    expect(message(() => readEditableFile(root, "resim.bin"))).toContain("İkili");
    writeFileSync(join(root, "bozuk.txt"), Buffer.from([0x66, 0x6f, 0x6f, 0xff, 0xfe, 0x62, 0x61, 0x72]));
    expect(code(() => readEditableFile(root, "bozuk.txt"))).toBe("binary");
  });

  test("aşırı büyük dosya reddedilir; sınır ve boyut mesajda", () => {
    writeFileSync(join(root, "devasa.txt"), "a".repeat(MAX_EDIT_FILE_BYTES + 1));
    expect(code(() => readEditableFile(root, "devasa.txt"))).toBe("too_large");
    const msg = message(() => readEditableFile(root, "devasa.txt"));
    expect(msg).toContain(String(MAX_EDIT_FILE_BYTES + 1));
    expect(msg).toContain("büyük");
  });

  test("olmayan dosya ve klasör net mesajla reddedilir", () => {
    expect(code(() => readEditableFile(root, "yok.md"))).toBe("not_found");
    expect(code(() => readEditableFile(root, "notlar"))).toBe("directory");
    expect(message(() => readEditableFile(root, "yok.md"))).toContain("Dosya bulunamadı");
  });
});

describe("saveEditableFile: atomik kaydetme ve çakışma", () => {
  test("yeni içerik yazılır, sürüm değişir; geçici dosya kalmaz", () => {
    writeFileSync(join(root, "notlar", "a.md"), "eski");
    const file = readEditableFile(root, "notlar/a.md");
    const saved = saveEditableFile(root, "notlar/a.md", "yeni içerik", file.version);
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("yeni içerik");
    expect(saved.content).toBe("yeni içerik");
    expect(saved.version).not.toBe(file.version);
    expect(readdirSync(join(root, "notlar"))).toEqual(["a.md"]);
  });

  test("hata durumunda eski içerik yerinde durur, artık dosya kalmaz, hata çağırana gider", () => {
    writeFileSync(join(root, "notlar", "a.md"), "eski içerik");
    const file = readEditableFile(root, "notlar/a.md");
    const boom = new Error("disk dolu");
    expect(() =>
      saveEditableFile(root, "notlar/a.md", "yeni", file.version, {
        writeTempFile: () => {
          throw boom;
        },
      }),
    ).toThrow(boom);
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("eski içerik");
    expect(readdirSync(join(root, "notlar"))).toEqual(["a.md"]);
  });

  test("yazım önce geçici dosyaya gider: o sırada hedef eski içeriği korur, sonra yerini alır", () => {
    writeFileSync(join(root, "notlar", "a.md"), "eski içerik");
    const file = readEditableFile(root, "notlar/a.md");
    const seen: string[] = [];
    saveEditableFile(root, "notlar/a.md", "yeni", file.version, {
      writeTempFile: (target, tmp, data) => {
        seen.push(readFileSync(target, "utf8"));
        writeFileSync(tmp, data);
      },
    });
    expect(seen).toEqual(["eski içerik"]);
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("yeni");
  });

  test("diskte dışarıdan değişen dosyanın üzerine yazılmaz; çakışma güncel hali taşır", () => {
    writeFileSync(join(root, "notlar", "a.md"), "benim açtığım");
    const file = readEditableFile(root, "notlar/a.md");
    writeFileSync(join(root, "notlar", "a.md"), "başkası değiştirdi"); // dış editör / tool
    const err = (() => {
      try {
        saveEditableFile(root, "notlar/a.md", "benim düzenim", file.version);
      } catch (e) {
        return e as FileEditError;
      }
      return null;
    })();
    expect(err).not.toBeNull();
    expect(err!.code).toBe("conflict");
    expect(err!.message).toContain("değişti");
    expect((err as unknown as { current: { content: string } }).current.content).toBe("başkası değiştirdi");
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("başkası değiştirdi");
    // güncel sürümle kaydetme başarır
    const fresh = readEditableFile(root, "notlar/a.md");
    saveEditableFile(root, "notlar/a.md", "benim düzenim", fresh.version);
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("benim düzenim");
  });

  test("kaydetme de yol kaçışını ve ikili dosyayı reddeder", () => {
    expect(code(() => saveEditableFile(root, "../gizli.txt", "x", "v"))).toBe("outside");
    expect(readFileSync(join(outside, "gizli.txt"), "utf8")).toBe("dışarıdaki gizli");
    writeFileSync(join(root, "resim.bin"), Buffer.from([0x00, 0x01]));
    expect(code(() => saveEditableFile(root, "resim.bin", "x", "v"))).toBe("binary");
    expect(readFileSync(join(root, "resim.bin"))).toEqual(Buffer.from([0x00, 0x01]));
  });
});

describe("/api/files: oku ve kaydet", () => {
  let app: UlaqServer | null = null;
  afterEach(() => {
    app?.stop();
    app = null;
  });

  function start() {
    // Çalışma alanı test kökü; home ayrı bir geçici klasör.
    const h = tempDir("ulaq-home-");
    app = startServer({
      config: testConfig(h.dir, root),
      port: 0,
      uiDistDir: join(root, "ui-dist"),
    });
    const originalStop = app.stop.bind(app);
    app.stop = () => {
      originalStop();
      h.cleanup();
    };
    return app;
  }

  test("GET içerik/sürüm döner; PUT kaydeder ve yeni sürüm verir", async () => {
    const srv = start();
    writeFileSync(join(root, "notlar", "a.md"), "# Merhaba");
    const res = await fetch(`${srv.url}/api/files?path=${encodeURIComponent("notlar/a.md")}`);
    expect(res.status).toBe(200);
    const file = (await res.json()) as { content: string; version: string; path: string };
    expect(file.content).toBe("# Merhaba");
    expect(file.path).toBe(join(root, "notlar/a.md"));

    const put = await fetch(`${srv.url}/api/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notlar/a.md", content: "# Düzenlendi", version: file.version }),
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { ok: boolean; version: string };
    expect(saved.ok).toBe(true);
    expect(saved.version).not.toBe(file.version);
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("# Düzenlendi");
  });

  test("kaçış 403, ikili 415, büyük 413, yok 404; mesaj nettir", async () => {
    const srv = start();
    writeFileSync(join(root, "resim.bin"), Buffer.from([0x00, 0x01, 0x02]));
    writeFileSync(join(root, "devasa.txt"), "a".repeat(MAX_EDIT_FILE_BYTES + 1));
    const get = async (p: string) => {
      const res = await fetch(`${srv.url}/api/files?path=${encodeURIComponent(p)}`);
      return { status: res.status, body: (await res.json()) as { error: string } };
    };
    const esc = await get("../gizli.txt");
    expect(esc.status).toBe(403);
    expect(esc.body.error).toContain("Çalışma alanı dışındaki");
    const bin = await get("resim.bin");
    expect(bin.status).toBe(415);
    expect(bin.body.error).toContain("İkili");
    const big = await get("devasa.txt");
    expect(big.status).toBe(413);
    expect(big.body.error).toContain("büyük");
    const none = await get("yok.md");
    expect(none.status).toBe(404);
    expect(none.body.error).toContain("Dosya bulunamadı");
  });

  test("sürüm eşleşmezse 409 çakışma; dosya değişmez, güncel içerik döner", async () => {
    const srv = start();
    writeFileSync(join(root, "notlar", "a.md"), "açıldı");
    const file = (await (
      await fetch(`${srv.url}/api/files?path=${encodeURIComponent("notlar/a.md")}`)
    ).json()) as { version: string };
    writeFileSync(join(root, "notlar", "a.md"), "dışarıdan");
    const put = await fetch(`${srv.url}/api/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notlar/a.md", content: "benim", version: file.version }),
    });
    expect(put.status).toBe(409);
    const body = (await put.json()) as { error: string; current: { content: string; version: string } };
    expect(body.error).toContain("değişti");
    expect(body.current.content).toBe("dışarıdan");
    expect(readFileSync(join(root, "notlar", "a.md"), "utf8")).toBe("dışarıdan");
  });

  test("kaydetme gövdesi eksikse 400; geçersiz JSON 400", async () => {
    const srv = start();
    const bad = await fetch(`${srv.url}/api/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "yok böyle json",
    });
    expect(bad.status).toBe(400);
    const partial = await fetch(`${srv.url}/api/files`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notlar/a.md" }),
    });
    expect(partial.status).toBe(400);
    expect(((await partial.json()) as { error: string }).error).toContain("gerekli");
  });
});
