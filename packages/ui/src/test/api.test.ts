import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, api, streamChat } from "../api";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sseResponse(chunks: string[], status = 200): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    }),
    { status, headers: { "content-type": "text/event-stream" } },
  );
}

describe("streamChat", () => {
  test("SSE parçalarını olaylara çevirir, onEvent'i await eder ve sırayı korur", async () => {
    let sentBody: any = null;
    globalThis.fetch = (async (input: any, init: any) => {
      sentBody = { url: String(input), ...init, parsedBody: JSON.parse(init.body) };
      return sseResponse([
        'data: {"type":"session","sessionId":"s1"}\n\n',
        'data: {"type":"text_del',
        'ta","text":"Mer"}\ndata: {"type":"text_delta","text":"haba"}\n\n',
        'data: {"type":"done","stopReason":"complete"}\n\n',
      ]);
    }) as any;

    const events: any[] = [];
    const order: string[] = [];
    await streamChat(
      { sessionId: null, message: "selam", model: "m1" },
      async (ev) => {
        order.push(`start:${ev.type}`);
        events.push(ev);
        await new Promise((r) => setTimeout(r, 1));
        order.push(`end:${ev.type}`);
      },
    );

    expect(sentBody.url).toBe("/api/chat");
    expect(sentBody.method).toBe("POST");
    expect(sentBody.parsedBody).toEqual({ sessionId: null, message: "selam", model: "m1" });
    expect(sentBody.headers["content-type"]).toBe("application/json");
    expect(events.map((e) => e.type)).toEqual(["session", "text_delta", "text_delta", "done"]);
    expect(events[1].text + events[2].text).toBe("Merhaba");
    expect(order).toEqual([
      "start:session",
      "end:session",
      "start:text_delta",
      "end:text_delta",
      "start:text_delta",
      "end:text_delta",
      "start:done",
      "end:done",
    ]);
  });

  test("bozuk JSON satırları ve yorum satırlarını yoksayar", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        ": keep-alive\n\n",
        "data: bozuk\n\n",
        'data: {"type":"done"}\n\n',
      ])) as any;
    const events: any[] = [];
    await streamChat({ message: "x" }, (ev) => {
      events.push(ev);
    });
    expect(events).toEqual([{ type: "done" }]);
  });

  test("HTTP hata yanıtı ApiError fırlatır", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Geçersiz istek" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as any;
    let caught: any;
    try {
      await streamChat({ message: "" }, () => {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught.status).toBe(400);
    expect(caught.message).toBe("Geçersiz istek");
  });

  test("ağ hatası ApiError (status 0) olur; iptal sessizce döner", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ağ yok");
    }) as any;
    await expect(streamChat({ message: "x" }, () => {})).rejects.toBeInstanceOf(ApiError);

    globalThis.fetch = (async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }) as any;
    await expect(streamChat({ message: "x" }, () => {})).resolves.toBeUndefined();
  });
});

describe("api yardımcıları", () => {
  test("getConfig, updateConfig, listSessions, renameSession, search, deleteSession, approve doğru istek atar", async () => {
    const calls: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/config" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            name: "ulaq",
            version: "0.1.0",
            defaultModel: "a",
            models: [{ id: "a", label: "A", model: "a", base_url: "http://x" }],
            cwd: "/tmp",
            memoryLimits: { memory: 2200, user: 1375 },
            learning: false,
            fallback: ["a"],
            contextLimit: 2048,
            apiKeyConfigured: true,
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/config") {
        return new Response(
          JSON.stringify({
            name: "ulaq",
            version: "0.1.0",
            defaultModel: "a",
            models: [{ id: "a", label: "A", model: "a", base_url: "http://x" }],
            cwd: "/tmp",
            memoryLimits: { memory: 2200, user: 1375 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/sessions") {
        return new Response(JSON.stringify({ sessions: [{ id: "s1", title: "t" }] }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("/api/search")) {
        return new Response(JSON.stringify({ results: [{ session_id: "s1" }] }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/sessions/s1" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            session: { id: "s1", title: JSON.parse(init.body).title, model: "a", created_at: 1, updated_at: 2 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/sessions/s1" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/approvals/apr1") {
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "yok" }), { status: 404 });
    }) as any;

    const cfg = await api.getConfig();
    expect(cfg.defaultModel).toBe("a");
    const updated = await api.updateConfig({
      model: "a",
      fallback: ["a"],
      contextLimit: 2048,
      learning: false,
    });
    expect(updated).toMatchObject({ fallback: ["a"], contextLimit: 2048, learning: false });
    const sessions = await api.listSessions();
    expect(sessions[0].id).toBe("s1");
    const renamed = await api.renameSession("s1", "Yeni başlık");
    expect(renamed.title).toBe("Yeni başlık");
    const results = await api.search("kedi & köpek");
    expect(results).toHaveLength(1);
    await api.deleteSession("s1");
    await api.approve("apr1", { approved: true, remember: true });

    expect(calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([
      "GET /api/config",
      "PATCH /api/config",
      "GET /api/sessions",
      "PATCH /api/sessions/s1",
      "GET /api/search",
      "DELETE /api/sessions/s1",
      "POST /api/approvals/apr1",
    ]);
    expect(calls[1].body).toEqual({
      model: "a",
      fallback: ["a"],
      contextLimit: 2048,
      learning: false,
    });
    expect(calls[3].body).toEqual({ title: "Yeni başlık" });
    expect(calls[4].url).toContain("q=kedi%20%26%20k%C3%B6pek");
    expect(calls[6].body).toEqual({ approved: true, remember: true });

    await expect(api.getSession("yok")).rejects.toBeInstanceOf(ApiError);
  });

  test("testModel, hafıza, skill ve cron yardımcıları doğru istekleri atar", async () => {
    const calls: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const ok = (data: unknown) =>
        new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json" },
        });
      if (url === "/api/config/models/test") return ok({ ok: true, latencyMs: 5 });
      if (url === "/api/memory" && method === "GET") {
        return ok({ memory: "m", user: "u", limits: { memory: 2200, user: 1375 } });
      }
      if (url === "/api/memory" && method === "PUT") {
        return ok({ memory: "m2", user: "u", limits: { memory: 2200, user: 1375 } });
      }
      if (url === "/api/skills") return ok({ skills: [{ name: "ozet", content: "a" }] });
      if (url === "/api/skills/ozet" && method === "PUT") {
        return ok({ skill: { name: "ozet", content: "b" } });
      }
      if (url === "/api/cron") return ok({ jobs: [{ id: "cron_1", schedule: "30dk" }] });
      if (url === "/api/cron/cron_1" && method === "DELETE") {
        return ok({ ok: true, id: "cron_1" });
      }
      return ok({ error: "yok" });
    }) as any;

    expect(await api.testModel({ id: "model-a" })).toMatchObject({ ok: true, latencyMs: 5 });
    expect((await api.getMemory()).memory).toBe("m");
    expect((await api.saveMemory({ memory: "m2" })).memory).toBe("m2");
    expect((await api.listSkills())[0].name).toBe("ozet");
    expect((await api.saveSkill("ozet", "b")).content).toBe("b");
    expect((await api.listCron())[0].id).toBe("cron_1");
    await api.deleteCron("cron_1");

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/config/models/test",
      "GET /api/memory",
      "PUT /api/memory",
      "GET /api/skills",
      "PUT /api/skills/ozet",
      "GET /api/cron",
      "DELETE /api/cron/cron_1",
    ]);
    expect(calls[0].body).toEqual({ id: "model-a" });
    expect(calls[2].body).toEqual({ memory: "m2" });
    expect(calls[4].body).toEqual({ content: "b" });
  });

  test("getSkills listeyi indexError ile, setSkillEnabled PATCH enabled döner", async () => {
    const calls: any[] = [];
    const row = { id: "review", name: "Diff Review", description: "d", path: "/p/SKILL.md", content: "", source: "index", loaded: false, enabled: true, error: null };
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
      const ok = (data: unknown) =>
        new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
      if (url === "/api/skills" && method === "GET") return ok({ skills: [row], indexError: null });
      if (url === "/api/skills/review" && method === "PATCH") {
        return ok({ skill: { ...row, enabled: init.body.includes("false") ? false : true } });
      }
      return ok({ error: "yok" });
    }) as any;

    const list = await api.getSkills();
    expect(list.skills[0]).toMatchObject({ id: "review", enabled: true, loaded: false, error: null });
    expect(list.indexError).toBeNull();
    expect((await api.listSkills())[0].id).toBe("review");

    const off = await api.setSkillEnabled("review", false);
    expect(off.enabled).toBe(false);
    const on = await api.setSkillEnabled("review", true);
    expect(on.enabled).toBe(true);

    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /api/skills",
      "PATCH /api/skills/review",
      "PATCH /api/skills/review",
    ]);
    expect(calls[2].body).toEqual({ enabled: false });
    expect(calls[3].body).toEqual({ enabled: true });
  });

  test("bot API yardımcıları, botId filtreli oturumlar ve createSession botId gövdesi", async () => {
    const calls: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
      const ok = (data: unknown) =>
        new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json" },
        });
      const bot = {
        id: "kodcu",
        name: "Kodcu",
        avatar: "mech",
        color: "#c9ccd1",
        systemPrompt: "p",
        model: null,
        fallback: [],
        approvalMode: null,
        enabled: true,
      };
      if (url === "/api/bots" && method === "GET") return ok({ bots: [bot] });
      if (url === "/api/bots" && method === "POST") return ok({ bot: { ...bot, ...JSON.parse(init.body) } });
      if (url === "/api/bots/kodcu" && method === "PATCH") {
        return ok({ bot: { ...bot, ...JSON.parse(init.body) } });
      }
      if (url === "/api/bots/kodcu" && method === "DELETE") return ok({ ok: true });
      if (url === "/api/sessions?botId=kodcu") return ok({ sessions: [] });
      if (url === "/api/sessions" && method === "POST") {
        const body = JSON.parse(init.body);
        return ok({
          session: {
            id: "s2",
            title: body.title,
            model: body.model,
            bot_id: body.botId ?? "ulaq",
          },
        });
      }
      return ok({ error: "yok" });
    }) as any;

    expect((await api.listBots())[0].name).toBe("Kodcu");
    expect((await api.createBot({ name: "Yeni", avatar: "ghost" })).name).toBe("Yeni");
    expect((await api.updateBot("kodcu", { enabled: false })).enabled).toBe(false);
    await api.deleteBot("kodcu");
    expect(await api.listSessions("kodcu")).toEqual([]);
    const session = await api.createSession("Başlık", "model-a", "kodcu");
    expect(session.bot_id).toBe("kodcu");

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /api/bots",
      "POST /api/bots",
      "PATCH /api/bots/kodcu",
      "DELETE /api/bots/kodcu",
      "GET /api/sessions?botId=kodcu",
      "POST /api/sessions",
    ]);
    expect(calls[1].body).toEqual({ name: "Yeni", avatar: "ghost" });
    expect(calls[2].body).toEqual({ enabled: false });
    expect(calls[5].body).toEqual({ title: "Başlık", model: "model-a", botId: "kodcu" });
  });

  test("JSON olmayan yanıt ApiError olur", async () => {
    globalThis.fetch = (async () =>
      new Response("<html>hata</html>", { status: 200 })) as any;
    await expect(api.listSessions()).rejects.toBeInstanceOf(ApiError);
  });
});
