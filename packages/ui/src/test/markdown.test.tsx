import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import Markdown from "../markdown";

afterEach(() => cleanup());

describe("Markdown render", () => {
  test("kalın, italik, kod, kod bloğu, liste, tablo ve bağlantıyı render eder", () => {
    const { container } = render(
      <Markdown
        text={[
          "**kalın** ve *italik* ve `satır içi kod` ve [bağlantı](https://example.com)",
          "",
          "```js",
          "const x = 1;",
          "```",
          "",
          "- birinci",
          "- ikinci",
          "",
          "| Ad | Değer |",
          "| --- | --- |",
          "| a | 1 |",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("kalın").tagName).toBe("STRONG");
    expect(screen.getByText("italik").tagName).toBe("EM");
    expect(screen.getByText("satır içi kod").tagName).toBe("CODE");
    expect(container.querySelector("pre.md-code-block code")?.textContent).toContain(
      "const x = 1;",
    );
    expect(container.querySelectorAll("ul.md-list li")).toHaveLength(2);
    expect(container.querySelectorAll("table.md-table")).toHaveLength(1);
    expect(container.querySelector("table.md-table th")?.textContent).toBe("Ad");
    expect(container.querySelector("table.md-table td")?.textContent).toBe("a");
    const link = screen.getByRole("link", { name: "bağlantı" });
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  test("ham HTML çalışmaz, kaçışlanır; javascript: bağlantısı link olmaz", () => {
    const { container } = render(
      <Markdown
        text={'<script>alert("x")</script> <img src=x onerror=alert(1)> **güvenli**'}
      />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).toContain("&lt;script&gt;");
    expect(container.textContent).toContain('<script>alert("x")</script>');
    expect(container.querySelector("strong")?.textContent).toBe("güvenli");

    const bad = render(<Markdown text={"[tıkla](javascript:alert(1))"} />);
    expect(bad.container.querySelector("a")).toBeNull();
    expect(bad.container.textContent).toContain("[tıkla](javascript:alert(1))");
    bad.unmount();
  });

  test("akış sırasındaki yarım markdown ekranı bozmaz", () => {
    const { container, rerender } = render(
      <Markdown text={"**yarım kalın\n\n```js\nconst a = 1"} />,
    );
    expect(container.textContent).toContain("**yarım kalın");
    expect(container.querySelector("pre.md-code-block code")?.textContent).toContain(
      "const a = 1",
    );

    rerender(<Markdown text={"**tamam** ve `kod`"} />);
    expect(container.querySelector("strong")?.textContent).toBe("tamam");
    expect(container.querySelector("code")?.textContent).toBe("kod");
  });
});
