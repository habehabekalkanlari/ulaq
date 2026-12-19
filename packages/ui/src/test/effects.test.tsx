import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import Composer from "../components/Composer";
import { ToolCard } from "../components/Message";
import {
  activityForItem,
  activityLabel,
  AgentAvatar,
  avatarStateFor,
  avatarTypeForRole,
  BrandMark,
  StatusOrb,
  toolActivity,
} from "../components/effects";
import type { AssistantItem, UiToolCall } from "../types";

afterEach(() => cleanup());

function assistant(overrides: Partial<AssistantItem> = {}): AssistantItem {
  return {
    id: "a1",
    kind: "assistant",
    text: "",
    reasoning: "",
    tools: [],
    streaming: true,
    ...overrides,
  };
}

function tool(overrides: Partial<UiToolCall> = {}): UiToolCall {
  return {
    id: "t1",
    name: "terminal",
    args: {},
    status: "running",
    ...overrides,
  };
}

describe("thinking-orbs durum eşlemesi", () => {
  test("model düşünürken solving, cevap akarken composing, boşta yok", () => {
    expect(activityForItem(assistant({ reasoning: "düşünüyor" }))).toBe("solving");
    expect(activityForItem(assistant({ text: "cevap" }))).toBe("composing");
    expect(activityForItem(assistant({ streaming: false, text: "bitti" }))).toBeNull();
    expect(activityForItem(assistant())).toBe("breathing");
  });

  test("web_search searching, terminal/dosya working", () => {
    expect(
      activityForItem(
        assistant({ tools: [tool({ id: "w1", name: "web_search", status: "running" })] }),
      ),
    ).toBe("searching");
    expect(
      activityForItem(
        assistant({ tools: [tool({ id: "t1", name: "terminal", status: "running" })] }),
      ),
    ).toBe("working");
    expect(
      activityForItem(
        assistant({ tools: [tool({ id: "f1", name: "write_file", status: "pending" })] }),
      ),
    ).toBe("working");
  });

  test("onay beklerken listening, fallback sırasında connecting", () => {
    expect(
      activityForItem(
        assistant({ tools: [tool({ id: "a1", status: "awaiting_approval" })] }),
      ),
    ).toBe("listening");
    expect(
      activityForItem(assistant({ fallbackNote: "Yedek modele geçildi: ana → yedek" })),
    ).toBe("connecting");
    expect(activityForItem(assistant({ fallbackNote: "yedek", text: "cevap" }))).toBe(
      "composing",
    );
  });

  test("toolActivity aktif durum dışında orb göstermez", () => {
    expect(toolActivity(tool({ name: "web_search", status: "running" }))).toBe("searching");
    expect(toolActivity(tool({ name: "terminal", status: "running" }))).toBe("working");
    expect(toolActivity(tool({ status: "awaiting_approval" }))).toBe("listening");
    expect(toolActivity(tool({ status: "done" }))).toBeNull();
    expect(toolActivity(tool({ status: "error" }))).toBeNull();
    expect(toolActivity(tool({ status: "denied" }))).toBeNull();
  });

  test("StatusOrb 20/64 piksel ve etiketiyle çizilir", () => {
    const { container } = render(<StatusOrb state="searching" size={64} />);
    const orb = screen.getByRole("img", { name: "Araştırıyor" });
    expect(orb.tagName).toBe("CANVAS");
    expect(orb.getAttribute("style")).toContain("width: 64px");
    expect(container.querySelector('[data-orb-state="searching"]')).toBeTruthy();
    expect(activityLabel("listening")).toBe("Onay bekliyor");
  });
});

describe("bot-avatars eşlemesi", () => {
  test("alt agent rolleri doğru gövdeye eşlenir", () => {
    expect(avatarTypeForRole("kodcu")).toBe("mech");
    expect(avatarTypeForRole("elestirmen")).toBe("alien");
    expect(avatarTypeForRole("arastirmaci")).toBe("cat");
    expect(avatarTypeForRole("testci")).toBe("hexagon");
    expect(avatarTypeForRole("hata-avcisi")).toBe("ghost");
    expect(avatarTypeForRole("bilinmeyen-rol")).toBe("droid");
  });

  test("durum active iken working, boşta default, uzun boşta sleeping", () => {
    expect(avatarStateFor(true, false)).toBe("working");
    expect(avatarStateFor(false, false)).toBe("default");
    expect(avatarStateFor(false, true)).toBe("sleeping");
  });

  test("AgentAvatar rolüne göre koyu gövdeli küçük avatar çizer", () => {
    const { container } = render(<AgentAvatar role="kodcu" active size={22} />);
    expect(screen.getByRole("img", { name: "kodcu avatarı" })).toBeTruthy();
    const root = container.querySelector(".agent-avatar");
    expect(root?.getAttribute("data-avatar-type")).toBe("mech");
    expect(root?.getAttribute("data-avatar-state")).toBe("working");
  });

  test("biten alt agent belli süre sonra sleeping durumuna geçer", async () => {
    const { container } = render(
      <AgentAvatar role="testci" active={false} idleMs={0} size={22} />,
    );
    expect(container.querySelector(".agent-avatar")?.getAttribute("data-avatar-type")).toBe(
      "hexagon",
    );
    await waitFor(() =>
      expect(
        container.querySelector(".agent-avatar")?.getAttribute("data-avatar-state"),
      ).toBe("sleeping"),
    );
  });
});

describe("border-beam ve metal-fx sarmalayıcıları", () => {
  const models = [{ id: "a", label: "Model A" }];

  test("Logo metal-fx sarmalayıcısıyla gelir", () => {
    const { container } = render(<BrandMark />);
    expect(screen.getByText("U")).toBeTruthy();
    expect(container.querySelector(".brand-mark")).toBeTruthy();
    expect(container.querySelector(".brand-metal")).toBeTruthy();
  });

  test("composer beam'ı yalnızca akış sırasında ve ayarlar kapalıyken aktiftir", () => {
    const base = {
      models,
      model: "a",
      onModelChange: () => {},
      onSend: () => {},
      onStop: () => {},
    };
    const { container, rerender } = render(<Composer {...base} streaming={false} />);
    const beam = () => container.querySelector("[data-beam].composer-beam");
    expect(beam()).toBeTruthy();
    expect(beam()?.hasAttribute("data-active")).toBe(false);

    rerender(<Composer {...base} streaming={true} />);
    expect(beam()?.hasAttribute("data-active")).toBe(true);

    rerender(<Composer {...base} streaming={true} settingsOpen={true} />);
    expect(beam()?.hasAttribute("data-active")).toBe(false);
  });

  test("prefers-reduced-motion açıkken composer beam pasif kalır", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion: reduce"),
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() {
        return false;
      },
    })) as typeof window.matchMedia;
    try {
      const { container } = render(
        <Composer
          models={models}
          model="a"
          onModelChange={() => {}}
          onSend={() => {}}
          onStop={() => {}}
          streaming={true}
        />,
      );
      expect(
        container.querySelector("[data-beam].composer-beam")?.hasAttribute("data-active"),
      ).toBe(false);
    } finally {
      window.matchMedia = original;
    }
  });

  test("gönder butonu metal halkada, durdur butonu değil", () => {
    const base = {
      models,
      model: "a",
      onModelChange: () => {},
      onSend: () => {},
      onStop: () => {},
      streaming: true,
      approvalPending: true,
    };
    const { container } = render(<Composer {...base} />);
    const send = screen.getByRole("button", { name: "Gönder" });
    expect(send.closest(".send-metal")).toBeTruthy();
    const stop = screen.getByRole("button", { name: "Durdur" });
    expect(stop.closest(".send-metal")).toBeNull();
    expect(container.querySelectorAll(".send-metal")).toHaveLength(1);
  });

  test("onay kartı pulse-inner beam ve 20px listening orb'u gösterir", () => {
    const approvalTool: UiToolCall = {
      id: "apr-tool",
      name: "terminal",
      args: { command: "ls" },
      status: "awaiting_approval",
      approvalId: "apr1",
      description: "Run command: ls",
    };
    const { container } = render(
      <ToolCard tool={approvalTool} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(container.querySelector(".approval-beam[data-beam]")).toBeTruthy();
    expect(container.querySelector(".approval-beam")?.hasAttribute("data-active")).toBe(true);
    const orb = screen.getByRole("img", { name: "Onay bekliyor" });
    expect(orb.getAttribute("style")).toContain("width: 20px");
  });

  test("çalışan tool satır içi 20px orb gösterir", () => {
    const { container } = render(
      <ToolCard
        tool={tool({ name: "web_search", status: "running" })}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    const orb = screen.getByRole("img", { name: "Araştırıyor" });
    expect(orb.getAttribute("style")).toContain("width: 20px");
    expect(container.querySelector(".tool-dot")).toBeNull();
  });
});
