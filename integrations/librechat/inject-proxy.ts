#!/usr/bin/env bun
/**
 * LibreChat UI enjeksiyon proxy'si.
 *
 * 127.0.0.1:3081 dinler, istekleri 127.0.0.1:3080 (LibreChat) adresine iletir.
 * Yalnızca Content-Type'ı text/html olan yanıtlara, kapanış </body> etiketinden
 * hemen önce görsel efekt script'ini ekler. Diğer tüm yanıtlar (JS/CSS/JSON/
 * resim/SSE/stream) ham bayt olarak pipe edilir; WebSocket upgrade'leri TCP
 * düzeyinde tünellenir; akış bozulmaz.
 *
 * Çalıştırma:
 *   cd integrations/librechat && bun run inject-proxy.ts
 * Ayarlar (ortam değişkenleri, hepsi opsiyonel):
 *   LISTEN_HOST=127.0.0.1 LISTEN_PORT=3081
 *   UPSTREAM_HOST=127.0.0.1 UPSTREAM_PORT=3080
 */
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";

export interface ProxyOptions {
  listenHost?: string;
  listenPort?: number;
  upstreamHost?: string;
  upstreamPort?: number;
}

const LISTEN_HOST = process.env.LISTEN_HOST ?? "127.0.0.1";
const LISTEN_PORT = Number(process.env.LISTEN_PORT ?? 3081);
const UPSTREAM_HOST = process.env.UPSTREAM_HOST ?? "127.0.0.1";
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 3080);

/**
 * Enjekte edilen script. Seçiciler ~/librechat kaynağından:
 *   - composer kutusu: [data-testid="composer-surface"] (packages/chat/.../composer/Frame.tsx)
 *   - durdur butonu:   [data-testid="stop-generation-button"] (packages/chat/.../composer/StopButton.tsx)
 *   - mesaj textarea:  [data-testid="text-input"] (client/src/components/Chat/Input/ChatForm.tsx)
 */
const INJECT_SCRIPT = `<script data-ulaq-inject>
(function () {
  if (window.__ulaqInjectLoaded) return;
  window.__ulaqInjectLoaded = true;

  var style = document.createElement("style");
  style.setAttribute("data-ulaq-inject", "");
  style.textContent = [
    "@property --ulaq-beam-angle { syntax: '<angle>'; inherits: false; initial-value: 0deg; }",
    "@keyframes ulaq-beam-spin { to { --ulaq-beam-angle: 360deg; } }",
    "@keyframes ulaq-orb-breathe {",
    "  0%, 100% { transform: scale(.8); opacity: .6; }",
    "  50% { transform: scale(1.1); opacity: 1; }",
    "}",
    "@keyframes ulaq-orb-halo {",
    "  0%, 100% { transform: scale(1); opacity: .35; }",
    "  50% { transform: scale(1.85); opacity: 0; }",
    "}",
    ".ulaq-beam, .ulaq-beam-glow {",
    "  position: absolute; inset: 0; border-radius: inherit; padding: 2px;",
    "  pointer-events: none; z-index: 5;",
    "  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);",
    "  -webkit-mask-composite: xor;",
    "  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);",
    "  mask-composite: exclude;",
    "  background: conic-gradient(from var(--ulaq-beam-angle), transparent 0%, #ff2d6f 10%, #ff8a3d 22%, #ffe14d 34%, #45e06f 46%, #3ec7ff 58%, #7c5cff 70%, #ff5ce1 82%, transparent 92%);",
    "  animation: ulaq-beam-spin 2.4s linear infinite;",
    "}",
    ".ulaq-beam-glow {",
    "  padding: 3px; filter: blur(6px); opacity: .75; z-index: 4;",
    "}",
    "[data-ulaq-orb] {",
    "  position: absolute; top: -9px; right: -9px; width: 26px; height: 26px;",
    "  border-radius: 50%; z-index: 6; pointer-events: none; display: none;",
    "  background: radial-gradient(circle at 35% 30%, #fff 0%, #7c5cff 35%, #3ec7ff 62%, #ff2d6f 100%);",
    "  box-shadow: 0 0 12px rgba(124, 92, 255, .85), 0 0 26px rgba(62, 199, 255, .5);",
    "  animation: ulaq-orb-breathe 1.6s ease-in-out infinite;",
    "}",
    "[data-ulaq-orb]::after {",
    "  content: ''; position: absolute; inset: -4px; border-radius: 50%;",
    "  box-shadow: 0 0 10px 2px rgba(124, 92, 255, .7);",
    "  animation: ulaq-orb-halo 2.4s ease-out infinite;",
    "}",
    "@media (prefers-reduced-motion: reduce) {",
    "  .ulaq-beam, .ulaq-beam-glow, [data-ulaq-orb], [data-ulaq-orb]::after {",
    "    animation: none;",
    "  }",
    "}"
  ].join("\\n");
  (document.head || document.documentElement).appendChild(style);

  function ensureBeam(surface) {
    if (surface.querySelector(":scope > .ulaq-beam")) return;
    var glow = document.createElement("div");
    glow.className = "ulaq-beam-glow";
    glow.setAttribute("data-ulaq-inject", "");
    var beam = document.createElement("div");
    beam.className = "ulaq-beam";
    beam.setAttribute("data-ulaq-inject", "");
    surface.appendChild(glow);
    surface.appendChild(beam);
  }

  function ensureOrb(surface) {
    var host = surface.parentElement;
    if (!host) return null;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    var orb = host.querySelector(":scope > [data-ulaq-orb]");
    if (!orb) {
      orb = document.createElement("div");
      orb.setAttribute("data-ulaq-orb", "");
      orb.setAttribute("data-ulaq-inject", "");
      orb.setAttribute("aria-hidden", "true");
      host.appendChild(orb);
    }
    return orb;
  }

  function visible(el) {
    return !!(el && !el.hasAttribute("hidden") && el.getClientRects().length > 0);
  }

  function sync() {
    var surfaces = document.querySelectorAll('[data-testid="composer-surface"]');
    for (var i = 0; i < surfaces.length; i++) {
      var surface = surfaces[i];
      var form = surface.closest("form");
      if (!form) continue;
      ensureBeam(surface);
      var orb = ensureOrb(surface);
      if (!orb) continue;
      var stop = form.querySelector('[data-testid="stop-generation-button"]');
      var generating = visible(stop);
      var display = generating ? "block" : "none";
      if (orb.style.display !== display) orb.style.display = display;
    }
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      sync();
    });
  }

  var observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "disabled", "class", "style"]
  });
  setInterval(sync, 800);
  document.addEventListener("visibilitychange", schedule);
  schedule();
})();
</script>`;

export function injectIntoHtml(html: string): string {
  const lower = html.toLowerCase();
  const idx = lower.lastIndexOf("</body");
  if (idx === -1) return html + INJECT_SCRIPT;
  return html.slice(0, idx) + INJECT_SCRIPT + html.slice(idx);
}

function isHtml(contentType: string | undefined): boolean {
  if (!contentType) return false;
  return contentType.split(";")[0].trim().toLowerCase() === "text/html";
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer | null {
  const enc = (encoding ?? "").trim().toLowerCase();
  if (!enc || enc === "identity") return body;
  try {
    if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(body);
    if (enc === "deflate") return zlib.inflateSync(body);
    if (enc === "br") return zlib.brotliDecompressSync(body);
  } catch {
    return null;
  }
  return null;
}

export function createProxy(opts: ProxyOptions = {}): http.Server {
  const upstreamHost = opts.upstreamHost ?? UPSTREAM_HOST;
  const upstreamPort = opts.upstreamPort ?? UPSTREAM_PORT;

  const server = http.createServer((req, res) => {
    const headers = { ...req.headers };
    headers.host = `${upstreamHost}:${upstreamPort}`;

    const upstreamReq = http.request(
      { host: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        const headersOut = { ...upRes.headers };

        if (req.method === "HEAD" || !isHtml(upRes.headers["content-type"])) {
          // Dokunmadan pipe et: SSE, stream, JS, CSS, JSON, resim...
          res.writeHead(status, upRes.headers);
          upRes.pipe(res);
          return;
        }

        const chunks: Buffer[] = [];
        upRes.on("data", (c: Buffer) => chunks.push(c));
        upRes.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        upRes.on("end", () => {
          const raw = Buffer.concat(chunks);
          const decoded = decodeBody(raw, upRes.headers["content-encoding"]);
          if (decoded === null) {
            // Bilinmeyen/bozuk sıkıştırma: dokunma.
            res.writeHead(status, upRes.headers);
            res.end(raw);
            return;
          }
          const out = Buffer.from(injectIntoHtml(decoded.toString("utf8")), "utf8");
          delete headersOut["content-encoding"];
          delete headersOut["content-length"];
          delete headersOut["transfer-encoding"];
          headersOut["content-length"] = String(out.length);
          headersOut["cache-control"] = "no-store";
          res.writeHead(status, headersOut);
          res.end(out);
        });
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`upstream hatasi: ${err.message}`);
    });

    req.on("aborted", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });

  // WebSocket / upgrade: ham TCP tüneli (el sıkışma dahil hiç dokunmadan).
  server.on("upgrade", (req, socket, head) => {
    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (name.toLowerCase() === "host") continue;
        raw += `${name}: ${value}\r\n`;
      }
      raw += `Host: ${upstreamHost}:${upstreamPort}\r\n\r\n`;
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });

  return server;
}

if (import.meta.main) {
  const server = createProxy();
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(
      `[inject-proxy] http://${LISTEN_HOST}:${LISTEN_PORT} -> http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
    );
  });
}
