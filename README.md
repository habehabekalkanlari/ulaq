# Ulaq

Ulaq, kendi makinenizde çalışan açık kaynak bir AI agent'tır. Hermes Agent mantığıyla
çalışır: sistem promptu + hafıza + skill'ler → OpenAI uyumlu model → tool çağrıları
(gerekirse kullanıcı onayıyla) → sonuçların modele geri verilmesi → cevap.

Tamamen yerel çalışır: **auth yok, Postgres yok, Vercel/Blob/Redis yok.** Arayüz
Vercel chatbot şablonunun tasarım dilinden esinlenir (solda sohbet geçmişi, ortada
karşılama + öneri kartları, altta multimodal giriş, model seçici, reasoning/tool
bileşenleri, artifact paneli); kodu sıfırdan yazılmıştır.

> Bu depo **Faz 1** kapsamını içerir. Faz 2 (ör. çoklu agent, eklenti sistemi,
> gelişmiş artifact düzenleme) dahil değildir.

## Gereksinimler

- [Bun](https://bun.sh) ≥ 1.4 (SQLite/FTS5 `bun:sqlite` üzerinden gelir)
- OpenAI uyumlu bir model uç noktası: yerel llama-server, Ollama, LM Studio veya BYOK

## Kurulum

```bash
cd ~/Desktop/ulaq
bun install
cp .env.example .env          # ULAQ_API_KEY'i buraya yazın (yerel sunucuda boş kalabilir)
bun run build                 # React arayüzünü packages/ui/dist'e derler
cd packages/cli && bun link   # `ulaq` komutunu PATH'e ekler (opsiyonel; alternatif: bun run ulaq)
```

İlk çalıştırmada `~/.ulaq/config.yaml` varsayılan içerikle oluşturulur. Örnek:

```yaml
base_url: http://localhost:8080/v1
model: local
api_key: ${ULAQ_API_KEY}     # .env dosyasından genişletilir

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
# search_url: http://localhost:8888   # opsiyonel SearXNG (yoksa DuckDuckGo HTML)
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
```

Arayüz: `bun run build` sonrası `ulaq serve` çalışırken `http://127.0.0.1:4317`
adresini açın. Geliştirme için iki terminal:

```bash
bun run serve   # core, 4317
bun run dev     # vite, 5173 ( /api → 4317 proxy )
```

Sohbet içi komutlar: `/help`, `/new`, `/sessions`, `/session <id>`, `/search <sorgu>`,
`/model [id]`, `/auto`, `/exit`.

## Mimari

```
packages/core   Agent döngüsü, provider, tool'lar, skill'ler, hafıza, SQLite+FTS5, HTTP/SSE sunucusu
packages/ui     React + Vite arayüzü (core'a localhost HTTP/SSE ile bağlanır)
packages/cli    `ulaq` komutu (aynı core'a bağlanır; gerekirse süreci içinde başlatır)
```

- **Agent döngüsü** (`core/src/agent.ts`): sistem promptu kur → modele sor (streaming) →
  tool çağrılarını çalıştır (onay gerekiyorsa kullanıcıya sor, `remember` ile oturum
  izni ver) → sonuçları modele geri ver → bitene kadar tekrarla. Tur bütçesi **25**.
- **Provider** (`core/src/provider.ts`): tek arayüz, OpenAI uyumlu
  `POST {base_url}/chat/completions`, `stream: true`. SSE'den metin, `reasoning_content`
  (llama-server/DeepSeek/vb.) ve parçalı `tool_calls` toplanır. `stream` isteğine JSON
  dönen sunucular için non-stream geri dönüş vardır.
- **Tool'lar** (`core/src/tools/`): `terminal` (her çağrıda onay ister), `read_file`,
  `write_file`, `list_files`, `web_search`. Onaylar UI/CLI'da kart olarak çıkar;
  `POST /api/approvals/:id` ile yanıtlanır. "Bu oturumda hep onayla" yalnız o oturumun
  tool adını serbest bırakır.
- **Skill'ler** (`core/src/skills.ts`): `~/.ulaq/skills/` ve çalışma klasöründeki
  `skills/` altındaki `.md` dosyaları. Frontmatter: `name`, `description`. Sistem
  promptunda yalnızca ad + açıklama gider; tam metin `skill_view(name)` tool'u ile açılır.
- **Hafıza** (`core/src/memory.ts`): `~/.ulaq/MEMORY.md` (2200 karakter) ve
  `~/.ulaq/USER.md` (1375 karakter). Her çalıştırmada sistem promptuna gömülür.
  `memory` tool'u `read/add/replace/remove/rewrite` destekler; sınır aşılırsa yazma
  reddedilir ve modelin `rewrite` ile özetleyip sıkıştırması gerekir.
- **Oturumlar** (`core/src/sessions.ts`): `~/.ulaq/ulaq.db` SQLite (WAL) + FTS5.
  Mesajlar (reasoning, tool çağrıları, multimodal içerik dahil) saklanır; arama önek
  eşleşmeli FTS5 (`kedi` → `kediler`).
- **Sunucu API'si** (`core/src/server.ts`, `127.0.0.1:4317`):
  - `GET /api/health`, `GET /api/config`, `GET /api/models`, `GET /api/memory`
  - `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`
  - `GET /api/search?q=`
  - `POST /api/chat` → SSE olayları (`session`, `turn_start`, `text_delta`,
    `reasoning_delta`, `tool_call_start`, `approval_request`, `approval_resolved`,
    `tool_result`, `turn_end`, `done`, `error`)
  - `POST /api/approvals/:id` (`{ approved, remember? }`)
- **Arayüz** (`packages/ui`): sidebar (yeni sohbet, FTS arama, oturum geçmişi),
  karşılama + 4 öneri kartı, streaming cevap, açılır reasoning, tool kartları
  (durum, çıktı, onay butonları), model seçici, görsel ekleme (data URL ile multimodal),
  `write_file` için artifact paneli. Tasarım tokenları `DESIGN.md` içinde.

## Test

```bash
bun run test        # core + cli + ui
bun run typecheck   # tsc --noEmit (tüm paketler)
bun run build       # UI üretim derlemesi
```

Testler gerçek `bun:sqlite` veritabanı, gerçek HTTP/SSE sunucusu ve SSE taklidi yapan
yerel bir mock sağlayıcı kullanır; dış ağ veya API anahtarı gerekmez (`web_search`
fetch'i testte mock'lanır).

## Dosya düzeni

```
~/.ulaq/
├── config.yaml      # base_url, api_key, model, models[], port, search_url
├── MEMORY.md        # agent'ın kalıcı notları (2200 karakter)
├── USER.md          # kullanıcı profili (1375 karakter)
├── ulaq.db          # SQLite oturumlar + FTS5 indeksi
└── skills/*.md      # global skill'ler
```
