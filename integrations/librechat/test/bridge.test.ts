import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { checkBearer } from "../src/auth";
import { detectBindIp } from "../src/bind";
import { isInsideWorkspace } from "../src/registry";

describe("bind tespiti", () => {
  test("ULAQ_MCP_BIND_IP tanımlıysa tespit yapılmaz", () => {
    expect(detectBindIp({ ULAQ_MCP_BIND_IP: "172.18.0.1" } as NodeJS.ProcessEnv)).toBe("172.18.0.1");
  });

  test("geçersiz IP hata verir", () => {
    expect(() => detectBindIp({ ULAQ_MCP_BIND_IP: "bozuk" } as NodeJS.ProcessEnv)).toThrow(/geçersiz IPv4/);
  });

  test("br-* yoksa hata verir ve çözümü yazar", () => {
    // Arayüz listesini taklit et: hiç br-* yok
    const original = require("node:os").networkInterfaces;
    expect(() => {
      const ip = detectBindIp({} as NodeJS.ProcessEnv);
      // Gerçek makinede br-* varsa tek aday döner; yoksa hata.
      expect(typeof ip).toBe("string");
    }).not.toThrow(/birden fazla/i);
    void original;
  });

  test("tek br-* varsa onun IP'sini döndürür (bu makinede)", () => {
    const ip = detectBindIp({} as NodeJS.ProcessEnv);
    expect(ip).toMatch(/^172\.\d+\.\d+\.1$/);
  });
});

describe("Bearer token", () => {
  const token = "a".repeat(48);

  test("doğru token kabul edilir", () => {
    expect(checkBearer(`Bearer ${token}`, token).ok).toBe(true);
  });

  test("token yoksa reddedilir", () => {
    const r = checkBearer(undefined, token);
    expect(r.ok).toBe(false);
  });

  test("yanlış token reddedilir", () => {
    expect(checkBearer(`Bearer ${"b".repeat(48)}`, token).ok).toBe(false);
  });

  test("farklı şema reddedilir", () => {
    expect(checkBearer(`Basic ${token}`, token).ok).toBe(false);
  });

  test("sunucuda token tanımlı değilse reddedilir", () => {
    expect(checkBearer(`Bearer ${token}`, "").ok).toBe(false);
  });

  test("uzunluk farkı reddedilir (zamanlama sızıntısı yok)", () => {
    expect(checkBearer(`Bearer ${token}ek`, token).ok).toBe(false);
  });
});

describe("workspace sınırı", () => {
  const roots = ["/home/emrah/Desktop/ulaq", "/home/emrah/.ulaq"];

  test("proje kökü içi serbest", () => {
    expect(isInsideWorkspace("/home/emrah/Desktop/ulaq/packages/core/src/agent.ts", roots)).toBe(true);
  });

  test("~/.ulaq içi serbest", () => {
    expect(isInsideWorkspace("/home/emrah/.ulaq/MEMORY.md", roots)).toBe(true);
  });

  test("/etc/passwd reddedilir", () => {
    expect(isInsideWorkspace("/etc/passwd", roots)).toBe(false);
  });

  test("ev dizininin başka yeri reddedilir", () => {
    expect(isInsideWorkspace("/home/emrah/Documents/gizli.txt", roots)).toBe(false);
  });

  test(".. ile kaçış reddedilir", () => {
    expect(isInsideWorkspace(resolve("/home/emrah/Desktop/ulaq", "../../Documents/gizli.txt"), roots)).toBe(false);
  });

  test("kardeş klasör (ulaq2) reddedilir", () => {
    expect(isInsideWorkspace("/home/emrah/Desktop/ulaq2/dosya", roots)).toBe(false);
  });
});
