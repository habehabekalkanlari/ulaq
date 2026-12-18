---
name: kod-inceleme
description: Değişiklikleri hata odaklı incele; güvenlik, doğruluk ve test boşluklarını raporla.
---

# Kod inceleme rehberi

Bir değişikliği veya dosyayı incelerken:

1. Önce `git status` ve `git diff` ile değişen dosyaları listele (gerekiyorsa `list_files` kullan).
2. Her değişikliği doğruluk açısından oku: sınır durumları, hata yolları, yarış koşulları.
3. Güvenlik kontrolü yap: komut enjeksiyonu, yol kaçışı, gizli bilgilerin loglanması.
4. Testlere bak: yeni davranışın testi var mı, testler gerçekten iddia ediyor mu?
5. Bulguları önem sırasına göre (Blocker / Yüksek / Orta / Nit) ve dosya:satır referansıyla yaz.

Sadece görünen kodu yorumla; okumadığın dosya hakkında iddia üretme.
