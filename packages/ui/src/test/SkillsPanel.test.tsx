import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import SkillsPanel from "../components/SkillsPanel";
import SettingsPanel from "../components/SettingsPanel";
import type { ServerConfig, SkillListItem, SkillsListResponse } from "../types";

afterEach(() => cleanup());

function skill(over: Partial<SkillListItem> = {}): SkillListItem {
  return {
    id: "review",
    name: "Diff Review",
    description: "Diff inceler",
    path: "/repo/skills/review/SKILL.md",
    content: "",
    source: "index",
    loaded: false,
    enabled: true,
    error: null,
    triggers: ["diff"],
    ...over,
  };
}

const response = (skills: SkillListItem[], indexError: string | null = null): SkillsListResponse => ({
  skills,
  indexError,
});

const SAMPLES: SkillListItem[] = [
  skill({ id: "review", name: "Diff Review", description: "Diff inceler", loaded: true, loadedAt: "2026-12-31T10:11:12Z" }),
  skill({ id: "shell", name: "Güvenli Kabuk", description: "Güvenli terminal komutları", source: "project", path: "/repo/skills/shell/SKILL.md", triggers: ["shell", "terminal"] }),
  skill({ id: "eskis", name: "eskis", description: "Eski özetleyici", source: "home", path: "/home/u/.ulaq/skills/eskis.md", triggers: undefined, enabled: false }),
];

describe("SkillsPanel", () => {
  test("skill'leri ad, açıklama ve yüklü/bekliyor durumuyla listeler; arama filtreler, yenile tekrar çeker", async () => {
    const getSkills = mock(async () => response(SAMPLES));
    render(<SkillsPanel getSkills={getSkills} setSkillEnabled={async () => skill()} />);

    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(3);

    const review = screen.getByText("Diff Review").closest("li") as HTMLElement;
    expect(within(review).getByText("Yüklü")).toBeTruthy();
    expect(review.querySelector(".skill-chip")?.textContent).toBe("review");
    expect(review.getAttribute("data-status")).toBe("loaded");
    expect(review.textContent).toContain("/repo/skills/review/SKILL.md");

    const shell = screen.getByText("Güvenli Kabuk").closest("li") as HTMLElement;
    expect(within(shell).getByText("Bekliyor")).toBeTruthy();
    expect(shell.textContent).toContain("shell, terminal");

    const eskis = screen.getByText("Eski özetleyici").closest("li") as HTMLElement;
    expect(within(eskis).getByText("Bekliyor")).toBeTruthy();
    expect(within(eskis).getByText("kapalı")).toBeTruthy();
    expect(eskis.className).toContain("off");

    const switches = screen.getAllByRole("switch") as HTMLInputElement[];
    expect(switches.map((s) => s.getAttribute("aria-checked"))).toEqual(["true", "true", "false"]);
    expect(screen.getByRole("switch", { name: "Diff Review skill'ini aç/kapat" })).toBeTruthy();
    expect(screen.getByText("3 skill · 1 yüklü")).toBeTruthy();

    const search = screen.getByRole("searchbox", { name: "Skill ara" });
    fireEvent.change(search, { target: { value: "SHELL" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Güvenli terminal komutları")).toBeTruthy();
    expect(screen.getByText("1/3")).toBeTruthy();

    fireEvent.change(search, { target: { value: "yok boyle" } });
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(screen.getByText(/eşleşen skill yok/)).toBeTruthy();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);

    expect(getSkills).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Skill listesini yenile" }));
    await waitFor(() => expect(getSkills).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  test("toggle setSkillEnabled'ı çağırır, satırı dönen durumla günceller; hata satırda görünür", async () => {
    const setSkillEnabled = mock(async (id: string, enabled: boolean) => {
      if (id === "bozuk") throw new Error("Skill durumu kaydedilemedi: disk dolu");
      return skill({ id, name: id, enabled });
    });
    render(
      <SkillsPanel
        getSkills={async () => response([skill({ id: "alfa", name: "alfa" }), skill({ id: "bozuk", name: "bozuk" })])}
        setSkillEnabled={setSkillEnabled}
      />,
    );
    await screen.findAllByRole("listitem");

    const alfaSwitch = screen.getByRole("switch", { name: "alfa skill'ini aç/kapat" }) as HTMLInputElement;
    fireEvent.click(alfaSwitch);
    await waitFor(() => expect(setSkillEnabled).toHaveBeenCalledWith("alfa", false));
    const alfa = screen.getByText("alfa").closest("li") as HTMLElement;
    await waitFor(() => expect(alfa.className).toContain("off"));
    expect((screen.getByRole("switch", { name: "alfa skill'ini aç/kapat" }) as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole("switch", { name: "alfa skill'ini aç/kapat" }));
    await waitFor(() => expect(setSkillEnabled).toHaveBeenCalledWith("alfa", true));
    await waitFor(() => expect(screen.getByText("alfa").closest("li")?.className ?? "").not.toContain("off"));

    const bozukSwitch = screen.getByRole("switch", { name: "bozuk skill'ini aç/kapat" }) as HTMLInputElement;
    fireEvent.click(bozukSwitch);
    const alert = await screen.findByText(/disk dolu/);
    expect(alert.getAttribute("role")).toBe("alert");
    const bozuk = screen.getByText("bozuk").closest("li") as HTMLElement;
    expect(bozuk.getAttribute("data-status")).toBe("error");
    expect((screen.getByRole("switch", { name: "bozuk skill'ini aç/kapat" }) as HTMLInputElement).checked).toBe(true);
    // Diğer satır yerinde kalır.
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  test("yüklenemeyen skill satırında hatayı gösterir, diğer satırlar listelenir; bozuk index uyarısı düşer", async () => {
    render(
      <SkillsPanel
        getSkills={async () =>
          response(
            [skill({ id: "bozuk", name: "Bozuk", description: "Dosyası yok", error: "SKILL.md bulunamadi" }), skill({ id: "sal", name: "sal" })],
            "gecersiz format (skills dizisi bekleniyordu)",
          )
        }
        setSkillEnabled={async () => skill()}
      />,
    );

    expect((await screen.findByText("SKILL.md bulunamadi")).getAttribute("role")).toBe("alert");
    const bozuk = screen.getByText("Bozuk").closest("li") as HTMLElement;
    expect(within(bozuk).getByText("Hata")).toBeTruthy();
    expect(screen.getByText("skills/index.json okunamadı: gecersiz format (skills dizisi bekleniyordu)")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(within(screen.getByText("sal").closest("li") as HTMLElement).getByText("Bekliyor")).toBeTruthy();
  });

  test("liste alınamazsa panel çökmez: hatayı gösterir, yenile ile toparlanır", async () => {
    let fail = true;
    const getSkills = mock(async () => {
      if (fail) throw new Error("Sunucuya bağlanılamadı");
      return response([skill({ id: "alfa", name: "alfa" })]);
    });
    render(<SkillsPanel getSkills={getSkills} setSkillEnabled={async () => skill()} />);

    expect((await screen.findByText(/Skill listesi alınamadı: Sunucuya bağlanılamadı/)).getAttribute("role")).toBe("alert");
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(screen.getByRole("button", { name: "Skill listesini yenile" })).toBeTruthy();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Skill listesini yenile" }));
    expect(await screen.findAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText(/Skill listesi alınamadı/)).toBeNull();
  });

  test("tek satırın render hatası paneli devirmez", async () => {
    const consoleError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      const poison = { toString() { throw new Error("bozuk veri"); } } as unknown as string;
      render(
        <SkillsPanel
          getSkills={async () => response([skill({ id: "alfa", name: "alfa" }), skill({ id: "kotu", name: poison })])}
          setSkillEnabled={async () => skill()}
        />,
      );

      // Hatalı satır role="alert" olan yedek satıra düşer; sağlam satır listelenmeye devam eder.
      const rows = await screen.findAllByRole("listitem");
      expect(rows).toHaveLength(1);
      expect(screen.getByText("alfa")).toBeTruthy();
      expect(screen.getByText(/Skill satırı gösterilemedi/).getAttribute("role")).toBe("alert");
      expect(logged.length).toBeGreaterThan(0);
      // Arama çalışır durumda: eşleştirme sırasında patlayan kayıt yok sayılmaz, yedek satır kalır.
      fireEvent.change(screen.getByRole("searchbox", { name: "Skill ara" }), { target: { value: "alfa" } });
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
      expect(screen.getByText(/Skill satırı gösterilemedi/)).toBeTruthy();
    } finally {
      console.error = consoleError;
    }
  });
});

describe("Ayarlar > Skill'ler sekmesi", () => {
  const config: ServerConfig = {
    name: "ulaq",
    version: "0.1.0",
    defaultModel: "model-a",
    models: [{ id: "model-a", label: "Model A", model: "a", base_url: "http://x", apiKeyConfigured: true }],
    cwd: "/tmp",
    memoryLimits: { memory: 2200, user: 1375 },
  };

  test("seksenme paneli açar, config kaydet düğmesi ve örtük submit yok", async () => {
    const getSkills = mock(async () => response([skill({ id: "alfa", name: "alfa" })]));
    const setSkillEnabled = mock(async (_id: string, enabled: boolean) => skill({ id: "alfa", name: "alfa", enabled }));
    const onSave = mock(async () => {});
    render(
      <SettingsPanel
        config={config}
        open={true}
        onClose={() => {}}
        onSave={onSave}
        getSkills={getSkills}
        setSkillEnabled={setSkillEnabled}
        initialTab="skills"
      />,
    );

    expect(screen.getByRole("tab", { name: "Skill'ler" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findAllByRole("listitem")).toHaveLength(1);
    expect(getSkills).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Kaydet" })).toBeNull();

    // Formda tek metin alanı var: Enter örtük submit'i (config kaydı) tetiklememeli.
    const search = screen.getByRole("searchbox", { name: "Skill ara" });
    expect(fireEvent.keyDown(search, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(search, { key: "a" })).toBe(true);

    fireEvent.click(screen.getByRole("switch", { name: "alfa skill'ini aç/kapat" }));
    await waitFor(() => expect(setSkillEnabled).toHaveBeenCalledWith("alfa", false));
    expect(onSave).not.toHaveBeenCalled();

    // Diğer sekmeler olduğu gibi çalışır.
    fireEvent.click(screen.getByRole("tab", { name: "Genel" }));
    expect(screen.queryByRole("searchbox", { name: "Skill ara" })).toBeNull();
    expect(screen.getByRole("button", { name: "Kaydet" })).toBeTruthy();
  });
});
