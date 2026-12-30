import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { Renderer } from "@openuidev/react-lang";
import Markdown from "../markdown";
import { OPENUI_SYSTEM_PROMPT, openuiLibrary } from "../lib/openui-library";
import { isValidOpenUILang } from "../components/OpenUIBlock";

afterEach(() => cleanup());

const OPENUI_SAMPLE = [
  "root = Stack([title, tbl])",
  'title = Card("Satış Özeti", [badge], "info")',
  'badge = Badge("Tamam", "success")',
  'tbl = Table(["Ürün", "Adet"], [["Kalem", "12"], ["Defter", "7"]])',
].join("\n");

describe("OpenUI", () => {
  test("gerçek OpenUI Lang örneği Renderer'dan geçip tablo çizer", () => {
    const { container } = render(
      <Renderer response={OPENUI_SAMPLE} library={openuiLibrary} />,
    );

    expect(container.querySelector("table.openui-table")).toBeTruthy();
    expect(container.querySelectorAll("table.openui-table th")).toHaveLength(2);
    expect(container.querySelectorAll("table.openui-table tbody tr")).toHaveLength(2);
    expect(screen.getByText("Satış Özeti")).toBeTruthy();
    expect(screen.getByText("Tamam")).toBeTruthy();
    expect(screen.getByText("Kalem")).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
  });

  test("mesajdaki ```openui bloğu Renderer ile tablo olarak çizilir", () => {
    const { container } = render(
      <Markdown text={`Özet:\n\n\`\`\`openui\n${OPENUI_SAMPLE}\n\`\`\``} />,
    );

    expect(container.querySelector(".openui-block")).toBeTruthy();
    expect(container.querySelector("table.openui-table")).toBeTruthy();
    expect(container.querySelectorAll("table.openui-table tbody tr")).toHaveLength(2);
    expect(screen.getByText("Defter")).toBeTruthy();
  });

  test("bozuk openui blok markdown kod bloğuna düşer", () => {
    const { container } = render(
      <Markdown text={"```openui\n{ broken json\n```"} />,
    );

    expect(container.querySelector(".openui-block")).toBeNull();
    expect(container.querySelector("table.openui-table")).toBeNull();
    const pre = container.querySelector("pre.md-code-block[data-lang='openui']");
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toContain("{ broken json");
    expect(isValidOpenUILang("{ broken json")).toBe(false);
  });

  test("şemaya uymayan openui blok markdown'a düşer", () => {
    const broken = ["root = Stack([tbl])", 'tbl = Table("x")'].join("\n");
    const { container } = render(
      <Markdown text={`\`\`\`openui\n${broken}\n\`\`\``} />,
    );

    expect(isValidOpenUILang(broken)).toBe(false);
    expect(container.querySelector("table.openui-table")).toBeNull();
    expect(container.querySelector("pre.md-code-block[data-lang='openui']")).toBeTruthy();
  });

  test("generateSystemPrompt kütüphaneden bileşen ve örnek prompt üretir", () => {
    expect(OPENUI_SYSTEM_PROMPT).toContain("Stack(children: any[]");
    expect(OPENUI_SYSTEM_PROMPT).toContain("Card(title: string");
    expect(OPENUI_SYSTEM_PROMPT).toContain("Table(columns: string[], rows: string[][]");
    expect(OPENUI_SYSTEM_PROMPT).toContain("Badge(label: string");
    expect(OPENUI_SYSTEM_PROMPT).toContain("Button(label: string");
    expect(OPENUI_SYSTEM_PROMPT).toContain("root = Stack([title, tbl])");
    expect(OPENUI_SYSTEM_PROMPT).toContain("```openui");
  });
});
