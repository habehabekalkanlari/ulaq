import { describe, expect, test } from "bun:test";
import { formatCallLog, loggableToolName, logToolCall } from "../src/calllog";

const ALLOWED = ["get_time", "get_weather", "read_file"] as const;
const FIXED = new Date("2026-12-28T21:30:00.000Z");

describe("çağrı logu biçimi", () => {
  test("başarılı çağrı tek satır, beklenen alanlarla", () => {
    const line = formatCallLog({ tool: "get_time", durationMs: 12.6, ok: true, ts: FIXED });
    expect(line).toBe("[ulaq-mcp] call ts=2026-12-28T21:30:00.000Z tool=get_time dur=13ms status=ok");
  });

  test("hatalı çağrı status=error olur", () => {
    const line = formatCallLog({ tool: "get_weather", durationMs: 4, ok: false, ts: FIXED });
    expect(line).toContain("status=error");
    expect(line).toContain("tool=get_weather");
    expect(line).toContain("dur=4ms");
  });

  test("süre tam sayıya yuvarlanır, NaN güvenli", () => {
    expect(formatCallLog({ tool: "get_time", durationMs: 0.4, ok: true, ts: FIXED })).toContain("dur=0ms");
    expect(formatCallLog({ tool: "get_time", durationMs: Number.NaN, ok: true, ts: FIXED })).toContain("dur=-1ms");
  });

  test("satır sonu içermez (tek satır garantisi)", () => {
    const line = formatCallLog({ tool: "get_time", durationMs: 1, ok: true, ts: FIXED });
    expect(line.includes("\n")).toBe(false);
    expect(line.includes("\r")).toBe(false);
  });
});

describe("araç adı temizliği (argüman/yol sızmasın)", () => {
  test("izinli araç adı aynen geçer", () => {
    expect(loggableToolName("get_time", ALLOWED)).toBe("get_time");
  });

  test("izinsiz araç adı 'unknown' olur", () => {
    expect(loggableToolName("shell_exec", ALLOWED)).toBe("unknown");
  });

  test("yol/argüman taşıyan ad loga sızmaz", () => {
    const hostile = "/etc/passwd?token=abc action=write";
    expect(loggableToolName(hostile, ALLOWED)).toBe("unknown");
    expect(formatCallLog({ tool: loggableToolName(hostile, ALLOWED), durationMs: 1, ok: false, ts: FIXED })).toBe(
      "[ulaq-mcp] call ts=2026-12-28T21:30:00.000Z tool=unknown dur=1ms status=error",
    );
  });

  test("boş / sayı / null ad 'unknown' olur", () => {
    expect(loggableToolName("", ALLOWED)).toBe("unknown");
    expect(loggableToolName(42, ALLOWED)).toBe("unknown");
    expect(loggableToolName(null, ALLOWED)).toBe("unknown");
    expect(loggableToolName(undefined, ALLOWED)).toBe("unknown");
  });
});

describe("log yazıcı", () => {
  test("satırı verilen yazıcıya tek seferde iletir", () => {
    const lines: string[] = [];
    logToolCall({ tool: "read_file", durationMs: 3, ok: true, ts: FIXED }, (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("tool=read_file");
  });
});
