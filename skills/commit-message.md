---
name: commit-message
description: Yazılan değişiklikler için kısa, gövdesi açıklayıcı bir commit mesajı taslağı hazırla.
---

# Commit mesajı taslağı

1. `terminal` ile `git diff --stat` ve `git diff` çıktısını incele (onay gerekir).
2. Değişikliğin amacını tek cümlede özetle.
3. Şu biçimde bir mesaj yaz:
   - İlk satır: `tür(kapsam): özet` (tür: feat, fix, docs, test, refactor, chore), en fazla 72 karakter.
   - Boş satır.
   - Kısa madde işaretli gövde: ne değişti ve neden.
4. Kullanıcı istemedikçe commit atma; yalnızca taslağı ver.
