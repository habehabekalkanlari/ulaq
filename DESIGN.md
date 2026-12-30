# Ulaq Arayüz Tasarım Sistemi (DESIGN.md)

Kaynak dil: Vercel chatbot şablonu (solda geçmiş sidebar'ı, ortada karşılama + öneri
kartları, altta composer, sağda artifact paneli). Kod ve görsel dil özgün yazılmıştır.

## Tokenlar (packages/ui/src/styles.css `:root`)

| Rol | Değer |
| --- | --- |
| Zemin | `--bg: #0a0a0b` (üstte %4 beyaz radyal ışık) |
| Yüzeyler | `--surface: #121214`, `--surface-2: #19191c`, `--surface-3: #232327` |
| Kenarlık | `--border: #232327`, güçlü `--border-strong: #36363c` |
| Metin | `--text: #f2f2f3`, ikincil `--text-2: #b3b3bb`, soluk `--text-3: #8b8b95` |
| Vurgu | `--accent: #f5f5f5` / üstü `--accent-text: #0a0a0b` (birincil butonlar) |
| Odak | `--focus: #7aa2ff` |
| Durum | tamam `--ok: #62d38f`, uyarı/onay `--warn: #e8b45c`, hata `--danger: #ff7a7a` |
| Yarıçap | `12px` kart, `8px` kontrol, `16px` composer, `16px 16px 4px 16px` kullanıcı balonu |
| Tipografi | `"Geist", "Inter", ui-sans-serif, system-ui, ...` — taban 14.5px / 1.55 |
| Monospace | `"JetBrains Mono", "Geist Mono", ui-monospace, ...` (tool, akış satırları, çıktı, reasoning, artifact) |

Tek yönlü koyu tema. Renk hiyerarşisi nötr; renk yalnızca durum ve odak için kullanılır.

## Yerleşim

- `.app`: yatay flex — `Sidebar 272px | Main esnek | ArtifactPanel 420px (açıkken)`.
- `.main`: `topbar (48–52px) → chat-scroll (esnek, kaydırmalı) → error-banner → composer`.
- İçerik kolonu: `max-width 780px`, ortalanmış. Karşılama: `max-width 740px`, üstten
  `clamp(20px, 11vh, 110px)` boşluk; öneri kartları 2 sütun (mobilde 1).
- Mesajlar 24px dikey boşluk; kullanıcı sağa yaslı balon, asistan solda 26px "U" avatarı.

## Bileşen durumları

- **Sidebar oturumu**: varsayılan / hover (`surface-2`) / aktif (kenarlık + `aria-current="page"`) / sil butonu hover & focus'ta görünür. Mobil çekmecede başlıktaki × ("Sohbet panelini kapat") ve yeni sohbet/seçim paneli kapatır; menü butonu ve dokunma hedefleri ≥34px.
- **Öneri kartı**: varsayılan / hover (kenarlık güçlenir, 1px yukarı) / active / focus-visible.
- **Composer**: boş (gönder devre dışı, gri) / yazılabilir (beyaz gönder) / streaming (gönder yerine durdur) / disabled (sunucu yok) / görsel ekli (önizleme rozetleri + kaldır) / hata (yükleme hatası).
- **Tool kartı**: `pending` (gri) → `awaiting_approval` (sarı, onay paneli: Onayla / Reddet / Bu oturumda hep onayla) → `running` (mavi nabız) → `done` (yeşil) / `error` / `denied` (kırmızı). Başlığa tıklama çıktıyı açar/kapar (`aria-expanded`); `write_file` tamamlanınca "Dosyayı aç".
- **Tool grubu**: bir asistan cevabında iki ve daha fazla ardışık çağrı tek katlanabilir kartta toplanır; başlıkta durum + adım sayısı + toplam süre ("✓ 5 adım · 12 sn") gösterilir, satır adımlar insan dilli tek cümledir ("Reddit'te aradı: omarchy"), ham JSON/çıktı adımın ikinci tıklamasında açılır. Çalışırken grup açık, sessizce bitince kendiliğinden katlanır; hata varsa açık kalır. Tool'lar arasındaki ara cümleler ana akıştan çekilip ilgili adımın altında küçük not olur.
- **Reasoning**: varsayılan kapalı; "Düşünce" / "Düşünceyi gizle" (`aria-expanded`), monospace gövde, en fazla 280px kaydırmalı.
- **Artifact paneli**: yalnız artifact varken; başlık (dosya adı + yol), Kopyala, kapat (`aria-label="Paneli kapat"`), monospace içerik.
- **Hata banner'ı**: `role="alert"`, kapatma butonu; bağlantı yoksa composer devre dışı.

## Erişilebilirlik ve hareket

- Tüm kontroller klavye ile odaklanabilir; `:focus-visible` 2px `--focus` halkası.
- İkon butonlar `aria-label` taşır (Gönder, Durdur, Görsel ekle, Model seç, Sil: …).
- `prefers-reduced-motion: reduce` tüm animasyon/geçişleri neredeyse sıfırlar.
- Kontrast: `--text` / `--bg` ≈ 17:1, `--text-2` / `--surface` ≈ 8:1, `--text-3` yalnız yardımcı meta için.

## Kırılım noktaları

- `≤1024px`: artifact paneli sağdan kaplama (min(480px, 92vw)).
- `≤860px`: sidebar çekmece (soldan, menü butonu ile), öneri kartları tek sütun,
  composer ipucu gizli, kullanıcı balonu %90 genişlik, artifact tam genişlik.

## Efekt katmanı (Libraries.dev)

Tümü `packages/ui/src/components/effects.tsx` içinde sarmalanır; yalnızca sekme arka plana
düşünce (`document.hidden`) duraklar. `prefers-reduced-motion`, `IntersectionObserver` ve
görünürlük temelli duraklatma yoktur: kullanıcı büyük, renkli, sürekli hareketli efekt
ister. Tüm beam'ler `colorful`, metal `chromatic`, dalga `colorful`, ses `colorful`
paletini kullanır ve `strength: 1`'dir. WebGL/Web Audio yoksa sade içeriğe düşen güvenli
geri dönüşler vardır.

- **Dalga geçişi** (`WaveTransition`, `distortion-waves`): yeni sohbet/bot seçiminde
  merkezden, ayarlar açılırken yatay gökkuşağı dalgası (`reducedMotion="never"`); WebGL
  yoksa sarmalayıcı düz `div`'dir.
- **Ses efektleri** (`voice-glow`, `voice-ring`): mikrofon açıkken composer'ın altından
  gökkuşağı ışın yükselir (idle 0.45, reach 1.8 — sessizken de görünür) ve sağ üstte
  140px colorful dinleme halkası durur. Mikrofon butonu `aria-pressed`, açıkken gökkuşağı
  vurgulu; izin/ses hatası `toast` (`role="status"`) olarak gösterilir.
- **Composer**: border-beam `colorful`/`strength: 1`/`brightness: 1.7`/`glowSize: 2` ile
  her zaman döner. `+` butonu `liquid-gooey` (blur 6, contrast 18, görünür yüzey) ile
  damla damla ayrılan bir ekle menüsü (`role="menu"`) açar; seçenekler `Liquid.Item`
  x/y/scale geçişiyle jöle bağı gererek belirir. Model seçicinin yanında güçlendirilmiş
  `chromatic` metal rozet bulunur. Akış sırasında ipucunun yerini canlı mono satır alır
  (`Working · N tok/s · bağlam %N`, yeşil yanıp sönen nokta); akış bitince ipucu döner.
- **Bot avatarları**: 18 gövde ve 5 yüzey (`fabric` kürklü…`flat`); Ayarlar > Botlar
  formunda canlı önizleme, yüzey seçimi ve hazır renk paleti noktaları (`aria-pressed`).
  Sol paneldeki bot satırları `Liquid.Item`'lardır; seçili bot dışa kayarken goo silueti
  jöle bağını gösterir. Aktif bot kartında `pulse-inner` beam (colorful, strength 1) ve
  arama kutusunda `line` beam her zaman aktiftir.
- **Metal gönder butonu**: `chromatic` MetalFx, 3px halka, `strength: 1`, `glowGain: 1.9`
  ve cursor-light (`spill` + `catchLight`): fare yaklaşınca ışık parlar ve halkada gezer.
- **Görseller**: ekran görüntüleri renkli (7 renkli palet) ve iri pikselli (pixelScale
  2.6/3.2) mozaik iskeletten `img-fx` pixels-organic çözülmesiyle `ProgressiveImage`
  içinde gösterilir; WebGL yoksa doğrudan `<img>`.
- **Toast**: ekranın altında ortalanmış, `role="status"` / `aria-live="polite"`, kapatma
  butonu `Bildirimi kapat` etiketli; ~4 sn sonra kendiliğinden kapanır.

## Test edilebilirlik

Bileşenler rol/erişilebilir ad üzerinden test edilir (`packages/ui/src/test/`):
sidebar seçim/silme/arama, öneri tıklaması, composer gönder/Enter/Shift+Enter/görsel/ekle
menüsü/mikrofon, tool onay butonları, reasoning aç/kapa, artifact paneli aç/kapat, bot
formu (yüzey + renk paleti), dağınık efektlerin WebGL'siz geri dönüşleri ve App uçtan uca
SSE akışı.
