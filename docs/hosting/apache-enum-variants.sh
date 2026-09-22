#!/usr/bin/env bash
# Why the Apache enumeration hardening looks the way it does in
# docs/single-html-http-hosting-spec.md 附录 A.2.
#
# Apache merges every `Require` that applies to a request by OR-ing them (they
# behave as if wrapped in <RequireAny>). `<LimitExcept>` therefore cannot deny
# PROPFIND while the directory still grants access for everything else — the
# directory-level `Require all granted` is OR-ed back in and PROPFIND stays 207.
# The shape that works is `<Limit GET PUT DELETE>` + a trailing `Require all
# denied`: the trailing directive is outside any <Limit>, so it applies to every
# method, and for GET/PUT/DELETE the OR still resolves to granted.
#
# This script starts Apache three times with the three candidate configs and
# prints the measured status matrix. Usage:
#   docs/hosting/apache-enum-variants.sh [port]     # default 3130
# Requires: Apache httpd on macOS (/usr/sbin/httpd, /usr/libexec/apache2).

set -u
PORT="${1:-3130}"
RUN="$(mktemp -d "${TMPDIR:-/tmp}/apache-enum.XXXXXX")"
APP="$(mktemp -d "${TMPDIR:-/tmp}/apache-enum-app.XXXXXX")"
mkdir -p "$APP/data/chat"
trap 'stop; rm -rf "$RUN" "$APP"' EXIT

stop() {
  if [ -f "$RUN/httpd.pid" ]; then kill "$(cat "$RUN/httpd.pid")" 2>/dev/null; sleep 0.5; fi
}

code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# $1 = variant name, $2 = the <Directory "/data"> authorization block
VARIANT_N=0
start() {
  local name="$1" block="$2"
  VARIANT_N=$((VARIANT_N + 1))
  cat > "$RUN/httpd.conf" <<EOF
ServerRoot "$RUN"
PidFile $RUN/httpd.pid
Listen 127.0.0.1:$PORT
ServerName 127.0.0.1
User $(id -un)
Group $(id -gn)
ErrorLog $RUN/httpd-error.log
LogLevel warn
TypesConfig /private/etc/apache2/mime.types

LoadModule mpm_prefork_module /usr/libexec/apache2/mod_mpm_prefork.so
LoadModule authz_core_module /usr/libexec/apache2/mod_authz_core.so
LoadModule unixd_module     /usr/libexec/apache2/mod_unixd.so
LoadModule log_config_module /usr/libexec/apache2/mod_log_config.so
LoadModule mime_module      /usr/libexec/apache2/mod_mime.so
LoadModule dir_module       /usr/libexec/apache2/mod_dir.so
LoadModule dav_module       /usr/libexec/apache2/mod_dav.so
LoadModule dav_fs_module    /usr/libexec/apache2/mod_dav_fs.so
LoadModule dav_lock_module  /usr/libexec/apache2/mod_dav_lock.so

DavLockDB $RUN/davlock
DocumentRoot "$APP"
DirectoryIndex index.html

<Directory "$APP">
    Options None
    AllowOverride None
    Require all granted
</Directory>

<Directory "$APP/data">
    Dav On
    Options None
    AllowOverride None
$block
</Directory>
EOF
  /usr/sbin/httpd -f "$RUN/httpd.conf" -k start 2>"$RUN/start.err" || {
    echo "  !! variant '$name' failed to start: $(cat "$RUN/start.err")"; return 1; }
  sleep 0.7
  local B="http://127.0.0.1:$PORT/data"
  printf '  %-34s GET-404=%-3s PUT=%-3s PROPFIND=%-3s OPTIONS=%-3s\n' "$name" \
    "$(code $B/absent.json)" \
    "$(code -X PUT -H 'Content-Type: application/json' --data '{"schemaVersion":1}' $B/probe-$VARIANT_N.json)" \
    "$(code -X PROPFIND -H 'Depth: 1' $B/)" \
    "$(code -X OPTIONS $B/)"
  stop
}

echo "# Apache enumeration hardening variants ($(/usr/sbin/httpd -v | head -1 | sed 's/^Server version: //'))"
echo
echo "  Variant A — <LimitExcept> + Require all denied inside, directory grants:"
start "A LimitExcept+denied" '    Require all granted
    <LimitExcept GET PUT DELETE>
        Require all denied
    </LimitExcept>'
echo
echo "  Variant B — <LimitExcept> + Require all denied, no directory-level grant:"
start "B LimitExcept, no grant" '    <LimitExcept GET PUT DELETE>
        Require all denied
    </LimitExcept>'
echo
echo "  Variant C — <Limit GET PUT DELETE> + trailing Require all denied  (SHIPPED):"
start "C Limit + trailing denied" '    <Limit GET PUT DELETE>
        Require all granted
    </Limit>
    Require all denied'
echo
echo "Rule: Apache OR-s every Require that applies to a request (as if wrapped in"
echo "<RequireAny>). A is the trap — the directory-level 'Require all granted' is"
echo "OR-ed back in, so PROPFIND stays 207. B happens to work only because it has"
echo "no directory-level grant at all (it cannot carry Basic auth that way). C is"
echo "what 附录 A.2 ships: the trailing Require sits outside any <Limit>, so it"
echo "applies to every method, and for GET/PUT/DELETE the OR still grants."
