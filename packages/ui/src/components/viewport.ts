/*
 * Kaynak notu: klavye açılınca görünür yüksekliği izleyip CSS değişkenine yazma fikri
 * deepseek-harness'ten uyarlandı (packages/client/ui-conversation/src/client/skeleton/
 * ConversationContent.tsx → ölçülen görünür yüksekliği --dsh-conversation-viewport-height
 * olarak yayımlama).
 * Uyarlama: kaynağı scroller clientHeight yerine window.visualViewport (iOS'ta dvh
 * klavyeyi saymaz); tüketen kural .app { height: var(--app-height, 100vh) }.
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useEffect } from "react";

/**
 * Mobilde klavye açılınca düzen görünür alanın dışında kalmasın diye görünür yüksekliği
 * `--app-height` değişkenine yazar (klasik `100vh` klavyeyi saymaz). Değişken yoksa
 * CSS `100vh`'ye düşer; masaüstünde fark yok.
 */
export function useVisualViewportHeight(): void {
  useEffect(() => {
    const root = document.documentElement;
    const viewport = typeof window !== "undefined" ? window.visualViewport : undefined;
    const apply = () => {
      const height = viewport ? Math.round(viewport.height) : window.innerHeight;
      root.style.setProperty("--app-height", `${height}px`);
    };
    apply();
    viewport?.addEventListener("resize", apply);
    viewport?.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    return () => {
      viewport?.removeEventListener("resize", apply);
      viewport?.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      root.style.removeProperty("--app-height");
    };
  }, []);
}
