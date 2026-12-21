import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SettingsPanel from "../components/SettingsPanel";
import Sidebar from "../components/Sidebar";
import type { BotAddition, BotLesson, BotProfileInfo, BotSuggestion, ServerConfig } from "../types";

afterEach(() => cleanup());

const config: ServerConfig = {
  name: "ulaq",
  version: "0.1.0",
  defaultModel: "model-a",
  models: [{ id: "model-a", label: "Model A", model: "a", base_url: "http://x" }],
  cwd: "/tmp",
  memoryLimits: { memory: 2200, user: 1375 },
  fallback: [],
};

const kodcu: BotProfileInfo = {
  id: "kodcu",
  name: "Kodcu",
  avatar: "mech",
  color: "#c9ccd1",
  systemPrompt: "Kod prompt",
  model: null,
  fallback: [],
  approvalMode: null,
  enabled: true,
  tools: ["read_file", "memory"],
};

test("öneri kartı botu, parçayı, metni, gerekçeyi ve Kabul/Reddet düğmelerini gösterir", () => {
  const onDecision = mock((_id: number, _accept: boolean) => {});
  const suggestion: BotSuggestion = {
    id: 7,
    botId: "kodcu",
    botName: "Kodcu",
    kind: "rule",
    text: "Dosya oluşturduğunu söylemeden önce dosyanın diskte olduğunu doğrula.",
    rationale: "notlar.txt iki kez kanıtsız bırakıldı.",
    failureType: "dosya-kaniti-yok",
    sourceJobId: "act_1",
    status: "pending",
    createdAt: 1000,
    decidedAt: null,
  };

  render(
    <Sidebar
      sessions={[]}
      currentId={null}
      open={true}
      connected={true}
      onSelect={() => {}}
      onNew={() => {}}
      onDelete={() => {}}
      pendingSuggestions={[suggestion]}
      onSuggestionDecision={onDecision}
    />,
  );

  expect(screen.getByLabelText("Öneri kuyruğu")).toBeTruthy();
  expect(screen.getByText("Kodcu")).toBeTruthy();
  expect(screen.getByText("Kural")).toBeTruthy();
  expect(screen.getByText(suggestion.text)).toBeTruthy();
  expect(screen.getByText(`Gerekçe: ${suggestion.rationale}`)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: `Öneriyi kabul et: ${suggestion.text}` }));
  expect(onDecision).toHaveBeenCalledWith(7, true);
  fireEvent.click(screen.getByRole("button", { name: `Öneriyi reddet: ${suggestion.text}` }));
  expect(onDecision).toHaveBeenCalledWith(7, false);
});

test("bot panelinde kalıcı prompt ekleri derslerden ayrı görünür, kaldırılır ve 10 sınırı notu çıkar", async () => {
  const additions: BotAddition[] = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    botId: "kodcu",
    kind: "rule",
    text: `Kalıcı kural ${i + 1}: kanıt olmadan tamamlandı deme.`,
    sourceJobId: "act_1",
    sourceSuggestionId: 100 + i,
    createdAt: 1000 + i,
  }));
  let current = [...additions];
  const deleteBotAddition = mock(async (_botId: string, additionId: number) => {
    current = current.filter((a) => a.id !== additionId);
  });

  render(
    <SettingsPanel
      config={config}
      open={true}
      onClose={() => {}}
      onSave={async () => {}}
      listBots={async () => [kodcu]}
      listBotLessons={async (): Promise<BotLesson[]> => []}
      listBotAdditions={async () => ({ additions: current, limit: 10, full: current.length >= 10 })}
      deleteBotAddition={deleteBotAddition}
    />,
  );

  fireEvent.click(screen.getByRole("tab", { name: "Botlar" }));
  await screen.findByText("Prompt ekleri (10/10)");
  expect(screen.getByText("Dersler (0)")).toBeTruthy();
  expect(
    screen.getByText(/Sınır dolu: en fazla 10 prompt eki kaydedilebilir; yeni öneri üretilmiyor/),
  ).toBeTruthy();
  expect(
    screen.getByText("Kalıcı kural 1: kanıt olmadan tamamlandı deme."),
  ).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", {
      name: "Prompt ekini kaldır: Kalıcı kural 1: kanıt olmadan tamamlandı deme.",
    }),
  );
  await waitFor(() => expect(deleteBotAddition).toHaveBeenCalledWith("kodcu", 1));
  await waitFor(() => expect(screen.getByText("Prompt ekleri (9/10)")).toBeTruthy());
  expect(
    screen.queryByText(/Sınır dolu: en fazla 10 prompt eki kaydedilebilir/),
  ).toBeNull();
});
