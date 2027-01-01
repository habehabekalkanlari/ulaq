import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCodemodeTool } from "../tools/codemode";
import { webSearchTool } from "../tools/web-search";

let ctx: any;
let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  ctx = {
    cwd: process.cwd(),
    sessionId: "s1",
    config: {},
    requestApproval: async () => ({ approved: false }),
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("web_search görsel modu", () => {
  test("metinle görsel arama: başlık, kaynak sayfa, görsel, küçük resim ve boyut döner; tehlikeli URL'ler ayıklanır", async () => {
    let calledUrl = "";
    globalThis.fetch = (async (input: any) => {
      calledUrl = String(input);
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Sevimli Kedi",
              url: "https://example.com/kedi",
              img_src: "https://img.example/kedi.jpg",
              thumbnail_src: "https://img.example/kedi-thumb.jpg",
              width: 800,
              height: 600,
            },
            {
              title: "Zararlı",
              url: "https://evil.example/",
              img_src: "javascript:alert(1)",
              thumbnail_src: "data:image/png;base64,AAA",
            },
            {
              title: "Küçük Resimsiz",
              url: "https://example.com/ikinci",
              img_src: "https://img.example/ikinci.jpg",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as any;

    ctx.config.searchUrl = "http://localhost:8888/";
    const res = await webSearchTool.execute(
      { query: "kedi", type: "image", limit: 5 },
      ctx,
    );

    expect(res.isError).toBeFalsy();
    expect(calledUrl).toBe(
      "http://localhost:8888/search?q=kedi&format=json&categories=images",
    );
    expect(res.search).toEqual({
      mode: "image",
      results: [
        {
          title: "Sevimli Kedi",
          url: "https://example.com/kedi",
          imageUrl: "https://img.example/kedi.jpg",
          thumbnailUrl: "https://img.example/kedi-thumb.jpg",
          width: 800,
          height: 600,
        },
        {
          title: "Küçük Resimsiz",
          url: "https://example.com/ikinci",
          imageUrl: "https://img.example/ikinci.jpg",
          thumbnailUrl: "https://img.example/ikinci.jpg",
        },
      ],
    });
    expect(res.output).toContain("Kaynak: https://example.com/kedi");
    expect(res.output).toContain("Görsel: https://img.example/kedi.jpg");
    expect(res.output).toContain("Küçük resim: https://img.example/kedi-thumb.jpg");
    expect(res.output).toContain("Boyut: 800x600");
    expect(res.output).not.toContain("javascript:");
    expect(res.output).not.toContain("data:");
  });

  test("search_url yokken DuckDuckGo görsel araması vqd alıp sonuçları biçimlendirir", async () => {
    const urls: string[] = [];
    let call = 0;
    globalThis.fetch = (async (input: any) => {
      urls.push(String(input));
      call += 1;
      if (call === 1) {
        return new Response('<html>vqd="4-12345"</html>', {
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "DDG Kedi",
              url: "https://page.example/ddg",
              image: "https://img.example/ddg.jpg",
              thumbnail: "https://img.example/ddg-thumb.jpg",
              width: 640,
              height: 480,
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as any;

    const res = await webSearchTool.execute({ query: "kedi", type: "image" }, ctx);
    expect(res.isError).toBeFalsy();
    expect(urls[0]).toContain("duckduckgo.com/?q=kedi&iax=images&ia=images");
    expect(urls[1]).toContain("duckduckgo.com/i.js?");
    expect(urls[1]).toContain("vqd=4-12345");
    expect(res.search).toEqual({
      mode: "image",
      results: [
        {
          title: "DDG Kedi",
          url: "https://page.example/ddg",
          imageUrl: "https://img.example/ddg.jpg",
          thumbnailUrl: "https://img.example/ddg-thumb.jpg",
          width: 640,
          height: 480,
        },
      ],
    });
  });

  test("görsel URL'siyle arama sağlayıcı desteklemiyorsa net hata verir, sonuç uydurmaz", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as any;
    ctx.config.searchUrl = "http://localhost:8888";
    const res = await webSearchTool.execute(
      { type: "image", image_url: "https://example.com/kedi.jpg" },
      ctx,
    );
    expect(res.isError).toBe(true);
    expect(res.output).toContain("desteklemiyor");
    expect(res.search).toBeUndefined();
    expect(called).toBe(false);
  });

  test("tehlikeli görsel URL'si reddedilir", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as any;
    for (const image_url of ["javascript:alert(1)", "data:image/png;base64,AAA"]) {
      const res = await webSearchTool.execute({ type: "image", image_url }, ctx);
      expect(res.isError).toBe(true);
      expect(res.output).toMatch(/http\(s\)/i);
      expect(res.search).toBeUndefined();
    }
    expect(called).toBe(false);
  });

  test("exec_code içinden görsel arama çağrılır ve yapısal sonuç döner", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "Bun",
              url: "https://bun.sh/",
              img_src: "https://img.example/bun.jpg",
              thumbnail_src: "https://img.example/bun-thumb.jpg",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      )) as any;
    ctx.config.searchUrl = "http://localhost:8888";
    const code = createCodemodeTool([webSearchTool]);
    const res = await code.execute(
      {
        code: 'const r = await tools.web_search({ query: "bun", type: "image", limit: 1 }); return { mode: r.mode, imageUrl: r.results[0].imageUrl, thumbnailUrl: r.results[0].thumbnailUrl };',
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.output).toBe(
      JSON.stringify({
        mode: "image",
        imageUrl: "https://img.example/bun.jpg",
        thumbnailUrl: "https://img.example/bun-thumb.jpg",
      }),
    );
  });
});
