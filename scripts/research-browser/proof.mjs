#!/usr/bin/env node
/**
 * GapTuber Research browser proof — LOCAL PAGE ONLY.
 *
 * Proves, on this VM:
 *   1. Chromium launches headful under Xvfb (no DISPLAY needed).
 *   2. A persistent isolated profile outside the repo survives a full
 *      browser quit + relaunch: a localStorage marker written in run 1
 *      on a localhost proof page is read back in run 2.
 *   3. (With --extension-dir) an unpacked extension loaded via
 *      --load-extension registers in that profile (CDP target list +
 *      profile Preferences), and whether it is still registered on a
 *      relaunch WITHOUT --load-extension.
 *
 * Hard boundaries:
 *   - Navigates ONLY to its own local file:// proof page.
 *     Never youtube.com, never vidIQ, never any sign-in, no credits.
 *   - CDP (--remote-debugging-port) is bound to 127.0.0.1 only, for the
 *     duration of this proof. CDP is full unauthenticated browser
 *     control: it must NEVER be exposed on a public interface,
 *     port-forwarded, or proxied.
 *   - The profile lives outside the repo and must never be committed.
 *
 * Usage:
 *   node scripts/research-browser/proof.mjs [--extension-dir DIR]
 *        [--profile DIR] [--keep-marker]
 * Prints a JSON result object; exit code 0 only if persistence passed
 * (and, when requested, the extension registered).
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PROFILE = opt(
  "--profile",
  join(homedir(), "workspace/gaptuber-research/browser-profile"),
);
const EXTENSION_DIR = opt("--extension-dir", "");
const CHROME = process.env.RESEARCH_BROWSER_CHROME || "/opt/meta-chromium/chrome";
const CDP_PORT = 19223;
const MARKER_KEY = "gaptuber-research-proof-marker";
const MARKER_VALUE = `proof-${new Date().toISOString()}`;

if (PROFILE.includes("gaptuber-audit/repo")) {
  console.error(`REFUSING: profile must live outside the repo: ${PROFILE}`);
  process.exit(2);
}
mkdirSync(PROFILE, { recursive: true });

// This VM's Chromium build refuses to start without a Hatch WebGL domain
// policy file + SHA-256 (verified 23 Dec 2026, exit 13 without it).
// Generate the restrictive allow-list contract with NO WebGL domains for
// this localhost proof — never the all-origins contract. The policy file
// lives next to the profile, outside the repo.
const WEBGL_POLICY = join(dirname(PROFILE), "webgl-policy.txt");
const webglDomains = (process.env.RESEARCH_BROWSER_WEBGL_DOMAINS || "")
  .split(",").map((d) => d.trim()).filter(Boolean).sort();
const webglPolicyText =
  ["hatch-webgl-allowed-domains-v1", ...webglDomains].join("\n") + "\n";
writeFileSync(WEBGL_POLICY, webglPolicyText);
const WEBGL_SHA = createHash("sha256").update(webglPolicyText).digest("hex");
const CHROME_LOG = join(dirname(PROFILE), "proof-chrome.log");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- local file proof page -------------------------------------------------
// A file:// page, not http://127.0.0.1: this Chromium build returned
// chrome-error://chromewebdata/ for the loopback HTTP proof page
// (verified 23 Dec 2026, with and without --no-proxy-server), while the
// task's local-file route works. Written next to the profile, outside
// the repo, at a fixed path so the file origin matches across runs.
const PROOF_PAGE = join(dirname(PROFILE), "proof-page.html");
writeFileSync(
  PROOF_PAGE,
  `<!doctype html><title>GapTuber research-browser proof</title>` +
    `<h1>Local proof page</h1><p id="marker"></p>` +
    `<script>document.getElementById('marker').textContent =` +
    `localStorage.getItem(${JSON.stringify(MARKER_KEY)}) || '(none)';</script>`,
);
const PROOF_URL = `file://${PROOF_PAGE}`;

// --- Xvfb ------------------------------------------------------------------
function startXvfb() {
  for (let n = 99; n < 120; n++) {
    if (!existsSync(`/tmp/.X${n}-lock`)) {
      const proc = spawn("Xvfb", [`:${n}`, "-screen", "0", "1280x900x24"], {
        stdio: "ignore",
      });
      return { proc, display: `:${n}` };
    }
  }
  throw new Error("no free Xvfb display");
}

// --- minimal CDP client (localhost only) ------------------------------------
async function cdpJson(path) {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}${path}`);
  if (!res.ok) throw new Error(`CDP ${path} -> HTTP ${res.status}`);
  return res.json();
}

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
    ws.onopen = () =>
      resolve({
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

async function launchBrowser({ withExtension }) {
  const xvfb = startXvfb();
  await sleep(700);
  const chromeArgs = [
    `--user-data-dir=${PROFILE}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-proxy-server", // proof page is localhost; ignore VM egress-proxy env
    "--no-sandbox", // VM runs as root; see docs/RESEARCH_BROWSER.md
    "--window-size=1280,900",
    `--hatch-webgl-allowed-domains-file=${WEBGL_POLICY}`,
    `--hatch-webgl-allowed-domains-sha256=${WEBGL_SHA}`,
    "--remote-debugging-address=127.0.0.1", // localhost ONLY, never public
    `--remote-debugging-port=${CDP_PORT}`,
  ];
  if (withExtension && EXTENSION_DIR) {
    chromeArgs.push(
      `--load-extension=${EXTENSION_DIR}`,
      `--disable-extensions-except=${EXTENSION_DIR}`,
    );
  }
  chromeArgs.push("about:blank");
  const logFd = openSync(CHROME_LOG, "a");
  const chrome = spawn(CHROME, chromeArgs, {
    env: { ...process.env, DISPLAY: xvfb.display },
    stdio: ["ignore", logFd, logFd],
  });
  closeSync(logFd);
  // Wait for CDP.
  let version = null;
  for (let i = 0; i < 60; i++) {
    try {
      version = await cdpJson("/json/version");
      break;
    } catch {
      await sleep(500);
    }
  }
  if (!version) {
    chrome.kill("SIGKILL");
    xvfb.proc.kill("SIGKILL");
    let tail = "";
    try {
      tail = readFileSync(CHROME_LOG, "utf8").split("\n").slice(-15).join("\n");
    } catch { /* log unreadable */ }
    throw new Error(
      `Chromium CDP endpoint did not come up on 127.0.0.1. Chrome log tail (${CHROME_LOG}):\n${tail}`,
    );
  }
  return { chrome, xvfb, version };
}

async function stopBrowser({ chrome, xvfb }) {
  chrome.kill("SIGTERM"); // graceful: profile/localStorage flush to disk
  const exited = await Promise.race([
    new Promise((r) => chrome.once("exit", () => r(true))),
    sleep(15000).then(() => false),
  ]);
  if (!exited) chrome.kill("SIGKILL");
  xvfb.proc.kill("SIGTERM");
  await sleep(500);
}

async function evaluateOnProofPage(expression) {
  const targets = await cdpJson("/json/list");
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("no page target in CDP target list");
  const cdp = await cdpConnect(page.webSocketDebuggerUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: PROOF_URL });
    // Wait until the proof page (not about:blank's opaque origin) is live.
    let href = "";
    for (let i = 0; i < 40; i++) {
      const probe = await cdp.send("Runtime.evaluate", {
        expression: "location.href",
        returnByValue: true,
      });
      href = probe.result.value || "";
      if (href === PROOF_URL) break;
      await sleep(500);
    }
    if (href !== PROOF_URL) {
      throw new Error(`proof page did not load; location.href=${href}`);
    }
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`,
      );
    }
    return result.result.value;
  } finally {
    cdp.close();
  }
}

function profileExtensionIds() {
  // Registered extensions as recorded in the profile itself.
  for (const rel of ["Default/Preferences", "Default/Secure Preferences"]) {
    try {
      const prefs = JSON.parse(readFileSync(join(PROFILE, rel), "utf8"));
      const settings = prefs?.extensions?.settings;
      if (settings) return { file: rel, ids: Object.keys(settings) };
    } catch {
      /* try next */
    }
  }
  return { file: null, ids: [] };
}

async function extensionTargets() {
  const targets = await cdpJson("/json/list");
  return targets
    .filter((t) => (t.url || "").startsWith("chrome-extension://"))
    .map((t) => ({ type: t.type, url: t.url, title: t.title }));
}

// --- run the proof -----------------------------------------------------------
const result = {
  date: new Date().toISOString(),
  chromeBinary: CHROME,
  chromeVersion: execFileSync(CHROME, ["--version"]).toString().trim(),
  profile: PROFILE,
  display: "headful under Xvfb (no host DISPLAY)",
  proofPage: `${PROOF_URL} (local file only; loopback HTTP returned chrome-error in this build; no YouTube/vidIQ navigation, no sign-in)`,
  cdp: `127.0.0.1:${CDP_PORT} (localhost only, proof duration only)`,
  extensionDir: EXTENSION_DIR || null,
  webglPolicy: `${WEBGL_POLICY} (hatch-webgl-allowed-domains-v1, domains: ${
    webglDomains.length ? webglDomains.join(",") : "none"
  }; required by this Chromium build to start at all)`,
};

let session = null;
try {
  // Run 1: write marker (with extension if requested).
  session = await launchBrowser({ withExtension: true });
  result.cdpVersion = session.version;
  result.markerWritten = await evaluateOnProofPage(
    `localStorage.setItem(${JSON.stringify(MARKER_KEY)}, ${JSON.stringify(MARKER_VALUE)});` +
      `localStorage.getItem(${JSON.stringify(MARKER_KEY)})`,
  );
  if (EXTENSION_DIR) {
    await sleep(2500); // let the extension service worker register
    result.extensionTargetsRun1 = await extensionTargets();
  }
  await stopBrowser(session); session = null;
  if (EXTENSION_DIR) result.profileExtensionsAfterRun1 = profileExtensionIds();

  // Run 2: relaunch same profile (extension flag repeated, as launch.sh
  // does) and read the marker back.
  session = await launchBrowser({ withExtension: true });
  result.markerReadBack = await evaluateOnProofPage(
    `localStorage.getItem(${JSON.stringify(MARKER_KEY)})`,
  );
  if (EXTENSION_DIR) {
    await sleep(2500);
    result.extensionTargetsRun2 = await extensionTargets();
  }
  await stopBrowser(session); session = null;

  result.persistencePassed =
    result.markerWritten === MARKER_VALUE &&
    result.markerReadBack === MARKER_VALUE;

  if (EXTENSION_DIR) {
    const seen = [...(result.extensionTargetsRun1 || []), ...(result.extensionTargetsRun2 || [])];
    result.extensionRegistered =
      seen.length > 0 || (result.profileExtensionsAfterRun1?.ids.length ?? 0) > 0;
    result.extensionIdsSeen = [
      ...new Set(seen.map((t) => t.url.split("/")[2])),
    ];

    // Run 3: relaunch WITHOUT --load-extension. An unpacked extension is
    // per-launch, so this documents that launch.sh must pass the flag on
    // every launch (it does); it is not a Web Store install.
    session = await launchBrowser({ withExtension: false });
    await sleep(2000);
    result.extensionTargetsWithoutLoadFlag = await extensionTargets();
    result.markerReadBackRun3 = await evaluateOnProofPage(
      `localStorage.getItem(${JSON.stringify(MARKER_KEY)})`,
    );
    await stopBrowser(session); session = null;
    result.extensionPresentWithoutLoadFlag =
      result.extensionTargetsWithoutLoadFlag.length > 0;
  }
} finally {
  if (session) await stopBrowser(session).catch(() => {});
}

console.log(JSON.stringify(result, null, 2));
const ok =
  result.persistencePassed &&
  (!EXTENSION_DIR || result.extensionRegistered);
process.exit(ok ? 0 : 1);
