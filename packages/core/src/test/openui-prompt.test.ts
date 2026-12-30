import { describe, expect, test } from "bun:test";
import { buildSystemPrompt } from "../prompt";

describe("OpenUI system prompt", () => {
  test("bot sistem promptuna OpenUI Lang kütüphane promptunu ekler", () => {
    const config = {
      cwd: "/tmp",
      model: "test",
      maxTurns: 10,
      browser: "none",
    } as any;
    const prompt = buildSystemPrompt({ config, memory: "", user: "", skills: [] });

    expect(prompt).toContain("## OpenUI görsel yanıt");
    expect(prompt).toContain("root = Stack([title, tbl])");
    expect(prompt).toContain("Table(columns: string[], rows: string[][]");
    expect(prompt).toContain("```openui");
  });
});
