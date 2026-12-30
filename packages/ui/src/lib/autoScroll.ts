import { useEffect, useRef, type RefObject } from "react";

/** Kullanıcı alt ~80px içindeyse true; yukarı kaydırdıysa akış kaydırmayı kilitmez. */
export function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

/**
 * Terminal tarzı otomatik kaydırma: içerik değişince en alta kayar, ama
 * kullanıcı yukarı çıktıysa dokunmaz; en alta dönüldüğünde yeniden izler.
 */
export function usePinnedAutoScroll(
  ref: RefObject<HTMLElement | null>,
  dep: unknown,
): RefObject<boolean> {
  const pinnedRef = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      pinnedRef.current = isNearBottom(el);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [dep, ref]);

  return pinnedRef;
}
