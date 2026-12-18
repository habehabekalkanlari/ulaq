import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import ArtifactPanel from "../components/ArtifactPanel";
import Composer from "../components/Composer";
import MessageList, { SubagentCard, ToolCard } from "../components/Message";
import SettingsPanel from "../components/SettingsPanel";
import Sidebar from "../components/Sidebar";
import Suggestions from "../components/Suggestions";
import type { AssistantItem, ConfigUpdate, ServerConfig, SessionSummary, UiToolCall, UserItem } from "../types";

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
    expect(screen.getByText("terminal")).toBeTruthy();
    expect(screen.getByText("ls -la")).toBeTruthy();
    expect(screen.getByText("onay bekliyor")).toBeTruthy();
    expect(screen.getByText("Run command: ls -la")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Onayla" }));
    expect(onApproval.mock.calls[0]).toEqual([baseTool, { approved: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Reddet" }));
    expect(onApproval.mock.calls[1]).toEqual([baseTool, { approved: false }]);
    fireEvent.click(screen.getByRole("button", { name: "Bu oturumda hep onayla" }));
    expect(onApproval.mock.calls[2]).toEqual([baseTool, { approved: true, remember: true }]);
  });

  test("çıktı başlığa tıklayınca açılır/kapanır; denied etiketi", () => {
    const tool: UiToolCall = {
      id: "c2",
      name: "read_file",
      args: { path: "a.txt" },
      status: "error",
      output: "Dosya bulunamadı: /tmp/a.txt",
      summary: "hata",
    };
    const { rerender } = render(
      <ToolCard tool={tool} onApproval={() => {}} onOpenArtifact={() => {}} />,
    );
    expect(screen.getByText("hata")).toBeTruthy();
    expect(screen.queryByText(/Dosya bulunamadı/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /read_file/ }));
    expect(screen.getByText(/Dosya bulunamadı/)).toBeTruthy();
    expect(screen.getByText("hata", { selector: ".tool-summary" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /read_file/ }));
    expect(screen.queryByText(/Dosya bulunamadı/)).toBeNull();

    rerender(
      <ToolCard
        tool={{ ...tool, status: "denied", output: "reddetti" }}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
      />,
    );
    expect(screen.getByText("reddedildi")).toBeTruthy();
    expect(screen.getByRole("button", { name: /read_file/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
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
    expect(screen.queryByText("a.txt yazıldı")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Özeti göster" }));
    expect(screen.getByText("a.txt yazıldı")).toBeTruthy();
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

  test("bağlam sıkıştırma notu (compactionNote) gösterilir", () => {
    const assistant: AssistantItem = {
      id: "a5",
      kind: "assistant",
      text: "Devam.",
      reasoning: "",
      tools: [],
      compactionNote: "Bağlam sıkıştırıldı: 3 eski mesaj özetlendi.",
    };
    render(<MessageList items={[assistant]} onApproval={() => {}} onOpenArtifact={() => {}} />);
    expect(screen.getByText("Bağlam sıkıştırıldı: 3 eski mesaj özetlendi.")).toBeTruthy();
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

describe("Composer", () => {
  const models = [
    { id: "a", label: "Model A" },
    { id: "b", label: "Model B" },
  ];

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
