import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import MessageList from "../components/Message";
import type { AssistantItem } from "../types";

afterEach(() => cleanup());

function assistant(overrides: Partial<AssistantItem> = {}): AssistantItem {
  return {
    id: "a1",
    kind: "assistant",
    botId: "ulaq",
    text: "cevap",
    reasoning: "",
    tools: [],
    ...overrides,
  };
}

describe("sohbet canlı düzeltmeleri", () => {
  test("cevap alanında markdown render edilir", () => {
    const { container } = render(
      <MessageList
        items={[assistant({ text: "**kalın cevap**" })]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(screen.getByText("kalın cevap").tagName).toBe("STRONG");
    expect(container.querySelector(".msg-text strong")).toBeTruthy();
  });

  test("yargıç rozeti onaylandı/reddedildi ve ilk ret görünür; yargıç koşmadıysa yok", () => {
    const { container, rerender } = render(
      <MessageList
        items={[
          assistant({
            id: "a-judge",
            judgeResults: [
              { approved: false, reason: "İlk denemede dosya kanıtı yok.", final: false, attempt: 1 },
              { approved: true, reason: "İkinci denemede dosya diskte doğrulandı.", final: true, attempt: 2 },
            ],
          }),
        ]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(
      screen.getByText("Yargıç reddetti — İlk denemede dosya kanıtı yok."),
    ).toBeTruthy();
    expect(
      screen.getByText("Yargıç onayladı — İkinci denemede dosya diskte doğrulandı."),
    ).toBeTruthy();
    expect(container.querySelectorAll(".judge-badge")).toHaveLength(2);
    expect(container.querySelector(".judge-badge.rejected")).toBeTruthy();
    expect(container.querySelector(".judge-badge.approved")).toBeTruthy();

    rerender(
      <MessageList
        items={[assistant({ id: "a-no-judge", judgeResults: [] })]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(container.querySelector(".judge-badge")).toBeNull();
    expect(screen.queryByText(/Yargıç onayladı/)).toBeNull();
    expect(screen.queryByText(/Yargıç reddetti/)).toBeNull();
  });

  test("ücretli modele fallback uyarısı belirgin sınıfla ve sebeple gösterilir", () => {
    const { container } = render(
      <MessageList
        items={[
          assistant({
            fallbackNote:
              "⚠ Ücretli modele geçildi: freepi → sandbase-paid. Sebep: sağlayıcı 429",
            fallbackPaid: true,
          }),
        ]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain(
      "Ücretli modele geçildi: freepi → sandbase-paid. Sebep: sağlayıcı 429",
    );
    expect(container.querySelector(".fallback-note.paid")).toBeTruthy();
  });
});
