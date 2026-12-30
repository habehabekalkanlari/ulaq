import { join } from "node:path";
import {
  MemoryFactStore,
  formatFactList,
  formatFactLine,
  recallFacts,
  type UlaqConfig,
} from "@ulaq/core";

export const MEMORY_HELP = `ulaq hafiza — zamanlı hafıza (memory_facts, ~/.ulaq/ulaq.db)

Kullanım:
  ulaq hafiza listele          Kayıtlı bilgileri listele (active + superseded)
  ulaq hafiza ara <sorgu>      Kelime eşleşmesiyle ilgili active bilgileri getir (en fazla 10)
  ulaq hafiza unut <id>        Bilgiyi silmeden superseded yap (geçerliliğini kapat)`;

export async function runMemoryCli(
  config: UlaqConfig,
  rest: string[],
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  const sub = rest[0] ?? "listele";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    log(MEMORY_HELP);
    return 0;
  }
  const store = new MemoryFactStore(join(config.home, "ulaq.db"));
  try {
    if (sub === "listele" || sub === "list" || sub === "liste") {
      log(formatFactList(store.listFacts()));
      return 0;
    }
    if (sub === "ara" || sub === "search") {
      const query = rest.slice(1).join(" ").trim();
      if (!query) {
        err("Kullanım: ulaq hafiza ara <sorgu>");
        return 1;
      }
      const hits = recallFacts(store, query, 10);
      if (hits.length === 0) {
        log("Eşleşen bilgi yok.");
        return 0;
      }
      log(hits.map((f, i) => `${i + 1}. ${formatFactLine(f)}`).join("\n"));
      return 0;
    }
    if (sub === "unut" || sub === "forget") {
      const id = rest[1]?.trim();
      if (!id) {
        err("Kullanım: ulaq hafiza unut <id>");
        return 1;
      }
      const fact = store.supersedeFact(id);
      if (!fact) {
        err(`Hata: Bilgi bulunamadı: ${id}`);
        return 1;
      }
      log(`Unutuldu: ${fact.id} — superseded yapıldı (silinmedi).`);
      return 0;
    }
    err(`Bilinmeyen hafiza komutu: ${sub}. Alt komutlar: listele, ara, unut`);
    return 1;
  } finally {
    store.close();
  }
}
