#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
SOURCE="$ROOT/chrome"
DESTINATION="$ROOT/dist/safari"

if ! xcrun --find safari-web-extension-converter >/dev/null 2>&1; then
  printf '%s\n' "Full Xcode is required. Install Xcode, select it with xcode-select, then rerun this script." >&2
  exit 1
fi

mkdir -p "$DESTINATION"
xcrun safari-web-extension-converter "$SOURCE" \
  --project-location "$DESTINATION" \
  --app-name "VenueMetrics" \
  --bundle-identifier "local.venuemetrics.rankingsjcr" \
  --swift \
  --no-open

printf '%s\n' "Safari Xcode project created in $DESTINATION"
