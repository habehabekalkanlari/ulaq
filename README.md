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

## Summary

# Ulaq

**Yerel çalışan, açık kaynak AI agent.**
Skill, hafıza, tool, bot ekibi ve hareketli web arayüzü — hepsi kendi makinenizde.

## Summary
Ulaq is a local-first, open-source AI agent that runs directly on your machine with no mandatory cloud account, ensuring your API keys and data never leave your computer. It solves the problem of cloud lock-in and unsafe multi-agent coordination by providing a workspace where users can define specialized bots (coder, tester, researcher, reviewer, or custom roles), assign different models and tool permissions to each, and collaborate via @mention in group chats. Ulaq uses AI through an agent core featuring a learning loop, subagents, scheduled routines, context compaction, provider fallback, and MCP support, alongside a Harness2 loop with persistent per-bot lessons, an evidence-based judge, rule suggestion cards, and isolated git worktree probing. It also enforces strict safety with approval modes for risky actions and prompt-injection flagging for web browsing via CloakBrowser, built on the Bun runtime with optional Gemini Live voice chat.

- **Problem:** Most AI assistant workflows rely heavily on cloud platforms, lock users into a single model provider, and struggle to safely coordinate multiple specialized roles without risking unintended system actions.
- **Solution:** Ulaq provides a multi-agent workspace where you can define specialized bots (coder, tester, researcher, reviewer, or custom roles), assign different models and tool permissions to each, and collaborate with them via `@mention` in group chats.
- **How AI is used:**
  - **Agent Core:** Learning loop (writes lessons to `MEMORY.md`), subagents, scheduled routines (cron), context compaction, provider fallback, and MCP support.
  - **Harness2 Loop:** Per-bot persistent lessons learned from failures/corrections, an evidence-based judge that checks files/tests/sources, rule suggestion cards requiring user approval, and isolated `git worktree` probing.
  - **Safety & Browser Control:** Approval mode for risky actions (terminal commands, browser clicks/forms) and prompt-injection flagging for web content.
- **Tech Stack:** Bun runtime, local web UI, CloakBrowser, and optional live voice chat via Gemini Live API (`GEMINI_API_KEY`).

---

## Ulaq nedir?

Ulaq, kendi bilgisayarınızda çalışan bir AI agent'tır. Bulut hesabı zorunluluğu yok: model sağlayıcınızı siz seçersiniz, anahtarınız sizde kalır, veriniz makinenizden çıkmaz.

Birden fazla bot tanımlayabilir, her birine ayrı rol, ayrı model ve ayrı tool yetkisi verebilir, grup sohbetinde `@mention` ile birbirleriyle çalıştırabilirsiniz.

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
