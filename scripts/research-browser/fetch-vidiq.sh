#!/usr/bin/env bash
# Download the official vidIQ extension package (CRX) from Google's
# Chrome Web Store update endpoint and unpack it OUTSIDE the repo.
#
# No sign-in, no vidIQ account, no credits, no youtube.com navigation.
# This only fetches the published extension package for the isolated
# research-browser profile (loaded per-launch via launch.sh/proof.mjs).
# Never commit the CRX or the unpacked extension to the repo.
#
# Env overrides:
#   VIDIQ_EXTENSION_ID  default pachckjkecffpdphbpmfolblodfkgbhl
#                       (vidIQ's published Chrome Web Store id)
#   VIDIQ_DEST          default ~/workspace/gaptuber-research/vidiq-extension
set -euo pipefail

EXT_ID="${VIDIQ_EXTENSION_ID:-pachckjkecffpdphbpmfolblodfkgbhl}"
DEST="${VIDIQ_DEST:-$HOME/workspace/gaptuber-research/vidiq-extension}"
CHROME_VERSION="${CHROME_VERSION:-158.0.8127.123}"

# Official Chrome Web Store update endpoints (the ones Chrome itself uses).
# Verified 23 Dec 2026 on this VM: clients2.google.com is refused by the
# VM egress proxy (curl 56, CONNECT tunnel 403), while
# update.googleapis.com answers 302 -> CRX. Try both, record each result.
QUERY="response=redirect&prodversion=${CHROME_VERSION}&acceptformat=crx2,crx3&x=id%3D${EXT_ID}%26uc"
HOSTS=(clients2.google.com update.googleapis.com)

mkdir -p "$DEST/unpacked"
echo "Extension id: $EXT_ID"
echo "Destination:  $DEST (outside repo — never commit)"

HTTP_CODE=""
for HOST in "${HOSTS[@]}"; do
  echo "Trying:       https://$HOST/service/update2/crx (official Web Store update service)"
  set +e
  HTTP_CODE="$(curl -sSL --max-time 60 -w '%{http_code}' -o "$DEST/vidiq.crx" \
    -A "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36" \
    "https://$HOST/service/update2/crx?$QUERY")"
  CURL_EXIT=$?
  set -e
  echo "  curl exit: $CURL_EXIT, HTTP status: ${HTTP_CODE:-none}"
  [ "$CURL_EXIT" = "0" ] && [ "$HTTP_CODE" = "200" ] && break
done
[ "$HTTP_CODE" = "200" ] || { echo "Download failed on all official endpoints (last HTTP ${HTTP_CODE:-none})" >&2; exit 1; }

SIZE="$(stat -c%s "$DEST/vidiq.crx")"
echo "CRX size:     $SIZE bytes"
echo "CRX sha256:   $(sha256sum "$DEST/vidiq.crx" | cut -d' ' -f1)"
file "$DEST/vidiq.crx" || true
# CRX3 header magic is "Cr24".
head -c4 "$DEST/vidiq.crx" | grep -q '^Cr24' \
  && echo "CRX magic:    Cr24 (CRX3)" \
  || { echo "Unexpected package format (no Cr24 magic)" >&2; exit 1; }

# A CRX is a zip archive behind a header; unpack from the first zip record.
python3 - "$DEST/vidiq.crx" "$DEST/unpacked" <<'PY'
import io, json, sys, zipfile
crx_path, out = sys.argv[1], sys.argv[2]
data = open(crx_path, "rb").read()
offset = data.find(b"PK\x03\x04")
if offset < 0:
    sys.exit("no zip payload found in CRX")
with zipfile.ZipFile(io.BytesIO(data[offset:])) as z:
    names = z.namelist()
    z.extractall(out)
print(f"Unpacked {len(names)} files to {out}")
manifest = json.load(open(f"{out}/manifest.json"))
for k in ("name", "version", "manifest_version"):
    print(f"manifest.{k}: {manifest.get(k)}")
print("manifest.key present:", "key" in manifest,
      "(pins the extension id when loaded unpacked)")
PY

echo "Load it with: EXTENSION_DIR=$DEST/unpacked scripts/research-browser/launch.sh"
