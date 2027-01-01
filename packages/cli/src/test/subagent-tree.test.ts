import { describe, expect, test } from "bun:test";
import { SubagentTree, formatDuration } from "../agent-ui/subagent-tree";
import { SPINNERS } from "../agent-ui/spinner";

const frameOf = (state: keyof typeof SPINNERS) => `[${state.slice(0, 2)}]`;

describe("SubagentTree", () => {
  test("delegate_task zinciri ağaç olarak basılır; her satırda bot adı + durum + frame", () => {
    const t = new SubagentTree();
    t.start({ id: "s1", role: "arastirmaci", task: "ara" }, 1000);
    t.start({ id: "s2", role: "testci", task: "test" }, 1100);
    t.start({ id: "s3", role: "kodcu", task: "yaz", parentId: "s1" }, 1200);
    t.setState("s2", "reading");
    expect(t.lines(frameOf)).toEqual([
      "Ulaq",
      "├─ arastirmaci (searching) [se]",
      "│  └─ kodcu (writing) [wr]",
      "└─ testci (reading) [re]",
    ]);
    expect(t.height).toBe(4);
    expect(t.size).toBe(3);
  });

  test("boş ağaç satır basmaz", () => {
    const t = new SubagentTree();
    expect(t.lines(frameOf)).toEqual([]);
    expect(t.height).toBe(0);
  });

  test("iş bitince satır ✓ veya ✗ ile kapanır ve süre yazar; çocuklar devam eder", () => {
    const t = new SubagentTree();
    t.start({ id: "s1", role: "arastirmaci", task: "ara" }, 1000);
    t.start({ id: "s3", role: "kodcu", task: "yaz", parentId: "s1" }, 1200);
    t.start({ id: "s2", role: "testci", task: "test" }, 2000);
    t.done("s1", true, 13000);
    t.done("s2", false, 3200);
    expect(t.lines(frameOf)).toEqual([
      "Ulaq",
      "├─ arastirmaci ✓ 12sn",
      "│  └─ kodcu (writing) [wr]",
      "└─ testci ✗ 1sn",
    ]);
  });

  test("bilinmeyen parent köke bağlanır; aynı id ile tekrar start günceller, kopya açmaz", () => {
    const t = new SubagentTree();
    t.start({ id: "s9", role: "kodcu", task: "y", parentId: "yok" }, 1000);
    t.start({ id: "s1", role: "testci", task: "t" }, 1000);
    t.start({ id: "s1", role: "testci", task: "t-yeni" }, 1500);
    expect(t.size).toBe(2);
    expect(t.lines(frameOf)).toEqual(["Ulaq", "├─ kodcu (writing) [wr]", "└─ testci (runningTests) [ru]"]);
  });

  test("bitmiş düğümün durumu değişmez; bilinmeyen id'ler yok sayılır", () => {
    const t = new SubagentTree();
    t.start({ id: "s1", role: "kodcu", task: "y" }, 1000);
    t.done("s1", true, 2000);
    t.setState("s1", "searching");
    t.setState("s404", "reading");
    t.done("s404", true, 3000);
    expect(t.lines(frameOf)).toEqual(["Ulaq", "└─ kodcu ✓ 1sn"]);
  });

  test("frame zamanla döner: her düğüm kendi durumunun hızıyla", () => {
    const byTime = (state: keyof typeof SPINNERS, elapsedMs: number) => {
      const spec = SPINNERS[state];
      return spec.frames[Math.floor(elapsedMs / spec.interval) % spec.frames.length];
    };
    const t = new SubagentTree();
    t.start({ id: "s1", role: "arastirmaci", task: "ara" }, 0);
    t.start({ id: "s2", role: "testci", task: "t" }, 0);
    // 700 ms: searching (100ms) 8. frame'de (başa sarar), runningTests (200ms) 4. frame'de
    expect(t.lines(byTime, 700)).toEqual(["Ulaq", "├─ arastirmaci (searching) ●···", "└─ testci (runningTests) ○●○●"]);
  });
});

describe("formatDuration", () => {
  test("sn, dk, sa biçimi", () => {
    expect(formatDuration(0)).toBe("0sn");
    expect(formatDuration(300)).toBe("0sn");
    expect(formatDuration(42_000)).toBe("42sn");
    expect(formatDuration(65_000)).toBe("1dk 05sn");
    expect(formatDuration(3_725_000)).toBe("1sa 2dk");
    expect(formatDuration(-5)).toBe("0sn");
  });
});
