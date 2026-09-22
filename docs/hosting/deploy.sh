#!/usr/bin/env bash
# Deploy a single-HTML app into a hosting directory and smoke-test it.
#
#   docs/hosting/deploy.sh <app-dir> [path-to-index.html]
#
# What it does (this is the whole deployment):
#   1. mkdir -p <app-dir>/data/chat          # MUST pre-create both directories
#   2. cp index.html <app-dir>/index.html    # the entire application
#   3. print the acceptance commands to run against it
#
# No build step, no server-side route, no database, no runtime.
set -euo pipefail

APP="${1:-}"
SRC="${2:-$(cd "$(dirname "$0")/../.." && pwd)/index.html}"

[ -n "$APP" ] || { echo "usage: deploy.sh <app-dir> [path-to-index.html]" >&2; exit 2; }
[ -f "$SRC" ] || { echo "index.html not found at $SRC" >&2; exit 1; }

mkdir -p "$APP/data/chat"
cp "$SRC" "$APP/index.html"

echo "deployed:"
echo "  $APP/index.html   ($(wc -c < "$APP/index.html" | tr -d ' ') bytes)"
echo "  $APP/data/        (empty data root; pre-created so PUT never hits a missing parent)"
echo "  $APP/data/chat/   (pre-created collection directory)"
echo
echo "next:"
echo "  docs/hosting/host.sh start nginx \"$APP\" 3116"
echo "  docs/hosting/smoke.sh http://127.0.0.1:3116/data"
