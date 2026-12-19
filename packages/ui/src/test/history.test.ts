import { describe, expect, test } from "bun:test";
import {
  artifactForTool,
  contentToParts,
  historyToItems,
  statusLabel,
  summarizeArgs,
} from "../history";
import type { StoredMessage } from "../types";

const base = {
  session_id: "s1",
  created_at: 1,
};

describe("contentToParts", () => {
  test("metin, multimodal ve boş içerik", () => {
    expect(contentToParts("merhaba")).toEqual({ text: "merhaba", images: [] });
    expect(contentToParts(null)).toEqual({ text: "", images: [] });
    expect(
      contentToParts([
        { type: "text", text: "birinci" },
        { type: "text", text: "ikinci" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      ]),
    ).toEqual({ text: "birinci\nikinci", images: ["data:image/png;base64,AAA"] });
  });
});

describe("historyToItems", () => {
  test("kullanıcı, asistan, tool ve çok turlu akışı görüntüleme modeline çevirir", () => {
    const messages: StoredMessage[] = [
      {
        ...base,
        id: 1,
        role: "user",
        content: [
          { type: "text", text: "dosyaya bak" },
          { type: "image_url", image_url: { url: "data:image/png;base64,IMG" } },
        ],
        reasoning: null,
        tool_calls: null,
        tool_call_id: null,
        name: null,
      },
      {
        ...base,
        id: 2,
        role: "assistant",
        content: null,
        reasoning: "önce listeleyeyim",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "terminal", arguments: '{"command":"ls"}' },
          },
        ],
        tool_call_id: null,
        name: null,
      },
      {
        ...base,
        id: 3,
        role: "tool",
        content: "exit_code: 0\nstdout:\na.txt",
        reasoning: null,
        tool_calls: null,
        tool_call_id: "c1",
        name: "terminal",
      },
      {
        ...base,
        id: 4,
        role: "assistant",
        content: "Bir dosya var: a.txt",
        reasoning: null,
        tool_calls: null,
        tool_call_id: null,
        name: null,
      },
      {
        ...base,
        id: 5,
        role: "user",
        content: "yeni dosya yaz",
        reasoning: null,
        tool_calls: null,
        tool_call_id: null,
        name: null,
      },
      {
        ...base,
        id: 6,
        role: "assistant",
        content: null,
        reasoning: null,
        tool_calls: [
          {
            id: "c2",
            type: "function",
            function: { name: "write_file", arguments: '{"path":"/tmp/yeni.md","content":"# Merhaba"}' },
          },
        ],
        tool_call_id: null,
        name: null,
      },
      {
        ...base,
        id: 7,
        role: "tool",
        content: "Wrote 9 bytes to /tmp/yeni.md",
        reasoning: null,
        tool_calls: null,
        tool_call_id: "c2",
        name: "write_file",
      },
    ];

    const items = historyToItems(messages);
    expect(items.map((i) => i.kind)).toEqual([
      "user",
      "assistant",
      "assistant",
      "user",
      "assistant",
    ]);

    const user = items[0] as any;
    expect(user.text).toBe("dosyaya bak");
    expect(user.images).toEqual(["data:image/png;base64,IMG"]);

    const firstAssistant = items[1] as any;
    expect(firstAssistant.reasoning).toBe("önce listeleyeyim");
    expect(firstAssistant.text).toBe("");
    expect(firstAssistant.tools).toHaveLength(1);
    expect(firstAssistant.tools[0]).toMatchObject({
      id: "c1",
      name: "terminal",
      args: { command: "ls" },
      status: "done",
      output: "exit_code: 0\nstdout:\na.txt",
      isError: false,
    });

    const finalAssistant = items[2] as any;
    expect(finalAssistant.text).toBe("Bir dosya var: a.txt");
    expect(finalAssistant.tools).toEqual([]);
    expect(finalAssistant.continuation).toBe(true); // aynı isteğin devam turu

    const writeAssistant = items[4] as any;
    expect(writeAssistant.continuation).toBe(false); // yeni kullanıcı isteği
    expect(writeAssistant.tools[0].artifact).toEqual({
      path: "/tmp/yeni.md",
      content: "# Merhaba",
      kind: "file",
    });
  });

  test("hata çıktıları ve boş geçmiş doğru işlenir", () => {
    expect(historyToItems([])).toEqual([]);
    const items = historyToItems([
      { ...base, id: 1, role: "assistant", content: "", reasoning: null, tool_calls: [
        { id: "x", type: "function", function: { name: "terminal", arguments: "bozuk-json" } },
      ], tool_call_id: null, name: null },
      { ...base, id: 2, role: "tool", content: "exit_code: 2\nstderr:\nhata", reasoning: null, tool_calls: null, tool_call_id: "x", name: "terminal" },
    ]);
    const assistant = items[0] as any;
    expect(assistant.tools[0].args).toEqual({});
    expect(assistant.tools[0].isError).toBe(true);
    expect(assistant.tools[0].status).toBe("error");
  });

  test("farklı botların cevapları kendi bloklarında kalır; aynı botun devam turu birleşir", () => {
    const botMessages: StoredMessage[] = [
      { ...base, id: 1, role: "user", content: "@kodcu @elestirmen bakın", reasoning: null, tool_calls: null, tool_call_id: null, name: null },
      { ...base, id: 2, role: "assistant", content: "Kod cevabı", reasoning: null, tool_calls: null, tool_call_id: null, name: null, bot_id: "kodcu" },
      { ...base, id: 3, role: "assistant", content: "Kod devamı", reasoning: null, tool_calls: null, tool_call_id: null, name: null, bot_id: "kodcu" },
      { ...base, id: 4, role: "assistant", content: "Eleştiri cevabı", reasoning: null, tool_calls: null, tool_call_id: null, name: null, bot_id: "elestirmen" },
      { ...base, id: 5, role: "user", content: "selam", reasoning: null, tool_calls: null, tool_call_id: null, name: null },
      { ...base, id: 6, role: "assistant", content: "Ulaq cevabı", reasoning: null, tool_calls: null, tool_call_id: null, name: null },
    ];
    const items = historyToItems(botMessages) as any[];
    expect(items.map((i) => i.kind)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(items[1]).toMatchObject({ botId: "kodcu", continuation: false });
    expect(items[2]).toMatchObject({ botId: "kodcu", continuation: true });
    expect(items[3]).toMatchObject({ botId: "elestirmen", continuation: false });
    expect(items[5]).toMatchObject({ botId: undefined, continuation: false });
  });

  test("tool mesajı olmadan tool_call varsa bekleyen kart olarak kalır", () => {
    const items = historyToItems([
      { ...base, id: 1, role: "assistant", content: null, reasoning: null, tool_calls: [
        { id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } },
      ], tool_call_id: null, name: null },
    ]);
    expect((items[0] as any).tools[0]).toMatchObject({ id: "c1", name: "list_files", status: "done" });
    expect((items[0] as any).tools[0].output).toBeUndefined();
  });
});

describe("artifactForTool / summarizeArgs / statusLabel", () => {
  test("write_file argümanlarından artifact türetir", () => {
    expect(
      artifactForTool({ name: "write_file", args: { path: "a.md", content: "içerik" } }),
    ).toEqual({ path: "a.md", content: "içerik", kind: "file" });
    expect(
      artifactForTool({
        name: "write_file",
        args: {},
        artifact: { path: "x", content: "y" },
      }),
    ).toEqual({ path: "x", content: "y" });
    expect(artifactForTool({ name: "read_file", args: { path: "a.md" } })).toBeNull();
    expect(artifactForTool({ name: "write_file", args: { path: "a" } })).toBeNull();
  });

  test("summarizeArgs komut/yol/sorgu özetler", () => {
    expect(summarizeArgs({})).toBe("");
    expect(summarizeArgs({ command: "ls -la" })).toBe("ls -la");
    expect(summarizeArgs({ path: "src/a.ts" })).toBe("src/a.ts");
    expect(summarizeArgs({ query: "bun fts5" })).toBe("bun fts5");
    expect(summarizeArgs({ name: "skill-x" })).toBe("skill-x");
    expect(summarizeArgs({ a: "x".repeat(200) }).length).toBeLessThanOrEqual(90);
  });

  test("statusLabel Türkçe etiketler döner", () => {
    expect(statusLabel("pending")).toBe("bekliyor");
    expect(statusLabel("awaiting_approval")).toBe("onay bekliyor");
    expect(statusLabel("running")).toBe("çalışıyor");
    expect(statusLabel("done")).toBe("tamamlandı");
    expect(statusLabel("error")).toBe("hata");
    expect(statusLabel("denied")).toBe("reddedildi");
  });
});
