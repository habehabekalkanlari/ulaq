import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import Composer from "../components/Composer";
import { ToolCard } from "../components/Message";
import {
  activityForItem,
  activityLabel,
  AgentAvatar,
  avatarShadingFor,
  avatarStateFor,
  avatarTypeForProfile,
  avatarTypeForRole,
  BrandMark,
  ProgressiveImage,
  StatusOrb,
  toolActivity,
  WaveTransition,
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

  test("web_search searching, terminal working, dosya düzenleme shaping", () => {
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
    ).toBe("shaping");
  });

  test("onay beklerken breathing, fallback sırasında connecting", () => {
    expect(
      activityForItem(
        assistant({ tools: [tool({ id: "a1", status: "awaiting_approval" })] }),
      ),
    ).toBe("breathing");
    expect(
      activityForItem(assistant({ fallbackNote: "Yedek modele geçildi: ana → yedek" })),
    ).toBe("connecting");
    expect(activityForItem(assistant({ fallbackNote: "yedek", text: "cevap" }))).toBe(
      "composing",
    );
  });

  test("dinleme durumu orb'u listening yapar", () => {
    expect(activityForItem(assistant(), true)).toBe("listening");
    expect(activityForItem(assistant({ text: "cevap" }), true)).toBe("listening");
  });

  test("toolActivity aktif durum dışında orb göstermez", () => {
    expect(toolActivity(tool({ name: "web_search", status: "running" }))).toBe("searching");
    expect(toolActivity(tool({ name: "terminal", status: "running" }))).toBe("working");
    expect(toolActivity(tool({ name: "write_file", status: "running" }))).toBe("shaping");
    expect(toolActivity(tool({ status: "awaiting_approval" }))).toBe("breathing");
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
    expect(activityLabel("listening")).toBe("Dinliyor");
    expect(activityLabel("breathing")).toBe("Onay bekliyor");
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

  test("profil gövdesi 18 gövdeyi tanır; bilinmeyen droid, yüzey kürke düşer", () => {
    expect(avatarTypeForProfile("puddle")).toBe("puddle");
    expect(avatarTypeForProfile("clover")).toBe("clover");
    expect(avatarTypeForProfile("bilinmeyen")).toBe("droid");
    expect(avatarTypeForProfile(undefined)).toBe("droid");
    expect(avatarShadingFor("plastic")).toBe("plastic");
    expect(avatarShadingFor("crisp")).toBe("crisp");
    expect(avatarShadingFor("bilinmeyen")).toBe("fabric");
    expect(avatarShadingFor(undefined)).toBe("fabric");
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

  test("composer beam'ı her zaman colorful ve tam güçte akar", () => {
    const base = {
      models,
      model: "a",
      onModelChange: () => {},
      onSend: () => {},
      onStop: () => {},
    };
    const { container } = render(<Composer {...base} streaming={false} />);
    const beam = container.querySelector("[data-beam].composer-beam") as HTMLElement | null;
    expect(beam).toBeTruthy();
    expect(beam?.hasAttribute("data-active")).toBe(true);
    expect(beam?.style.getPropertyValue("--beam-strength")).toBe("1");
  });

  test("efektler yalnızca sekme gizlenince duraklar", async () => {
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    try {
      const { container } = render(
        <Composer
          models={models}
          model="a"
          onModelChange={() => {}}
          onSend={() => {}}
          onStop={() => {}}
          streaming={false}
        />,
      );
      const beam = () => container.querySelector("[data-beam].composer-beam") as HTMLElement | null;
      expect(beam()?.hasAttribute("data-active")).toBe(true);

      hidden = true;
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(beam()?.hasAttribute("data-fading")).toBe(true));
      // Happy-dom CSS animasyonunu oynatmadığı için fade-out bitişini elle bildir.
      fireEvent.animationEnd(beam()!, { animationName: "beam-fade-out-test" });
      await waitFor(() => expect(beam()?.hasAttribute("data-active")).toBe(false));

      hidden = false;
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(beam()?.hasAttribute("data-active")).toBe(true));
    } finally {
      delete (document as any).hidden;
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
    expect(
      (container.querySelector(".approval-beam") as HTMLElement)?.style.getPropertyValue(
        "--beam-strength",
      ),
    ).toBe("1");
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

describe("dalga geçişi ve görsel çözülme", () => {
  test("WaveTransition WebGL yokken çocukları düz bir sarmalayıcıyla bırakır", () => {
    const { container } = render(
      <WaveTransition trigger={1} type="center" className="phx-wave phx-wave-center">
        <span>içerik</span>
      </WaveTransition>,
    );
    expect(screen.getByText("içerik")).toBeTruthy();
    expect(container.querySelector(".phx-wave.phx-wave-center")).toBeTruthy();
  });

  test("ProgressiveImage WebGL yoksa düz görseli hemen gösterir", () => {
    render(
      <ProgressiveImage
        src="/api/screenshots/browser-1.png"
        alt="Tarayıcı ekran görüntüsü"
        className="tool-screenshot"
      />,
    );
    const img = screen.getByRole("img", { name: "Tarayıcı ekran görüntüsü" });
    expect(img.getAttribute("src")).toBe("/api/screenshots/browser-1.png");
    expect(img.className).toContain("tool-screenshot");
  });
});

describe("composer ekle menüsü ve mikrofon", () => {
  const models = [{ id: "a", label: "Model A" }];
  const base = {
    models,
    model: "a",
    onModelChange: () => {},
    onSend: () => {},
    onStop: () => {},
    streaming: false,
  };

  test("+ butonu ekle menüsünü açar, 'Metin yaz' menüyü kapatır", () => {
    render(<Composer {...base} />);
    const attach = screen.getByRole("button", { name: "Görsel ekle" });
    expect(attach.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(attach);
    expect(attach.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu", { name: "Ekle menüsü" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "Metin yaz" }));
    expect(screen.queryByRole("menu", { name: "Ekle menüsü" })).toBeNull();
  });

  test("mikrofon butonu dinleme durumunu yansıtır ve micError uyarısını gösterir", () => {
    const onToggleMic = mock(() => {});
    const { rerender } = render(
      <Composer {...base} onToggleMic={onToggleMic} micError="Mikrofon izni verilmedi." />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Mikrofon izni verilmedi.");

    fireEvent.click(screen.getByRole("button", { name: "Sesle dinle" }));
    expect(onToggleMic).toHaveBeenCalledTimes(1);

    rerender(<Composer {...base} onToggleMic={onToggleMic} listening />);
    const stop = screen.getByRole("button", { name: "Dinlemeyi durdur" });
    expect(stop.getAttribute("aria-pressed")).toBe("true");
  });
});
