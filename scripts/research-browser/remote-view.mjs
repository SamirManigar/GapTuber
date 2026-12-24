#!/usr/bin/env node
/**
 * GapTuber Research — localhost-only remote view PoC for the VM capture
 * browser (see docs/RESEARCH_BROWSER.md, "Remote-view options").
 *
 * What this is: a tiny HTTP server bound to 127.0.0.1 ONLY that relays
 * screenshots of, and mouse/key input to, the already-running capture
 * Chromium (via its localhost CDP endpoint) so the OWNER can see and
 * operate their own profile session. Every request needs a short-lived
 * HMAC-signed token (default 10 min).
 *
 * What this is NOT: deployed, public, or an agent control channel.
 *   - Binds 127.0.0.1 and refuses any non-loopback bind override.
 *   - No navigation endpoint: the script never navigates anywhere; the
 *     owner clicks/types through the view like a local browser.
 *   - CDP stays on 127.0.0.1; this server is the only thing that talks
 *     to it, and it exposes only frame + input, never raw CDP commands.
 *   - Reaching it from outside the VM requires an owner-operated
 *     authenticated tunnel (e.g. SSH -L) — never a public port-forward,
 *     public VNC, or unauthenticated link. A future hosted version must
 *     sit behind GapTuber session auth + per-user profile isolation;
 *     this PoC proves the mechanism, not the hosting.
 *
 * Usage:
 *   RESEARCH_BROWSER_VIEW_SECRET=<32+ chars> \
 *   RESEARCH_BROWSER_CDP=1 bash scripts/research-browser/launch.sh   # terminal 1
 *   RESEARCH_BROWSER_VIEW_SECRET=<same> node scripts/research-browser/remote-view.mjs
 *   RESEARCH_BROWSER_VIEW_SECRET=<same> node scripts/research-browser/remote-view.mjs --mint
 *   # then open http://127.0.0.1:18766/?t=<token> (via SSH tunnel if remote)
 * Without the secret env var an ephemeral secret is generated and one
 * token URL is printed once (PoC convenience; tokens die with the process).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const VIEW_HOST = "127.0.0.1"; // hardcoded loopback, by design
export const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000;

export function mintViewToken(secret, ttlMs = DEFAULT_TOKEN_TTL_MS, now = Date.now()) {
  const payload = Buffer.from(
    JSON.stringify({ exp: now + ttlMs, scope: "research-browser-view" }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyViewToken(secret, token, now = Date.now()) {
  if (!secret || !token || typeof token !== "string") return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    return claims.scope === "research-browser-view"
      && typeof claims.exp === "number" && claims.exp > now;
  } catch {
    return false;
  }
}

// --- minimal CDP client (localhost only; frame + input, nothing else) ------
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      }
    };
    ws.onerror = (e) => reject(new Error(`CDP websocket error: ${e.message || e}`));
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id;
          pending.set(msgId, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id: msgId, method, params }));
        });
      },
      close: () => ws.close(),
    });
  });
}

export function createRemoteViewServer({ secret, cdpPort = 19223 }) {
  if (!secret || secret.length < 32) {
    throw new Error("view secret must be at least 32 characters");
  }
  let cdp = null;
  async function getCdp() {
    if (cdp) return cdp;
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    if (!res.ok) throw new Error(`CDP list -> HTTP ${res.status}`);
    const targets = await res.json();
    const page = targets.find((t) => t.type === "page");
    if (!page) throw new Error("no page target in capture browser");
    cdp = await cdpConnect(page.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    return cdp;
  }
  async function viewport(client) {
    const m = await client.send("Page.getLayoutMetrics");
    const v = m.cssVisualViewport || m.visualViewport;
    return { width: v.clientWidth, height: v.clientHeight };
  }

  const page = (token) => `<!doctype html><title>Research browser (owner view)</title>
<body style="margin:0;background:#111">
<img id="f" style="width:100vw;height:100vh;object-fit:contain" alt="capture browser">
<script>
const t = ${JSON.stringify(token)};
const img = document.getElementById('f');
async function tick(){ img.src = '/frame.jpg?t=' + t + '&n=' + Date.now(); }
setInterval(tick, 600); tick();
img.addEventListener('click', async (e) => {
  const r = img.getBoundingClientRect();
  await fetch('/input?t=' + t, { method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({ type:'click',
      x:(e.clientX-r.left)/r.width, y:(e.clientY-r.top)/r.height }) });
  tick();
});
document.addEventListener('keydown', async (e) => {
  await fetch('/input?t=' + t, { method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({ type:'key', key:e.key }) });
  tick();
});
</script></body>`;

  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://${VIEW_HOST}`);
    const token = url.searchParams.get("t");
    const send = (status, body, type = "text/plain") => {
      res.writeHead(status, {
        "content-type": type, "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(body);
    };
    if (!verifyViewToken(secret, token)) {
      return send(401, "unauthorized: missing/expired view token");
    }
    try {
      if (req.method === "GET" && url.pathname === "/") {
        return send(200, page(token), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/frame.jpg") {
        const client = await getCdp();
        const shot = await client.send("Page.captureScreenshot", {
          format: "jpeg", quality: 60,
        });
        return send(200, Buffer.from(shot.data, "base64"), "image/jpeg");
      }
      if (req.method === "POST" && url.pathname === "/input") {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) return send(413, "input too large");
        }
        const input = JSON.parse(body || "{}");
        const client = await getCdp();
        if (input.type === "click") {
          const { width, height } = await viewport(client);
          const x = Math.min(Math.max(Number(input.x) || 0, 0), 1) * width;
          const y = Math.min(Math.max(Number(input.y) || 0, 0), 1) * height;
          for (const type of ["mousePressed", "mouseReleased"]) {
            await client.send("Input.dispatchMouseEvent", {
              type, x, y, button: "left", clickCount: 1,
            });
          }
        } else if (input.type === "key"
          && typeof input.key === "string" && input.key.length <= 20) {
          await client.send("Input.dispatchKeyEvent", {
            type: "keyDown", key: input.key,
            text: input.key.length === 1 ? input.key : undefined,
          });
          await client.send("Input.dispatchKeyEvent", {
            type: "keyUp", key: input.key,
          });
        } else {
          return send(400, "unsupported input (click|key only; no navigation)");
        }
        return send(200, "ok");
      }
      // Deliberately no /navigate, no arbitrary CDP passthrough.
      return send(404, "not found");
    } catch (err) {
      cdp = null; // force reconnect next request
      return send(502, `capture browser unavailable: ${err.message}`);
    }
  });
}

async function main() {
  const cdpPort = Number(process.env.RESEARCH_BROWSER_CDP_PORT || 19223);
  const viewPort = Number(process.env.RESEARCH_BROWSER_VIEW_PORT || 18766);
  let secret = process.env.RESEARCH_BROWSER_VIEW_SECRET || "";
  const ephemeral = !secret;
  if (ephemeral) secret = randomBytes(32).toString("base64url");
  if (process.argv.includes("--mint")) {
    if (ephemeral) {
      console.error("--mint needs RESEARCH_BROWSER_VIEW_SECRET set (same as server)");
      process.exit(2);
    }
    console.log(mintViewToken(secret));
    return;
  }
  const server = createRemoteViewServer({ secret, cdpPort });
  server.listen(viewPort, VIEW_HOST, () => {
    console.log(
      `research-browser remote view: http://${VIEW_HOST}:${viewPort}/ ` +
      `(loopback only; reach it via an authenticated tunnel, never a ` +
      `public forward). CDP relay: 127.0.0.1:${cdpPort} frame+input only.`,
    );
    if (ephemeral) {
      console.log(
        `ephemeral token (10 min, printed once): ` +
        `http://${VIEW_HOST}:${viewPort}/?t=${mintViewToken(secret)}`,
      );
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
