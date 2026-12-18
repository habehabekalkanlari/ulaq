import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as any).document) {
  GlobalRegistrator.register({ url: "http://localhost:5173/" });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
