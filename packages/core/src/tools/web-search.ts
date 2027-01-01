import type { ToolDef, ToolResult } from "../types";

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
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

export const webSearchTool: ToolDef = {
  name: "web_search",
  readOnly: true,
  description: "Search the web and return the top results (title, url, snippet).",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Arama sorgusu" },
      limit: { type: "integer", description: "Sonuç sayısı (1-10, varsayılan 5)" },
    },
    required: ["query"],
  },
  async execute(args, ctx): Promise<ToolResult> {
    const query = String(args.query ?? "").trim();
    if (!query) return { output: "Boş arama sorgusu.", isError: true };
    try {
      const hits = await webSearch(query, {
        limit: Number(args.limit ?? 5) || 5,
        searchUrl: ctx.config.searchUrl,
      });
      if (hits.length === 0) return { output: "Sonuç bulunamadı.", summary: "0 sonuç" };
      const output = hits
        .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
        .join("\n\n");
      return { output, summary: `${hits.length} sonuç: ${query}` };
    } catch (err) {
      return {
        output: `Arama başarısız: ${(err as Error).message}`,
        isError: true,
        summary: "arama hatası",
      };
    }
  },
};
