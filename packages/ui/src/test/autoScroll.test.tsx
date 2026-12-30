import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { isNearBottom, usePinnedAutoScroll } from "../lib/autoScroll";

afterEach(() => cleanup());

function Harness({ dep }: { dep: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  usePinnedAutoScroll(ref, dep);
  return <div ref={ref} data-testid="scroller" />;
}

/** happy-dom'da layout olmadığı için ölçüleri elle sabitliyoruz. */
function fakeMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
}

describe("usePinnedAutoScroll", () => {
  test("alttayken içerik değişince en alta kayar", () => {
    const { getByTestId, rerender } = render(<Harness dep={1} />);
    const el = getByTestId("scroller") as unknown as HTMLElement;
    fakeMetrics(el, 1000, 400);
    rerender(<Harness dep={2} />);
    // pin aktif: her dep değişiminde en alta çekilir
    expect(el.scrollTop).toBe(1000);

    rerender(<Harness dep={3} />);
    expect(el.scrollTop).toBe(1000);
  });

  test("kullanıcı yukarı kaydırdıysa akış kaydırmayı kilitmez", () => {
    const { getByTestId, rerender } = render(<Harness dep={1} />);
    const el = getByTestId("scroller") as unknown as HTMLElement;
    fakeMetrics(el, 1000, 400);

    // kullanıcı yukarı çıkar
    el.scrollTop = 100;
    el.dispatchEvent(new Event("scroll"));
    expect(isNearBottom(el)).toBe(false);

    rerender(<Harness dep={2} />);
    expect(el.scrollTop).toBe(100); // zorla en alta çekilmedi

    // en alta dönünce izleme yeniden devreye girer
    el.scrollTop = 950;
    el.dispatchEvent(new Event("scroll"));
    expect(isNearBottom(el)).toBe(true);

    rerender(<Harness dep={3} />);
    expect(el.scrollTop).toBe(1000);
  });
});
