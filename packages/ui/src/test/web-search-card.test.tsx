import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToolCard } from "../components/Message";
import type { UiToolCall } from "../types";

afterEach(() => cleanup());

const noop = () => {};

function imageTool(over: Partial<UiToolCall> = {}): UiToolCall {
  return {
    id: "img-1",
    name: "web_search",
    args: { query: "kedi", type: "image" },
    status: "done",
    output: "1. Sevimli Kedi\n   Kaynak: https://example.com/kedi",
    search: {
      mode: "image",
      results: [
        {
          title: "Sevimli Kedi",
          url: "https://example.com/kedi",
          imageUrl: "https://img.example/kedi.jpg",
          thumbnailUrl: "https://img.example/kedi-thumb.jpg",
          width: 800,
          height: 600,
        },
      ],
    },
    ...over,
  };
}

describe("web_search görsel sonuç kartı", () => {
  test("küçük resmi başlıktan alt metinle gösterir, tıklayınca kaynak sayfayı açar", () => {
    render(<ToolCard tool={imageTool()} onApproval={noop} onOpenArtifact={noop} />);
    const img = screen.getByRole("img", { name: "Sevimli Kedi" }) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://img.example/kedi-thumb.jpg");
    expect(img.getAttribute("alt")).toBe("Sevimli Kedi");
    const link = img.closest("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/kedi");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("Sevimli Kedi")).toBeTruthy();
  });

  test("kırık görsel kartı bozmaz, yer tutucu ve kaynak bağlantısı korunur", () => {
    render(<ToolCard tool={imageTool()} onApproval={noop} onOpenArtifact={noop} />);
    const img = screen.getByRole("img", { name: "Sevimli Kedi" });
    fireEvent.error(img);
    expect(screen.queryByRole("img", { name: "Sevimli Kedi" })).toBeNull();
    expect(screen.getByText(/Görsel yüklenemedi/)).toBeTruthy();
    expect(screen.getByText("Sevimli Kedi")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Sevimli Kedi/ });
    expect(link.getAttribute("href")).toBe("https://example.com/kedi");
  });

  test("tehlikeli görsel ve kaynak URL şemaları reddedilir, yer tutucu gösterilir", () => {
    const tool = imageTool({
      search: {
        mode: "image",
        results: [
          {
            title: "Kötü Sonuç",
            url: "javascript:alert(1)",
            imageUrl: "data:image/png;base64,AAA",
            thumbnailUrl: "javascript:alert(2)",
          },
        ],
      },
    });
    const { container } = render(
      <ToolCard tool={tool} onApproval={noop} onOpenArtifact={noop} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container.querySelector('a[href^="data"]')).toBeNull();
    expect(screen.getByText("Kötü Sonuç")).toBeTruthy();
    expect(screen.getByText(/Görsel yüklenemedi/)).toBeTruthy();
  });
});
