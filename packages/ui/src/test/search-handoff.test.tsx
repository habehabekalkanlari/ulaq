import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ArtifactPanel from "../components/ArtifactPanel";
import Composer from "../components/Composer";
import MessageList from "../components/Message";
import OutputPanel from "../components/OutputPanel";
import SearchPalette from "../components/SearchPalette";
import { HANDOFF_MAX_CHARS, buildHandoffMessage, truncateForHandoff } from "../handoff";
import type {
  BotProfileInfo,
  GroupedSearchResponse,
  OutputRecord,
} from "../types";

afterEach(() => cleanup());

const bots: BotProfileInfo[] = [
  {
    id: "ulaq",
    name: "Ulaq",
    avatar: "droid",
    color: "#e5484d",
    systemPrompt: "",
    model: null,
    fallback: [],
    approvalMode: null,
    enabled: true,
    tools: [],
  },
  {
    id: "kodcu",
    name: "Kodcu",
    avatar: "mech",
    color: "#c9ccd1",
    systemPrompt: "",
    model: null,
    fallback: [],
    approvalMode: null,
    enabled: true,
    tools: [],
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

const groupedResponse: GroupedSearchResponse = {
  query: "kedi",
  engine: "fts5",
  results: [],
  groups: {
    chats: [
      {
        type: "chat",
        id: "chat:s1:1",
        title: "Kedi notu",
        snippet: "bugün <mark>kedi</mark> gördüm",
        date: Date.UTC(2026, 0, 2, 3, 4),
        botId: "ulaq",
        botName: "Ulaq",
        sessionId: "s1",
        sessionTitle: "Kedi notu",
        messageId: 1,
        role: "user",
      },
    ],
    jobs: [
      {
        type: "job",
        id: "job:j1",
        title: "Kedi testleri",
        snippet: "kedi testleri çalıştırıldı",
        date: Date.UTC(2026, 0, 3, 4, 5),
        botId: "kodcu",
        botName: "Kodcu",
        jobId: "j1",
        sessionId: "s1",
        task: "Kedi testleri",
        status: "bitti",
        startedAt: Date.UTC(2026, 0, 3, 4, 5),
        finishedAt: null,
        outputSummary: null,
        error: null,
      },
    ],
    outputs: [
      {
        type: "output",
        id: "output:9",
        title: "echo kedi",
        snippet: "kedi miyav",
        date: Date.UTC(2026, 0, 4, 5, 6),
        botId: "kodcu",
        botName: "Kodcu",
        outputId: 9,
        jobId: "j1",
        sessionId: "s1",
        tool: "terminal",
        command: "echo kedi",
        output: "kedi miyav",
        isError: false,
        createdAt: Date.UTC(2026, 0, 4, 5, 6),
      },
    ],
    memory: [
      {
        type: "memory",
        id: "memory:memory:0",
        title: "MEMORY.md",
        snippet: "Kullanıcının kedisi pamuk",
        date: Date.UTC(2026, 0, 1),
        botId: "hafiza",
        botName: "Hafıza",
        memoryKind: "memory",
        fileName: "MEMORY.md",
      },
    ],
  },
};

describe("buildHandoffMessage / truncateForHandoff", () => {
  test("kısa içerik kırpılmadan dosya yoluyla birlikte hazırlanır", () => {
    const out = buildHandoffMessage({
      kind: "file",
      source: "src/app.ts",
      content: "console.log('selam')",
    });
    expect(out).toContain("Dosya: src/app.ts");
    expect(out).toContain("console.log('selam')");
    expect(out).not.toContain("kırpıldı");
    expect(truncateForHandoff("abc", 10)).toEqual({
      text: "abc",
      originalLength: 3,
      keptLength: 3,
      truncatedChars: 0,
    });
  });

  test("uzun içerik kırpılır ve kırpılan karakter sayısı belirtilir", () => {
    const content = "x".repeat(HANDOFF_MAX_CHARS + 123);
    const truncated = truncateForHandoff(content, HANDOFF_MAX_CHARS);
    expect(truncated.text).toHaveLength(HANDOFF_MAX_CHARS);
    expect(truncated.truncatedChars).toBe(123);
    const out = buildHandoffMessage({ kind: "file", source: "uzun.txt", content });
    expect(out).toContain("Dosya: uzun.txt");
    expect(out).toContain("123 karakter kırpıldı");
    expect(out).toContain(`${HANDOFF_MAX_CHARS} karakterde kısaltıldı`);
    expect(out).not.toContain("x".repeat(HANDOFF_MAX_CHARS + 1));
  });

  test("çıktı ve mesaj türleri doğru başlıkla hazırlanır", () => {
    const output = buildHandoffMessage({
      kind: "output",
      source: "echo merhaba",
      content: "merhaba",
    });
    expect(output).toContain("Komut çıktısı: echo merhaba");
    expect(output).toContain("merhaba");
    const msg = buildHandoffMessage({
      kind: "message",
      source: "Kodcu",
      content: "şu dosyayı düzelt",
    });
    expect(msg).toContain("Sohbet mesajı (Kodcu)");
    expect(msg).toContain("şu dosyayı düzelt");
  });
});

describe("SearchPalette", () => {
  test("boş sorgu durumu, debounce ve gruplu sonuçları gösterir", async () => {
    const onSearch = mock(async (_q: string) => groupedResponse);
    const onSelect = mock(() => {});
    render(
      <SearchPalette
        open={true}
        onClose={() => {}}
        onSelect={onSelect}
        onSearch={onSearch}
        debounceMs={10}
      />,
    );
    expect(screen.getByText("Aramak için yazmaya başlayın.")).toBeTruthy();
    expect(onSearch).not.toHaveBeenCalled();

    const input = screen.getByLabelText("Her yerde ara");
    fireEvent.change(input, { target: { value: "kedi" } });
    await screen.findByText("Kedi notu");
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("kedi");

    expect(screen.getByRole("region", { name: "Sohbet sonuçları" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "İşler sonuçları" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Çıktılar sonuçları" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Hafıza sonuçları" })).toBeTruthy();
    expect(screen.getByText("bugün kedi gördüm")).toBeTruthy();
    expect(screen.getByText("MEMORY.md")).toBeTruthy();
    expect(screen.getAllByText(/Ulaq/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Kodcu/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /Kedi testleri/ }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ type: "job", jobId: "j1" }),
    );

    // Arama paletindeki çıktı sonucuna tıklamak da seçim yapar.
    fireEvent.click(screen.getByRole("button", { name: /echo kedi/ }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ type: "output", outputId: 9 }),
    );
  });

  test("sonuç yoksa mesaj gösterir ve Escape kapatır", async () => {
    const onClose = mock(() => {});
    const onSearch = mock(async () => ({
      query: "yok",
      engine: "like" as const,
      results: [],
      groups: { chats: [], jobs: [], outputs: [], memory: [] },
    }));
    render(
      <SearchPalette open={true} onClose={onClose} onSelect={() => {}} onSearch={onSearch} debounceMs={5} />,
    );
    const input = screen.getByLabelText("Her yerde ara");
    fireEvent.change(input, { target: { value: "yok" } });
    await screen.findByText(/için sonuç bulunamadı/);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("arama hatasını Türkçe gösterir", async () => {
    const onSearch = mock(async () => {
      throw new Error("Sunucu kapalı");
    });
    render(
      <SearchPalette open={true} onClose={() => {}} onSelect={() => {}} onSearch={onSearch} debounceMs={5} />,
    );
    fireEvent.change(screen.getByLabelText("Her yerde ara"), { target: { value: "kedi" } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Arama yapılamadı: Sunucu kapalı");
  });
});

describe("Bota gönder", () => {
  test("ArtifactPanel bot seçtirir, dosya yolu ve kırpılmış içeriği taslak olarak verir", () => {
    const onSendToBot = mock((_botId: string, _draft: string) => {});
    const content = "a".repeat(HANDOFF_MAX_CHARS + 42);
    render(
      <ArtifactPanel
        artifact={{ path: "src/uzun.ts", content }}
        onClose={() => {}}
        bots={bots}
        onSendToBot={onSendToBot}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Bota gönder" }));
    const menu = screen.getByRole("menu", { name: "Bota gönder" });
    expect(within(menu).queryByRole("menuitem", { name: /Pasif Bot/ })).toBeNull();
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(2);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Kodcu/ }));

    expect(onSendToBot).toHaveBeenCalledTimes(1);
    const [botId, draft] = onSendToBot.mock.calls[0];
    expect(botId).toBe("kodcu");
    expect(draft).toContain("Dosya: src/uzun.ts");
    expect(draft).toContain("42 karakter kırpıldı");
    expect(draft).not.toContain("a".repeat(HANDOFF_MAX_CHARS + 1));
  });

  test("OutputPanel çıktı kaydı için taslak hazırlar ve odaklanan iş/çıktıyı gösterir", () => {
    const onSendToBot = mock((_botId: string, _draft: string) => {});
    const outputs: OutputRecord[] = [
      {
        id: 1,
        jobId: "j1",
        bot: "ulaq",
        sessionId: null,
        tool: "terminal",
        command: "echo merhaba",
        output: "merhaba dünya",
        isError: false,
        createdAt: 1000,
      },
    ];
    const focusedOutput = {
      type: "output" as const,
      id: "output:77",
      title: "echo eski",
      snippet: "eski çıktı",
      date: 2000,
      botId: "kodcu",
      botName: "Kodcu",
      outputId: 77,
      jobId: "j9",
      sessionId: null,
      tool: "terminal",
      command: "echo eski",
      output: "eski çıktı içeriği",
      isError: false,
      createdAt: 2000,
    };
    render(
      <OutputPanel
        open={true}
        botId="ulaq"
        botName="Ulaq"
        outputs={outputs}
        diff=""
        bots={bots}
        onSendToBot={onSendToBot}
        focusedOutput={focusedOutput}
        focusedJob={{
          type: "job",
          id: "job:j2",
          title: "Seçili iş görevi",
          snippet: "iş özeti",
          date: 3000,
          botId: "ulaq",
          botName: "Ulaq",
          jobId: "j2",
          sessionId: null,
          task: "Seçili iş görevi",
          status: "bitti",
          startedAt: 3000,
          finishedAt: 4000,
          outputSummary: null,
          error: null,
        }}
        onClose={() => {}}
      />,
    );
    // Odaklanan iş başlığı ve listede olmayan odak çıktısı görünür.
    expect(screen.getByText("Seçili iş görevi")).toBeTruthy();
    const focusedArticle = screen
      .getByText("eski çıktı içeriği")
      .closest("article") as HTMLElement;
    expect(focusedArticle.className).toContain("output-item-focused");

    const outputArticle = screen
      .getByText("$ echo merhaba")
      .closest("article") as HTMLElement;
    fireEvent.click(within(outputArticle).getByRole("button", { name: "Bota gönder" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Ulaq/ }));
    expect(onSendToBot).toHaveBeenCalledTimes(1);
    const [botId, draft] = onSendToBot.mock.calls[0];
    expect(botId).toBe("ulaq");
    expect(draft).toContain("Komut çıktısı: echo merhaba");
    expect(draft).toContain("merhaba dünya");
  });

  test("Chat mesajlarında handoff düğmesi kullanıcı ve asistan mesajını hazırlar", () => {
    const onSendToBot = mock((_botId: string, _draft: string) => {});
    render(
      <MessageList
        items={[
          { id: "u1", kind: "user", text: "kullanıcı isteği", images: [] },
          {
            id: "a1",
            kind: "assistant",
            botId: "ulaq",
            text: "asistan cevabı",
            reasoning: "",
            tools: [],
            subagents: [],
            streaming: false,
          },
        ]}
        bots={bots}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
        onSendToBot={onSendToBot}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Bota gönder" });
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Kodcu/ }));
    expect(onSendToBot.mock.calls[0][0]).toBe("kodcu");
    expect(onSendToBot.mock.calls[0][1]).toContain("Sohbet mesajı (Kullanıcı)");
    expect(onSendToBot.mock.calls[0][1]).toContain("kullanıcı isteği");

    fireEvent.click(screen.getAllByRole("button", { name: "Bota gönder" })[1]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Ulaq/ }));
    expect(onSendToBot.mock.calls[1][0]).toBe("ulaq");
    expect(onSendToBot.mock.calls[1][1]).toContain("Sohbet mesajı (Ulaq)");
    expect(onSendToBot.mock.calls[1][1]).toContain("asistan cevabı");
  });

  test("Composer dışarıdan gelen taslağı kutuya yazar ama otomatik göndermez", async () => {
    const onSend = mock((_text: string, _images: string[]) => {});
    const { rerender } = render(
      <Composer
        models={[{ id: "m", label: "Model" }]}
        model="m"
        onModelChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        streaming={false}
        bots={bots}
      />,
    );
    rerender(
      <Composer
        models={[{ id: "m", label: "Model" }]}
        model="m"
        onModelChange={() => {}}
        onSend={onSend}
        onStop={() => {}}
        streaming={false}
        bots={bots}
        draft={{ id: 1, botId: "kodcu", text: "Dosya: src/a.ts\n\nİçerik özeti:\nselam" }}
      />,
    );
    await waitFor(() => {
      const textarea = screen.getByLabelText("Mesaj yaz") as HTMLTextAreaElement;
      expect(textarea.value).toContain("Dosya: src/a.ts");
      expect(textarea.value).toContain("selam");
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("Regresyon: Bota gönder düğmeleri hover beklemeden görünür", () => {
  test("ArtifactPanel dosya artifact'ında Bota gönder, Kopyala'nın yanında hemen görünür", () => {
    const onSendToBot = mock((_botId: string, _draft: string) => {});
    render(
      <ArtifactPanel
        artifact={{ path: "/tmp/ulaq-test.txt", content: "merhaba ulaq" }}
        onClose={() => {}}
        bots={bots}
        onSendToBot={onSendToBot}
      />,
    );
    const panel = screen.getByRole("complementary", { name: "Artifact paneli" });
    const send = within(panel).getByRole("button", { name: "Bota gönder" });
    const copy = within(panel).getByRole("button", { name: "Kopyala" });
    expect(send).toBeTruthy();
    expect(copy).toBeTruthy();
    // Düğme, Kopyala ile aynı başlık aksiyon satırında ve herhangi bir hover olmadan DOM'da.
    const actions = send.closest(".artifact-actions") as HTMLElement;
    expect(actions).toBeTruthy();
    expect(actions.contains(copy)).toBe(true);
    expect(send.closest(".send-to-bot")).toBeTruthy();
  });

  test("ArtifactPanel onSendToBot/bots verilmese bile Bota gönder düğmesini gizlemez", () => {
    render(
      <ArtifactPanel
        artifact={{ path: "/tmp/ulaq-test.txt", content: "merhaba" }}
        onClose={() => {}}
      />,
    );
    const panel = screen.getByRole("complementary", { name: "Artifact paneli" });
    expect(within(panel).getByRole("button", { name: "Bota gönder" })).toBeTruthy();
  });

  test("OutputPanel'deki Bota gönder düğmesi hover olmadan görünür", () => {
    const outputs: OutputRecord[] = [
      {
        id: 5,
        jobId: "j5",
        bot: "ulaq",
        sessionId: null,
        tool: "terminal",
        command: "echo selam",
        output: "selam",
        isError: false,
        createdAt: 1000,
      },
    ];
    render(
      <OutputPanel
        open={true}
        botId="ulaq"
        botName="Ulaq"
        outputs={outputs}
        diff=""
        bots={bots}
        onSendToBot={() => {}}
        onClose={() => {}}
      />,
    );
    const send = screen.getByRole("button", { name: "Bota gönder" });
    expect(send).toBeTruthy();
    expect(send.className).toContain("output-send-btn");
  });

  test("Chat mesajlarındaki Bota gönder düğmesi hover olmadan görünür", () => {
    render(
      <MessageList
        items={[
          { id: "u1", kind: "user", text: "dosyayı incele", images: [] },
          {
            id: "a1",
            kind: "assistant",
            botId: "ulaq",
            text: "tamam inceledim",
            reasoning: "",
            tools: [],
            subagents: [],
            streaming: false,
          },
        ]}
        bots={bots}
        onApproval={() => {}}
        onOpenArtifact={() => {}}
        onSendToBot={() => {}}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Bota gönder" });
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.closest(".msg-handoff")).toBeTruthy();
    }
  });
});
