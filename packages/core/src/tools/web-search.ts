// 【entity-MIT¦canonical_name=MIT】
// Kaynak notu: Görsel arama modu ve yapısal sonuç/küçük resim alanları
// deepseek-harness packages/web/tool-web/src/search.ts ve
// packages/web/web-deepseek-api/src/search.ts dosyalarındaki fikirlerden uyarlandı.
import type { ToolDef, ToolResult, WebSearchItem } from "../types";

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebImageHit {
  title: string;
  /** Kaynak sayfa URL'si. */
  url: string;
  /** Tam görsel URL'si (http/https). */
  imageUrl: string;
  /** Küçük resim URL'si (http/https). */
  thumbnailUrl: string;
  width?: number;
  height?: number;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function normalizeUrl(href: string): string {
  let url = decodeEntities(href.trim());
  try {
    const u = new URL(url, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) url = decodeURIComponent(uddg);
  } catch {
    /* göreli/bozuk link olduğu gibi kalır */
  }
  return url;
}

/** Yalnızca http(s) URL'sini döndürür; javascript:/data:/file: gibi şemaları reddeder. */
export function httpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  try {
    const u = new URL(text);
    return u.protocol === "http:" || u.protocol === "https:" ? text : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const rounded = Math.round(n);
  return rounded > 0 ? rounded : undefined;
}

/** DuckDuckGo HTML sonuç sayfasını ayrıştırır. */
export function parseDuckDuckGoHtml(html: string, limit = 5): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*>[\s\S]*?<\/a>/g;
  const matches = [...html.matchAll(linkRe)];
  for (let i = 0; i < matches.length && hits.length < limit; i++) {
    const m = matches[i];
    const tag = m[0];
    const openTagEnd = tag.indexOf(">");
    const openTag = tag.slice(0, openTagEnd + 1);
    const hrefMatch = /href="([^"]+)"/.exec(openTag);
    if (!hrefMatch) continue;
    const title = stripTags(tag.slice(openTagEnd + 1).replace(/<\/a>$/, ""));
    const regionEnd = i + 1 < matches.length ? matches[i + 1].index! : html.length;
    const region = html.slice(m.index! + tag.length, regionEnd);
    const snipMatch =
      /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/.exec(region);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : "";
    const url = normalizeUrl(hrefMatch[1]);
    if (title && url) hits.push({ title, url, snippet });
  }
  return hits;
}

function imageHitFromRaw(raw: unknown): WebImageHit | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const title = stripTags(String(r.title ?? "")).trim();
  const url = httpUrl(r.url ?? r.source_url);
  const imageUrl = httpUrl(
    r.img_src ?? r.image_url ?? r.imageUrl ?? r.image ?? r.contentUrl,
  );
  if (!title || !url || !imageUrl) return null;
  const thumbnailUrl =
    httpUrl(r.thumbnail_src ?? r.thumbnail_url ?? r.thumbnailUrl ?? r.thumbnail) ?? imageUrl;
  const width = positiveInt(r.width);
  const height = positiveInt(r.height);
  return {
    title,
    url,
    imageUrl,
    thumbnailUrl,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** SearXNG ve DuckDuckGo görsel arama JSON sonuçlarını ortak biçime çevirir. */
export function parseImageSearchResults(json: unknown, limit = 5): WebImageHit[] {
  const list =
    json && typeof json === "object" && Array.isArray((json as { results?: unknown }).results)
      ? ((json as { results: unknown[] }).results)
      : [];
  const hits: WebImageHit[] = [];
  for (const raw of list) {
    if (hits.length >= limit) break;
    const hit = imageHitFromRaw(raw);
    if (hit) hits.push(hit);
  }
  return hits;
}

export async function webSearch(
  query: string,
  opts: { limit?: number; searchUrl?: string } = {},
): Promise<WebSearchHit[]> {
  const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
  const signal = AbortSignal.timeout(15000);

  if (opts.searchUrl) {
    const base = opts.searchUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/search?q=${encodeURIComponent(query)}&format=json`, {
      headers: { accept: "application/json" },
      signal,
    });
    if (!res.ok) throw new Error(`Arama servisi hatası ${res.status}`);
    const json = (await res.json()) as any;
    return (json.results ?? []).slice(0, limit).map((r: any) => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: String(r.content ?? r.snippet ?? ""),
    }));
  }

  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
      accept: "text/html",
    },
    signal,
  });
  if (!res.ok) throw new Error(`DuckDuckGo hatası ${res.status}`);
  return parseDuckDuckGoHtml(await res.text(), limit);
}

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

export async function webSearchImages(
  query: string,
  opts: { limit?: number; searchUrl?: string } = {},
): Promise<WebImageHit[]> {
  const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
  const signal = AbortSignal.timeout(15000);

  if (opts.searchUrl) {
    const base = opts.searchUrl.replace(/\/+$/, "");
    const res = await fetch(
      `${base}/search?q=${encodeURIComponent(query)}&format=json&categories=images`,
      { headers: { accept: "application/json" }, signal },
    );
    if (!res.ok) throw new Error(`Arama servisi hatası ${res.status}`);
    return parseImageSearchResults(await res.json(), limit);
  }

  const page = await fetch(
    `https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`,
    {
      headers: { "user-agent": BROWSER_UA, accept: "text/html" },
      signal,
    },
  );
  if (!page.ok) throw new Error(`DuckDuckGo görsel arama hatası ${page.status}`);
  const html = await page.text();
  const vqd = /vqd=(?:["'])?([^"'&]+)/.exec(html)?.[1];
  if (!vqd) throw new Error("DuckDuckGo görsel arama belirteci (vqd) bulunamadı");

  const res = await fetch(
    `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${encodeURIComponent(vqd)}&f=,,,&p=1`,
    {
      headers: {
        "user-agent": BROWSER_UA,
        accept: "application/json",
        referer: "https://duckduckgo.com/",
      },
      signal,
    },
  );
  if (res.status === 202) {
    throw new Error(
      "DuckDuckGo görsel arama isteği doğrulama (challenge) ile engellendi; search_url (SearXNG) tanımlayın",
    );
  }
  if (!res.ok) throw new Error(`DuckDuckGo görsel arama hatası ${res.status}`);
  const json = await res.json();
  if (!json || typeof json !== "object" || !Array.isArray((json as { results?: unknown }).results)) {
    throw new Error("DuckDuckGo görsel arama yanıtı beklenen biçimde değil");
  }
  return parseImageSearchResults(json, limit);
}

function webMeta(hits: WebSearchHit[]): WebSearchItem[] {
  return hits.map((h) => ({ title: h.title, url: h.url, snippet: h.snippet }));
}

function imageMeta(hits: WebImageHit[]): WebSearchItem[] {
  return hits.map((h) => ({
    title: h.title,
    url: h.url,
    imageUrl: h.imageUrl,
    thumbnailUrl: h.thumbnailUrl,
    ...(h.width !== undefined ? { width: h.width } : {}),
    ...(h.height !== undefined ? { height: h.height } : {}),
  }));
}

export const webSearchTool: ToolDef = {
  name: "web_search",
  readOnly: true,
  description:
    "Search the web and return the top results (title, url, snippet). Set type=\"image\" to search images by text (or provide image_url when the provider supports image search); image results include title, source page, image URL, thumbnail URL and dimensions when available.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Arama sorgusu" },
      limit: { type: "integer", description: "Sonuç sayısı (1-10, varsayılan 5)" },
      type: {
        type: "string",
        enum: ["web", "image"],
        description: "Arama modu: web (varsayılan) veya image (görsel arama)",
      },
      image_url: {
        type: "string",
        description:
          "Görselle arama için sorgu görseli URL'si (http/https); sağlayıcı desteklemiyorsa net hata döner",
      },
    },
    required: [],
  },
  async execute(args, ctx): Promise<ToolResult> {
    const rawType = String(args.type ?? "").trim().toLowerCase();
    const rawImageUrl = String(args.image_url ?? "").trim();
    const mode =
      rawType === "image" || (!rawType && rawImageUrl)
        ? "image"
        : rawType === "web" || !rawType
          ? "web"
          : null;
    if (!mode) {
      return {
        output: `Geçersiz arama modu: ${rawType}. "web" veya "image" olmalı.`,
        isError: true,
        summary: "geçersiz arama modu",
      };
    }

    if (rawImageUrl) {
      if (mode !== "image") {
        return {
          output: 'image_url yalnızca type="image" ile kullanılabilir.',
          isError: true,
          summary: "geçersiz arama argümanı",
        };
      }
      if (!httpUrl(rawImageUrl)) {
        return {
          output: "Geçersiz görsel URL'si: yalnızca http(s) adresleri kabul edilir.",
          isError: true,
          summary: "geçersiz görsel URL'si",
        };
      }
      return {
        output:
          'Görselle arama (image_url) bu arama sağlayıcısını desteklemiyor. Metinle görsel arama için type="image" ve query kullanın.',
        isError: true,
        summary: "görselle arama desteklenmiyor",
      };
    }

    const query = String(args.query ?? "").trim();
    if (!query) {
      return {
        output: mode === "image" ? "Boş görsel arama sorgusu." : "Boş arama sorgusu.",
        isError: true,
      };
    }
    const limit = Number(args.limit ?? 5) || 5;

    if (mode === "image") {
      try {
        const hits = await webSearchImages(query, {
          limit,
          searchUrl: ctx.config.searchUrl,
        });
        if (hits.length === 0) {
          return {
            output: "Sonuç bulunamadı.",
            summary: "0 sonuç",
            search: { mode: "image", results: [] },
          };
        }
        const output = hits
          .map((h, i) => {
            const lines = [
              `${i + 1}. ${h.title}`,
              `   Kaynak: ${h.url}`,
              `   Görsel: ${h.imageUrl}`,
              `   Küçük resim: ${h.thumbnailUrl}`,
            ];
            if (h.width !== undefined && h.height !== undefined) {
              lines.push(`   Boyut: ${h.width}x${h.height}`);
            }
            return lines.join("\n");
          })
          .join("\n\n");
        return {
          output,
          summary: `${hits.length} görsel: ${query}`,
          search: { mode: "image", results: imageMeta(hits) },
        };
      } catch (err) {
        return {
          output: `Görsel arama başarısız: ${(err as Error).message}`,
          isError: true,
          summary: "görsel arama hatası",
        };
      }
    }

    try {
      const hits = await webSearch(query, {
        limit,
        searchUrl: ctx.config.searchUrl,
      });
      if (hits.length === 0) {
        return { output: "Sonuç bulunamadı.", summary: "0 sonuç" };
      }
      const output = hits
        .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
        .join("\n\n");
      return {
        output,
        summary: `${hits.length} sonuç: ${query}`,
        search: { mode: "web", results: webMeta(hits) },
      };
    } catch (err) {
      return {
        output: `Arama başarısız: ${(err as Error).message}`,
        isError: true,
        summary: "arama hatası",
      };
    }
  },
};
