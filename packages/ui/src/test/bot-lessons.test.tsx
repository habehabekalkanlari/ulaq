import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SettingsPanel from "../components/SettingsPanel";
import type { BotLesson, BotProfileInfo, ServerConfig } from "../types";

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

test("bot paneli dersleri gösterir ve tek tek siler", async () => {
  let lessons: BotLesson[] = [
    {
      id: 1,
      botId: "kodcu",
      lesson: "Dosyayı yazmadan önce disk alanını kontrol et.",
      sourceJobId: "act_1",
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: 2,
      botId: "kodcu",
      lesson: "Testleri çalıştırmadan bitirme.",
      sourceJobId: "act_2",
      createdAt: 2000,
      updatedAt: 2000,
    },
  ];
  const listBotLessons = mock(async (_id: string) => lessons);
  const deleteBotLesson = mock(async (_botId: string, lessonId: number) => {
    lessons = lessons.filter((l) => l.id !== lessonId);
  });

  render(
    <SettingsPanel
      config={config}
      open={true}
      onClose={() => {}}
      onSave={async () => {}}
      listBots={async () => [kodcu]}
      listBotLessons={listBotLessons}
      deleteBotLesson={deleteBotLesson}
    />,
  );

  fireEvent.click(screen.getByRole("tab", { name: "Botlar" }));
  await screen.findByText("Dosyayı yazmadan önce disk alanını kontrol et.");
  expect(screen.getByText("Dersler (2)")).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Dersi sil: Dosyayı yazmadan önce disk alanını kontrol et." }),
  );
  await waitFor(() => expect(deleteBotLesson).toHaveBeenCalledWith("kodcu", 1));
  await waitFor(() =>
    expect(screen.queryByText("Dosyayı yazmadan önce disk alanını kontrol et.")).toBeNull(),
  );
  expect(screen.getByText("Dersler (1)")).toBeTruthy();
  expect(screen.getByText("Testleri çalıştırmadan bitirme.")).toBeTruthy();
});
