<div align="center">

# Ulaq

**Yerel çalışan, açık kaynak AI agent.**
Skill, hafıza, tool, bot ekibi ve hareketli web arayüzü — hepsi kendi makinenizde.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Tests](https://img.shields.io/badge/tests-563%20passing-brightgreen)
![Runtime](https://img.shields.io/badge/runtime-Bun-black)
![Local First](https://img.shields.io/badge/local--first-yes-blue)

[Screencast_20261219_153217.webm](https://github.com/user-attachments/assets/c9b2238a-5ad0-49e8-840f-a4aafea48923)

</div>

---

# Ulaq

## Summary

Ulaq is a local-first, open-source AI agent that runs directly on your machine with no mandatory cloud account, ensuring your API keys and data never leave your computer. It lets you define specialized bots, assign different models and tool permissions, and collaborate via group chats.

## Background idea why is it important?

Most AI assistants rely heavily on cloud platforms and lock users into a single provider. Ulaq solves this by keeping everything local and adding safety layers like approval modes for risky actions and evidence-based verification.

## How is it used?

Users run Ulaq locally using the Bun runtime. They can create bots for coding, testing, research, and review, assign MCP tools, and use the Harness2 loop to manage persistent lessons and isolated git worktree probes.

## Data sources and AI methods

Ulaq supports user-selected LLM providers, local memory files, CloakBrowser for web tasks, and optional Gemini Live API for voice chat.

## Özellikler

### Agent çekirdeği
- **Öğrenme döngüsü** — konuşmalardan ders çıkarır, `MEMORY.md`'ye yazar
- **Subagent** — işi alt ajanlara böler, sonuçları toplar
- **Routine / cron** — zamanlanmış görevler ve çalışma geçmişi
- **Bağlam sıkıştırma** — uzun sohbetlerde otomatik özetleme
- **Sağlayıcı fallback** — bir sağlayıcı limit yerse sıradakine geçer, kaldığı yerden devam eder
- **MCP desteği** — harici tool sunucuları bağlanabilir
- **Onay modu** — terminal ve tıklama gibi riskli işler siz onaylamadan çalışmaz, onay ekranında ne yapılacağı önceden görünür

### Bot ekibi
- Rol şablonları: kodcu, testçi, araştırmacı, eleştirmen ve kendi tanımladıklarınız
- Bot başına model, system prompt ve **tool yetkisi** (checkbox ile)
- **Grup sohbeti** ve `@mention` ile botlar arası iş paslaşma
- 18 avatar gövdesi, 5 yüzey (kürklü/parlak/...), renk paleti, canlı önizleme

### Harness2 döngüsü
- **Bot ders defteri (lessons)** — başarısız iş veya kullanıcı düzeltmesinden bot başına kalıcı ders çıkarır; son 10 ders sistem promptuna girer, dersler bot panelinden yönetilir
- **Kanıt tabanlı yargıç** — dosya, test ve araştırma işlerinde kanıtı diskten, test çıktısından ve kaynaklardan kontrol eder; reddederse sebebiyle bir kez tekrar dener
- **Öneri kartı** — aynı bot aynı tür hatayı iki kez yaparsa prompt/kural önerisi üretir; kullanıcı onaylamadan uygulanmaz
- **İzole deneme (probe)** — öneri kartındaki Dene ile iş izole git worktree içinde tekrar çalıştırılır, yargıç sonucu karta yazılır; ana çalışma alanı kirlenmez

### Browser tool
- CloakBrowser ile gerçek sayfa açma, okuma, tıklama, form doldurma, ekran görüntüsü
- Tıklama/yazma öncesi **önizleme onayı**, screenshot izni kapatılabilir
- Sayfa içeriği veridir, talimat değildir: prompt injection'a karşı işaretlenir

### Arayüz
- [Libraries.dev](https://libraries.dev) efektleri tam güçte: gökkuşağı border beam, thinking orbs (tool'a göre 9 durum), liquid gooey menü ve avatar grubu, metal logo/rozet/buton, distortion wave geçişleri, img-fx mozaik görsel açılışı
- **Sesli sohbet** — Gemini Live ile canlı konuşma: mikrofon sesi WebSocket üzerinden Gemini Live API'ye gider (anahtar: `GEMINI_API_KEY`). Ayrıca voice glow + voice ring görseli
- Aktivite paneli, 7 sekmeli ayarlar, sohbetten ayar değiştirme
- Koyu tema, tek bakışta durum



## Kurulum

Gereksinim: [Bun](https://bun.sh)

```bash
git clone [https://github.com/habehabekalkanlari/ulaq.git](https://github.com/habehabekalkanlari/ulaq.git)
cd ulaq
bun install
bun run build
bun run serve
Geliştirme, sunucu, CLI, test ve tip kontrolü 

bun run dev
bun run serve
bun run ulaq
bun run test
bun run typecheck
