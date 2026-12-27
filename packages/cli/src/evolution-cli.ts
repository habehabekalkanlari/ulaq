import { join } from "node:path";
import {
  EvolutionStore,
  approveProposal,
  formatProposalList,
  rejectProposal,
  type EvolutionProposalStatus,
  type UlaqConfig,
} from "@ulaq/core";

export const EVOLUTION_HELP = `ulaq evrim — ders önerileri (onay kuyruğu, ~/.ulaq/ulaq.db)

Kullanım:
  ulaq evrim listele          Ders önerilerini listele (bekleyen + karar verilmiş)
  ulaq evrim onayla <id>      Öneriyi onayla: ders skill dosyasına "## Dersler" altına tarihli madde olarak eklenir
  ulaq evrim reddet <id>      Öneriyi reddet (skill dosyasına dokunulmaz)`;

const STATUSES: EvolutionProposalStatus[] = ["pending", "approved", "rejected"];

export async function runEvolutionCli(
  config: UlaqConfig,
  rest: string[],
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): Promise<number> {
  const sub = rest[0] ?? "listele";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    log(EVOLUTION_HELP);
    return 0;
  }
  const store = new EvolutionStore(join(config.home, "ulaq.db"));
  try {
    if (sub === "listele" || sub === "list" || sub === "liste") {
      const wanted = rest[1]?.trim() as EvolutionProposalStatus | undefined;
      const proposals = wanted && STATUSES.includes(wanted)
        ? store.listProposals(wanted)
        : store.listProposals();
      log(formatProposalList(proposals));
      return 0;
    }
    if (sub === "onayla" || sub === "approve") {
      const id = rest[1]?.trim();
      if (!id) {
        err("Kullanım: ulaq evrim onayla <id>");
        return 1;
      }
      const res = approveProposal(store, id);
      if (!res.ok) {
        err(`Hata: ${res.message}`);
        return 1;
      }
      if (res.applied) log(`Öneri onaylandı: ${id} — ${res.message}`);
      else log(`Öneri onaylandı ama eklenmedi: ${res.message}`);
      return 0;
    }
    if (sub === "reddet" || sub === "reject") {
      const id = rest[1]?.trim();
      if (!id) {
        err("Kullanım: ulaq evrim reddet <id>");
        return 1;
      }
      const res = rejectProposal(store, id);
      if (!res.ok) {
        err(`Hata: ${res.message}`);
        return 1;
      }
      log(`Öneri reddedildi: ${id}`);
      return 0;
    }
    err(`Bilinmeyen evrim komutu: ${sub}. Alt komutlar: listele, onayla, reddet`);
    return 1;
  } finally {
    store.close();
  }
}
