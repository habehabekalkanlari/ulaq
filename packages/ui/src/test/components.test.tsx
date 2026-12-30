import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ArtifactPanel from "../components/ArtifactPanel";
import OutputPanel, { classifyDiffLine } from "../components/OutputPanel";
import Composer from "../components/Composer";
import MessageList, { SubagentCard, ToolCard, ToolGroup } from "../components/Message";
import SettingsPanel from "../components/SettingsPanel";
import Sidebar from "../components/Sidebar";
import Suggestions from "../components/Suggestions";
import type { AssistantItem, BotProfileInfo, ConfigUpdate, ServerConfig, SessionSummary, UiToolCall, UserItem } from "../types";

afterEach(() => cleanup());

const sessions: SessionSummary[] = [
  {
    id: "s1",
    title: "İlk sohbet",
    model: "m",
    created_at: 1,
    updated_at: Date.UTC(2026, 11, 18, 10, 0),
    message_count: 2,
  },
  {
    id: "s2",
    title: "İkinci sohbet",
    model: "m",
    created_at: 2,
    updated_at: Date.UTC(2026, 11, 17, 9, 30),
    message_count: 3,
  },
];

describe("Sidebar", () => {
  test("oturumları listeler, seçim/yeni/silme olaylarını iletir", () => {
    const onSelect = mock(() => {});
    const onNew = mock(() => {});
    const onDelete = mock(() => {});
    render(
      <Sidebar
        sessions={sessions}
        currentId="s1"
        open={true}
        connected={true}
        onSelect={onSelect}
        onNew={onNew}
        onDelete={onDelete}
      />,
    );

    expect(screen.getByText("Ulaq")).toBeTruthy();
    expect(screen.getByText("Core bağlı")).toBeTruthy();
    const first = screen.getByRole("button", { name: /^İlk sohbet/ });
    expect(first.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "Sil: İlk sohbet" })).toBeTruthy();

    fireEvent.click(first);
    expect(onSelect).toHaveBeenCalledWith("s1");
    expect(onSelect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Sil: İkinci sohbet" }));
    expect(onDelete).toHaveBeenCalledWith("s2");
    expect(onSelect).toHaveBeenCalledTimes(1); // silme tıklaması seçimi tetiklemez

    fireEvent.click(screen.getByRole("button", { name: /Yeni sohbet/ }));
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  test("oturum yeniden adlandırma formu açar, kaydeder ve Escape ile iptal eder", () => {
    const onRename = mock((_id: string, _title: string) => {});
    render(
      <Sidebar
        sessions={sessions}
        currentId="s1"
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        onRename={onRename}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Yeniden adlandır: İlk sohbet" }));
    const input = screen.getByLabelText("Oturum başlığı") as HTMLInputElement;
    expect(input.value).toBe("İlk sohbet");
    fireEvent.change(input, { target: { value: "  Yeni ad  " } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(onRename).toHaveBeenCalledWith("s1", "Yeni ad");
    expect(screen.queryByLabelText("Oturum başlığı")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Yeniden adlandır: İkinci sohbet" }));
    fireEvent.keyDown(screen.getByLabelText("Oturum başlığı"), { key: "Escape" });
    expect(screen.queryByLabelText("Oturum başlığı")).toBeNull();
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  test("mobil kapat butonu verilince görünür ve çağrılır", () => {
    const onClose = mock(() => {});
    render(
      <Sidebar
        sessions={sessions}
        currentId="s1"
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sohbet panelini kapat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("boş liste ve bağlantı yok durumu", () => {
    render(
      <Sidebar
        sessions={[]}
        currentId={null}
        open={false}
        connected={false}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(screen.getByText(/Henüz sohbet yok/)).toBeTruthy();
    expect(screen.getByText("Core bağlantısı yok")).toBeTruthy();
  });

  test("FTS araması sonuçları gösterir ve sonuca tıklayınca oturum seçilir", async () => {
    const onSelect = mock(() => {});
    const onSearch = mock(async (q: string) => [
      {
        session_id: "s9",
        session_title: "Kedi notu",
        message_id: 5,
        role: "user",
        snippet: "bugün <mark>kedi</mark> gördüm",
        created_at: Date.UTC(2026, 0, 1),
      },
    ]);
    render(
      <Sidebar
        sessions={sessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={onSelect}
        onNew={() => {}}
        onDelete={() => {}}
        onSearch={onSearch}
      />,
    );

    fireEvent.change(screen.getByLabelText("Sohbetlerde ara"), { target: { value: "kedi" } });
    await screen.findByText("Kedi notu");
    expect(onSearch).toHaveBeenCalledWith("kedi");
    expect(screen.getByText("bugün kedi gördüm")).toBeTruthy(); // mark etiketleri temizlenir

    fireEvent.click(screen.getByText("Kedi notu"));
    expect(onSelect).toHaveBeenCalledWith("s9");

    fireEvent.click(screen.getByLabelText("Aramayı temizle"));
    expect((screen.getByLabelText("Sohbetlerde ara") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: /^İlk sohbet/ })).toBeTruthy();
  });

  test("arama sonucu yoksa mesaj gösterir", async () => {
    render(
      <Sidebar
        sessions={sessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        onSearch={async () => []}
      />,
    );
    fireEvent.change(screen.getByLabelText("Sohbetlerde ara"), { target: { value: "yok" } });
    await screen.findByText("Sonuç bulunamadı");
  });

  test("Aktivite sekmesi işleri durumlarıyla listeler, tıklayınca oturumu açar ve canlı güncellenir", async () => {
    const onSelect = mock(() => {});
    let calls = 0;
    const loadActivity = mock(async () => {
      calls += 1;
      return [
        {
          id: "a1",
          sessionId: "s1",
          title: "Uzun görev",
          status: "running" as const,
          startedAt: Date.now() - 12_000,
          durationMs: 12_000,
        },
        {
          id: "a2",
          sessionId: "s2",
          title: "Hatalı görev",
          status: "error" as const,
          startedAt: Date.now() - 60_000,
          finishedAt: Date.now() - 30_000,
          durationMs: 30_000,
          error: "komut başarısız",
        },
        ...(calls > 1
          ? [
              {
                id: "a3",
                sessionId: "s1",
                title: "Onay bekleyen",
                status: "waiting_approval" as const,
                startedAt: Date.now() - 2_000,
                durationMs: 2_000,
              },
            ]
          : []),
      ];
    });
    render(
      <Sidebar
        sessions={sessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={onSelect}
        onNew={() => {}}
        onDelete={() => {}}
        loadActivity={loadActivity}
        activityPollMs={20}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Aktivite" }));
    await screen.findByText("Uzun görev");
    expect(screen.getByText("çalışıyor")).toBeTruthy();
    expect(screen.getByText("hata")).toBeTruthy();
    expect(screen.getByText("komut başarısız")).toBeTruthy();
    expect(screen.getByText(/başlangıç \d{2}:\d{2}:\d{2} · 12 sn/)).toBeTruthy();

    await screen.findByText("Onay bekleyen");
    expect(screen.getByText("onay bekliyor")).toBeTruthy();
    expect(loadActivity.mock.calls.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: "Aktivite: Onay bekleyen" }));
    expect(onSelect).toHaveBeenCalledWith("s1");

    fireEvent.click(screen.getByRole("tab", { name: "Sohbetler" }));
    expect(screen.getByLabelText("Sohbetlerde ara")).toBeTruthy();
  });

  test("Aktivite sekmesi boş durum ve yükleme hatasını gösterir", async () => {
    const { rerender } = render(
      <Sidebar
        sessions={sessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        loadActivity={async () => []}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Aktivite" }));
    await screen.findByText("Henüz aktivite yok.");

    rerender(
      <Sidebar
        sessions={sessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        loadActivity={async () => {
          throw new Error("sunucu hatası");
        }}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("sunucu hatası");
  });
});

describe("Composer mention otomatik tamamlama", () => {
  const models = [{ id: "a", label: "Model A" }];

  test("@ yazınca aktif botları listeler, pasifleri göstermez; klavye ile seçer", () => {
    const onSend = mock((_text: string, _images: string[]) => {});
    render(
      <Composer
        models={models}
        model="a"
        bots={botFixtures}
        onModelChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        streaming={false}
      />,
    );
    const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@" } });
    textarea.setSelectionRange(1, 1);
    fireEvent.click(textarea);

    const menu = screen.getByRole("listbox", { name: "Bot önerileri" });
    expect(menu).toBeTruthy();
    const options = within(menu).getAllByRole("option");
    expect(options.map((o) => o.getAttribute("aria-label"))).toEqual([
      "Ulaq (@ulaq)",
      "Kodcu (@kodcu)",
      "Araştırmacı (@arastirmaci)",
    ]);
    expect(within(menu).queryByRole("option", { name: /Pasif Bot/ })).toBeNull();

    // Kodcu'ya inmek için aşağı ok, seçmek için Enter.
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(
      within(menu).getByRole("option", { name: "Kodcu (@kodcu)" }).getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@kodcu ");
    expect(screen.queryByRole("listbox", { name: "Bot önerileri" })).toBeNull();

    fireEvent.change(textarea, { target: { value: "@kodcu selam" } });
    fireEvent.click(screen.getByRole("button", { name: "Gönder" }));
    expect(onSend).toHaveBeenCalledWith("@kodcu selam", []);
  });

  test("filtre yazınca eşleşen bot kalır, tıklayınca mention eklenir; e-postada menü açılmaz", () => {
    render(
      <Composer
        models={models}
        model="a"
        bots={botFixtures}
        onModelChange={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        streaming={false}
      />,
    );
    const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: "merhaba @kod" } });
    textarea.setSelectionRange(13, 13);
    fireEvent.click(textarea);
    const filteredMenu = screen.getByRole("listbox", { name: "Bot önerileri" });
    expect(
      within(filteredMenu).getAllByRole("option").map((o) => o.getAttribute("aria-label")),
    ).toEqual(["Kodcu (@kodcu)"]);
    fireEvent.click(within(filteredMenu).getByRole("option", { name: "Kodcu (@kodcu)" }));
    expect(textarea.value).toBe("merhaba @kodcu ");
    expect(screen.queryByRole("listbox", { name: "Bot önerileri" })).toBeNull();

    fireEvent.change(textarea, { target: { value: "ali@example.com" } });
    textarea.setSelectionRange(15, 15);
    fireEvent.click(textarea);
    expect(screen.queryByRole("listbox", { name: "Bot önerileri" })).toBeNull();
  });
});

describe("SettingsPanel", () => {
  const settingsConfig: ServerConfig = {
    name: "ulaq",
    version: "0.1.0",
    defaultModel: "model-a",
    models: [
      { id: "model-a", label: "Model A", model: "a", base_url: "http://x", apiKeyConfigured: true },
      { id: "model-b", label: "Model B", model: "b", base_url: "http://x", apiKeyConfigured: true },
      { id: "model-c", label: "Model C", model: "c", base_url: "http://x" },
    ],
    cwd: "/tmp",
    memoryLimits: { memory: 2200, user: 1375 },
    learning: true,
    fallback: ["model-b", "model-c"],
    contextLimit: 8192,
    compactionThreshold: 0.75,
    apiKeyConfigured: true,
  };

  test("sunucudan gelen değerlerle dolar, API anahtarını göstermez", () => {
    render(
      <SettingsPanel
        config={settingsConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(screen.getByRole("dialog", { name: "Ayarlar" })).toBeTruthy();
    expect((screen.getByLabelText("Varsayılan model") as HTMLSelectElement).value).toBe("model-a");
    expect((screen.getByLabelText("Bağlam sınırı (context_limit)") as HTMLInputElement).value).toBe(
      "8192",
    );
    expect((screen.getByLabelText("Öğrenme döngüsü") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("tanımlı")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("secret");
  });

  test("kapalıyken render etmez; tanımsız anahtar 'tanımlı değil' gösterir", () => {
    const { container, rerender } = render(
      <SettingsPanel
        config={settingsConfig}
        open={false}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(container.innerHTML).toBe("");
    rerender(
      <SettingsPanel
        config={{ ...settingsConfig, apiKeyConfigured: false, models: settingsConfig.models.map((m) => ({ ...m, apiKeyConfigured: false })) }}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    expect(screen.getByText("tanımlı değil")).toBeTruthy();
  });

  test("fallback sırası değiştirilir, eklenir/kaldırılır ve kaydet doğru patch gönderir", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={settingsConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Yukarı taşı: model-c" }));
    let items = document.querySelectorAll(".fallback-item");
    expect(items[0].textContent).toContain("Model C");
    expect(items[1].textContent).toContain("Model B");

    fireEvent.click(screen.getByRole("button", { name: "Kaldır: model-b" }));
    expect(document.querySelectorAll(".fallback-item")).toHaveLength(1);

    fireEvent.change(screen.getByLabelText("Yedek modele ekle"), { target: { value: "model-b" } });
    items = document.querySelectorAll(".fallback-item");
    expect(items[1].textContent).toContain("Model B");

    // ana modeli model-b yapınca fallback listesinden model-b temizlenir
    fireEvent.change(screen.getByLabelText("Varsayılan model"), { target: { value: "model-b" } });
    fireEvent.change(screen.getByLabelText("Bağlam sınırı (context_limit)"), {
      target: { value: "4096" },
    });
    fireEvent.click(screen.getByLabelText("Öğrenme döngüsü"));
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({
      model: "model-b",
      fallback: ["model-c"],
      contextLimit: 4096,
      learning: false,
    });
    await screen.findByText("Ayarlar kaydedildi.");
  });

  test("geçersiz context_limit kaydetmez ve hata gösterir", async () => {
    const onSave = mock(async (_patch: ConfigUpdate) => {});
    render(
      <SettingsPanel
        config={settingsConfig}
        open={true}
        onClose={() => {}}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByLabelText("Bağlam sınırı (context_limit)"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect((await screen.findByRole("alert")).textContent).toContain("pozitif");
    expect(onSave).not.toHaveBeenCalled();
  });

  const fullConfig: ServerConfig = {
    ...settingsConfig,
    baseUrl: "http://x",
    port: 4317,
    searchUrl: "",
    maxTurns: 25,
    subagentMaxTurns: 15,
    terminalTimeoutMs: 30000,
    approvalMode: "ask",
    apiKeyEnv: "TEST_KEY",
    models: [
      {
        id: "model-a",
        label: "Model A",
        model: "a",
        base_url: "http://x",
        apiKeyEnv: "TEST_KEY",
        apiKeyConfigured: true,
      },
      { id: "model-b", label: "Model B", model: "b", base_url: "http://x", apiKeyConfigured: true },
      {
        id: "model-c",
        label: "Model C",
        model: "c",
        base_url: "http://x",
        apiKeyEnv: "MISSING_KEY",
        apiKeyConfigured: false,
      },
    ],
    mcpServers: [
      {
        name: "dosyalar",
        command: "npx",
        args: ["-y", "@mcp/fs", "/tmp"],
        cwd: "/tmp",
        envKeys: ["DEBUG"],
      },
    ],
    mcp: [{ name: "dosyalar", ok: true, toolCount: 2 }],
    telegram: {
      configured: true,
      tokenConfigured: true,
      tokenEnv: "ULAQ_TELEGRAM_TOKEN",
      allowedUsers: ["123", "456"],
      running: false,
    },
  };

  test("Modeller sekmesi modelleri listeler, ekler/siler, bağlantıyı test eder ve anahtar göstermez", async () => {
    const saved: ConfigUpdate[] = [];
    const testModel = mock(async (_input: any) => ({
      ok: true,
      latencyMs: 12,
      model: "a",
      baseUrl: "http://x",
    }));
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
        testModel={testModel as any}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Modeller" }));
    expect(screen.getByText("env: TEST_KEY")).toBeTruthy();
    expect(screen.getByText("env: MISSING_KEY")).toBeTruthy();
    expect(screen.getAllByText("tanımlı").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("tanımlı değil")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("api_key");

    fireEvent.click(screen.getByRole("button", { name: "Bağlantıyı test et: model-a" }));
    await waitFor(() => expect(testModel).toHaveBeenCalledWith({ id: "model-a" }));
    await screen.findByText("Bağlantı başarılı (12 ms)");

    fireEvent.change(screen.getByLabelText("Model id"), { target: { value: "model-d" } });
    fireEvent.change(screen.getByLabelText("Model etiketi"), { target: { value: "Model D" } });
    fireEvent.change(screen.getByLabelText("Model base URL"), {
      target: { value: "http://y/v1/" },
    });
    fireEvent.change(screen.getByLabelText("Model adı"), { target: { value: "d" } });
    fireEvent.change(screen.getByLabelText("API anahtarı ortam değişkeni"), {
      target: { value: "NEW_KEY" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Model ekle" }));
    expect(screen.getByText("Model D")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Modeli sil: model-c" }));
    expect(screen.queryByText("Model C")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].models?.map((m) => m.id)).toEqual(["model-a", "model-b", "model-d"]);
    expect(saved[0].models?.[2]).toMatchObject({
      id: "model-d",
      label: "Model D",
      base_url: "http://y/v1",
      model: "d",
      apiKeyEnv: "NEW_KEY",
    });
    expect(JSON.stringify(saved[0])).not.toContain("api_key");
  });

  test("Agent sekmesi tur, zaman aşımı, onay modu ve arama URL'sini kaydeder", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Agent" }));
    fireEvent.change(screen.getByLabelText("Maksimum tur (max_turns)"), {
      target: { value: "40" },
    });
    fireEvent.change(screen.getByLabelText("Alt agent tur bütçesi (subagent_max_turns)"), {
      target: { value: "8" },
    });
    fireEvent.change(screen.getByLabelText("Terminal zaman aşımı (ms)"), {
      target: { value: "45000" },
    });
    fireEvent.change(screen.getByLabelText("Onay modu (approval_mode)"), {
      target: { value: "auto" },
    });
    fireEvent.change(screen.getByLabelText("Arama URL'si (search_url)"), {
      target: { value: "http://searx.local/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({
      maxTurns: 40,
      subagentMaxTurns: 8,
      terminalTimeoutMs: 45000,
      approvalMode: "auto",
      searchUrl: "http://searx.local",
    });
  });

  test("Agent sekmesi tarayıcı backend'ini ve headless ayarını kaydeder", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Agent" }));
    expect((screen.getByLabelText("Tarayıcı (browser)") as HTMLSelectElement).value).toBe("none");
    expect(
      (screen.getByLabelText("Tarayıcı headless") as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.change(screen.getByLabelText("Tarayıcı (browser)"), {
      target: { value: "cloakbrowser" },
    });
    fireEvent.click(screen.getByLabelText("Tarayıcı headless"));
    expect(screen.getByText(/CLOAKBROWSER_LICENSE_KEY/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ browser: "cloakbrowser", browserHeadless: true });
  });

  test("Agent sekmesi screenshot switch'ini gösterir ve kapalıyken kaydeder", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={{ ...fullConfig, browser: "cloakbrowser", browserScreenshotEnabled: true }}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Agent" }));
    const toggle = screen.getByLabelText("Ekran görüntüsü (screenshot)") as HTMLInputElement;
    expect(toggle.getAttribute("role")).toBe("switch");
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/browser_screenshot tool'u modele hiç görünmez/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ browserScreenshotEnabled: false });
    await screen.findByText("Ayarlar kaydedildi.");
  });

  test("screenshot ayarı sunucudan kapalı gelirse switch kapalı görünür", () => {
    render(
      <SettingsPanel
        config={{ ...fullConfig, browser: "cloakbrowser", browserScreenshotEnabled: false }}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Agent" }));
    expect(
      (screen.getByLabelText("Ekran görüntüsü (screenshot)") as HTMLInputElement).checked,
    ).toBe(false);
  });

  test("MCP sekmesi sunucuları gösterir, kaldırır, ekler ve durumu korur", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    expect(screen.getByText("dosyalar")).toBeTruthy();
    expect(screen.getByText("bağlı · 2 tool")).toBeTruthy();
    expect(screen.getByText("env: DEBUG")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("gizli-env");

    fireEvent.click(screen.getByRole("button", { name: "MCP sunucusunu kaldır: dosyalar" }));
    expect(screen.getByText("Tanımlı MCP sunucusu yok.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("MCP adı"), { target: { value: "yeni" } });
    fireEvent.change(screen.getByLabelText("MCP komutu"), { target: { value: "node" } });
    fireEvent.change(screen.getByLabelText("MCP argümanları"), {
      target: { value: "server.js --root /tmp" },
    });
    fireEvent.change(screen.getByLabelText("MCP çalışma klasörü"), { target: { value: "/tmp" } });
    fireEvent.click(screen.getByRole("button", { name: "MCP sunucusu ekle" }));
    expect(screen.getByText("yeni")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].mcpServers).toEqual([
      { name: "yeni", command: "node", args: ["server.js", "--root", "/tmp"], cwd: "/tmp" },
    ]);
  });

  test("Hafıza sekmesi MEMORY.md, USER.md ve skill içeriklerini yükler, düzenler ve kaydeder", async () => {
    const getMemory = mock(async () => ({
      memory: "eski not",
      user: "eski profil",
      limits: { memory: 2200, user: 1375 },
    }));
    const saveMemory = mock(async (patch: { memory?: string; user?: string }) => ({
      memory: patch.memory ?? "",
      user: patch.user ?? "",
      limits: { memory: 2200, user: 1375 },
    }));
    const listSkills = mock(async () => [
      { name: "ozet", description: "Özet çıkarır", path: "/tmp/ozet.md", content: "# ozet ilk" },
      { name: "test", description: "Test yazar", path: "/tmp/test.md", content: "# test ilk" },
    ]);
    const saveSkill = mock(async (name: string, content: string) => ({
      name,
      description: "Güncel",
      path: `/tmp/${name}.md`,
      content,
    }));

    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
        getMemory={getMemory}
        saveMemory={saveMemory}
        listSkills={listSkills}
        saveSkill={saveSkill}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Hafıza" }));
    const memoryArea = (await screen.findByLabelText(/MEMORY\.md/)) as HTMLTextAreaElement;
    expect(memoryArea.value).toBe("eski not");
    expect(getMemory).toHaveBeenCalledTimes(1);
    expect(listSkills).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText(/USER\.md/) as HTMLTextAreaElement).value).toBe("eski profil");
    expect(screen.getByRole("button", { name: "Skill seç: ozet" })).toBeTruthy();

    fireEvent.change(memoryArea, { target: { value: "yeni not" } });
    fireEvent.change(screen.getByLabelText(/USER\.md/), { target: { value: "yeni profil" } });
    fireEvent.click(screen.getByRole("button", { name: "Hafızayı kaydet" }));
    await waitFor(() =>
      expect(saveMemory).toHaveBeenCalledWith({ memory: "yeni not", user: "yeni profil" }),
    );
    await screen.findByText("Hafıza kaydedildi.");

    fireEvent.click(screen.getByRole("button", { name: "Skill seç: test" }));
    const skillArea = screen.getByLabelText("Skill içeriği (test)") as HTMLTextAreaElement;
    expect(skillArea.value).toBe("# test ilk");
    fireEvent.change(skillArea, { target: { value: "# test güncel" } });
    fireEvent.click(screen.getByRole("button", { name: "Skill'i kaydet" }));
    await waitFor(() => expect(saveSkill).toHaveBeenCalledWith("test", "# test güncel"));
    await screen.findByText("Skill kaydedildi.");
  });

  test("Zamanlanmış sekmesi cron görevlerini listeler ve siler", async () => {
    const listCron = mock(async () => [
      {
        id: "cron_1",
        name: "Günlük özet",
        schedule: "her gun 09:00",
        prompt: "özet çıkar",
        enabled: true,
        created_at: Date.UTC(2026, 0, 1),
        next_run: Date.UTC(2026, 0, 2, 9, 0),
      },
    ]);
    const deleteCron = mock(async (_id: string) => {});

    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
        listCron={listCron}
        deleteCron={deleteCron}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Zamanlanmış" }));
    await screen.findByText("Günlük özet");
    expect(listCron).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/zamanlama: her gun 09:00/)).toBeTruthy();
    expect(screen.getByText(/prompt: özet çıkar/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Zamanlanmış görevi sil: Günlük özet" }));
    await waitFor(() => expect(deleteCron).toHaveBeenCalledWith("cron_1"));
    await waitFor(() => expect(screen.queryByText("Günlük özet")).toBeNull());
    expect(screen.getByText("Zamanlanmış görev yok.")).toBeTruthy();
    await screen.findByText("Zamanlanmış görev silindi.");
  });

  test("Zamanlanmış sekmesi son çalışma, geçmiş ve 'Şimdi çalıştır' ile güncelleme gösterir", async () => {
    const job = {
      id: "cron_2",
      name: "Günlük özet",
      schedule: "her gun 09:00",
      prompt: "özet çıkar",
      enabled: true,
      created_at: Date.UTC(2026, 0, 1),
      last_run: Date.UTC(2026, 0, 2, 9, 0),
      last_status: "ok" as const,
      next_run: Date.UTC(2026, 0, 3, 9, 0),
      history: [
        { at: Date.UTC(2026, 0, 2, 9, 0), status: "ok" as const, summary: "özet hazır" },
        {
          at: Date.UTC(2026, 0, 1, 9, 0),
          status: "error" as const,
          summary: "hata özeti",
          error: "script çıkış kodu 2",
        },
      ],
    };
    const updatedJob = {
      ...job,
      last_run: Date.UTC(2026, 0, 3, 9, 0),
      history: [
        { at: Date.UTC(2026, 0, 3, 9, 0), status: "ok" as const, summary: "yeni çıktı" },
        ...job.history,
      ],
    };
    const listCron = mock(async () => [job]);
    const runCron = mock(async (id: string) => ({
      job: updatedJob,
      result: { jobId: id, ok: true, output: "yeni çıktı" },
    }));
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
        listCron={listCron}
        runCron={runCron}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Zamanlanmış" }));
    await screen.findByText("Günlük özet");
    expect(screen.getByText(/son çalışma:/)).toBeTruthy();
    expect(screen.getByText(/durum: ok/)).toBeTruthy();
    const history = screen.getByLabelText("Çalıştırma geçmişi: Günlük özet");
    expect(history.textContent).toContain("özet hazır");
    expect(history.textContent).toContain("başarılı");
    expect(history.textContent).toContain("hata");
    expect(history.textContent).toContain("script çıkış kodu 2");

    fireEvent.click(screen.getByRole("button", { name: "Şimdi çalıştır: Günlük özet" }));
    await waitFor(() => expect(runCron).toHaveBeenCalledWith("cron_2"));
    await screen.findByText("Görev çalıştırıldı: Günlük özet");
    expect(screen.getByText("yeni çıktı")).toBeTruthy();
  });

  test("Gateway sekmesi Telegram durumunu gösterir ve ayarları kaydeder; token değeri yok", async () => {
    const saved: ConfigUpdate[] = [];
    render(
      <SettingsPanel
        config={fullConfig}
        open={true}
        onClose={() => {}}
        onSave={async (patch) => {
          saved.push(patch);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Gateway" }));
    expect(screen.getByText("yapılandırıldı")).toBeTruthy();
    expect(screen.getByText("tanımlı")).toBeTruthy();
    expect(screen.getByDisplayValue("ULAQ_TELEGRAM_TOKEN")).toBeTruthy();
    expect(screen.getByText("123, 456")).toBeTruthy();
    expect(screen.getByText(/çalışmıyor/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Telegram token ortam değişkeni"), {
      target: { value: "YENI_TOKEN" },
    });
    fireEvent.change(screen.getByLabelText("Telegram izinli kullanıcılar"), {
      target: { value: "789, 101" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].telegram).toEqual({
      tokenEnv: "YENI_TOKEN",
      allowedUsers: ["789", "101"],
    });
  });
});

describe("Suggestions", () => {
  test("karşılama, öneri kartları ve tıklama", () => {
    const onPick = mock((_prompt: string) => {});
    render(<Suggestions onPick={onPick} cwd="/home/user/proje" />);
    expect(screen.getByText("Merhaba. Bugün ne kuralım?")).toBeTruthy();
    expect(screen.getByText("/home/user/proje")).toBeTruthy();
    const cards = screen.getAllByRole("button");
    expect(cards).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: /Projeyi keşfet/ }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0]).toContain("klasördeki dosyaları listele");

    fireEvent.click(screen.getByRole("button", { name: /Web'de araştır/ }));
    expect(onPick).toHaveBeenCalledTimes(2);
    expect(onPick.mock.calls[1][0]).toContain("araştırma yap");
  });
});

describe("OutputPanel", () => {
  test("kapalıyken hiçbir şey çizmez", () => {
    render(
      <OutputPanel
        open={false}
        botId="ulaq"
        botName="Ulaq"
        outputs={[]}
        diff=""
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole("complementary", { name: "Çıktı paneli" })).toBeNull();
  });

  test("classifyDiffLine satır türlerini ayırır", () => {
    expect(classifyDiffLine("diff --git a/x b/x")).toBe("meta");
    expect(classifyDiffLine("index 123..456")).toBe("meta");
    expect(classifyDiffLine("--- a/x")).toBe("file");
    expect(classifyDiffLine("+++ b/x")).toBe("file");
    expect(classifyDiffLine("@@ -1,2 +1,3 @@")).toBe("hunk");
    expect(classifyDiffLine("+eklendi")).toBe("add");
    expect(classifyDiffLine("-silindi")).toBe("del");
    expect(classifyDiffLine(" bağlam")).toBe("context");
    expect(classifyDiffLine("\\ No newline at end of file")).toBe("meta");
  });

  test("seçili botun komut çıktılarını ve renklendirilmiş diff'i gösterir", () => {
    const onClose = mock(() => {});
    const onRefresh = mock(() => {});
    render(
      <OutputPanel
        open={true}
        botId="kodcu"
        botName="Kodcu"
        outputs={[
          {
            id: 1,
            jobId: "j1",
            bot: "kodcu",
            sessionId: "s1",
            tool: "terminal",
            command: "npm test",
            output: "exit_code: 0\nstdout:\n2 pass",
            isError: false,
            createdAt: 10,
          },
          {
            id: 2,
            jobId: "j1",
            bot: "kodcu",
            sessionId: "s1",
            tool: "terminal",
            command: "yanlis",
            output: "exit_code: 1",
            isError: true,
            createdAt: 20,
          },
        ]}
        diff={"diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-eski\n+yeni\n"}
        onRefresh={onRefresh}
        onClose={onClose}
      />,
    );
    const panel = screen.getByRole("complementary", { name: "Çıktı paneli" });
    expect(within(panel).getByText("Kodcu çıktıları")).toBeTruthy();
    expect(within(panel).getByText("$ npm test")).toBeTruthy();
    expect(within(panel).getByText(/2 pass/)).toBeTruthy();
    expect(within(panel).getByText("$ yanlis")).toBeTruthy();
    expect(within(panel).getByText("hata")).toBeTruthy();

    const add = panel.querySelector(".diff-add");
    const del = panel.querySelector(".diff-del");
    expect(add?.textContent).toBe("+yeni");
    expect(del?.textContent).toBe("-eski");
    expect(panel.querySelectorAll(".diff-hunk").length).toBe(1);
    expect(panel.querySelectorAll(".diff-meta").length).toBe(1);

    fireEvent.click(within(panel).getByRole("button", { name: "Çıktıları yenile" }));
    expect(onRefresh).toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole("button", { name: "Paneli kapat" }));
    expect(onClose).toHaveBeenCalled();
  });

  test("çıktı yokken boş durumu gösterir, diff yoksa diff bölümü çizilmez", () => {
    render(
      <OutputPanel
        open={true}
        botId="ulaq"
        botName="Ulaq"
        outputs={[]}
        diff=""
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Henüz komut çıktısı yok.")).toBeTruthy();
    expect(screen.queryByText("Değişiklikler (git diff)")).toBeNull();
  });
});

describe("ArtifactPanel", () => {
  test("artifact yokken hiçbir şey göstermez", () => {
    const { container } = render(<ArtifactPanel artifact={null} onClose={() => {}} />);
    expect(container.innerHTML).toBe("");
  });

  test("dosya adı, yol ve içeriği gösterir; kapatma çalışır", () => {
    const onClose = mock(() => {});
    render(
      <ArtifactPanel
        artifact={{ path: "/home/user/notlar/rapor.md", content: "# Rapor\nİçerik satırı" }}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("complementary", { name: "Artifact paneli" })).toBeTruthy();
    expect(screen.getByText("rapor.md")).toBeTruthy();
    expect(screen.getByText("/home/user/notlar/rapor.md")).toBeTruthy();
    expect(screen.getByText(/İçerik satırı/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Paneli kapat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ToolCard", () => {
  const baseTool: UiToolCall = {
    id: "c1",
    name: "terminal",
    args: { command: "ls -la" },
    status: "awaiting_approval",
    approvalId: "apr1",
    description: "Run command: ls -la",
  };

  test("onay isteği üç karar butonu sunar ve doğru kararı iletir", () => {
    const onApproval = mock(async (_tool: UiToolCall, _decision: any) => {});
    const onOpenArtifact = mock(() => {});
    render(
      <ToolCard tool={baseTool} onApproval={onApproval} onOpenArtifact={onOpenArtifact} />,
    );
    expect(screen.getByText("Çalıştırdı: ls -la")).toBeTruthy();
    expect(screen.getByRole("button", { name: /ls -la/ }).textContent).toContain("ls -la");
    // terminal adımlarında CSS $ öneki için data-tool işaretlenir
    expect(document.querySelector(".tool-card[data-tool='terminal']")).toBeTruthy();
    expect(screen.getByText("onay bekliyor")).toBeTruthy();
    expect(screen.getByText("Run command: ls -la")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    expect(onApproval.mock.calls[0]).toEqual([baseTool, { approved: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Reddet" }));
    expect(onApproval.mock.calls[1]).toEqual([baseTool, { approved: false }]);
    fireEvent.click(screen.getByRole("button", { name: "Bu oturumda hep onayla" }));
    expect(onApproval.mock.calls[2]).toEqual([baseTool, { approved: true, remember: true }]);
  });

  test("hata otomatik açılır ve kırmızı vurgulanır; kapatılıp açılabilir; denied etiketi", () => {
    const tool: UiToolCall = {
      id: "c2",
      name: "read_file",
      args: { path: "a.txt" },
      status: "error",
      output: "Dosya bulunamadı: /tmp/a.txt",
      summary: "hata",
    };
    const { container, rerender } = render(
      <ToolCard tool={tool} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(screen.getByText("hata", { selector: ".tool-status" })).toBeTruthy();
    expect(container.querySelector(".tool-card")?.className).toContain("tool-is-error");
    expect(screen.getByRole("button", { name: /Okudu: a.txt/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByText(/Dosya bulunamadı/)).toBeTruthy();
    expect(screen.getByText("hata", { selector: ".tool-summary" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Okudu: a.txt/ }));
    expect(screen.queryByText(/Dosya bulunamadı/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Okudu: a.txt/ }));
    expect(screen.getByText(/Dosya bulunamadı/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Okudu: a.txt/ }));
    expect(screen.queryByText(/Dosya bulunamadı/)).toBeNull();

    rerender(
      <ToolCard
        tool={{ ...tool, status: "denied", output: "reddetti" }}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(screen.getByText("reddedildi")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Okudu: a.txt/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  test("başarılı tool tek satır özet (ad, argüman, ✓) gösterir; tıklayınca argüman ve çıktı açılır", () => {
    const tool: UiToolCall = {
      id: "c4",
      name: "read_file",
      args: { path: "agent.ts" },
      status: "done",
      output: "export const x = 1;",
    };
    render(<ToolCard tool={tool} onApproval={() => {}} onOpenArtifact={() => {}} />);
    const button = screen.getByRole("button", { name: /Okudu: agent.ts/ });
    expect(button.textContent).toContain("Okudu: agent.ts");
    expect(button.textContent).not.toContain("read_file");
    expect(button.textContent).toContain("✓");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/export const x = 1/)).toBeNull();
    expect(screen.queryByLabelText("read_file argümanları")).toBeNull();

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText("read_file argümanları").textContent).toContain('"path": "agent.ts"');
    expect(screen.getByText(/export const x = 1/)).toBeTruthy();
  });

  test("çalışırken hata durumuna geçen tool otomatik açılır", () => {
    const base: UiToolCall = {
      id: "c5",
      name: "terminal",
      args: { command: "bun test" },
      status: "running",
    };
    const { rerender } = render(
      <ToolCard tool={base} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(screen.getByRole("button", { name: /Çalıştırdı: bun test/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    rerender(
      <ToolCard
        tool={{ ...base, status: "error", output: "exit_code: 1\n1 fail" }}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /Çalıştırdı: bun test/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: /Çalıştırdı: bun test/ }).textContent).toContain("✗");
    expect(screen.getByText(/1 fail/)).toBeTruthy();
  });

  test("write_file artifact'ını argümanlardan türetip açar", () => {
    const onOpenArtifact = mock(() => {});
    const tool: UiToolCall = {
      id: "c3",
      name: "write_file",
      args: { path: "/tmp/selam.md", content: "# Selam" },
      status: "done",
      output: "Wrote 7 bytes to /tmp/selam.md",
    };
    render(
      <ToolCard tool={tool} onApproval={() => {}} onOpenArtifact={onOpenArtifact} />,
    );
    expect(screen.getByText("tamamlandı")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dosyayı aç" }));
    expect(onOpenArtifact).toHaveBeenCalledWith({
      path: "/tmp/selam.md",
      content: "# Selam",
      kind: "file",
    });
  });

  test("browser_screenshot çıktısındaki ekran görüntüsünü mesajda gösterir", () => {
    const tool: UiToolCall = {
      id: "shot-1",
      name: "browser_screenshot",
      args: { full_page: false },
      status: "done",
      output:
        "Ekran görüntüsü kaydedildi: /tmp/.ulaq/screenshots/browser-1.png\nscreenshot: /api/screenshots/browser-1.png",
    };
    render(<ToolCard tool={tool} onApproval={() => {}} onOpenArtifact={() => {}} />);
    const img = screen.getByRole("img", { name: "Tarayıcı ekran görüntüsü" });
    expect(img.getAttribute("src")).toBe("/api/screenshots/browser-1.png");
  });
});

describe("ToolGroup", () => {
  const step = (id: string, over: Partial<UiToolCall> = {}): UiToolCall => ({
    id,
    name: "web_search",
    args: { query: "omarchy" },
    status: "done",
    ...over,
  });

  test("bitmiş ardışık tool'lar katlanmış grupta gelir; tıklayınca insan dilli adımlar açılır", () => {
    const tools = [
      step("t1", { startedAt: 1000, endedAt: 2000 }),
      step("t2", {
        name: "read_file",
        args: { path: "https://techaeris.com/yazi" },
        startedAt: 2000,
        endedAt: 4000,
      }),
      step("t3", { name: "terminal", args: { command: "bun test" }, startedAt: 4000, endedAt: 5200 }),
    ];
    const { container } = render(
      <ToolGroup tools={tools} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    const head = screen.getByRole("button", { name: /adım/ });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(head.textContent).toContain("3 adım");
    expect(head.textContent).toContain("✓");
    expect(head.textContent).toContain("4 sn");
    expect(container.querySelectorAll(".tool-card").length).toBe(0);

    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Web'de aradı: omarchy")).toBeTruthy();
    expect(screen.getByText("Sayfayı okudu: techaeris.com")).toBeTruthy();
    expect(container.querySelectorAll(".tool-card").length).toBe(3);

    // ikinci tıklama: ham JSON adımın detayında
    fireEvent.click(screen.getByText("Web'de aradı: omarchy"));
    expect(screen.getByLabelText("web_search argümanları").textContent).toContain('"query": "omarchy"');
    expect(screen.getByText("Çalıştırdı: bun test")).toBeTruthy();
  });

  test("çalışırken grup açık ve canlıdır, bitince kendiliğinden katlanır", () => {
    const tools = [step("t1", { status: "done" }), step("t2", { status: "running" })];
    const { rerender } = render(
      <ToolGroup tools={tools} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    const head = screen.getByRole("button", { name: /adım/ });
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(head.textContent).toContain("çalışıyor");

    rerender(
      <ToolGroup
        tools={[
          step("t1", { startedAt: 0, endedAt: 500 }),
          step("t2", { status: "done", startedAt: 500, endedAt: 900 }),
        ]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(head.textContent).toContain("2 adım");
    expect(head.textContent).toContain("<1 sn");
  });

  test("hata olunca grup açık kalır ve başlık hatayı gösterir", () => {
    const tools = [step("t1"), step("t2", { status: "error", output: "patladı" })];
    const { container } = render(
      <ToolGroup tools={tools} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    const head = screen.getByRole("button", { name: /adım/ });
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(head.textContent).toContain("hata");
    expect(head.textContent).toContain("✗");
    expect(container.querySelector(".tool-group")?.className).toContain("tool-group-error");
  });

  test("ara cümle adımın altında küçük not olarak görünür", () => {
    render(
      <ToolGroup
        tools={[step("t1", { note: "Reddit kanalı boş döndü." }), step("t2")]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /adım/ }));
    expect(screen.getByText("Reddit kanalı boş döndü.")).toBeTruthy();
    expect(document.querySelector(".tool-note")?.className).toContain("tool-note");
  });

  test("MessageList iki ve daha fazla tool'u grupta, tek tool'u yalnız kartta gösterir", () => {
    const base = {
      id: "a1",
      kind: "assistant" as const,
      text: "",
      reasoning: "",
      tools: [],
    };
    const { container, rerender } = render(
      <MessageList
        items={[{ ...base, tools: [step("t1")] }]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(container.querySelector(".tool-group")).toBeNull();
    expect(container.querySelectorAll(".tool-card").length).toBe(1);

    rerender(
      <MessageList
        items={[{ ...base, tools: [step("t1"), step("t2")] }]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(container.querySelector(".tool-group")).toBeTruthy();
  });
});

describe("SubagentCard", () => {
  test("çalışan alt agent rol, görev ve son adımı gösterir", () => {
    render(
      <SubagentCard
        subagent={{
          id: "s1",
          role: "elestirmen",
          task: "src dosyalarını incele",
          status: "running",
          note: "read_file: src/a.ts",
        }}
      />,
    );
    expect(screen.getByText("elestirmen")).toBeTruthy();
    expect(screen.getByText("src dosyalarını incele")).toBeTruthy();
    expect(screen.getByText("çalışıyor")).toBeTruthy();
    expect(screen.getByText("read_file: src/a.ts")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Özeti göster" })).toBeNull();
  });

  test("biten alt agent 'bitti' gösterir, özet açılıp kapanır", () => {
    render(
      <SubagentCard
        subagent={{
          id: "s2",
          role: "kodcu",
          task: "dosya yaz",
          status: "done",
          turns: 3,
          summary: "a.txt yazıldı",
        }}
      />,
    );
    expect(screen.getByText("kodcu")).toBeTruthy();
    expect(screen.getByText("bitti")).toBeTruthy();
    expect(screen.getByText("3 tur")).toBeTruthy();
    // Kapalıyken tek satır özet görünür, ayrıntı gövdesi gizlidir.
    expect(screen.getByText(/özet: a\.txt yazıldı/)).toBeTruthy();
    expect(screen.queryByText("a.txt yazıldı")).toBeNull();
    expect(screen.getByRole("button", { name: "Özeti göster" }).getAttribute("aria-expanded")).toBe(
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "Özeti göster" }));
    expect(screen.getByText("a.txt yazıldı")).toBeTruthy();
    const detail = screen.getByLabelText("kodcu ayrıntıları");
    expect(detail.textContent).toContain("dosya yaz");
    fireEvent.click(screen.getByRole("button", { name: "Özeti gizle" }));
    expect(screen.queryByText("a.txt yazıldı")).toBeNull();
  });

  test("hatalı alt agent hata etiketi ve hatayı gösterir", () => {
    render(
      <SubagentCard
        subagent={{
          id: "s3",
          role: "testci",
          task: "testleri çalıştır",
          status: "error",
          turns: 2,
          summary: "",
          error: "tur bütçesi doldu",
        }}
      />,
    );
    expect(screen.getByText("hata")).toBeTruthy();
    expect(screen.getByText("tur bütçesi doldu")).toBeTruthy();
    // Hatalı alt agent ayrıntıları otomatik açık gelir.
    expect(screen.getByRole("button", { name: "Özeti gizle" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    const detail = screen.getByLabelText("testci ayrıntıları");
    expect(detail.textContent).toContain("testleri çalıştır");
    expect(detail.textContent).toContain("tur bütçesi doldu");
  });
});

describe("MessageList", () => {
  test("kullanıcı balonu (metin+görsel), asistan metni, reasoning aç/kapa", () => {
    const user: UserItem = {
      id: "u1",
      kind: "user",
      text: "şu resme bak",
      images: ["data:image/png;base64,AAA"],
    };
    const assistant: AssistantItem = {
      id: "a1",
      kind: "assistant",
      text: "Bu bir kedidir.",
      reasoning: "iç düşünce metni",
      tools: [],
      streaming: false,
    };
    render(
      <MessageList
        items={[user, assistant]}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(screen.getByText("şu resme bak")).toBeTruthy();
    expect(screen.getByAltText("Eklenen görsel")).toBeTruthy();
    expect(screen.getByText("Bu bir kedidir.")).toBeTruthy();

    // reasoning varsayılan olarak kapalı
    const toggle = screen.getByRole("button", { name: "Düşünce" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("iç düşünce metni")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("iç düşünce metni")).toBeTruthy();
    const hide = screen.getByRole("button", { name: "Düşünceyi gizle" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(hide);
    expect(screen.queryByText("iç düşünce metni")).toBeNull();
  });

  test("yedek modele geçiş notu (fallbackNote) gösterilir", () => {
    const assistant: AssistantItem = {
      id: "a4",
      kind: "assistant",
      text: "Yedekten cevap.",
      reasoning: "",
      tools: [],
      fallbackNote: "Yedek modele geçildi: ana → yedek",
    };
    render(<MessageList items={[assistant]} onApproval={() => {}} onOpenArtifact={() => {}} />);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Yedek modele geçildi: ana → yedek");
    expect(screen.getByText("Yedekten cevap.")).toBeTruthy();
  });

  test("bağlam sıkıştırma notu tek satır soluk yazı olarak gösterilir", () => {
    const assistant: AssistantItem = {
      id: "a5",
      kind: "assistant",
      text: "Devam.",
      reasoning: "",
      tools: [],
      compactionNote: "— 3 mesaj özetlendi —",
    };
    render(<MessageList items={[assistant]} onApproval={() => {}} onOpenArtifact={() => {}} />);
    expect(screen.getByText("— 3 mesaj özetlendi —")).toBeTruthy();
    expect(document.querySelector(".compaction-note")?.className).toContain("compaction-note");
  });

  test("streaming imleci ve not gösterilir", () => {
    const assistant: AssistantItem = {
      id: "a2",
      kind: "assistant",
      text: "Yazıyorum",
      reasoning: "",
      tools: [],
      streaming: true,
      note: "Tur bütçesi doldu (25 tur).",
    };
    render(
      <MessageList items={[assistant]} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(screen.getByText("Yazıyorum")).toBeTruthy();
    expect(screen.getByText("Tur bütçesi doldu (25 tur).")).toBeTruthy();
    const log = screen.getByRole("log", { name: "Sohbet" });
    expect(log.querySelector(".cursor")).toBeTruthy();
  });

  test("asistan bloğu alt agent kartlarını listeler", () => {
    const assistant: AssistantItem = {
      id: "a3",
      kind: "assistant",
      text: "Bitti.",
      reasoning: "",
      tools: [],
      subagents: [
        { id: "sub1", role: "arastirmaci", task: "web araştırması", status: "done", summary: "özet", turns: 2 },
        { id: "sub2", role: "testci", task: "testler", status: "running", note: "tur 1" },
      ],
    };
    render(
      <MessageList items={[assistant]} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(screen.getByText("arastirmaci")).toBeTruthy();
    expect(screen.getByText("testci")).toBeTruthy();
    expect(screen.getByText("web araştırması")).toBeTruthy();
    expect(screen.getByText("çalışıyor")).toBeTruthy();
    expect(screen.getByText("bitti")).toBeTruthy();
  });
});

describe("MessageList bot kimliği", () => {
  test("her bot cevabı kendi avatarı, adı ve bot_id'siyle gösterilir", () => {
    const items: any[] = [
      { id: "u1", kind: "user", text: "birlikte bakın", images: [] },
      {
        id: "a1",
        kind: "assistant",
        botId: "kodcu",
        text: "Kod cevabı",
        reasoning: "",
        tools: [],
      },
      {
        id: "a2",
        kind: "assistant",
        botId: "arastirmaci",
        text: "Araştırma cevabı",
        reasoning: "",
        tools: [],
      },
    ];
    render(
      <MessageList
        items={items}
        bots={botFixtures}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    const replies = document.querySelectorAll(".msg-assistant");
    expect(replies).toHaveLength(2);
    expect(replies[0].getAttribute("data-bot-id")).toBe("kodcu");
    expect(replies[0].getAttribute("aria-label")).toBe("Kodcu cevabı");
    expect(replies[0].querySelector(".assistant-bot-name")?.textContent).toBe("Kodcu");
    expect(
      replies[0].querySelector(".assistant-head .avatar .agent-avatar")?.getAttribute("data-avatar-type"),
    ).toBe("mech");
    expect(replies[0].classList.contains("msg-continuation")).toBe(false);

    expect(replies[1].getAttribute("data-bot-id")).toBe("arastirmaci");
    expect(replies[1].getAttribute("aria-label")).toBe("Araştırmacı cevabı");
    expect(replies[1].querySelector(".assistant-bot-name")?.textContent).toBe("Araştırmacı");
    expect(
      replies[1].querySelector(".assistant-head .avatar .agent-avatar")?.getAttribute("data-avatar-type"),
    ).toBe("cat");
    expect(replies[1].classList.contains("msg-continuation")).toBe(false);
  });
});

describe("Composer", () => {
  const models = [
    { id: "a", label: "Model A" },
    { id: "b", label: "Model B" },
  ];

  test("model seçici tek kez render olur", () => {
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

    expect(screen.getAllByLabelText("Model seç")).toHaveLength(1);
    expect(container.querySelectorAll("select.model-select")).toHaveLength(1);
    expect(container.querySelectorAll(".composer-model-badge")).toHaveLength(0);
    expect(screen.getAllByText("Model A")).toHaveLength(1);
  });

  test("canlı durum satırı akışta gösterilir, ipucu gizlenir; akış bitince ipucu döner", () => {
    const { rerender, container } = render(
      <Composer
        models={models}
        model="a"
        onModelChange={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        streaming={true}
        live="Working · 149 tok/s · bağlam %14"
      />,
    );
    expect(screen.getByText("Working · 149 tok/s · bağlam %14")).toBeTruthy();
    expect(container.querySelector(".composer-live")).toBeTruthy();
    expect(screen.queryByText("Enter gönder · Shift+Enter yeni satır")).toBeNull();

    rerender(
      <Composer
        models={models}
        model="a"
        onModelChange={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        streaming={false}
      />,
    );
    expect(screen.getByText("Enter gönder · Shift+Enter yeni satır")).toBeTruthy();
    expect(container.querySelector(".composer-live")).toBeNull();
  });

  test("metin gönderir, Enter gönderir, Shift+Enter göndermez", () => {
    const onSend = mock((_text: string, _images: string[]) => {});
    render(
      <Composer
        models={models}
        model="a"
        onModelChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        streaming={false}
      />,
    );
    const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
    expect((screen.getByRole("button", { name: "Gönder" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "merhaba" } });
    expect((screen.getByRole("button", { name: "Gönder" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Gönder" }));
    expect(onSend).toHaveBeenCalledWith("merhaba", []);
    expect(textarea.value).toBe("");

    fireEvent.change(textarea, { target: { value: "enter testi" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    expect(onSend).toHaveBeenCalledWith("enter testi", []);

    fireEvent.change(textarea, { target: { value: "satır 1" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(textarea.value).toBe("satır 1");
  });

  test("model değişimi, durdurma butonu ve streaming durumu", () => {
    const onModelChange = mock(() => {});
    const onStop = mock(() => {});
    const { rerender } = render(
      <Composer
        models={models}
        model="a"
        onModelChange={onModelChange}
        onSend={() => {}}
        onStop={onStop}
        streaming={false}
      />,
    );
    fireEvent.change(screen.getByLabelText("Model seç"), { target: { value: "b" } });
    expect(onModelChange).toHaveBeenCalledWith("b");

    rerender(
      <Composer
        models={models}
        model="a"
        onModelChange={onModelChange}
        onSend={() => {}}
        onStop={onStop}
        streaming={true}
      />,
    );
    expect(screen.queryByRole("button", { name: "Gönder" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Durdur" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test("görsel eklenir, önizlenir, kaldırılır ve data URL olarak gönderilir", async () => {
    const onSend = mock((_text: string, _images: string[]) => {});
    const { container } = render(
      <Composer
        models={models}
        model="a"
        onModelChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        streaming={false}
      />,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["fake-png"], "foto.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    const preview = await screen.findByAltText("Eklenen görsel önizleme");
    expect(preview.getAttribute("src")).toContain("data:image/png;base64");

    fireEvent.click(screen.getByRole("button", { name: "Gönder" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe("");
    expect(onSend.mock.calls[0][1]).toHaveLength(1);
    expect(onSend.mock.calls[0][1][0]).toContain("data:image/png;base64");
    await waitFor(() => expect(screen.queryByAltText("Eklenen görsel önizleme")).toBeNull());

    // görseli kaldırma
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByAltText("Eklenen görsel önizleme");
    fireEvent.click(screen.getByRole("button", { name: "Görseli kaldır" }));
    expect(screen.queryByAltText("Eklenen görsel önizleme")).toBeNull();
  });
});

const botFixtures: BotProfileInfo[] = [
  {
    id: "ulaq",
    name: "Ulaq",
    avatar: "droid",
    color: "#e5484d",
    systemPrompt: "Ana prompt",
    model: null,
    fallback: [],
    approvalMode: null,
    enabled: true,
    tools: ["*"],
  },
  {
    id: "kodcu",
    name: "Kodcu",
    avatar: "mech",
    color: "#c9ccd1",
    systemPrompt: "Kod prompt",
    model: "model-b",
    fallback: ["model-c"],
    approvalMode: "ask",
    enabled: true,
    tools: ["read_file", "write_file", "list_files", "terminal", "skill_view", "memory"],
  },
  {
    id: "arastirmaci",
    name: "Araştırmacı",
    avatar: "cat",
    color: "#8b929c",
    systemPrompt: "Araştırma promptu",
    model: null,
    fallback: [],
    approvalMode: null,
    enabled: true,
    tools: ["web_search", "read_file", "list_files", "skill_view", "browser_open", "browser_read"],
  },
  {
    id: "pasif",
    name: "Pasif Bot",
    avatar: "ghost",
    color: "#9aa0aa",
    systemPrompt: "",
    model: null,
    fallback: [],
    approvalMode: null,
    enabled: false,
    tools: [],
  },
];

describe("Sidebar bot listesi", () => {
  test("botları avatar, ad ve durumla listeler; seçer ve oturumları bota göre filtreler", () => {
    const onSelectBot = mock((_id: string) => {});
    const botSessions: SessionSummary[] = [
      { ...sessions[0], id: "s-ulaq", title: "Ana sohbet", bot_id: "ulaq" },
      { ...sessions[1], id: "s-kod", title: "Kod sohbeti", bot_id: "kodcu" },
    ];
    render(
      <Sidebar
        sessions={botSessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        bots={botFixtures}
        activeBotId="kodcu"
        onSelectBot={onSelectBot}
        busyBotIds={["arastirmaci"]}
      />,
    );

    expect(screen.getByText("Kod sohbeti")).toBeTruthy();
    expect(screen.queryByText("Ana sohbet")).toBeNull();
    expect(screen.getByRole("img", { name: "Kodcu avatarı" })).toBeTruthy();

    const kodcuBtn = screen.getByRole("button", { name: "Bot: Kodcu — boş" });
    expect(kodcuBtn.getAttribute("aria-pressed")).toBe("true");
    expect(kodcuBtn.getAttribute("data-bot-status")).toBe("idle");
    fireEvent.click(kodcuBtn);
    expect(onSelectBot).toHaveBeenCalledWith("kodcu");
    expect(screen.getByRole("button", { name: "Bot: Araştırmacı — çalışıyor" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Bot: Ulaq — boş" })).toBeTruthy();

    const passive = screen.getByRole("button", {
      name: "Bot: Pasif Bot — pasif",
    }) as HTMLButtonElement;
    expect(passive.disabled).toBe(true);
    expect(passive.getAttribute("data-bot-status")).toBe("disabled");
  });

  test("renkli durum noktası gösterir, onay bekleyen botu üste alır ve onay kuyruğundan karar verir", () => {
    const onApprovalDecision = mock((_id: string, _approved: boolean) => {});
    const botSessions: SessionSummary[] = [
      { ...sessions[0], id: "s-ulaq", title: "Ana sohbet", bot_id: "ulaq" },
      { ...sessions[1], id: "s-kod", title: "Kod sohbeti", bot_id: "kodcu" },
    ];
    render(
      <Sidebar
        sessions={botSessions}
        currentId={null}
        open={true}
        connected={true}
        onSelect={() => {}}
        onNew={() => {}}
        onDelete={() => {}}
        bots={botFixtures}
        activeBotId="ulaq"
        onSelectBot={() => {}}
        botStatuses={{ ulaq: "bosta", kodcu: "calisiyor", arastirmaci: "onay_bekliyor" }}
        pendingApprovals={[
          {
            id: "apr-1",
            sessionId: "s-kod",
            botId: "kodcu",
            botName: "Kodcu",
            tool: "terminal",
            args: { command: "rm -rf tmp" },
            description: "Run command: rm -rf tmp",
            title: "temizlik",
            createdAt: 1,
          },
        ]}
        onApprovalDecision={onApprovalDecision}
      />,
    );

    const awaiting = screen.getByRole("button", { name: "Bot: Araştırmacı — onay bekliyor" });
    expect(awaiting.getAttribute("data-bot-state")).toBe("onay_bekliyor");
    expect(awaiting.className).toContain("awaiting-approval");
    const awaitingDot = awaiting.querySelector(".bot-status-dot");
    expect(awaitingDot?.className).toContain("bot-status-onay_bekliyor");

    const working = screen.getByRole("button", { name: "Bot: Kodcu — çalışıyor" });
    expect(working.getAttribute("data-bot-state")).toBe("calisiyor");
    expect(working.querySelector(".bot-status-dot")?.className).toContain(
      "bot-status-calisiyor",
    );
    expect(screen.getByRole("button", { name: "Bot: Ulaq — boş" })).toBeTruthy();

    // Onay bekleyen bot diğerlerinin önünde listelenir.
    const botButtons = screen
      .getAllByRole("button", { name: /^Bot: / })
      .map((el) => el.getAttribute("data-bot-id"));
    expect(botButtons.indexOf("arastirmaci")).toBeLessThan(botButtons.indexOf("kodcu"));
    expect(botButtons.indexOf("arastirmaci")).toBeLessThan(botButtons.indexOf("ulaq"));

    const queue = screen.getByLabelText("Onay bekleyen işler");
    expect(queue.textContent).toContain("Onay bekleyen işler");
    expect(queue.textContent).toContain("Run command: rm -rf tmp");
    fireEvent.click(screen.getByRole("button", { name: "Onayla: Run command: rm -rf tmp" }));
    expect(onApprovalDecision).toHaveBeenCalledWith("apr-1", true);
    fireEvent.click(screen.getByRole("button", { name: "Reddet: Run command: rm -rf tmp" }));
    expect(onApprovalDecision).toHaveBeenCalledWith("apr-1", false);
  });
});

describe("SettingsPanel Botlar sekmesi", () => {
  const botConfig: ServerConfig = {
    name: "ulaq",
    version: "0.1.0",
    defaultModel: "model-a",
    models: [
      { id: "model-a", label: "Model A", model: "a", base_url: "http://x", apiKeyConfigured: true },
      { id: "model-b", label: "Model B", model: "b", base_url: "http://x", apiKeyConfigured: true },
      { id: "model-c", label: "Model C", model: "c", base_url: "http://x" },
    ],
    cwd: "/tmp",
    memoryLimits: { memory: 2200, user: 1375 },
    learning: true,
    fallback: [],
    contextLimit: 8192,
    compactionThreshold: 0.75,
    apiKeyConfigured: true,
  };

  test("botları listeler, düzenler, ekler, siler; ulaq silinemez", async () => {
    let currentBots = botFixtures.map((b) => ({ ...b }));
    const listBots = mock(async () => currentBots);
    const createBot = mock(async (input: any) => {
      const created = {
        id: "yeni-bot",
        tools: [],
        ...input,
        approvalMode: input.approvalMode ?? null,
        model: input.model ?? null,
        fallback: input.fallback ?? [],
      };
      currentBots = [...currentBots, created];
      return created;
    });
    const updateBot = mock(async (id: string, patch: any) => {
      const current = currentBots.find((b) => b.id === id)!;
      const updated = { ...current, ...patch, id };
      currentBots = currentBots.map((b) => (b.id === id ? updated : b));
      return updated;
    });
    const deleteBot = mock(async (id: string) => {
      currentBots = currentBots.filter((b) => b.id !== id);
    });
    const onBotsChange = mock((_list: BotProfileInfo[]) => {});

    render(
      <SettingsPanel
        config={botConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
        listBots={listBots}
        createBot={createBot}
        updateBot={updateBot}
        deleteBot={deleteBot}
        onBotsChange={onBotsChange}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Botlar" }));
    await screen.findByText("Kodcu");
    expect(listBots).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Kaydet" })).toBeNull();

    const ulaqDelete = screen.getByRole("button", {
      name: "Botu sil: Ulaq",
    }) as HTMLButtonElement;
    expect(ulaqDelete.disabled).toBe(true);

    // Düzenleme: tüm alanlar forma gelir ve güncel patch gönderilir.
    fireEvent.click(screen.getByRole("button", { name: "Botu düzenle: Kodcu" }));
    expect((screen.getByLabelText("Bot adı") as HTMLInputElement).value).toBe("Kodcu");
    expect((screen.getByLabelText("Avatar") as HTMLSelectElement).value).toBe("mech");
    expect((screen.getByLabelText("Yüzey") as HTMLSelectElement).value).toBe("fabric");
    expect((screen.getByLabelText("Renk") as HTMLInputElement).value).toBe("#c9ccd1");
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("model-b");
    expect((screen.getByLabelText("Onay modu") as HTMLSelectElement).value).toBe("ask");
    expect((screen.getByLabelText("Sistem promptu") as HTMLTextAreaElement).value).toBe(
      "Kod prompt",
    );
    expect((screen.getByLabelText("Fallback zinciri") as HTMLInputElement).value).toBe("model-c");
    expect(screen.getByRole("img", { name: "Avatar önizleme" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Bot adı"), { target: { value: "Kodcu Yeni" } });
    fireEvent.change(screen.getByLabelText("Avatar"), { target: { value: "ghost" } });
    fireEvent.change(screen.getByLabelText("Yüzey"), { target: { value: "plastic" } });
    fireEvent.click(screen.getByRole("button", { name: "Renk seç: #f76808" }));
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "model-c" } });
    fireEvent.change(screen.getByLabelText("Onay modu"), { target: { value: "auto" } });
    fireEvent.change(screen.getByLabelText("Sistem promptu"), {
      target: { value: "Yeni sistem promptu" },
    });
    fireEvent.change(screen.getByLabelText("Fallback zinciri"), { target: { value: "model-a" } });
    fireEvent.click(screen.getByLabelText("Aktif"));
    fireEvent.click(screen.getByRole("button", { name: "Botu güncelle" }));

    await waitFor(() => expect(updateBot).toHaveBeenCalledTimes(1));
    expect(updateBot).toHaveBeenCalledWith("kodcu", {
      name: "Kodcu Yeni",
      avatar: "ghost",
      shading: "plastic",
      color: "#f76808",
      systemPrompt: "Yeni sistem promptu",
      model: "model-c",
      fallback: ["model-a"],
      approvalMode: "auto",
      enabled: false,
      tools: ["read_file", "write_file", "list_files", "terminal", "skill_view", "memory"],
    });
    await screen.findByText("Bot güncellendi: Kodcu Yeni");
    expect(screen.getByText("Kodcu Yeni")).toBeTruthy();

    // Yeni bot ekleme.
    fireEvent.change(screen.getByLabelText("Bot adı"), { target: { value: "Yeni Bot" } });
    fireEvent.change(screen.getByLabelText("Avatar"), { target: { value: "cat" } });
    fireEvent.change(screen.getByLabelText("Renk"), { target: { value: "#abcdef" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "model-a" } });
    fireEvent.change(screen.getByLabelText("Onay modu"), { target: { value: "deny" } });
    fireEvent.change(screen.getByLabelText("Sistem promptu"), {
      target: { value: "Yeni bot promptu" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Bot ekle" }));

    await waitFor(() => expect(createBot).toHaveBeenCalledTimes(1));
    expect(createBot).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Yeni Bot",
        avatar: "cat",
        shading: "fabric",
        color: "#abcdef",
        model: "model-a",
        approvalMode: "deny",
        systemPrompt: "Yeni bot promptu",
        enabled: true,
      }),
    );
    await screen.findByText("Bot eklendi: Yeni Bot");
    expect(screen.getByText("Yeni Bot")).toBeTruthy();

    // Silme (ulaq dışı).
    fireEvent.click(screen.getByRole("button", { name: "Botu sil: Kodcu Yeni" }));
    await waitFor(() => expect(deleteBot).toHaveBeenCalledWith("kodcu"));
    await screen.findByText("Bot silindi: Kodcu Yeni");
    expect(screen.queryByText("Kodcu Yeni")).toBeNull();
    expect(onBotsChange).toHaveBeenCalled();
  });

  test("geçersiz bot alanları kaydetmez ve hata gösterir", async () => {
    const createBot = mock(async (_input: any) => botFixtures[1]);
    render(
      <SettingsPanel
        config={botConfig}
        open={true}
        onClose={() => {}}
        onSave={async () => {}}
        listBots={async () => [botFixtures[0]]}
        createBot={createBot}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Botlar" }));
    await screen.findByText("Ulaq");
    fireEvent.change(screen.getByLabelText("Bot adı"), { target: { value: "Test" } });
    fireEvent.change(screen.getByLabelText("Renk"), { target: { value: "mavi" } });
    fireEvent.click(screen.getByRole("button", { name: "Bot ekle" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Renk");
    expect(createBot).not.toHaveBeenCalled();
  });
});
