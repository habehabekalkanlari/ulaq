import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import { loadRoles, getRole, formatRoleList, bundledRolesDir } from "../roles";
import { SUBAGENT_MAX_TURNS, runSubagent, createDelegateTool } from "../subagent";
import { SessionStore } from "../sessions";
import { scriptedProvider, tempDir, testConfig, type ScriptTurn } from "./helpers";
import type { ProviderFn } from "../provider";
import type { SubagentUiEvent, ChatMessage } from "../types";
import type { UlaqConfig } from "../config";

let home: string;
let work: string;
let cleanup: () => void;
let store: SessionStore;
let config: UlaqConfig;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work);
  store = new SessionStore(":memory:");
});
afterEach(() => {
  store.close();
  cleanup();
});

const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];

function writeRole(root: string, file: string, content: string) {
  mkdirSync(join(root, "skills", "roles"), { recursive: true });
  writeFileSync(join(root, "skills", "roles", file), content);
}

async function collectMain(
  turns: ScriptTurn[],
  opts: { userText?: string; config?: UlaqConfig } = {},
) {
  const scripted = scriptedProvider(turns);
  const session = store.createSession({ title: "Yeni sohbet" });
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    config: opts.config ?? config,
    store,
    sessionId: session.id,
    userMessage: { role: "user", content: opts.userText ?? "görev" },
    provider: scripted.provider,
  })) {
    events.push(ev);
  }
  return { events, requests: scripted.requests, sessionId: session.id };
}

describe("roller (skills/roles)", () => {
  test("varsayılan beş rol paketlenmiş klasörden yüklenir; izinli tool listeleri rolü yansıtır", () => {
    const roles = loadRoles(config);
    const names = roles.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["kodcu", "testci", "hata-avcisi", "arastirmaci", "elestirmen"]));
    expect(roles).toHaveLength(5);

    const elestirmen = roles.find((r) => r.name === "elestirmen")!;
    expect(elestirmen.tools).toEqual(["read_file", "list_files", "web_search", "skill_view"]);
    expect(elestirmen.tools).not.toContain("write_file");
    expect(elestirmen.tools).not.toContain("terminal");
    expect(elestirmen.systemPrompt).toContain("okursun");
    expect(elestirmen.description).toContain("yalnızca okur");

    const kodcu = roles.find((r) => r.name === "kodcu")!;
    expect(kodcu.tools).toContain("write_file");
    expect(kodcu.tools).toContain("terminal");
    expect(kodcu.systemPrompt.length).toBeGreaterThan(50);

    const testci = roles.find((r) => r.name === "testci")!;
    expect(testci.tools).toContain("terminal");

    const arastirmaci = roles.find((r) => r.name === "arastirmaci")!;
    expect(arastirmaci.tools).toContain("web_search");
    expect(arastirmaci.tools).not.toContain("write_file");
    // Araştırmacı sayfa okuyabilir ama tıklama/form doldurma ve terminal yapamaz.
    expect(arastirmaci.tools).toEqual(
      expect.arrayContaining([
        "browser_open",
        "browser_read",
        "browser_click",
        "browser_type",
        "browser_snapshot",
        "browser_screenshot",
      ]),
    );
    expect(arastirmaci.tools).not.toContain("terminal");
    expect(arastirmaci.systemPrompt).toContain("browser_open");
    expect(arastirmaci.systemPrompt).toContain("browser_snapshot");
    expect(arastirmaci.systemPrompt).toMatch(/terminal komutu çalıştıramazsın/);
    // Kullanıcı profili ezilmemeli: rol promptu kullanıcı dosyasından gelir.
    expect(arastirmaci.path).toBe(join(bundledRolesDir(), "arastirmaci.md"));

    expect(formatRoleList(roles)).toContain("elestirmen (read_file");
    expect(existsSync(bundledRolesDir())).toBe(true);
    expect(getRole(config, "kodcu")?.name).toBe("kodcu");
    expect(getRole(config, "yok")).toBeUndefined();
  });

  test("kullanıcı rolü (~/.ulaq/skills/roles) paketlenmiş aynı adlı rolü ezer ve yeni rol ekler", () => {
    writeRole(
      home,
      "elestirmen.md",
      "---\nname: elestirmen\ndescription: Özel eleştirmen\ntools: read_file, list_files\n---\n\nSadece özel inceleme yap.\n",
    );
    writeRole(
      home,
      "ozel-rol.md",
      "---\nname: ozel-rol\ndescription: Özel rol\ntools: web_search\n---\n\nÖzel görev.\n",
    );
    const roles = loadRoles(config);
    const els = roles.filter((r) => r.name === "elestirmen");
    expect(els).toHaveLength(1);
    expect(els[0].description).toBe("Özel eleştirmen");
    expect(els[0].tools).toEqual(["read_file", "list_files"]);
    expect(els[0].systemPrompt).toBe("Sadece özel inceleme yap.");
    expect(roles.some((r) => r.name === "ozel-rol")).toBe(true);
  });

  test("proje klasöründeki skills/roles da taranır; araçsız rol boş liste alır", () => {
    writeRole(
      work,
      "proje-rol.md",
      "---\nname: proje-rol\ndescription: Proje rolü\n---\n\nGövde.\n",
    );
    const roles = loadRoles(testConfig(home, work, { cwd: work }));
    const role = roles.find((r) => r.name === "proje-rol")!;
    expect(role.tools).toEqual([]);
    expect(role.systemPrompt).toBe("Gövde.");
  });
});

describe("runSubagent", () => {
  test("elestirmen yalnızca okur: write_file aracı verilmez, çağırırsa dosya oluşmaz", async () => {
    const role = getRole(config, "elestirmen")!;
    const scripted = scriptedProvider([
      { toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "yasak.txt", content: "olmamalı" } }] },
      { text: "İnceleme tamamlandı, bulgu yok." },
    ]);
    const events: SubagentUiEvent[] = [];
    const result = await runSubagent({
      role,
      task: "src dosyasını incele",
      config,
      cwd: work,
      provider: scripted.provider,
      emit: (ev) => events.push(ev),
    });

    expect(existsSync(join(work, "yasak.txt"))).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("İnceleme tamamlandı");
    expect(result.turns).toBe(2);
    expect(result.role).toBe("elestirmen");

    const req = scripted.requests[0];
    const system = String(req.messages[0].content);
    expect(system).toContain("elestirmen");
    expect(system).not.toContain("You are Ulaq, a local");
    expect(req.messages).toHaveLength(2); // izole context: system + yalnız görev
    expect(req.messages[1]).toEqual({ role: "user", content: "src dosyasını incele" });

    const toolNames = (req.tools as any[]).map((t) => t.name);
    expect(toolNames).toContain("read_file");
    expect(toolNames).not.toContain("write_file");
    expect(toolNames).not.toContain("terminal");
    expect(toolNames).not.toContain("delegate_task");
    expect(toolNames).not.toContain("memory");

    // events: start + progress + done
    expect(events.filter((e) => e.type === "subagent_start")).toHaveLength(1);
    expect(events.some((e) => e.type === "subagent_progress" && e.note.includes("✗"))).toBe(true);
    const done = events.filter((e) => e.type === "subagent_done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ role: "elestirmen", ok: true, turns: 2 });
  });

  test("tur bütçesi 15'dir; bitiremeyen alt agent hata ile özet döner", async () => {
    const role = getRole(config, "arastirmaci")!;
    const scripted = scriptedProvider([{ toolCalls: [{ name: "list_files", arguments: {} }] }]);
    const result = await runSubagent({
      role,
      task: "döngüye gir",
      config,
      cwd: work,
      provider: scripted.provider,
    });
    expect(SUBAGENT_MAX_TURNS).toBe(15);
    expect(result.turns).toBe(15);
    expect(scripted.requests).toHaveLength(15);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("15");
  });

  test("provider hatası ok=false ve error olarak döner, fırlatmaz", async () => {
    const role = getRole(config, "arastirmaci")!;
    const result = await runSubagent({
      role,
      task: "araştır",
      config,
      cwd: work,
      provider: scriptedProvider([{ error: "alt model patladı" }]).provider,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("alt model patladı");
    expect(result.summary).toContain("alt model patladı");
  });

  test("terminal onayı ana oturumdan miras alınır: izin yoksa reddedilir, approvedTools'ta varsa çalışır", async () => {
    const role = getRole(config, "kodcu")!;
    const marker = join(work, "sub-terminal.txt");

    const denied = await runSubagent({
      role,
      task: "komut çalıştır",
      config,
      cwd: work,
      provider: scriptedProvider([
        { toolCalls: [{ name: "terminal", arguments: { command: `echo x > ${marker}` } }] },
        { text: "izin yoktu" },
      ]).provider,
    });
    expect(existsSync(marker)).toBe(false);
    expect(denied.ok).toBe(true); // model bitirdi ama komut reddedildi
    expect(denied.summary).toBe("izin yoktu");

    const allowed = await runSubagent({
      role,
      task: "komut çalıştır",
      config,
      cwd: work,
      approvedTools: new Set(["terminal"]),
      provider: scriptedProvider([
        { toolCalls: [{ name: "terminal", arguments: { command: `echo x > ${marker}` } }] },
        { text: "komut çalıştı" },
      ]).provider,
    });
    expect(existsSync(marker)).toBe(true);
    expect(allowed.ok).toBe(true);
    expect(allowed.toolCalls).toBe(1);
  });
});

describe("delegate_task (ana agent üzerinden)", () => {
  test("alt agent kendi context'inde çalışır, dosya yazar ve özet ana agent'a döner", async () => {
    const { events, requests, sessionId } = await collectMain(
      [
        {
          toolCalls: [
            {
              id: "d1",
              name: "delegate_task",
              arguments: { role: "kodcu", task: "a.txt dosyasına MERHABA yaz", label: "yazma" },
            },
          ],
        },
        { toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "a.txt", content: "MERHABA" } }] },
        { text: "a.txt yazıldı: MERHABA" },
        { text: "Alt agent görevi tamamladı." },
      ],
      { userText: "dosyayı alt agente yazdır" },
    );

    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("MERHABA");
    expect(requests).toHaveLength(4);

    const starts = ofType(events, "subagent_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ role: "kodcu", task: "a.txt dosyasına MERHABA yaz" });
    expect(ofType(events, "subagent_progress").length).toBeGreaterThan(0);
    const doneEvents = ofType(events, "subagent_done");
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({ role: "kodcu", ok: true, turns: 2 });

    const delegateResult = ofType(events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(delegateResult.isError).toBe(false);
    expect(delegateResult.output).toContain("a.txt yazıldı: MERHABA");
    expect(delegateResult.output).toContain("kodcu");
    expect(delegateResult.summary).toBe("1 alt agent tamamlandı");

    // subagent isteği: rol promptu, kısıtlı tool listesi, izole mesajlar
    const subReq = requests[1];
    expect(String(subReq.messages[0].content)).toContain("kodcu");
    const subTools = (subReq.tools as any[]).map((t) => t.name);
    expect(subTools).toContain("write_file");
    expect(subTools).not.toContain("delegate_task");
    expect(subReq.messages).toHaveLength(2);

    // ana agent'ın ikinci isteği delegate_task sonucunu içerir
    const mainSecond = requests[3];
    expect(
      mainSecond.messages.some(
        (m) => m.role === "tool" && String(m.content).includes("a.txt yazıldı: MERHABA"),
      ),
    ).toBe(true);

    // ana oturum kirlenmedi: alt agent'ın write_file/tool mesajları ana depoda yok
    const parentMsgs = store.getMessages(sessionId);
    expect(parentMsgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(parentMsgs.filter((m) => m.role === "tool").map((m) => m.name)).toEqual(["delegate_task"]);
    expect(parentMsgs.some((m) => m.name === "write_file")).toBe(false);
  });

  test("elestirmen rolü delegate üzerinden de yazamaz", async () => {
    const { events } = await collectMain(
      [
        { toolCalls: [{ id: "d1", name: "delegate_task", arguments: { role: "elestirmen", task: "incele" } }] },
        { toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "olmaz.txt", content: "x" } }] },
        { text: "Sadece okudum, bulgu yok." },
        { text: "İnceleme tamam." },
      ],
      { userText: "eleştir" },
    );
    expect(existsSync(join(work, "olmaz.txt"))).toBe(false);
    expect(ofType(events, "subagent_done")[0]).toMatchObject({ role: "elestirmen", ok: true });
    const result = ofType(events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(result.output).toContain("Sadece okudum");
  });

  test("paralel: 4 görev aynı anda çalışır (barrier) ve hepsi özet döner", async () => {
    let mainCalls = 0;
    let active = 0;
    let maxActive = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const provider: ProviderFn = async function* (req) {
      const system = String(req.messages[0]?.content ?? "");
      if (system.startsWith("You are Ulaq, a local")) {
        mainCalls += 1;
        if (mainCalls === 1) {
          const tasks = [1, 2, 3, 4].map((i) => ({ role: "arastirmaci", task: `gorev-${i}` }));
          yield {
            type: "tool_call",
            index: 0,
            id: "d-par",
            name: "delegate_task",
            argumentsDelta: JSON.stringify({ tasks }),
          };
          yield { type: "finish", finishReason: "tool_calls" };
        } else {
          yield { type: "text_delta", text: "hepsi bitti" };
          yield { type: "finish", finishReason: "stop" };
        }
        return;
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active === 4) releaseBarrier();
      await Promise.race([barrier, new Promise((r) => setTimeout(r, 2000))]);
      const task = String(req.messages[1]?.content ?? "");
      yield { type: "text_delta", text: `sonuç:${task}` };
      yield { type: "finish", finishReason: "stop" };
      active -= 1;
    };

    const session = store.createSession({ title: "Yeni sohbet" });
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId: session.id,
      userMessage: { role: "user", content: "paralel araştır" },
      provider,
    })) {
      events.push(ev);
    }

    expect(maxActive).toBe(4);
    expect(ofType(events, "subagent_start")).toHaveLength(4);
    const done = ofType(events, "subagent_done");
    expect(done).toHaveLength(4);
    expect(done.every((d) => d.ok)).toBe(true);
    const result = ofType(events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(result.isError).toBe(false);
    expect(result.summary).toBe("4 alt agent tamamlandı");
    for (let i = 1; i <= 4; i++) {
      expect(result.output).toContain(`sonuç:gorev-${i}`);
    }
  });

  test("4'ten fazla görev reddedilir, alt agent çalıştırılmaz", async () => {
    const tasks = [1, 2, 3, 4, 5].map((i) => ({ role: "arastirmaci", task: `t${i}` }));
    const { events, requests } = await collectMain(
      [
        { toolCalls: [{ id: "d5", name: "delegate_task", arguments: { tasks } }] },
        { text: "reddedildi" },
      ],
      { userText: "beş görev" },
    );
    const result = ofType(events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("En fazla 4");
    expect(requests).toHaveLength(2); // alt agent çağrısı yok
    expect(ofType(events, "subagent_start")).toHaveLength(0);
  });

  test("bilinmeyen rol hata döner ve mevcut rolleri listeler", async () => {
    const { events, requests } = await collectMain(
      [
        { toolCalls: [{ id: "dx", name: "delegate_task", arguments: { role: "yok-boyle", task: "x" } }] },
        { text: "tamam" },
      ],
      { userText: "dene" },
    );
    const result = ofType(events, "tool_result").find((r) => r.name === "delegate_task")!;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Bilinmeyen rol: yok-boyle");
    expect(result.output).toContain("elestirmen");
    expect(requests).toHaveLength(2);
  });

  test("geçersiz delegate girdisi hata döner; tool şeması tek ve çoklu görevi destekler", async () => {
    const tool = createDelegateTool();
    expect(tool.name).toBe("delegate_task");
    const schema = tool.parameters as any;
    expect(schema.properties.tasks.type).toBe("array");
    const ctx: any = { cwd: work, sessionId: "s", config, requestApproval: async () => ({ approved: false }) };
    const empty = await tool.execute({}, ctx);
    expect(empty.isError).toBe(true);
    expect(empty.output).toContain("role+task");
    const missingTask = await tool.execute({ role: "kodcu" }, ctx);
    expect(missingTask.isError).toBe(true);
  });

  test("delegate_task ana tool listesinde görünür; alt agent listesinde görünmez", () => {
    expect((createDelegateTool().parameters as any).properties.role.type).toBe("string");
    return collectMain([{ text: "cevap" }], { userText: "selam" }).then(({ requests }) => {
      const names = (requests[0].tools as any[]).map((t) => t.name);
      expect(names).toContain("delegate_task");
      expect(names).toContain("terminal");
    });
  });
});

// ChatMessage tipinin testlerde kullanıldığını doğrular (tip ihracı)
const _typeCheck: ChatMessage = { role: "user", content: "x" };
void _typeCheck;
