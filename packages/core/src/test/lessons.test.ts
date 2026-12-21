import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgentEvent } from "../agent";
import { JobStore } from "../jobs";
import { LessonStore, isLikelyCorrection, isSimilarLesson } from "../lessons";
import { SessionStore } from "../sessions";
import { startServer, type UlaqServer } from "../server";
import { scriptedProvider, tempDir, testConfig } from "./helpers";
import { readSse, startMockProvider, type MockProvider } from "./mock-provider";

let home: string;
let work: string;
let cleanup: () => void;

beforeEach(() => {
  const a = tempDir("ulaq-home-");
  const b = tempDir("ulaq-cwd-");
  home = a.dir;
  work = b.dir;
  cleanup = () => {
    a.cleanup();
    b.cleanup();
  };
});

afterEach(() => {
  cleanup();
});

describe("LessonStore: kalıcı bot ders defteri", () => {
  test("dersi bot kimliği, metin, tarih ve kaynak işle mevcut ulaq.db'ye yazar", () => {
    const dbPath = join(home, "ulaq.db");
    const sessions = new SessionStore(dbPath);
    const lessons = new LessonStore((sessions as any).db, { ownsDb: false });
    const res = lessons.addLesson("kodcu", "Dosyayı yazmadan önce mevcut içeriği oku.", "job_123");
    expect(res?.action).toBe("added");
    expect(res?.lesson).toMatchObject({
      botId: "kodcu",
      lesson: "Dosyayı yazmadan önce mevcut içeriği oku.",
      sourceJobId: "job_123",
    });
    expect(res?.lesson.createdAt).toBeGreaterThan(0);
    expect(res?.lesson.updatedAt).toBeGreaterThan(0);
    lessons.close();
    sessions.close();

    // Yeni dosya açılmadı; aynı ulaq.db'den okunur.
    const dbFiles = readdirSync(home).filter((f) => f.endsWith(".db") || f.endsWith(".sqlite"));
    expect(dbFiles).toEqual(["ulaq.db"]);
    const reopened = new LessonStore(dbPath);
    expect(reopened.listLessons("kodcu")).toHaveLength(1);
    expect(reopened.listLessons("kodcu")[0]!.lesson).toContain("mevcut içeriği oku");
    reopened.close();
  });

  test("aynı ders tekrar eklenmez; benzer ders yeni satır açmadan güncellenir", () => {
    const lessons = new LessonStore(join(home, "ulaq.db"));
    const first = lessons.addLesson("kodcu", "Terminal komutundan önce dosya yolunu doğrula.");
    expect(first?.action).toBe("added");

    const duplicate = lessons.addLesson("kodcu", "  terminal komutundan önce dosya yolunu doğrula! ");
    expect(duplicate?.action).toBe("unchanged");
    expect(duplicate?.lesson.id).toBe(first!.lesson.id);
    expect(lessons.listLessons("kodcu")).toHaveLength(1);

    const similar = lessons.addLesson(
      "kodcu",
      "Terminal komutundan önce tüm dosya yolunu doğrula.",
      "job_2",
    );
    expect(similar?.action).toBe("updated");
    expect(similar?.lesson.id).toBe(first!.lesson.id);
    expect(lessons.listLessons("kodcu")).toHaveLength(1);
    expect(lessons.listLessons("kodcu")[0].sourceJobId).toBe("job_2");
    expect(lessons.listLessons("kodcu")[0].lesson).toContain("tüm");
    lessons.close();
  });

  test("iki farklı ders iki satır olur; aynı ders tekrarı tek satırda kalır", () => {
    const lessons = new LessonStore(join(home, "ulaq.db"));
    const disk = lessons.addLesson(
      "kodcu",
      "Dosyayı yazmadan önce hedef diskte boş alan olup olmadığını kontrol et.",
      "job_1",
      1000,
    );
    expect(disk?.action).toBe("added");

    const verify = lessons.addLesson(
      "kodcu",
      "Dosyayı doğrulamadan tamamlandı deme.",
      "job_2",
      2000,
    );
    expect(verify?.action).toBe("added");
    expect(verify?.lesson.id).not.toBe(disk!.lesson.id);
    expect(lessons.listLessons("kodcu")).toHaveLength(2);
    expect(lessons.listLessons("kodcu").map((l) => l.lesson)).toEqual(
      expect.arrayContaining([
        "Dosyayı yazmadan önce hedef diskte boş alan olup olmadığını kontrol et.",
        "Dosyayı doğrulamadan tamamlandı deme.",
      ]),
    );

    const repeat = lessons.addLesson(
      "kodcu",
      "Dosyayı doğrulamadan tamamlandı deme!",
      "job_3",
      3000,
    );
    expect(repeat?.action).toBe("unchanged");
    expect(lessons.listLessons("kodcu")).toHaveLength(2);
    expect(lessons.listLessons("kodcu")[0]!.id).toBe(verify!.lesson.id);
    lessons.close();
  });

  test("ensüst son 10 ders döner ve botlar birbirinden ayrıdır; silme bot kapsamlıdır", () => {
    const lessons = new LessonStore(join(home, "ulaq.db"));
    const words = [
      "alfa",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
      "eta",
      "theta",
      "iota",
      "kappa",
      "lambda",
      "mu",
    ];
    for (let i = 1; i <= 12; i++) {
      lessons.addLesson("kodcu", `Kodcu dersi ${words[i - 1]}.`, null, 1000 + i);
    }
    lessons.addLesson("arastirmaci", "Kaynakları yayın tarihine göre doğrula.", null, 2000);

    const recent = lessons.recentLessons("kodcu", 10);
    expect(recent).toHaveLength(10);
    expect(recent.some((l) => l.lesson.includes("Kaynakları"))).toBe(false);
    expect(recent[0]!.lesson).toContain("mu");
    const research = lessons.listLessons("arastirmaci");
    expect(research).toHaveLength(1);
    expect(research[0].lesson).toContain("Kaynakları");

    // Yanlış botla silme engellenir.
    expect(lessons.deleteLesson("arastirmaci", recent[0].id)).toBe(false);
    expect(lessons.listLessons("kodcu")).toHaveLength(12);
    expect(lessons.deleteLesson("kodcu", recent[0].id)).toBe(true);
    expect(lessons.listLessons("kodcu")).toHaveLength(11);
    expect(lessons.deleteLesson("kodcu", recent[0].id)).toBe(false);
    lessons.close();
  });

  test("benzerlik ve düzeltme sezgisi", () => {
    expect(isSimilarLesson("Dosyayı okumadan yazma.", "dosyayı okumadan yazma")).toBe(true);
    expect(isSimilarLesson("Dosyayı okumadan yazma.", "Ağ isteğini yinelemeden önce bekle.")).toBe(
      false,
    );
    expect(
      isSimilarLesson(
        "Dosyayı yazmadan önce hedef diskte boş alan olup olmadığını kontrol et.",
        "Dosyayı doğrulamadan tamamlandı deme.",
      ),
    ).toBe(false);
    expect(isLikelyCorrection("hayır, bunu değil diğer dosyayı düzelt")).toBe(true);
    expect(isLikelyCorrection("yanlış oldu, tekrar yap")).toBe(true);
    expect(isLikelyCorrection("dosyayı oluştur ve testleri çalıştır")).toBe(false);
  });
});

describe("sistem promptuna ders ekleme ve bot ayrımı", () => {
  test("son dersler 'Derslerin:' başlığıyla prompta girer; ders yoksa başlık olmaz", async () => {
    const store = new SessionStore(":memory:");
    const config = testConfig(home, work);
    const sessionId = store.createSession({ title: "ders testi" }).id;

    const withLessons = scriptedProvider([{ text: "tamam" }]);
    const events: AgentEvent[] = [];
    for await (const ev of runAgent({
      config,
      store,
      sessionId,
      userMessage: { role: "user", content: "selam" },
      provider: withLessons.provider,
      lessons: ["Dosyayı yazmadan önce oku.", "Testleri çalıştırmadan bitirme."],
    })) {
      events.push(ev);
    }
    const system = String(withLessons.requests[0].messages[0].content);
    expect(system).toContain("Derslerin:");
    expect(system).toContain("- Dosyayı yazmadan önce oku.");
    expect(system).toContain("- Testleri çalıştırmadan bitirme.");

    const noLessons = scriptedProvider([{ text: "tamam" }]);
    for await (const _ of runAgent({
      config,
      store,
      sessionId,
      userMessage: { role: "user", content: "tekrar" },
      provider: noLessons.provider,
      lessons: [],
    })) {
      /* akışı tüket */
    }
    const plain = String(noLessons.requests[0].messages[0].content);
    expect(plain).not.toContain("Derslerin:");
    store.close();
  });
});

describe("sunucu: iş sonrası ders, prompta ekleme, bot ayrımı ve silme", () => {
  let mock: MockProvider;
  let app: UlaqServer | null;
  let url: string;

  beforeEach(() => {
    mock = startMockProvider([{ text: "varsayılan" }]);
    app = null;
  });

  afterEach(() => {
    app?.stop();
    app = null;
    mock.stop();
  });

  function start(): UlaqServer {
    const config = testConfig(home, work, {
      base_url: mock.url,
      model: "test-model",
      models: [{ id: "test-model", label: "Test", base_url: mock.url, model: "mock-a" }],
    });
    app = startServer({
      config,
      port: 0,
      uiDistDir: join(work, "ui-dist"),
      approvalTimeoutMs: 5000,
    });
    url = app.url;
    return app;
  }

  const post = (path: string, body: unknown) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("başarısız iş ders yazar, sonraki işte prompta girer ve başka botun promptuna girmez", async () => {
    start();

    // 1) Başarısız iş: model hatası + ders çıkarma cevabı.
    mock.setTurns([
      { error: "disk dolu" },
      { text: "Dosyayı yazmadan önce hedef diskte boş alan olup olmadığını kontrol et." },
    ]);
    const res1 = await post("/api/chat", { message: "büyük dosyayı kaydet", botId: "kodcu" });
    const events1 = await readSse(res1);
    expect(events1.some((e) => e.type === "error")).toBe(true);

    const lessonsRes = await fetch(url + "/api/bots/kodcu/lessons");
    expect(lessonsRes.status).toBe(200);
    const listed = await lessonsRes.json();
    expect(listed.lessons).toHaveLength(1);
    expect(listed.lessons[0].lesson).toContain("boş alan");
    expect(listed.lessons[0].sourceJobId).toBeTruthy();

    const jobs = await (await fetch(url + "/api/jobs")).json();
    const failedJob = jobs.jobs.find((j: any) => j.bot === "kodcu");
    expect(failedJob.status).toBe("hata");
    expect(listed.lessons[0].sourceJobId).toBe(failedJob.id);

    // 2) Sonraki başarılı Kodcu işi: sistem promptunda ders var.
    const beforeKodcu = mock.requests.length;
    mock.setTurns([{ text: "kısa cevap tamam" }]);
    const res2 = await post("/api/chat", { message: "kısa cevap ver", botId: "kodcu" });
    const events2 = await readSse(res2);
    expect(events2.some((e) => e.type === "done")).toBe(true);
    const kodcuSystem = String(mock.requests[beforeKodcu].messages[0].content);
    expect(kodcuSystem).toContain("Derslerin:");
    expect(kodcuSystem).toContain("boş alan olup olmadığını kontrol et");
    // Başarılı iş yeni ders yazmaz.
    expect((await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons).toHaveLength(1);

    // 3) Araştırmacı'nın promptunda Kodcu'nun dersi olmaz.
    const beforeArastirmaci = mock.requests.length;
    mock.setTurns([{ text: "anlatım tamam" }]);
    const res3 = await post("/api/chat", { message: "konuyu anlat", botId: "arastirmaci" });
    const events3 = await readSse(res3);
    expect(events3.some((e) => e.type === "done")).toBe(true);
    const arastirmaciSystem = String(mock.requests[beforeArastirmaci].messages[0].content);
    expect(arastirmaciSystem).not.toContain("Derslerin:");
    expect(arastirmaciSystem).not.toContain("boş alan olup olmadığını kontrol et");
    expect((await (await fetch(url + "/api/bots/arastirmaci/lessons")).json()).lessons).toHaveLength(0);

    // 4) Ders tek tek silinir ve sonraki prompttan çıkar.
    const lessonId = listed.lessons[0].id;
    const del = await fetch(url + `/api/bots/kodcu/lessons/${lessonId}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await (await fetch(url + "/api/bots/kodcu/lessons")).json()).lessons).toHaveLength(0);
    const beforeAfterDelete = mock.requests.length;
    mock.setTurns([{ text: "tamam" }]);
    const res4 = await post("/api/chat", { message: "son kontrol", botId: "kodcu" });
    await readSse(res4);
    const afterDeleteSystem = String(mock.requests[beforeAfterDelete].messages[0].content);
    expect(afterDeleteSystem).not.toContain("Derslerin:");
  });

  test("başarılı işte ders yazılmaz; kullanıcı düzeltmesi ders yazar", async () => {
    start();

    mock.setTurns([{ text: "rapor hazır" }]);
    const okRes = await post("/api/chat", { message: "raporu hazırla", botId: "testci" });
    const okEvents = await readSse(okRes);
    expect(okEvents.some((e) => e.type === "done")).toBe(true);
    const sessionId = okEvents.find((e) => e.type === "session").sessionId;
    expect((await (await fetch(url + "/api/bots/testci/lessons")).json()).lessons).toHaveLength(0);

    const jobsBefore = await (await fetch(url + "/api/jobs")).json();
    const firstJob = jobsBefore.jobs.find((j: any) => j.bot === "testci");

    // Kullanıcı düzeltmesi: model cevabı + ders çıkarma cevabı.
    mock.setTurns([
      { text: "düzeltildi" },
      { text: "Kullanıcı raporu hangi klasöre istediğini söylediyse o klasöre yaz." },
    ]);
    const correctionRes = await post("/api/chat", {
      sessionId,
      message: "hayır, raporu masaüstüne yaz",
      botId: "testci",
    });
    const correctionEvents = await readSse(correctionRes);
    expect(correctionEvents.some((e) => e.type === "done")).toBe(true);

    const listed = (await (await fetch(url + "/api/bots/testci/lessons")).json()).lessons;
    expect(listed).toHaveLength(1);
    expect(listed[0].lesson).toContain("Kullanıcı raporu");
    expect(listed[0].sourceJobId).toBe(firstJob.id);
  });

  test("aynı ders sunucu akışında ikinci kez yazılmaz, benzer ders güncellenir", async () => {
    start();

    mock.setTurns([
      { error: "zaman aşımı" },
      { text: "Ağ isteğinde zaman aşımına karşı tekrar deneme sayısını sınırla." },
    ]);
    await readSse(await post("/api/chat", { message: "istek at", botId: "hata-avcisi" }));

    mock.setTurns([
      { error: "zaman aşımı" },
      { text: "Ağ isteğinde zaman aşımına karşı tekrar deneme sayısını sınırla." },
    ]);
    await readSse(await post("/api/chat", { message: "yine istek at", botId: "hata-avcisi" }));

    let listed = (await (await fetch(url + "/api/bots/hata-avcisi/lessons")).json()).lessons;
    expect(listed).toHaveLength(1);

    mock.setTurns([
      { error: "zaman aşımı" },
      { text: "Ağ isteğinde zaman aşımına karşı tekrar deneme sayısını kesinlikle sınırla." },
    ]);
    await readSse(await post("/api/chat", { message: "üçüncü istek", botId: "hata-avcisi" }));
    listed = (await (await fetch(url + "/api/bots/hata-avcisi/lessons")).json()).lessons;
    expect(listed).toHaveLength(1);
    expect(listed[0].lesson).toContain("kesinlikle");
  });
});
