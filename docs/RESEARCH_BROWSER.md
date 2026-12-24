# Research Browser — optional user-operated capture workspace

Status: **proof completed 23 Dec 2026** (see "Proof results"). This is an
optional evidence-capture surface for the GapTuber Research MCP. The MCP
itself is independent of the browser: it consumes validated evidence
records (screenshots/CSV the owner explicitly captures and imports) and
orchestrates research jobs. Nothing here blocks the MCP, and screenshot /
CSV upload remains a first-class fallback.

> **Owner decision, 24 Dec 2026:** the frame/input relay stays **disabled
> and localhost-only**. Do not host it, expose it, or spend more time on
> hosted relay development. Initial competitor research uses the free
> vidIQ extension with **user-operated CSV exports and screenshots** —
> see [RESEARCH_EVIDENCE_CAPTURE.md](RESEARCH_EVIDENCE_CAPTURE.md).
> Outstanding relay security findings are recorded below and remain
> blockers for any future hosting decision.
>
> **Standing rule:** relay tokens/secrets, OAuth credentials, browser
> profiles and cookies are **never** given to agents or subagents. That
> custody rule is what keeps capture user-operated rather than automated
> browsing.

## Hard boundaries (non-negotiable)

- The owner manually signs in and manually navigates. No agent may
  autonomously navigate YouTube/vidIQ, inspect their DOM/network, extract
  overlay fields, or scrape pages.
- Never invoke vidIQ MCP/API/AI Coach/AI summarisation or any
  credit-consuming vidIQ tool. Only the free extension's visible
  scorecards and permitted exports, captured by the owner.
- Never ask the owner to paste cookies/passwords into chat. The browser
  profile is never exposed to subagents, never committed, never copied
  into the repo.
- No public VNC, no public CDP. Chrome DevTools Protocol is full
  unauthenticated browser control: localhost-only, off by default, never
  port-forwarded or proxied.
- Scripts never navigate anywhere on their own (`launch.sh` starts at
  `about:blank`; `proof.mjs` only opens its own local `file://` page).

## Capability matrix (verified 23 Dec 2026 unless marked otherwise)

| Capability | Result |
|---|---|
| Chromium binary | `/opt/meta-chromium/chrome` — "Muse Browser 158.0.8127.123" (`Chrome/158.0.8127.123`, UA `Chrome/158.0.0.0`) |
| Headful launch, no host display | ✅ Headful under Xvfb (`xvfb-run`, 1280×900×24); VM has Xvfb, no `DISPLAY` |
| Persistent isolated profile | ✅ `~/workspace/gaptuber-research/browser-profile` (outside repo, mode 700, ~5.9 MB after proof). localStorage marker survived full quit + relaunch (twice) |
| Profile survives VM restart | ⚠️ Not directly tested (cannot restart the VM from here). Profile, unpacked extension and policy file all live on the persistent home disk, and persistence across browser restarts is proven; restart survival is inferred from home persistence, not proven |
| Startup requirement discovered | ⚠️ This Chromium build **refuses to start** without a Hatch WebGL domain policy: `Hatch WebGL domain policy is required for browser startup`, exit 13. Scripts generate a restrictive allow-list policy (`hatch-webgl-allowed-domains-v1`, **zero WebGL domains by default**, never the all-origins contract) at `~/workspace/gaptuber-research/webgl-policy.txt` + pass its SHA-256. Format verified with the binary's own `--hatch-validate-webgl-allowed-domains --version` validator |
| Loopback HTTP page | ❌ `http://127.0.0.1:18765/` returned `chrome-error://chromewebdata/` in this build (with and without `--no-proxy-server`). Proof uses a local `file://` page instead |
| vidIQ extension download (no sign-in/credits) | ✅ Official CRX fetched and unpacked outside the repo (details below). `clients2.google.com` is refused by VM egress (curl 56, CONNECT tunnel 403); `update.googleapis.com` (Google's current official update endpoint) answered 302 → CRX 200 |
| vidIQ extension registration | ✅ Loaded unpacked via `--load-extension`; service worker target `chrome-extension://pachckjkecffpdphbpmfolblodfkgbhl/background.bundle.js` present in CDP target list on two consecutive launches; id present in profile `Default/Preferences` → `extensions.settings` |
| Extension persistence model | ⚠️ **Per-launch, not a Web Store install.** Relaunching *without* `--load-extension` → extension absent (proven). `launch.sh` re-passes the flag every launch, and both the unpacked files and profile persist on disk, so the extension + its stored state survive restarts *as long as launches go through `launch.sh`*. No auto-update: re-run `fetch-vidiq.sh` to update |
| YouTube/vidIQ reachability from this profile | ❓ **Not tested** — navigating youtube.com was out of scope for the proof. Egress is proxied/filtered (see `clients2.google.com` 403), so reachability must be confirmed by the owner in a user-visible session before relying on it |
| User-visible remote view of *this* profile | ⚠️ **Localhost PoC only** (`remote-view.mjs`, proof passed 23 Dec 2026 on a local page): CDP JPEG frame + click/key relay on 127.0.0.1 behind a 10-min HMAC token, no navigation endpoint. Not deployed; needs an owner-operated authenticated tunnel. No VNC/noVNC; a public one is forbidden |
| Muse cloud-browser takeover | ⚠️ User-visible and owner-operable, but it is a **separate Muse-managed profile**: repo code cannot install the vidIQ extension into it, cannot point it at `browser-profile`, and cannot control its profile/extensions |
| Sandbox | ⚠️ `--no-sandbox` is required because the VM runs as root. Prefer a dedicated Google account for research capture, not a primary personal account |
| CDP | Localhost-only (`127.0.0.1:19223`), used by `proof.mjs` for the local proof page only; `launch.sh` leaves it **off** unless `RESEARCH_BROWSER_CDP=1` |

### The honest gap

The browser/profile/extension mechanics all work on the VM. A localhost-only CDP frame/input relay PoC now exists
(`remote-view.mjs`, see options analysis below), but it is not deployed
and reaching it needs an owner-operated authenticated tunnel; there is
still no hosted, user-visible remote view of this session. Do not fake
that capability and do not sign in on the owner's behalf. Use the
fallback below.

## Remote-view options analysis (23 Dec 2026)

Goal: the owner sees and operates the exact VM profile
(`~/workspace/gaptuber-research/browser-profile`, vidIQ extension loaded
per launch) to sign in and capture evidence manually — without public
VNC/CDP, cookie exposure, or agent navigation of YouTube.

| Option | Verdict | Why |
|---|---|---|
| Muse cloud-browser takeover | Available today, wrong profile | User-visible and owner-operable, but a Muse-managed profile: repo code cannot install vidIQ into it or point it at `browser-profile`. Screenshot capture only; vidIQ overlay may be absent |
| noVNC + authenticated tunnel | Not implemented | Needs a VNC server + websockify on the VM (not present), an auth layer, and a tunnel the owner operates. More moving parts and a larger attack surface (full desktop) than the CDP relay below; revisit only if CDP relay input proves insufficient (e.g. IME, drag, file picker) |
| CDP screencast/screenshot behind authenticated route, short-lived signed token | **PoC implemented, localhost-only** | `scripts/research-browser/remote-view.mjs`: binds 127.0.0.1 only, HMAC token (10 min default), serves JPEG frames (`Page.captureScreenshot`, ~600 ms poll) + click/key input relay; **no navigation endpoint, no raw CDP passthrough**. Proof (`proof-remote-view.mjs`, local page only): no/expired token 401, valid token JPEG frame, click reached the page, `/navigate` 404, loopback bind verified |
| Screenshot-on-demand (agent-triggered) | Rejected as the capture route | An agent deciding when to screenshot a signed-in YouTube/vidIQ page drifts toward automated overlay collection. Owner-triggered capture inside the view (or owner upload) keeps the human in control; the relay's frame polling is display-only for the owner |

Honest limits of the PoC: it is **not deployed** and must not be
port-forwarded publicly. Reaching it today requires an owner-operated
authenticated tunnel (e.g. `ssh -L 18766:127.0.0.1:18766 <vm>`) plus the
token URL. Frame polling (~1.7 fps JPEG) is usable for scorecard reading
and clicking, not smooth video. A hosted version would need GapTuber
session auth, per-user profile isolation, token minting bound to the
session, and audit logging — none of which this PoC claims. YouTube/
vidIQ reachability from this profile is still untested (owner confirms
in their own session; agents do not navigate there to check).

Run it (owner-operated):

```bash
# terminal 1: capture browser with localhost CDP (owner navigates manually)
EXTENSION_DIR=~/workspace/gaptuber-research/vidiq-extension/unpacked \
RESEARCH_BROWSER_CDP=1 bash scripts/research-browser/launch.sh
# terminal 2: view relay (secret 32+ chars, same for mint)
RESEARCH_BROWSER_VIEW_SECRET='<secret>' node scripts/research-browser/remote-view.mjs
RESEARCH_BROWSER_VIEW_SECRET='<secret>' node scripts/research-browser/remote-view.mjs --mint
# open http://127.0.0.1:18766/?t=<token> locally or via SSH tunnel
node scripts/research-browser/proof-remote-view.mjs  # local-page proof, exit 0 = pass
```

## User-operated capture workflow (works today, no remote view needed)

Free vidIQ plan (matrix checked 23 Dec 2026, plan-dependent): CSV export
≤10 videos per export; the intended first pass is **10 latest videos per
channel × 20–30 channels = 200–300 candidate rows**.

1. Start the run and answer the format question first
   (`/research shorts|longform|both <topic>`, or the clarification
   prompt). Format decides which rows count; don't mix cohorts.
2. Pick 20–30 relevant channels (balance size/format/language/activity).
   For each channel, in your own browser with the free vidIQ extension:
   open the channel's videos, use the extension's CSV export for the
   **10 latest** videos (one export per channel), save the CSV.
   Never use AI Coach / AI tools / anything credit-consuming.
3. Import each CSV into the run (`research_import_vidiq_evidence`,
   kind=csv, pageType=video). Keep the channel name/handle columns —
   rows are classified Shorts vs long-form from duration/format and
   assigned to their channel; missing columns stay missing (no inferred
   30-day views).
4. Optionally capture channel-overview and video-scorecard screenshots
   (subscribers, 7/30-day views, Outlier, VPH, engagement) and upload
   them via `POST /api/research/uploads` (or the import UI), then attach
   the returned `fileRef` with the fields you read off the screenshot.
5. Check `research_sample_plan`: target vs actual by format and channel,
   shortfalls, and missing evidence are reported honestly — a metadata
   row is not a watched video.
6. Repeat imports until the sample is strong enough, then
   analyze → 10-video plan. Evidence stays private to your account.

## Owner setup / capture options (in order)

1. **Screenshot/CSV upload (works today, recommended default).** Owner
   captures vidIQ scorecards/exports wherever they already use vidIQ and
   uploads screenshots/CSV; the MCP imports only that user-selected
   evidence. No local-PC dependency is forced — any device the owner
   already has works, and the MCP does not care where capture happened.
2. **Muse cloud-browser takeover (user-visible, no extension control).**
   Owner signs in manually in the Muse cloud browser and manually
   navigates; capture is screenshot-based. The vidIQ extension cannot be
   installed there via repo code, so vidIQ overlays may be unavailable in
   that surface — verify before promising scorecard capture from it.
3. **This VM profile (prepared, awaiting a remote-view route).** Profile
   + vidIQ extension are ready at the paths below. The missing piece is
   purely the owner-visible display/input channel. If/when Muse offers
   an authenticated, short-lived remote view of the VM session: launch
   via `launch.sh`, owner signs in to YouTube/vidIQ themselves inside
   that view, manually navigates, explicitly triggers each
   screenshot/CSV capture, and only that evidence is imported. Never
   expose the session via public VNC/CDP or a long-lived unauthenticated
   link.

## Exact commands

All paths outside the repo hold state; only the scripts and this doc are
in the repo. Never commit the profile, CRX, or unpacked extension.

```bash
cd ~/workspace/gaptuber-audit/repo   # branch: feat/research-mcp-foundation

# 1. Fetch + unpack the official vidIQ extension (no sign-in, no credits,
#    no youtube.com). Tries clients2.google.com, then update.googleapis.com.
bash scripts/research-browser/fetch-vidiq.sh
# -> ~/workspace/gaptuber-research/vidiq-extension/{vidiq.crx,unpacked/}

# 2. Persistence + extension proof (local file page only; CDP on
#    127.0.0.1:19223 for the proof duration only). Prints JSON, exit 0 = pass.
node scripts/research-browser/proof.mjs
node scripts/research-browser/proof.mjs \
  --extension-dir ~/workspace/gaptuber-research/vidiq-extension/unpacked

# 3. Launch the capture browser headful under Xvfb (about:blank; the
#    owner navigates manually in a user-visible session — see gap above).
EXTENSION_DIR=~/workspace/gaptuber-research/vidiq-extension/unpacked \
  bash scripts/research-browser/launch.sh
```

Useful overrides: `RESEARCH_BROWSER_PROFILE`, `RESEARCH_BROWSER_CHROME`,
`RESEARCH_BROWSER_WEBGL_DOMAINS` (comma-separated registrable domains to
allow WebGL for, e.g. `google.com,vidiq.com,youtube.com` — only if a page
the owner uses actually needs WebGL; default none),
`RESEARCH_BROWSER_CDP=1` (localhost-only CDP; see warning in `launch.sh`).

## Proof results — 23 Dec 2026 (UTC)

Environment: Chromium `/opt/meta-chromium/chrome` 158.0.8127.123, Xvfb
present, no `DISPLAY`, Node v24.22.1. No YouTube/vidIQ navigation, no
sign-in, no credits at any point.

1. **Bare launch fails (discovered requirement).** Without a WebGL domain
   policy the binary exits 13: `Hatch WebGL domain policy is required for
   browser startup`, creating no profile. With the generated restrictive
   policy (header-only, zero domains) it launches headful under Xvfb.
   Benign noise: repeated `dbus/bus.cc` errors (no system bus on the VM).
2. **Persistence — PASS** (`2026-12-23T15:45:56Z`, exit 0). Run 1 wrote
   localStorage marker `proof-2026-12-23T15:45:56.547Z` on
   `file:///home/hatch/workspace/gaptuber-research/proof-page.html`;
   browser quit gracefully; run 2 (same profile) read back the identical
   marker. `persistencePassed: true`. (Loopback HTTP proof page failed
   first with `chrome-error://chromewebdata/`; switched to `file://`.)
3. **vidIQ fetch — PASS via fallback endpoint.** `clients2.google.com`:
   curl exit 56, `CONNECT tunnel failed, response 403` (VM egress).
   `update.googleapis.com`: HTTP 200 after 302. CRX3 (`Cr24`), 20,724,211
   bytes, sha256
   `e85666a92667d8515b0a75a1185d6c9071a0ec51eab620cdc14e1df1db04d67d`,
   unpacked 641 files. Manifest: name `vidIQ Vision for YouTube`,
   version `3.254.0`, `manifest_version` 3, `key` present (pins the
   unpacked id to the published `pachckjkecffpdphbpmfolblodfkgbhl`).
4. **Extension registration — PASS** (`2026-12-23T15:46:21Z`, exit 0).
   Runs 1 and 2 both listed CDP target
   `service_worker chrome-extension://pachckjkecffpdphbpmfolblodfkgbhl/background.bundle.js`;
   profile `Default/Preferences` `extensions.settings` contained
   `pachckjkecffpdphbpmfolblodfkgbhl` (plus two built-in component
   extensions). Marker persistence passed again in the same run.
   Run 3 **without** `--load-extension`: no extension targets
   (`extensionPresentWithoutLoadFlag: false`) while the marker still read
   back — confirming per-launch loading + durable profile state.
5. **`launch.sh` smoke test — PASS.** With `EXTENSION_DIR` set it started
   headful under Xvfb, stayed up for the 12 s test window, and exited
   cleanly on SIGTERM with no leftover Chromium/Xvfb processes.

## Security rules recap

- Profile/CRX/unpacked extension live outside the repo
  (`~/workspace/gaptuber-research/`), profile mode 700; never commit,
  share, or hand to subagents. Treat the profile as credential material
  once the owner signs in.
- CDP/VNC: never public, never proxied/port-forwarded; CDP off by
  default, localhost-only when explicitly enabled for local proof work.
- WebGL policy: restrictive allow-list only; never the all-origins
  contract; add domains only on demonstrated need.
- `--no-sandbox` (root VM): dedicated research Google account preferred.
- Extension updates are manual (`fetch-vidiq.sh`); check the printed
  version/sha256/manifest after each fetch. Only ever fetch from Google's
  official update endpoints — never a third-party CRX mirror.
- If the owner ever stops using this profile, delete
  `~/workspace/gaptuber-research/browser-profile` to destroy the stored
  sign-in state.

## Relay security findings (review 24 Dec 2026 — blockers for hosting)

Reviewed: `scripts/research-browser/remote-view.mjs`, `launch.sh`,
`proof-remote-view.mjs`, `fetch-vidiq.sh`. Relay was not run or exposed.

**Headline:** the "no-navigation" property is an anti-automation design
choice, not a security boundary against a token holder. There is no
`/navigate` endpoint and no raw CDP passthrough, and browser-chrome
shortcuts are effectively undeliverable (client/server never send
modifier flags, so Ctrl+L/T/W and Alt+arrows cannot be synthesized;
the frame is viewport-only so the omnibox is neither visible nor
clickable; right/middle click, drag, scroll and clipboard paste are
not implemented). But a token holder can navigate arbitrarily through
page UI — click links, type, submit forms — including
**programmatically** via `POST /input`. A leaked token therefore means
scriptable control of the owner's signed-in page session for its TTL.

Findings, ranked:

1. **High — CDP is the real exposure.** With CDP enabled it is
   unauthenticated full control on loopback: any local process,
   including any agent/subagent with shell on the VM, can bypass the
   relay entirely (evaluate JS, read cookies, navigate). Session
   isolation vs other VM processes: none.
2. **High — unbound bearer token.** HMAC-SHA256 + timing-safe compare +
   scope + 10-minute expiry are correct, but the token is not bound to
   user/session/run, has no `jti`/revocation, allows unlimited reuse
   within TTL, travels in the URL query (history/proxy logs), and the
   ephemeral secret/token are printed to stdout. Anyone with the secret
   can mint arbitrary-TTL tokens.
3. **Medium — no rate limiting / DoS controls** on frame capture,
   inputs or auth failures; no request/CDP timeouts or connection caps.
4. **Medium — no audit logging** of token mint, auth failures, frames
   or inputs, undermining provability of "owner-operated, never
   agent-driven".
5. **Medium — no Host/Origin validation.** Loopback bind is hardcoded
   (good); the unguessable token is the sole CSRF defense (adequate
   today: no cookies, no CORS). Host+Origin checks become mandatory
   if a tunnel/hosted route is ever added.
6. **Medium — open key input** (any string ≤20 chars): `ContextMenu`
   may open the page context menu; F-keys/`Meta` reach the page.
   Needs an explicit key allowlist.
7. **Medium — `fetch-vidiq.sh` unpacks unverified:** CRX3 signature
   never checked, zip extraction has no path-traversal (zip-slip)
   guard. Source is Google's official endpoint, so risk is low, not zero.
8. **Gaps:** JS dialogs / permission prompts / file-chooser are blind
   spots (blind path-typing could select a local file for upload);
   downloads save into the profile with no policy; `target=_blank`
   links open popups the relay never follows; `502` leaks raw error
   messages; no automated relay tests (proof script only).

**Required before any hosted enablement** (not scheduled — owner
decision above): session-authenticated token minting bound to user+run
with revocable `jti`, token out of URL, TTL cap; CDP isolated from all
other VM processes/agents (dedicated OS user/netns, relay as sole
client); rate limits + timeouts + connection caps; audit log of mint,
auth failures and every input; key allowlist and explicit
ContextMenu/dialog/download policy; Host/Origin validation + CSP;
per-user profile isolation; CRX signature verification + zip-slip
guard; relay unit tests in CI; standing rule that tokens/secrets never
go to any agent.
