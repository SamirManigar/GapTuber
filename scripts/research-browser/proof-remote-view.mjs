#!/usr/bin/env node
/**
 * Proof for remote-view.mjs — LOCAL PAGE ONLY, localhost only.
 * Launches Chromium headful under Xvfb with a throwaway profile outside
 * the repo on a local file:// page (big button + counter), starts the
 * remote-view server on 127.0.0.1, and verifies:
 *   1. no token / expired token -> 401
 *   2. valid short-lived token -> JPEG frame of the local page
 *   3. click input through the view increments the page counter
 *      (read back over the proof's own localhost CDP connection)
 *   4. no navigation endpoint exists (/navigate -> 404)
 *   5. server is bound to 127.0.0.1 only
 * Never navigates to YouTube/vidIQ, never signs in, no credits.
 * Prints JSON; exit 0 only if all checks pass. Cleans up its profile.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createRemoteViewServer, mintViewToken, verifyViewToken, VIEW_HOST,
} from "./remote-view.mjs";

const CHROME = process.env.RESEARCH_BROWSER_CHROME || "/opt/meta-chromium/chrome";
const CDP_PORT = 19224;
const VIEW_PORT = 18767;
const BASE = join(homedir(), "workspace/gaptuber-research");
const PROFILE = join(BASE, "remote-view-proof-profile");
const PAGE = join(BASE, "remote-view-proof-page.html");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(BASE, { recursive: true });
writeFileSync(PAGE, `<!doctype html><title>remote-view proof</title>
<body style="margin:0"><button id="b" style="width:100vw;height:50vh;font-size:48px">click</button>
<p id="c" style="font-size:64px">0</p>
<script>let n=0;document.getElementById('b').onclick=()=>{
document.getElementById('c').textContent=String(++n);};</script>`);

// Restrictive WebGL policy (required for this Chromium build to start).
const policy = "hatch-webgl-allowed-domains-v1\n";
const policyPath = join(BASE, "webgl-policy.txt");
writeFileSync(policyPath, policy);
const policySha = createHash("sha256").update(policy).digest("hex");

function startXvfb() {
  for (let n = 120; n < 140; n++) {
    if (!existsSync(`/tmp/.X${n}-lock`)) {
      return {
        proc: spawn("Xvfb", [`:${n}`, "-screen", "0", "1280x900x24"],
          { stdio: "ignore" }),
        display: `:${n}`,
      };
    }
  }
  throw new Error("no free Xvfb display");
}

const checks = {};
let chrome; let xvfb; let server;
try {
  xvfb = startXvfb();
  await sleep(700);
  chrome = spawn(CHROME, [
    `--user-data-dir=${PROFILE}`,
    "--no-first-run", "--no-default-browser-check",
    "--disable-dev-shm-usage", "--disable-gpu", "--no-proxy-server",
    "--no-sandbox", "--window-size=1280,900",
    `--hatch-webgl-allowed-domains-file=${policyPath}`,
    `--hatch-webgl-allowed-domains-sha256=${policySha}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${CDP_PORT}`,
    `file://${PAGE}`,
  ], { env: { ...process.env, DISPLAY: xvfb.display }, stdio: "ignore" });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  await sleep(1500); // local page load

  const secret = randomBytes(32).toString("base64url");
  server = createRemoteViewServer({ secret, cdpPort: CDP_PORT });
  await new Promise((r) => server.listen(VIEW_PORT, VIEW_HOST, r));
  checks.boundLoopbackOnly = server.address().address === "127.0.0.1";

  const token = mintViewToken(secret);
  const expired = mintViewToken(secret, -1000);
  checks.tokenVerify = verifyViewToken(secret, token)
    && !verifyViewToken(secret, expired)
    && !verifyViewToken("x".repeat(40), token);

  const base = `http://127.0.0.1:${VIEW_PORT}`;
  checks.noToken401 = (await fetch(`${base}/frame.jpg`)).status === 401;
  checks.expiredToken401 =
    (await fetch(`${base}/frame.jpg?t=${expired}`)).status === 401;

  const frame = await fetch(`${base}/frame.jpg?t=${token}`);
  const bytes = new Uint8Array(await frame.arrayBuffer());
  checks.frameJpeg = frame.status === 200
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.length > 1000;
  checks.frameBytes = bytes.length;

  checks.noNavigateEndpoint =
    (await fetch(`${base}/navigate?t=${token}`, { method: "POST" })).status === 404;

  // Click centre of the top-half button through the view.
  const click = await fetch(`${base}/input?t=${token}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "click", x: 0.5, y: 0.25 }),
  });
  checks.clickAccepted = click.status === 200;
  await sleep(500);

  // Read counter back via proof's own localhost CDP (local page only).
  const targets = await (await fetch(
    `http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page");
  const counter = await new Promise((resolve, reject) => {
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: "Runtime.evaluate",
      params: {
        expression: "document.getElementById('c').textContent",
        returnByValue: true,
      },
    }));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === 1) { ws.close(); resolve(msg.result.result.value); }
    };
    ws.onerror = reject;
  });
  checks.clickReachedPage = counter === "1";
} finally {
  if (server) await new Promise((r) => server.close(r));
  if (chrome) chrome.kill("SIGTERM");
  await sleep(1000);
  if (chrome) chrome.kill("SIGKILL");
  if (xvfb) xvfb.proc.kill("SIGTERM");
  rmSync(PROFILE, { recursive: true, force: true });
}

const pass = Object.entries(checks)
  .filter(([k]) => k !== "frameBytes").every(([, v]) => v === true);
console.log(JSON.stringify({
  date: new Date().toISOString(),
  scope: "local file page only; no YouTube/vidIQ navigation, no sign-in",
  bind: `${VIEW_HOST}:${VIEW_PORT}`, cdp: `127.0.0.1:${CDP_PORT}`,
  checks, pass,
}, null, 2));
process.exit(pass ? 0 : 1);
