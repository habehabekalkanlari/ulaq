import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import Composer from "../components/Composer";
import { useVisualViewportHeight } from "../components/viewport";

afterEach(() => cleanup());

const base = {
  models: [{ id: "a", label: "Model A" }],
  model: "a",
  onModelChange: () => {},
  onStop: () => {},
  streaming: false,
};

const LONG = "uzun taslak ".repeat(20).trim(); // 40 karakterden uzun

function stubScrollHeight(el: HTMLElement, get: () => number): void {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get });
}

describe("Composer: genişleyen giriş kutusu", () => {
  test("uzun taslak genişletir, kısa taslak daraltır (scrollHeight'a göre)", () => {
    const { container } = render(<Composer {...base} onSend={() => {}} />);
    const el = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    stubScrollHeight(el, () => (el.value.length > 40 ? 140 : 24));
    fireEvent.change(el, { target: { value: LONG } });
    expect(el.style.height).toBe("140px");
    fireEvent.change(el, { target: { value: "kısa" } });
    expect(el.style.height).toBe("24px");
    expect(container.querySelector(".composer textarea")).toBe(el);
  });

  test("üst sınır 200px'te durur, sınırda içi kaydırma işaretlenir; kısalınca işaret kalkar", () => {
    render(<Composer {...base} onSend={() => {}} />);
    const el = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    stubScrollHeight(el, () => 900);
    fireEvent.change(el, { target: { value: LONG } });
    expect(el.style.height).toBe("200px");
    expect(el.classList.contains("at-max")).toBe(true);

    stubScrollHeight(el, () => 100);
    fireEvent.change(el, { target: { value: "orta" } });
    expect(el.style.height).toBe("100px");
    expect(el.classList.contains("at-max")).toBe(false);
  });

  test("genişleme/daralmada eleman, taslak ve imleç korunur; kaydırma konumu geri yazılır", () => {
    render(<Composer {...base} onSend={() => {}} />);
    const el = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    stubScrollHeight(el, () => (el.value.length > 40 ? 200 : 24));
    // sınırdayken kullanıcı içeriği kaydırmış olsun
    let scrollTop = 0;
    const sets: number[] = [];
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
        sets.push(v);
      },
    });
    fireEvent.change(el, { target: { value: LONG, selectionStart: 7, selectionEnd: 7 } });
    scrollTop = 48;
    // aynı elemanda yeni yazım (ör. sonuza ekleme): yükseklik yeniden ölçülür
    fireEvent.change(el, { target: { value: `${LONG} daha`, selectionStart: 9, selectionEnd: 9 } });
    expect(screen.getByLabelText("Mesaj yaz")).toBe(el);
    expect(el.value).toBe(`${LONG} daha`);
    expect(el.selectionStart).toBe(9);
    expect(sets[sets.length - 1]).toBe(48);
  });

  test("gönderim davranışı değişmez: uzun taslakta Enter gönderir, Shift+Enter satır ekler, kutu daralır", () => {
    const onSend = mock((_text: string, _images: string[]) => {});
    render(<Composer {...base} onSend={onSend} />);
    const el = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    stubScrollHeight(el, () => (el.value.length > 40 ? 160 : 24));
    fireEvent.change(el, { target: { value: LONG } });
    fireEvent.keyDown(el, { key: "Enter", shiftKey: true });
    expect(onSend).toHaveBeenCalledTimes(0);
    expect(el.value).toBe(LONG);

    fireEvent.keyDown(el, { key: "Enter", shiftKey: false });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(LONG, []);
    expect(el.value).toBe("");
    expect(el.style.height).toBe("24px");
  });

  test("dışarıdan gelen taslak da kutuyu genişletir", () => {
    const { rerender } = render(<Composer {...base} onSend={() => {}} />);
    const el = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    stubScrollHeight(el, () => (el.value.length > 40 ? 120 : 24));
    rerender(<Composer {...base} onSend={() => {}} draft={{ id: 1, text: LONG }} />);
    expect(el.value).toBe(LONG);
    expect(el.style.height).toBe("120px");
  });
});

describe("useVisualViewportHeight: mobilde klavye açılınca kutu görünür kalır", () => {
  function Probe() {
    useVisualViewportHeight();
    return null;
  }
  const root = document.documentElement;
  const originalVv = (window as any).visualViewport;

  afterEach(() => {
    if (originalVv === undefined) delete (window as any).visualViewport;
    else (window as any).visualViewport = originalVv;
    root.style.removeProperty("--app-height");
  });

  test("visualViewport yoksa pencere yüksekliği kullanılır", () => {
    delete (window as any).visualViewport;
    const { unmount } = render(<Probe />);
    expect(root.style.getPropertyValue("--app-height")).toBe(`${window.innerHeight}px`);
    unmount();
    expect(root.style.getPropertyValue("--app-height")).toBe("");
  });

  test("klavye visualViewport'ı küçültünce --app-height izler; dinleyiciler temizlenir", () => {
    const vv = Object.assign(new EventTarget(), { height: 800 });
    (window as any).visualViewport = vv;
    const { unmount } = render(<Probe />);
    expect(root.style.getPropertyValue("--app-height")).toBe("800px");

    act(() => {
      vv.height = 420; // klavye açıldı
      vv.dispatchEvent(new Event("resize"));
    });
    expect(root.style.getPropertyValue("--app-height")).toBe("420px");

    act(() => {
      vv.height = 800; // klavye kapandı
      vv.dispatchEvent(new Event("scroll"));
    });
    expect(root.style.getPropertyValue("--app-height")).toBe("800px");

    unmount();
    act(() => {
      vv.height = 300;
      vv.dispatchEvent(new Event("resize"));
    });
    expect(root.style.getPropertyValue("--app-height")).toBe("");
  });
});
