import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import OutputPanel from "../components/OutputPanel";
import Sidebar from "../components/Sidebar";
import type { ActivityInfo, JobSearchHit } from "../types";

afterEach(() => cleanup());

test("yargıç kararı çıktı panelinde onaylandı/reddedildi ve tek cümle sebeple görünür", () => {
  const job: JobSearchHit = {
    type: "job",
    id: "job:j1",
    title: "rapor.txt oluştur",
    snippet: "tamamlandı",
    date: Date.UTC(2026, 0, 3, 4, 5),
    botId: "kodcu",
    botName: "Kodcu",
    jobId: "j1",
    sessionId: "s1",
    task: "rapor.txt oluştur",
    status: "yarim_kaldi",
    startedAt: Date.UTC(2026, 0, 3, 4, 5),
    finishedAt: Date.UTC(2026, 0, 3, 4, 6),
    outputSummary: "tamamlandı",
    error: "rapor.txt diskte bulunamadı.",
    judgeStatus: "reddedildi",
    judgeReason: "rapor.txt diskte bulunamadı.",
  };

  render(
    <OutputPanel
      open={true}
      botId="kodcu"
      botName="Kodcu"
      outputs={[]}
      diff=""
      onClose={() => {}}
      focusedJob={job}
    />,
  );

  expect(
    screen.getByText("Yargıç: reddedildi — rapor.txt diskte bulunamadı."),
  ).toBeTruthy();
});

test("kalıcı işler listesinde (aktivite) yargıç kararı görünür", async () => {
  const activity: ActivityInfo = {
    id: "act_1",
    sessionId: "s1",
    botId: "kodcu",
    title: "rapor.txt oluştur",
    task: "rapor.txt oluştur",
    status: "error",
    jobStatus: "yarim_kaldi",
    botStatus: "yarim_kaldi",
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    durationMs: 1000,
    error: "rapor.txt diskte bulunamadı.",
    judgeStatus: "reddedildi",
    judgeReason: "rapor.txt diskte bulunamadı.",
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
      loadActivity={async () => [activity]}
      activityPollMs={60_000}
    />,
  );

  fireEvent.click(screen.getByRole("tab", { name: "Aktivite" }));
  await waitFor(() =>
    expect(
      screen.getByText("Yargıç: reddedildi — rapor.txt diskte bulunamadı."),
    ).toBeTruthy(),
  );
});
