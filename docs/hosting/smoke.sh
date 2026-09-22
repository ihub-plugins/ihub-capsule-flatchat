#!/usr/bin/env bash
# Host-side acceptance smoke test (the §8.1 checklist, as a script).
#
#   docs/hosting/smoke.sh <data-root-url> [user:pass]
#
# Every line prints the measured status code next to the expected one, so the
# output can be pasted straight into a compatibility matrix.
set -uo pipefail
BASE="${1:-}"
AUTH="${2:-}"
[ -n "$BASE" ] || { echo "usage: smoke.sh <data-root-url> [user:pass]" >&2; exit 2; }
BASE="${BASE%/}"

CURL=(curl -s -o /dev/null -w '%{http_code}')
if [ -n "$AUTH" ]; then CURL+=(-u "$AUTH"); fi
code() { "${CURL[@]}" "$@"; }

stamp="$(date +%s)"
PROBE="chat/probe$stamp.json"
PROBE_URL="$BASE/$PROBE"
# One UTF-8 payload with CJK text and a non-ASCII symbol, built once and reused,
# so the round trip can be compared byte for byte.
PAYLOAD="{\"schemaVersion\":1,\"sessionId\":\"probe$stamp\",\"updatedAt\":1,\"messages\":[{\"id\":\"m1\",\"role\":\"user\",\"content\":\"中文 ✓\",\"createdAt\":1,\"updatedAt\":1}],\"deleted\":[]}"
OVERWRITE='{"schemaVersion":1,"updatedAt":2,"messages":[],"deleted":[]}'

ok=0; bad=0; warn=0
check() {  # check <label> <expected-regex> <actual>
  if printf '%s' "$3" | grep -Eq "$2"; then ok=$((ok+1)); printf '  ok    %-42s %s\n' "$1" "$3"
  else bad=$((bad+1)); printf '  FAIL  %-42s got %s (expected %s)\n' "$1" "$3" "$2"; fi
}
# Enumeration hardening is a property of the *host*: some hosts (rclone, wsgidav)
# always answer a directory listing / PROPFIND and have no switch for it. On
# those the deployment MUST add authentication instead — so a 200/207 here is a
# warning that names the required mitigation, not a failure.
check_enum() {  # check_enum <label> <actual>
  case "$2" in
    403|404|405|401|501) ok=$((ok+1)); printf '  ok    %-42s %s\n' "$1" "$2" ;;
    200|207) warn=$((warn+1)); printf '  WARN  %-42s %s (host cannot disable this: deployment MUST require authentication, §6.2)\n' "$1" "$2" ;;
    *) bad=$((bad+1)); printf '  FAIL  %-42s got %s\n' "$1" "$2" ;;
  esac
}

echo "# hosting smoke test"
echo "base=$BASE auth=$([ -n "$AUTH" ] && echo basic || echo none)"
echo

echo "1. read / write"
check "GET  index.json (empty store)"      '^(404|200|304|401)$' "$(code "$BASE/index.json")"
check "PUT  $PROBE (create)"               '^(201|204|401)$' "$(code -X PUT \
  -H 'Content-Type: application/json; charset=utf-8' --data "$PAYLOAD" "$PROBE_URL")"
check "GET  $PROBE (round trip)"           '^(200|401)$' "$(code "$PROBE_URL")"

echo
echo "2. byte fidelity (UTF-8 + emoji survive the round trip)"
bodyfile="$(mktemp "${TMPDIR:-/tmp}/hosting-probe-body.XXXXXX")"
if [ -n "$AUTH" ]; then
  hdr="$(curl -s -D - -u "$AUTH" "$PROBE_URL" -o "$bodyfile" | tr -d '\r')"
else
  hdr="$(curl -s -D - "$PROBE_URL" -o "$bodyfile" | tr -d '\r')"
fi
body="$(cat "$bodyfile" 2>/dev/null || true)"
rm -f "$bodyfile"
if [ "$body" = "$PAYLOAD" ]; then
  echo "  ok    GET body is byte-identical to the PUT body (${#body} bytes)"; ok=$((ok+1))
else
  echo "  FAIL  GET body differs from the PUT body:"
  echo "        sent: ${PAYLOAD:0:90}"
  echo "        got:  ${body:0:90}"
  bad=$((bad+1))
fi

echo
echo "3. overwrite"
check "PUT  $PROBE (overwrite)"            '^(201|204|401)$' "$(code -X PUT \
  -H 'Content-Type: application/json' --data "$OVERWRITE" "$PROBE_URL")"

echo
echo "4. expected failure modes (not bugs)"
check "PUT  chat/nodir/x.json (no parent)" '^(409|500|401)$' "$(code -X PUT --data '{}' "$BASE/chat/nodir/x.json")"
check "GET  chat/absent.json"              '^(404|401)$' "$(code "$BASE/chat/absent$stamp.json")"

echo
echo "5. optional capabilities"
check "DELETE $PROBE"                      '^(204|404|405|501|401)$' "$(code -X DELETE "$PROBE_URL")"
check_enum "GET  <root>/ (directory listing)"   "$(code "$BASE/")"
check_enum "PROPFIND <root>/ (enumeration)"     "$(code -X PROPFIND -H 'Depth: 1' "$BASE/")"

echo
echo "6. headers on GET $PROBE"
echo "  $(printf '%s' "$hdr" | grep -i '^content-type' || echo 'Content-Type: (none)')"
echo "  $(printf '%s' "$hdr" | grep -i '^cache-control' || echo 'Cache-Control: (none — configure no-store)')"
echo "  $(printf '%s' "$hdr" | grep -i '^etag' || echo 'ETag: (none)')"

echo
echo "$ok checks ok, $warn warning(s), $bad failed"
[ "$bad" -eq 0 ]
