#!/usr/bin/env bash
# GapTuber Research — optional user-operated capture browser launcher.
#
# Launches the VM's Chromium headful (under Xvfb when there is no DISPLAY)
# with a PERSISTENT, ISOLATED profile that lives OUTSIDE this repo.
# The profile holds the owner's own sign-in state: never commit it, never
# copy it into the repo, never expose it to agents or other users.
#
# This script never navigates anywhere on its own (starts at about:blank).
# The owner manually signs in and manually navigates. No automation may
# drive this browser to YouTube/vidIQ or scrape pages (see
# docs/RESEARCH_BROWSER.md).
#
# Env overrides:
#   RESEARCH_BROWSER_PROFILE  profile dir
#                             (default: ~/workspace/gaptuber-research/browser-profile)
#   RESEARCH_BROWSER_CHROME   Chromium binary (default: /opt/meta-chromium/chrome)
#   EXTENSION_DIR             unpacked extension dir to load on every launch
#                             (e.g. ~/workspace/gaptuber-research/vidiq-extension/unpacked)
#   RESEARCH_BROWSER_CDP=1    enable Chrome DevTools Protocol on 127.0.0.1 ONLY.
#                             CDP is full unauthenticated control of the browser.
#                             It must NEVER be bound to a public interface,
#                             port-forwarded, or proxied. Default: off.
#   RESEARCH_BROWSER_CDP_PORT CDP port (default: 19223, localhost only)
#   RESEARCH_BROWSER_WEBGL_DOMAINS
#                             comma-separated registrable domains allowed
#                             WebGL (default: none). This VM's Chromium
#                             build refuses to start without a Hatch WebGL
#                             domain policy file + its SHA-256 (verified
#                             23 Dec 2026: "Hatch WebGL domain policy is
#                             required for browser startup", exit 13).
#                             This script generates the restrictive
#                             allow-list policy next to the profile; it
#                             never uses the all-origins contract.
set -euo pipefail

PROFILE="${RESEARCH_BROWSER_PROFILE:-$HOME/workspace/gaptuber-research/browser-profile}"
CHROME="${RESEARCH_BROWSER_CHROME:-/opt/meta-chromium/chrome}"
EXTENSION_DIR="${EXTENSION_DIR:-}"
CDP_PORT="${RESEARCH_BROWSER_CDP_PORT:-19223}"

case "$PROFILE" in
  */gaptuber-audit/repo/*|*/gaptuber-audit/repo)
    echo "REFUSING: profile must live outside the repo: $PROFILE" >&2; exit 2 ;;
esac
[ -x "$CHROME" ] || { echo "Chromium not executable: $CHROME" >&2; exit 2; }
mkdir -p "$PROFILE"
chmod 700 "$PROFILE" 2>/dev/null || true

# Hatch WebGL domain policy (required for this Chromium build to start).
# Format verified against the binary's own validator
# (--hatch-validate-webgl-allowed-domains --version): contract header line,
# then strictly sorted registrable domains, file ends with a newline.
WEBGL_POLICY="$(dirname "$PROFILE")/webgl-policy.txt"
{
  echo "hatch-webgl-allowed-domains-v1"
  if [ -n "${RESEARCH_BROWSER_WEBGL_DOMAINS:-}" ]; then
    echo "$RESEARCH_BROWSER_WEBGL_DOMAINS" | tr ',' '\n' | sed 's/ //g' | sort -u
  fi
} > "$WEBGL_POLICY"
WEBGL_SHA="$(sha256sum "$WEBGL_POLICY" | cut -d' ' -f1)"

ARGS=(
  --user-data-dir="$PROFILE"
  --no-first-run
  --no-default-browser-check
  --disable-dev-shm-usage
  --disable-gpu
  --window-size=1280,900
  --hatch-webgl-allowed-domains-file="$WEBGL_POLICY"
  --hatch-webgl-allowed-domains-sha256="$WEBGL_SHA"
  # This VM runs as root, where Chromium's sandbox cannot initialise.
  # Documented tradeoff (docs/RESEARCH_BROWSER.md): prefer a dedicated
  # Google account for research capture, not a primary personal account.
  --no-sandbox
)

if [ -n "$EXTENSION_DIR" ]; then
  [ -f "$EXTENSION_DIR/manifest.json" ] || {
    echo "EXTENSION_DIR has no manifest.json: $EXTENSION_DIR" >&2; exit 2; }
  # --load-extension is per-launch: it must be passed on every launch.
  # The unpacked files + this profile both persist on the VM home disk,
  # so re-passing it via this script is what makes the extension
  # survive restarts. It is NOT a Chrome Web Store install.
  ARGS+=(--load-extension="$EXTENSION_DIR" --disable-extensions-except="$EXTENSION_DIR")
fi

if [ "${RESEARCH_BROWSER_CDP:-0}" = "1" ]; then
  echo "WARNING: CDP enabled on 127.0.0.1:$CDP_PORT — full unauthenticated" >&2
  echo "browser control for any local process. Never expose it publicly." >&2
  ARGS+=(--remote-debugging-address=127.0.0.1 --remote-debugging-port="$CDP_PORT")
fi

echo "Chromium: $("$CHROME" --version 2>/dev/null || echo unknown)"
echo "Profile:  $PROFILE"
[ -n "$EXTENSION_DIR" ] && echo "Extension (per-launch load): $EXTENSION_DIR"

if [ -z "${DISPLAY:-}" ]; then
  command -v xvfb-run >/dev/null || { echo "No DISPLAY and no xvfb-run" >&2; exit 2; }
  echo "Display:  headful under Xvfb (xvfb-run, 1280x900x24)"
  exec xvfb-run -a -s "-screen 0 1280x900x24" "$CHROME" "${ARGS[@]}" about:blank
else
  echo "Display:  $DISPLAY"
  exec "$CHROME" "${ARGS[@]}" about:blank
fi
