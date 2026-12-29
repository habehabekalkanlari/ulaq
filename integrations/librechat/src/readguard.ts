/**
 * Okuma koruması (allowlist'in tersi): sır taşıyan dosyalar hem read_file hem
 * list_files yüzeyinden gizlenir.
 *
 * Neden burada: Ulaq'ın kendi `read_file` aracı workspace sınırını bilir ama
 * dosya adı bazlı bir sır filtresi yoktur. Köprü bu filtreyi kendi katmanında
 * uygular; `packages/core` değiştirilmez.
 *
 * Kural listesi TEK yerde tutulur; testler bu listeyi doğrudan doğrular.
 */

/** Tam ad eşleşmesi (uzantı dâhil). */
const DENY_BASENAME: RegExp[] = [
  /^\.env(\..*)?$/i, // .env, .env.local, .env.production
  /^config\.ya?ml(\..*)?$/i, // config.yaml, config.yaml.yedek.20261227
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pgpass$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^credentials?\.json$/i,
  /^auth\.json$/i,
  /^secrets?\.(json|ya?ml)$/i,
];

/** Uzantı eşleşmesi. */
const DENY_EXT = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];

/**
 * Kelime parçası eşleşmesi: `token` ayrı bir parça olmalı.
 * "tokenizer.ts" eşleşmez, "api_token.json" / "my-token.txt" eşleşir.
 */
const DENY_NAME_PART =
  /(?:^|[-_.])(?:secret|token|credential|privatekey|private_key|apikey|api_key|api-key)s?(?:[-_.]|$)/i;

/** İçine hiç girilmeyen dizinler. */
const DENY_DIRNAME = new Set([".ssh", ".gnupg", ".aws", ".kube"]);

/** Tek bir ad (dizin ya da dosya) hassas mı? */
export function isSensitiveName(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (DENY_DIRNAME.has(name.toLowerCase())) return true;
  if (DENY_BASENAME.some((re) => re.test(name))) return true;
  const lower = name.toLowerCase();
  if (DENY_EXT.some((ext) => lower.endsWith(ext))) return true;
  return DENY_NAME_PART.test(name);
}

/**
 * Mutlak yoldaki HER segment kontrol edilir; böylece `src/.env/../x` gibi
 * oyunlar ve hassas bir dizinin içine girmek de reddedilir.
 */
export function isSensitivePath(absPath: string): boolean {
  return String(absPath)
    .split(/[/\\]+/)
    .filter(Boolean)
    .some((seg) => isSensitiveName(seg));
}

/**
 * list_files çıktısını filtreler. Çıktı satır başına bir göreli yoldur
 * (`src/`, `src/calllog.ts` gibi), bu yüzden satır segmentlerine bakmak yeterli.
 */
export function filterListing(text: string): { output: string; hidden: number } {
  if (!text) return { output: "", hidden: 0 };
  const kept: string[] = [];
  let hidden = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const segments = line.replace(/\/$/, "").split("/");
    if (segments.some((seg) => isSensitiveName(seg))) {
      hidden += 1;
      continue;
    }
    kept.push(line);
  }
  return { output: kept.join("\n"), hidden };
}
