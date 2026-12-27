import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UlaqConfig } from "../config";
import {
  MAX_RECALL_FACTS,
  MemoryFactStore,
  buildFactExtractionPrompt,
  canonicalizePredicate,
  canonicalizeSubject,
  extractFactsFromTask,
  formatFactList,
  formatKnownFacts,
  isMetaFact,
  memoryEnabled,
  parseExtractedFacts,
  recallFacts,
} from "../memory-facts";
import { runSubagent } from "../subagent";
import type { RoleDef } from "../roles";
import { startServer } from "../server";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider } from "./mock-provider";

const T0 = Date.UTC(2026, 11, 27, 9, 0, 0);

let home: string;
let work: string;
let cleanup: () => void;
let config: UlaqConfig;

const role: RoleDef = {
  name: "arastirmaci",
  description: "Araştırmacı",
  tools: ["read_file", "list_files"],
  systemPrompt: "Sen araştırmacısın.",
  path: "",
};

beforeEach(() => {
  const a = tempDir("ulaq-fact-home-");
  const b = tempDir("ulaq-fact-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
  config = testConfig(home, work, { memory: { enabled: true } });
});

afterEach(() => cleanup());

describe("MemoryFactStore: memory_facts tablosu", () => {
  test("ulaq.db içinde tablo oluşturur, migration tekrar güvenli, veri korunur", () => {
    const dbPath = join(home, "ulaq.db");
    const store = new MemoryFactStore(dbPath);
    const res = store.addFact(
      { subject: "proje", predicate: "runtime", object: "Bun", source: "chat", now: T0 },
      T0,
    );
    expect(res.action).toBe("added");
    expect(res.fact).toMatchObject({
      subject: "proje",
      predicate: "runtime",
      object: "Bun",
      source: "chat",
      status: "active",
      validFrom: T0,
      validTo: null,
      createdAt: T0,
    });
    expect(res.fact!.id.length).toBeGreaterThan(3);
    store.close();

    const reopened = new MemoryFactStore(dbPath);
    expect(reopened.listFacts().map((f) => f.object)).toEqual(["Bun"]);
    const tables = (reopened as any).db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_facts'")
      .all() as any[];
    expect(tables).toHaveLength(1);
    reopened.close();
  });

  test("aynı subject+predicate ile farklı object gelince eski kayıt superseded olur, silinmez", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const first = store.addFact(
      { subject: "kullanıcı", predicate: "şehir", object: "İstanbul", source: "chat" },
      T0,
    );
    expect(first.fact?.validTo).toBeNull();
    expect(first.fact?.status).toBe("active");

    const second = store.addFact(
      { subject: "Kullanıcı", predicate: "Şehir", object: "Ankara", source: "chat" },
      T0 + 5000,
    );
    expect(second.action).toBe("superseded");
    expect(second.fact?.object).toBe("Ankara");
    expect(second.fact?.status).toBe("active");
    expect(second.superseded?.id).toBe(first.fact!.id);

    const old = store.getFact(first.fact!.id)!;
    expect(old.status).toBe("superseded");
    expect(old.validTo).toBe(T0 + 5000);
    expect(old.object).toBe("İstanbul");

    // Silinmez: iki kayıt da tabloda; sadece active olanlar listede öne çıkar.
    expect(store.listFacts().length).toBe(2);
    expect(store.listFacts({ status: "active" }).map((f) => f.object)).toEqual(["Ankara"]);
    expect(store.listFacts({ status: "superseded" }).map((f) => f.object)).toEqual(["İstanbul"]);
    store.close();
  });

  test("aynı bilgi tekrar gelince yeni kayıt açılmaz", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const a = store.addFact({ subject: "proje", predicate: "runtime", object: "Bun" }, T0);
    const b = store.addFact({ subject: "proje", predicate: "runtime", object: " bun " }, T0 + 1000);
    expect(b.action).toBe("unchanged");
    expect(b.fact?.id).toBe(a.fact!.id);
    expect(store.listFacts().length).toBe(1);
    store.close();
  });

  test("recallFacts kelime eşleşmesiyle sadece active kayıtları getirir, limit uygular", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    store.addFact({ subject: "kullanıcı", predicate: "adı", object: "Emrah" }, T0);
    store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "İstanbul" }, T0);
    store.addFact({ subject: "kullanıcı", predicate: "şehir", object: "Ankara" }, T0 + 1000);
    store.addFact({ subject: "proje", predicate: "runtime", object: "Bun" }, T0);

    const hits = recallFacts(store, "şehir neresi", 10);
    expect(hits.map((f) => f.object)).toEqual(["Ankara"]);
    expect(hits.every((f) => f.status === "active")).toBe(true);
    // Superseded kayıt (İstanbul) asla dönmez.
    const userHits = recallFacts(store, "kullanıcı", 10).map((f) => f.object);
    expect(userHits).toEqual(expect.arrayContaining(["Emrah", "Ankara"]));
    expect(userHits).not.toContain("İstanbul");

    // Türkçe büyük/küçük harf duyarsız eşleşme.
    expect(recallFacts(store, "KULLANICI ADI", 10).map((f) => f.object)).toContain("Emrah");
    expect(recallFacts(store, "   ")).toEqual([]);

    for (let i = 0; i < 12; i++) {
      store.addFact({ subject: "not", predicate: `kayit-${i}`, object: `deger-${i}` }, T0 + i);
    }
    expect(MAX_RECALL_FACTS).toBe(10);
    expect(recallFacts(store, "not", 10)).toHaveLength(10);
    expect(recallFacts(store, "not")).toHaveLength(10);
    expect(store.recall("not", 3)).toHaveLength(3);
    store.close();
  });

  test("unut (supersedeFact) kaydı silmez, validTo yazar ve recall dışında kalır", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const r = store.addFact({ subject: "kullanıcı", predicate: "adı", object: "Emrah" }, T0);
    const out = store.supersedeFact(r.fact!.id, T0 + 9000);
    expect(out?.status).toBe("superseded");
    expect(out?.validTo).toBe(T0 + 9000);
    expect(store.getFact(r.fact!.id)?.object).toBe("Emrah");
    expect(recallFacts(store, "kullanıcı")).toEqual([]);
    expect(store.supersedeFact("olmayan")).toBeNull();
    store.close();
  });

  test("formatFactList ve formatKnownFacts biçimleri", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const r = store.addFact({ subject: "kullanıcı", predicate: "adı", object: "Emrah" }, T0);
    const list = formatFactList(store.listFacts());
    expect(list).toContain(r.fact!.id);
    expect(list).toContain("active");
    expect(list).toContain("Emrah");
    expect(formatFactList([])).toContain("bilgi yok");

    const known = formatKnownFacts(store.listFacts());
    expect(known).toContain("Bilinenler:");
    expect(known).toContain("Emrah");
    expect(formatKnownFacts([])).toBe("");
    store.close();
  });
});

describe("extractFactsFromTask: tek model çağrısı", () => {
  test("prompt JSON dizisi ister ve boş diziye izin verir", () => {
    const p = buildFactExtractionPrompt({
      task: "Kullanıcı adını söyledi",
      summary: "Emrah dedi",
    });
    expect(p.system).toContain("JSON");
    expect(p.system).toContain("subject");
    expect(p.system).toContain("predicate");
    expect(p.system).toContain("object");
    expect(p.system).toContain("[]");
    expect(p.user).toContain("Kullanıcı adını söyledi");
    expect(p.user).toContain("Emrah dedi");
  });

  test("parseExtractedFacts geçerli diziyi ayıklar, bozuk/boş cevapta [] döner", () => {
    expect(
      parseExtractedFacts('[{"subject":"kullanıcı","predicate":"adı","object":"Emrah"}]'),
    ).toEqual([{ subject: "kullanıcı", predicate: "adı", object: "Emrah" }]);
    expect(
      parseExtractedFacts('```json\n[{"subject":"a","predicate":"b","object":"c"}]\n```'),
    ).toHaveLength(1);
    expect(parseExtractedFacts("[]")).toEqual([]);
    expect(parseExtractedFacts("hiçbir şey")).toEqual([]);
    expect(parseExtractedFacts('{"subject":"a"}')).toEqual([]);
    expect(parseExtractedFacts('[{"subject":"","predicate":"p","object":"o"}]')).toEqual([]);
  });

  test("görev bitince tek çağrıyla bilgi çıkarılır (runSubagent)", async () => {
    const scripted = scriptedProvider([
      { text: "Görev tamam." },
      { text: '[{"subject":"proje","predicate":"runtime","object":"Bun"}]' },
    ]);
    const result = await runSubagent({
      role,
      task: "Runtime'ı öğren",
      config,
      cwd: work,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(scripted.requests).toHaveLength(2);
    expect(String(scripted.requests[1].messages[0].content)).toContain("JSON");
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const facts = store.listFacts();
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      subject: "proje",
      predicate: "runtime",
      object: "Bun",
      status: "active",
    });
    expect(facts[0].source.length).toBeGreaterThan(0);
    store.close();
  });

  test("kalıcı bilgi yoksa kayıt açılmaz; model hatası görev sonucunu etkilemez", async () => {
    const empty = scriptedProvider([{ text: "Görev tamam." }, { text: "[]" }]);
    const r1 = await runSubagent({ role, task: "kısa", config, cwd: work, provider: empty.provider });
    expect(r1.ok).toBe(true);
    expect(empty.requests).toHaveLength(2);
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    expect(store.listFacts()).toHaveLength(0);
    store.close();

    const failing = scriptedProvider([{ text: "Görev tamam." }, { error: "model down" }]);
    const r2 = await runSubagent({ role, task: "kısa", config, cwd: work, provider: failing.provider });
    expect(r2.ok).toBe(true);
    expect(r2.text).toContain("Görev tamam.");
    expect(failing.requests).toHaveLength(2);
    const store2 = new MemoryFactStore(join(home, "ulaq.db"));
    expect(store2.listFacts()).toHaveLength(0);
    store2.close();
  });

  test("memory.enabled=false ise model çağrısı yapılmaz ve veritabanı açılmaz", async () => {
    const disabled = testConfig(home, work, { memory: { enabled: false } });
    expect(memoryEnabled(disabled)).toBe(false);
    const scripted = scriptedProvider([{ text: "Görev tamam." }]);
    const result = await runSubagent({
      role,
      task: "kısa",
      config: disabled,
      cwd: work,
      provider: scripted.provider,
    });
    expect(result.ok).toBe(true);
    expect(scripted.requests).toHaveLength(1);
    expect(existsSync(join(home, "ulaq.db"))).toBe(false);
  });
});

describe("sohbet: sonda çıkarım, cevap öncesi Bilinenler", () => {
  function serverFor(mockUrl: string) {
    const cfg = testConfig(home, work, {
      memory: { enabled: true },
      base_url: mockUrl,
      api_key: "test-key",
      model: "test-model",
      models: [{ id: "test-model", label: "Test Model", base_url: mockUrl, model: "mock-a" }],
    });
    return startServer({
      config: cfg,
      port: 0,
      uiDistDir: join(work, "ui-dist"),
      approvalTimeoutMs: 5000,
    });
  }

  async function chat(appUrl: string, message: string) {
    const res = await fetch(appUrl + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message }),
    });
    expect(res.status).toBe(200);
    return readSse(res);
  }

  test("sohbet bitince bilgi çıkarılır; sonraki mesajda 'Bilinenler:' başlığıyla prompta girer", async () => {
    const mock = startMockProvider([
      { text: "Merhaba Emrah." },
      { text: '[{"subject":"kullanıcı","predicate":"adı","object":"Emrah"}]' },
    ]);
    const app = serverFor(mock.url);
    try {
      const ev1 = await chat(app.url, "Benim adım Emrah, unutma.");
      expect(ev1.some((e) => e.type === "done")).toBe(true);
      // 1 cevap turu + 1 bilgi çıkarım çağrısı
      expect(mock.requests).toHaveLength(2);

      const store = new MemoryFactStore(join(home, "ulaq.db"));
      const facts = store.listFacts();
      expect(facts.map((f) => f.object)).toEqual(["Emrah"]);
      expect(facts[0].source).toMatch(/^job:act_/);
      store.close();

      mock.setTurns([{ text: "Adın Emrah." }, { text: "[]" }]);
      const before = mock.requests.length;
      await chat(app.url, "kullanıcı adı neydi?");
      const firstReq = mock.requests[before];
      const system = String(firstReq.messages[0].content);
      expect(system).toContain("Bilinenler:");
      expect(system).toContain("Emrah");
      expect(mock.requests).toHaveLength(before + 2);
    } finally {
      app.stop();
      mock.stop();
    }
  });

  test("Bilinenler bölümü en fazla 10 ilgili bilgi içerir", async () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    for (let i = 0; i < 12; i++) {
      store.addFact({ subject: "sunucu", predicate: `port-${i}`, object: `deger-${i}` }, T0 + i);
    }
    store.close();

    const mock = startMockProvider([{ text: "tamam" }, { text: "[]" }]);
    const app = serverFor(mock.url);
    try {
      await chat(app.url, "sunucu portu nedir?");
      const system = String(mock.requests[0].messages[0].content);
      const idx = system.indexOf("Bilinenler:");
      expect(idx).toBeGreaterThanOrEqual(0);
      const lines = system
        .slice(idx)
        .split("\n")
        .filter((l) => /^-\s/.test(l.trim()));
      expect(lines).toHaveLength(10);
    } finally {
      app.stop();
      mock.stop();
    }
  });
});

describe("predicate kanonikleştirme ve çelişki kapatma (canlı hata düzeltmesi)", () => {
  test("'favori terminal: Ghostty' üstüne 'favori terminali: Kitty' gelince Ghostty superseded olur", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const first = store.addFact(
      { subject: "kullanıcı", predicate: "favori terminal", object: "Ghostty" },
      T0,
    );
    expect(first.action).toBe("added");
    expect(first.fact?.predicate).toBe("favori terminal");

    const second = store.addFact(
      { subject: "kullanıcı", predicate: "favori terminali", object: "Kitty" },
      T0 + 5000,
    );
    expect(second.action).toBe("superseded");
    expect(second.fact?.predicate).toBe("favori terminal");
    expect(second.fact?.object).toBe("Kitty");
    expect(second.superseded?.id).toBe(first.fact!.id);

    const old = store.getFact(first.fact!.id)!;
    expect(old.status).toBe("superseded");
    expect(old.validTo).toBe(T0 + 5000);
    expect(store.listFacts({ status: "active" }).map((f) => f.object)).toEqual(["Kitty"]);
    expect(store.listFacts().length).toBe(2);

    // "terminal tercihi değişikliği" de aynı kanonik predicate'e eşlenir → Kitty superseded.
    const third = store.addFact(
      { subject: "kullanıcı", predicate: "terminal tercihi değişikliği", object: "WezTerm" },
      T0 + 9000,
    );
    expect(third.action).toBe("superseded");
    expect(third.fact?.predicate).toBe("favori terminal");
    expect(third.superseded?.object).toBe("Kitty");
    expect(store.listFacts({ status: "active" }).map((f) => f.object)).toEqual(["WezTerm"]);
    expect(store.listFacts().length).toBe(3);
    store.close();
  });

  test("aynı subject+object farklı predicate ile gelirse yeni kayıt açılmaz", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const first = store.addFact(
      { subject: "kullanıcı", predicate: "favori terminal", object: "Ghostty" },
      T0,
    );
    const second = store.addFact(
      { subject: "Kullanıcı", predicate: "editör", object: "ghostty" },
      T0 + 1000,
    );
    expect(second.action).toBe("unchanged");
    expect(second.fact?.id).toBe(first.fact!.id);
    expect(store.listFacts().length).toBe(1);
    expect(store.listFacts()[0].status).toBe("active");
    store.close();
  });

  test("meta kayıtlar ('USER.md — kaydedilen bilgi: ...') fact olarak kabul edilmez", () => {
    const store = new MemoryFactStore(join(home, "ulaq.db"));
    const res = store.addFact(
      { subject: "kullanıcı", predicate: "not", object: "USER.md — kaydedilen bilgi: Emrah" },
      T0,
    );
    expect(res.fact).toBeNull();
    expect(store.listFacts()).toHaveLength(0);
    expect(isMetaFact("kullanıcı", "not", "USER.md — kaydedilen bilgi: Emrah")).toBe(true);
    expect(isMetaFact("kullanıcı", "favori terminal", "Ghostty")).toBe(false);
    store.close();
  });

  test("kanonikleştirme yardımcıları, görev başına en fazla 3 fact ve sıkı prompt kuralları", () => {
    expect(canonicalizePredicate("favori terminali")).toBe("favori terminal");
    expect(canonicalizePredicate("favori terminal")).toBe("favori terminal");
    expect(canonicalizePredicate("terminal tercihi")).toBe("favori terminal");
    expect(canonicalizePredicate("terminal tercihi değişikliği")).toBe("favori terminal");
    expect(canonicalizePredicate("runtime")).toBe("runtime");
    expect(canonicalizePredicate("favori editörü")).toBe("favori editör");
    expect(canonicalizeSubject("User")).toBe("kullanıcı");
    expect(canonicalizeSubject("Kullanıcı")).toBe("kullanıcı");

    const four = JSON.stringify([
      { subject: "kullanıcı", predicate: "favori terminal", object: "Ghostty" },
      { subject: "kullanıcı", predicate: "favori editör", object: "Neovim" },
      { subject: "kullanıcı", predicate: "favori tarayıcı", object: "Firefox" },
      { subject: "kullanıcı", predicate: "favori renk", object: "mavi" },
    ]);
    expect(parseExtractedFacts(four)).toHaveLength(3);

    const prompt = buildFactExtractionPrompt({ task: "x", summary: "y" });
    expect(prompt.system).toContain("kullanıcı");
    expect(prompt.system).toContain("favori terminal");
    expect(prompt.system).toMatch(/at most 3/i);
    expect(prompt.system).toMatch(/USER\.md|kaydedilen bilgi/i);
  });
});
