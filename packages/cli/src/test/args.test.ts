import { describe, expect, test } from "bun:test";
import { HELP_TEXT, parseArgs } from "../args";

describe("parseArgs", () => {
  test("varsayılan komut chat'tir", () => {
    const a = parseArgs([]);
    expect(a.command).toBe("chat");
    expect(a.rest).toEqual([]);
    expect(a.flags).toEqual({ yes: false, once: false });
    expect(a.error).toBeUndefined();
  });

  test("komutlar ve serbest argümanlar ayrılır", () => {
    expect(parseArgs(["serve"]).command).toBe("serve");
    expect(parseArgs(["sessions"]).command).toBe("sessions");
    const s = parseArgs(["search", "bun", "sqlite"]);
    expect(s.command).toBe("search");
    expect(s.rest).toEqual(["bun", "sqlite"]);
    expect(parseArgs(["cron", "list"]).command).toBe("cron");
    expect(parseArgs(["cron", "list"]).rest).toEqual(["list"]);
    expect(parseArgs(["gateway"]).command).toBe("gateway");
    const c = parseArgs(["selam", "nasılsın"]);
    expect(c.command).toBe("chat");
    expect(c.rest).toEqual(["selam", "nasılsın"]);
    expect(parseArgs(["--help"]).command).toBe("help");
    expect(parseArgs(["-v"]).command).toBe("version");
  });

  test("bayraklar her konumda ayrıştırılır", () => {
    const a = parseArgs(["chat", "-y", "--model", "qwen", "--session=abc", "--port=5000", "--once"]);
    expect(a.command).toBe("chat");
    expect(a.flags.yes).toBe(true);
    expect(a.flags.once).toBe(true);
    expect(a.flags.model).toBe("qwen");
    expect(a.flags.session).toBe("abc");
    expect(a.flags.port).toBe(5000);
    expect(a.rest).toEqual([]);

    const b = parseArgs(["--model", "gpt", "-p", "0", "--server", "http://127.0.0.1:9999/"]);
    expect(b.flags.model).toBe("gpt");
    expect(b.flags.port).toBe(0);
    expect(b.flags.server).toBe("http://127.0.0.1:9999");
  });

  test("hatalı seçenekler error döner", () => {
    expect(parseArgs(["--port", "abc"]).error).toContain("Geçersiz port");
    expect(parseArgs(["--port", "70000"]).error).toContain("Geçersiz port");
    expect(parseArgs(["--port"]).error).toContain("değer bekliyor");
    expect(parseArgs(["--bilinmeyen"]).error).toContain("Bilinmeyen seçenek");
  });

  test("yardım metni komutları ve seçenekleri anlatır", () => {
    expect(HELP_TEXT).toContain("ulaq serve");
    expect(HELP_TEXT).toContain("--yes");
    expect(HELP_TEXT).toContain("~/.ulaq/config.yaml");
    expect(HELP_TEXT).toContain("ULAQ_API_KEY");
    expect(HELP_TEXT).toContain("ulaq cron list");
    expect(HELP_TEXT).toContain("ulaq gateway");
  });
});
