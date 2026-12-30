import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { forwardRef, createElement } from "react";
import { mock } from "bun:test";

if (!(globalThis as any).document) {
  GlobalRegistrator.register({ url: "http://localhost:5173/" });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// Motion, happy-dom'un Web Animations API'siyle çakışır (abort edilen
// Animation promise'leri testleri bozar). Testlerde düz elemanlara düşür.
mock.module("motion/react", () => {
  const cache = new Map<string, any>();
  const make = (tag: string) =>
    forwardRef((props: any, ref: any) => {
      const { initial, animate, exit, transition, variants, ...rest } = props;
      return createElement(tag, { ...rest, ref });
    });
  const motion = new Proxy({}, {
    get: (_t, tag: string) => {
      if (!cache.has(tag)) cache.set(tag, make(tag));
      return cache.get(tag);
    },
  });
  return {
    motion,
    AnimatePresence: ({ children }: any) => children ?? null,
    MotionConfig: ({ children }: any) => children ?? null,
    useReducedMotion: () => false,
  };
});
