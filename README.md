# Ulaq

Ulaq, kendi makinenizde çalışan açık kaynak bir AI agent'tır. Hermes Agent mantığıyla
çalışır: sistem promptu + hafıza + skill'ler → OpenAI uyumlu model → tool çağrıları
(gerekirse kullanıcı onayıyla) → sonuçların modele geri verilmesi → cevap.

Tamamen yerel çalışır: **auth yok, Postgres yok, Vercel/Blob/Redis yok.** Arayüz
Vercel chatbot şablonunun tasarım dilinden esinlenir (solda sohbet geçmişi, ortada
karşılama + öneri kartları, altta multimodal giriş, model seçici, reasoning/tool
bileşenleri, artifact paneli); kodu sıfırdan yazılmıştır.

> Bu depo **Faz 1 + Faz 2** kapsamını içerir. Faz 2 ile gelenler: arka plan öğrenme
> döngüsü ve skill curator'ı, subagent'lar (`delegate_task` + roller), zamanlanmış
> görevler (`cron` + `ulaq cron`), bağlam sıkıştırma + model fallback zinciri,
> stdio MCP istemcisi ve Telegram gateway'i (`ulaq gateway`).

## Gereksinimler

- [Bun](https://bun.sh) ≥ 1.4 (SQLite/FTS5 `bun:sqlite` üzerinden gelir)
- OpenAI uyumlu bir model uç noktası: yerel llama-server, Ollama, LM Studio veya BYOK
- Opsiyonel: MCP sunucusu komutu (stdio), Telegram bot token'ı

## Kurulum

```bash
cd ~/Desktop/ulaq
bun install
cp .env.example .env          # ULAQ_API_KEY (ve gerekirse ULAQ_TELEGRAM_TOKEN) buraya
bun run build                 # React arayüzünü packages/ui/dist'e derler
cd packages/cli && bun link   # `ulaq` komutunu PATH'e ekler (opsiyonel; alternatif: bun run ulaq)
```

İlk çalıştırmada `~/.ulaq/config.yaml` varsayılan içerikle oluşturulur. Örnek:

```yaml
base_url: http://localhost:8080/v1
model: local
api_key: ${ULAQ_API_KEY}     # .env dosyasından genişletilir
learning: true               # tur sonrası arka plan öğrenme incelemesi (false kapatır)

# Opsiyonel: birden fazla model (UI/CLI model seçicide görünür)
# models:
#   - id: llama
#     label: Yerel llama-server
#     base_url: http://localhost:8080/v1
#     model: qwen3-8b
#   - id: ollama
#     label: Ollama (qwen2.5)
#     base_url: http://localhost:11434/v1
#     model: qwen2.5
#   - id: gpt-4o-mini
#     label: OpenAI gpt-4o-mini
#     base_url: https://api.openai.com/v1
#     api_key: ${OPENAI_API_KEY}
#     model: gpt-4o-mini
# port: 4317
# max_turns: 25                  # ana agent tur bütçesi
# subagent_max_turns: 15         # alt agent tur bütçesi
# terminal_timeout_ms: 30000     # terminal komutu varsayılan zaman aşımı (1000-120000)
# approval_mode: ask             # ask | auto | deny
# context_limit: 8192            # yaklaşık token sınırı; sıkıştırma eşiği altında tetiklenir
# compaction_threshold: 0.75
# fallback:                      # ana model hata/limit verirse sırayla denenecek model id'leri
#   - ollama
#   - gpt-4o-mini
# mcp_servers:                   # başlangıçta bağlanılır; bağlanamayan loglanır, atlanır
#   - name: dosyalar
#     command: npx
#     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
# telegram:
#   token: ${ULAQ_TELEGRAM_TOKEN}
#   allowed_users: [123456789]
# search_url: http://localhost:8888   # opsiyonel SearXNG (yoksa DuckDuckGo HTML)
# browser: none                  # opsiyonel tarayıcı aracı: none | cloakbrowser
# browser_headless: false        # tarayıcı penceresi görünmez olsun mu
```

`api_key` koda gömülmez. `config.yaml` içinde `${DEGISKEN}` olarak referans edilir ve
`.env` (veya kabuk ortamı) üzerinden genişletilir. Anahtar boşsa `Authorization` başlığı
gönderilmez; yerel sunucular (llama-server, Ollama, LM Studio) böyle çalışır.

### Sağlayıcı örnekleri

| Sağlayıcı | base_url | model |
| --- | --- | --- |
| llama-server | `http://localhost:8080/v1` | sunucudaki model adı |
| Ollama | `http://localhost:11434/v1` | `qwen2.5`, `llama3.2` vb. |
| LM Studio | `http://localhost:1234/v1` | yüklü modelin adı |
| OpenAI / uyumlu bulut | `https://api.openai.com/v1` | `gpt-4o-mini` vb. |

## Çalıştırma

```bash
ulaq                        # interaktif sohbet (core sunucusu yoksa kendisi başlatır)
ulaq "projeyi özetle" --once # tek seferlik istem
ulaq serve                  # core sunucusunu başlat: http://127.0.0.1:4317
ulaq sessions               # kayıtlı oturumlar
ulaq search bun sqlite      # oturumlarda FTS5 araması
ulaq config                 # çözümlenmiş yapılandırma (anahtar maskeli)
ulaq chat -m ollama -s <id> # model/oturum seçimi
ulaq chat --yes             # terminal onayını otomatikleştir (dikkat)

ulaq cron list                           # zamanlanmış görevleri listele
ulaq cron add "her gun 09:00" "Günlük özet çıkar" --name sabah
ulaq cron add 30dk --script "echo durum" --name ping
ulaq cron remove <id>

ulaq gateway                # Telegram gateway'ini başlat (config: telegram.token + allowed_users)
```

Arayüz: `bun run build` sonrası `ulaq serve` çalışırken `http://127.0.0.1:4317`
adresini açın. Geliştirme için iki terminal:

```bash
bun run serve   # core, 4317
bun run dev     # vite, 5173 ( /api → 4317 proxy )
```

Sohbet içi komutlar: `/help`, `/new`, `/sessions`, `/session <id>`, `/search <sorgu>`,
`/model [id]`, `/auto`, `/exit`.

## Faz 2 özellikleri

### 1. Öğrenme döngüsü + curator (`learning.ts`, `curator.ts`)

- Her tur bittikten sonra, yanıtı geciktirmeden arka planda kısa ve toolsuz bir review
  çağrısı yapılır: "bu turda hatırlanacak gerçek var mı, yeni skill yazılmalı mı, var olan
  skill düzeltilmeli mi?". Modelden JSON action listesi istenir (`user_add`,
  `user_rewrite`, `skill_create`, `skill_update`); sonuçlar `~/.ulaq/MEMORY.md`,
  `~/.ulaq/USER.md` veya `skills/` altındaki `SKILL.md` dosyalarına uygulanır.
- Review hataları sessizce `~/.ulaq/logs/ulaq.log` dosyasına yazılır; ana cevabı etkilemez.
- `learning: false` (veya `"false"`, `0`) ile tamamen kapatılabilir.
- Curator: 30 gündür kullanılmayan skill'leri `skills/.archive/` altına taşır;
  `skill_view` çağrıları `~/.ulaq/skill-usage.json` sayacına yazılır. Yeni düzenlenen
  dosyalar (mtime güncel) arşivlenmez.

### 2. Subagent (`subagent.ts`, `roles.ts`, `skills/roles/`)

- `delegate_task` tool'u ana agent'ın alt agent doğurmasını sağlar. Alt agent'ın kendi
  izole context'i ve **15 turluk** bütçesi vardır; sonucu özet olarak ana agent'a döner.
  Ana oturumun mesaj geçmişi alt agent'ın context'ine karışmaz.
- `tasks: [{role, task, label?}]` ile en fazla **4** görev paralel çalışır (tek
  `role`+`task` da kabul edilir; 4'ten fazlası reddedilir).
- Hazır roller `skills/roles/` altında Markdown dosyalarıdır: frontmatter
  `name`, `description`, `tools` (virgülle izinli tool adları) + gövde sistem promptu.
  - `kodcu`: dosya okuma/yazma + terminal
  - `testci`: test yazma/çalıştırma (dosya + terminal)
  - `hata-avcisi`: dosya okuma + web arama (yazamaz)
  - `arastirmaci`: web arama + dosya okuma + salt-okur tarayıcı (`browser_open`,
    `browser_read`)
  - `elestirmen`: yalnızca okur (dosya yazamaz, terminal çalıştıramaz)
- Roller `~/.ulaq/skills/roles/` veya proje `skills/roles/` altına konan dosyalarla
  ezilebilir/genişletilebilir (aynı ad → kullanıcı tanımı kazanır).
- UI'da alt agent kartı gösterilir: rol, görev, durum (çalışıyor / bitti / hata), son adım
  ve açılır özet. CLI olayları `[alt-agent:rol]` satırlarıyla yazar.
- Alt agent'lar terminal onayını ana oturumdan miras alır: oturum izni yoksa terminal
  isteği reddedilir.

### 3. Cron (`cron.ts`)

- Zamanlanmış görevler `~/.ulaq/cron.json` dosyasında tutulur; `cron` tool'u
  (`list`/`add`/`remove`) ve CLI (`ulaq cron ...`) aynı depoyu kullanır.
- Zamanlama biçimleri: `"30dk"`, `"45 dk"`, `"2s"`, `"1sa"`, `"1g"`,
  `"her gun 09:00"`, `"her gün 09:30"` veya 5 alanlı cron ifadesi (`"*/15 * * * *"`,
  `"0 9 * * 1-5"`).
- **Prompt modu**: görev, normal agent döngüsünden geçer (25 tur, aynı tool'lar, onay
  gerektiren tool'lar otomatik reddedilir); sonuç `Cron: <ad>` başlıklı oturum olarak
  kaydedilir.
- **Script modu**: tokensızdır; komut `bash -lc` ile çalıştırılır (60 sn zaman aşımı),
  çıktı (`exit_code`, stdout, stderr) oturum olarak kaydedilir.
- Sunucu (`ulaq serve` / CLI gömülü sunucu) açılışta zamanlayıcıyı başlatır (30 sn'de bir
  kontrol). `next_run`, `last_run`, `last_status`, `last_error`, `session_id` alanları
  güncellenir.

### 4. Bağlam sıkıştırma + model fallback (`context.ts`, `config.ts`, `agent.ts`)

- Tahmini token (~4 karakter = 1 token + mesaj yükü) `context_limit * compaction_threshold`
  eşiğini geçince eski turlar kısa ve toolsuz bir özet çağrısıyla özetlenir. Sistem
  promptu ve hafıza (MEMORY/USER) sabit kalır; en yeni 6 mesaj korunur; kesim noktası
  assistant tool_calls + tool sonucu ikilisini ortadan bölmez.
- Özet çağrısı başarısız olursa eski turlar özetsiz çıkarılır, sohbet devam eder; olay
  akışına `context_compacted` olayı düşer.
- `fallback` listesi: ana model (ör. 429/500/ağ hatası) hata verirse sıradaki model
  denenir; aynı uç nokta/tekrar eden kayıtlar zincirden elenir. Başarısız denemeden kalan
  metin/tool çağrıları atılır.
- `model_fallback` olayı yayılır; UI'da "Yedek modele geçildi: ana → yedek" notu, CLI'da
  `[model] ana → yedek` satırı gösterilir.

### 5. MCP istemcisi (`mcp.ts`)

- `mcp_servers` listesi (veya ad→tanım eşlemesi) her sunucu için `command`, `args`,
  opsiyonel `env`, `cwd` alır. Başlangıçta stdio üzerinden newline-delimited JSON-RPC 2.0
  ile bağlanılır: `initialize` → `notifications/initialized` → `tools/list`.
- Tool'lar agent'a `mcp__<sunucu>__<tool>` adıyla eklenir; `tools/call` sonuçlarındaki
  `content` metinleri (görsel/kaynak yer tutucularıyla) ve `isError` aktarılır.
- Bağlanamayan, zaman aşımına uğrayan veya çöken sunucu agent'ı düşürmez: `[mcp]`
  bileşeniyle loglanır, `/api/config` yanıtındaki `mcp` durumlarında `ok: false` olarak
  görünür ve atlanır. MCP tool'ları chat ve cron prompt görevlerinde kullanılabilir.

### 6. Tarayıcı aracı (`browser.ts`)

- Opsiyoneldir; `config.yaml` içinde `browser: cloakbrowser` seçilene kadar tool'lar modele
  görünmez (varsayılan `none`).
- Araçlar: `browser_open` (onaysız), `browser_read`, `browser_click`, `browser_type`
  (`ask` modunda onay ister), `browser_screenshot`.
- Lisans anahtarı yalnızca `CLOAKBROWSER_LICENSE_KEY` ortam değişkeninden okunur; config
  dosyasına ve arayüze yazılmaz. Anahtar yoksa anlaşılır bir hata döner.
- CloakBrowser `humanize: true` ile açılır; `headless` ayarı `browser_headless` alanından
  gelir (varsayılan `false`).
- Her bot/oturum için ayrı tarayıcı context'i tutulur; oturum kapanınca context kapatılır.
- Ekran görüntüleri `~/.ulaq/screenshots/` altına kaydedilir ve mesajda gösterilir.
- `browser_screenshot` ayrı bir izindir: `browser_screenshot_enabled: false` (arayüzde
  Agent sekmesindeki "Ekran görüntüsü" anahtarı) iken tool registry'ye hiç eklenmez ve
  model onu görmez.
- Paket kurulu değilse `bun add cloakbrowser` çalıştırın.

### 7. Telegram gateway (`telegram.ts`)

- `config.yaml` içinde `telegram.token` (`${ULAQ_TELEGRAM_TOKEN}`) ve
  `telegram.allowed_users` (kullanıcı id listesi) gerekir. `ulaq gateway` ile başlar.
- Uzun polling (`getUpdates`) ile çalışır. **İzinsiz kullanıcıların mesajları ve callback
  sorguları tamamen yok sayılır** (cevap gönderilmez).
- Gelen metin mesajı aynı core agent döngüsüne verilir (MCP tool'ları dahil); cevap
  Telegram'a döner. Sohbet başına oturum `~/.ulaq/telegram-sessions.json` eşlemesiyle
  korunur; uzun cevaplar 4000 karakterlik parçalara bölünür.
- Onay gerektiren tool çağrıları Telegram'da inline butonlarla sorulur:
  `✅ Onayla` / `❌ Reddet` (`approve:<onay-id>` / `deny:<onay-id>` callback verisi).
  Butona basılınca onay mesajı düzenlenir ("✅ Onaylandı: ..." / "❌ Reddedildi: ...")
  ve agent akışı devam eder.

### 8. Arayüz efektleri ve bot avatar çeşitliliği (`components/effects.tsx`)

- Görsel katman Libraries.dev paketleriyle zenginleştirilir: `thinking-orbs` (durum
  orb'ları), `bot-avatars` (bot gövdeleri), `border-beam` (composer/arama/onay
  ışıkları), `metal-fx` (logo, gönder halkası, model rozeti), `distortion-waves`
  (yeni sohbet / bot / ayarlar geçişlerinde dalga), `img-fx` (ekran görüntüsünü
  mozaikten çözerek gösteren `ProgressiveImage`), `liquid-gooey` (composer "+" menüsü
  ve sol paneldeki bot avatar grubu), `voice-glow` / `voice-ring` (mikrofonla görsel
  ses tepkisi). Efektler yalnızca sekme arka plana düşünce (`document.hidden`) duraklar;
  hepsi varsayılan gökkuşağı paletini (`colorful`/`chromatic`) ve `strength: 1` kullanır:
  composer beam'i her zaman akar, aktif bot kartı ile onay kartı sürekli pulse yapar,
  arama kutusu line beam'i sabit durur. WebGL/Web Audio yoksa bileşenler sade içeriğe
  düşer ve testler yetenek gerektirmez.
- `+` menüsü `liquid-gooey` ile damla damla ayrılır: seçenek butonları `Liquid.Item`
  ölçek/konum geçişiyle açılırken jöle bağı görünür (blur 6, contrast 18, görünür
  `surface-2` dolgu + gölge). Sol paneldeki bot grubu da aynı goo ile birleşir; seçili
  bot hafifçe dışa kayarak jöle bağını gerer.
- Metal gönder butonu `chromatic` metal halka + cursor reflection ile parlar; fare
  yaklaşınca sayfa üstü parıltı ve halka catch-light'ı imleci takip eder. Model rozeti
  ve logo da güçlendirilmiş chromatic metal kullanır.
- Ekran görüntüleri renkli, iri pikselli (pixelScale 2.6-3.2) mozaikten çözülür;
  mikrofon açıkken `voice-glow` composer'ın altından gökkuşağı ışınını sessizken de
  görünür tutacak şekilde yükseltir (idle 0.45).
- Bot profilleri `bot-avatars`'ın **18 gövdesini** (`clover`, `flower`, `puddle`… ) ve
  **5 yüzeyini** (`fabric` = Kürklü, `plastic` = Parlak, `crisp`, `smooth`, `flat`)
  destekler; eski profillerde yüzey `fabric`'e düşer. Ayarlar > Botlar sekmesinde
  canlı avatar önizlemesi, gövde/yüzey seçimi ve hazır renk paleti bulunur.
- Composer'daki mikrofon butonu yalnızca görsel dinleme efektini açar; ses hiçbir yere
  gönderilmez ve transkripsiyon yapılmaz. İzin reddedilirse `toast` bildirimi çıkar,
  sekme arka plana düşünce dinleme kendiliğinden durur.

## Mimari

```
packages/core   Agent döngüsü, provider, tool'lar, skill'ler, hafıza, SQLite+FTS5,
                öğrenme/curator, subagent+roller, cron, bağlam sıkıştırma, MCP, Telegram,
                HTTP/SSE sunucusu
packages/ui     React + Vite arayüzü (core'a localhost HTTP/SSE ile bağlanır)
packages/cli    `ulaq` komutu (chat/serve/sessions/search/config/cron/gateway)
```

- **Agent döngüsü** (`core/src/agent.ts`): sistem promptu kur → bağlam sıkıştır (gerekirse)
  → modele sor (streaming, fallback zinciriyle) → tool çağrılarını çalıştır (onay
  gerekiyorsa kullanıcıya sor, `remember` ile oturum izni ver) → sonuçları modele geri
  ver → bitene kadar tekrarla. Tur bütçesi **25**; subagent'lar için **15**.
- **Provider** (`core/src/provider.ts`): tek arayüz, OpenAI uyumlu
  `POST {base_url}/chat/completions`, `stream: true`. SSE'den metin, `reasoning_content`
  (llama-server/DeepSeek/vb.) ve parçalı `tool_calls` toplanır. `stream` isteğine JSON
  dönen sunucular için non-stream geri dönüş vardır.
- **Tool'lar** (`core/src/tools/`, `subagent.ts`, `cron.ts`, `mcp.ts`): `terminal` (her
  çağrıda onay ister), `read_file`, `write_file`, `list_files`, `web_search`, `memory`,
  `skill_view`, `delegate_task`, `cron` ve MCP tool'ları (`mcp__...`). Onaylar UI/CLI'da
  kart, Telegram'da inline buton olarak çıkar; "Bu oturumda hep onayla" yalnız o
  oturumun tool adını serbest bırakır.
- **Skill'ler** (`core/src/skills.ts`, `roles.ts`): `~/.ulaq/skills/` ve çalışma
  klasöründeki `skills/` altındaki `.md` dosyaları. Frontmatter: `name`, `description`.
  Sistem promptunda yalnızca ad + açıklama gider; tam metin `skill_view(name)` ile açılır.
  Alt agent rolleri `skills/roles/` altındadır.
- **Hafıza** (`core/src/memory.ts`): `~/.ulaq/MEMORY.md` (2200 karakter) ve
  `~/.ulaq/USER.md` (1375 karakter). Her çalıştırmada sistem promptuna gömülür.
  `memory` tool'u `read/add/replace/remove/rewrite` destekler; sınır aşılırsa yazma
  reddedilir ve modelin `rewrite` ile özetleyip sıkıştırması gerekir.
- **Oturumlar** (`core/src/sessions.ts`): `~/.ulaq/ulaq.db` SQLite (WAL) + FTS5.
  Mesajlar (reasoning, tool çağrıları, multimodal içerik dahil) saklanır; arama önek
  eşleşmeli FTS5 (`kedi` → `kediler`).
- **Sunucu API'si** (`core/src/server.ts`, `127.0.0.1:4317`):
  - `GET /api/health`, `GET/PATCH/PUT /api/config` (fallback, bağlam, agent ayarları,
    modeller, MCP ve güvenli Telegram durumu — anahtar değerleri asla dönmez),
    `GET /api/models`, `POST /api/config/models/test`
  - `GET/PUT/PATCH /api/memory`, `GET /api/skills`, `GET/PUT/PATCH /api/skills/:name`
  - `GET /api/cron`, `DELETE /api/cron/:id`
  - `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`
  - `GET /api/search?q=`
  - `POST /api/chat` → SSE olayları (`session`, `turn_start`, `text_delta`,
    `reasoning_delta`, `tool_call_start`, `approval_request`, `approval_resolved`,
    `tool_result`, `turn_end`, `subagent_start`, `subagent_progress`, `subagent_done`,
    `model_fallback`, `context_compacted`, `done`, `error`)
  - `POST /api/approvals/:id` (`{ approved, remember? }`)
- **Arayüz** (`packages/ui`): sidebar (yeni sohbet, FTS arama, oturum geçmişi),
  karşılama + 4 öneri kartı, streaming cevap, açılır reasoning, tool kartları
  (durum, çıktı, onay butonları), subagent kartları (rol/görev/durum/özet), model
  fallback notu, bağlam sıkıştırma notu, model seçici, görsel ekleme (data URL ile multimodal), `write_file`
  için artifact paneli. Ayarlar paneli sekmeleri: **Genel, Botlar, Modeller, Agent, MCP, Hafıza,
  Zamanlanmış, Gateway**; değişiklikler `PATCH /api/config` ile `config.yaml`'a yorumları ve
  `${ENV}` referanslarını koruyarak yazılır ve sunucu yeniden başlatılmadan uygulanır.
  Tasarım tokenları `DESIGN.md` içinde.

## Test

```bash
bun run test        # core + cli + ui
bun run typecheck   # tsc --noEmit (tüm paketler)
bun run build       # UI üretim derlemesi
```

Güncel: **390 test** (core 251, cli 32, ui 107) — `bun run typecheck` ve `bun run build` temiz.

Testler gerçek `bun:sqlite` veritabanı, gerçek HTTP/SSE sunucusu, SSE taklidi yapan
yerel bir mock sağlayıcı, stdio konuşan yerel bir mock MCP sunucusu, sahte Telegram API
ve yerel HTTP Bot API taklidi kullanır; dış ağ veya API anahtarı gerekmez.

Faz 2 commit'leri: `b1128ab` (öğrenme), `2def92d` (subagent), `d31c796` (cron),
`7a4fd7b` (context+fallback), `87044cf` (MCP), `baeee13` (Telegram gateway).

## Dosya düzeni

```
~/.ulaq/
├── config.yaml             # base_url, api_key, model, models[], port, fallback, mcp_servers, telegram...
├── MEMORY.md               # agent'ın kalıcı notları (2200 karakter)
├── USER.md                 # kullanıcı profili (1375 karakter)
├── ulaq.db                 # SQLite oturumlar + FTS5 indeksi
├── cron.json               # zamanlanmış görevler
├── skill-usage.json        # skill kullanım sayaçları (curator için)
├── telegram-sessions.json  # Telegram sohbeti → Ulaq oturumu eşlemesi
├── logs/ulaq.log           # arka plan öğrenme, curator, MCP, Telegram hata kayıtları
├── skills/*.md             # global skill'ler
└── skills/roles/*.md       # kullanıcı tanımlı alt agent rolleri (varsayılanlar repo/skills/roles)
```
