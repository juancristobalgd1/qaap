#!/usr/bin/env bash
# Regression for the hash-gated Caddy refresh in scripts/qaap-vps-update.sh (doc/qaap-ci-invariants.md,
# "Deploys hold traffic instead of 502"). Runs refresh_caddy against a fake docker; never touches a daemon.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UPDATE="$ROOT/scripts/qaap-vps-update.sh"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

pass() { echo "ok - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

# refresh_caddy and its helpers, extracted the way qaap-tenant-loopback-guard.test.sh does it.
{
    sed -n '/^caddy_host_digest() {$/,/^}$/p' "$UPDATE"
    sed -n '/^CADDY_SITES_DIGEST_FILE=/p' "$UPDATE"
    sed -n '/^caddy_record_sites_digest() {$/,/^}$/p' "$UPDATE"
    sed -n '/^refresh_caddy() {$/,/^}$/p' "$UPDATE"
} > "$TEST_ROOT/refresh.sh"
grep -q '^refresh_caddy() {' "$TEST_ROOT/refresh.sh" || fail 'refresh_caddy() not found in qaap-vps-update.sh'
grep -q '^caddy_host_digest() {' "$TEST_ROOT/refresh.sh" || fail 'caddy_host_digest() not found in qaap-vps-update.sh'

sum_cmd=sha256sum
command -v sha256sum >/dev/null 2>&1 || sum_cmd='shasum -a 256'

# Fake repo: deploy/caddy with a Caddyfile and one include of each kind.
FAKE_REPO="$TEST_ROOT/repo"
mkdir -p "$FAKE_REPO/deploy/caddy/aliases" "$FAKE_REPO/deploy/caddy/previews"
echo 'main' > "$FAKE_REPO/deploy/caddy/Caddyfile"
echo 'alias' > "$FAKE_REPO/deploy/caddy/aliases/public-alias.caddy"
echo 'preview' > "$FAKE_REPO/deploy/caddy/previews/duckdns.caddy"

# Fake docker. State files: running (exists = caddy running), live_caddyfile (digest line the container
# reports), loaded_sites (digest the container recorded), exec_fails (exists = every `exec` fails).
FAKE_STATE="$TEST_ROOT/state"
mkdir -p "$TEST_ROOT/bin" "$FAKE_STATE"
cat > "$TEST_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_STATE/calls"
[[ "$1" == compose ]] || exit 0
shift
case "$1" in
    config) echo theia; echo caddy ;;
    run) ;;
    ps) [[ -e "$FAKE_STATE/running" ]] && echo caddy-container-id || true ;;
    up) ;;
    exec)
        [[ ! -e "$FAKE_STATE/exec_fails" ]] || exit 1
        shift # exec
        shift # -T
        shift # caddy
        case "$1" in
            sh) cat "$FAKE_STATE/live_caddyfile" ;;
            cat) cat "$FAKE_STATE/loaded_sites" 2>/dev/null || true ;;
            caddy) ;; # reload
        esac
        ;;
esac
exit 0
MOCK
chmod +x "$TEST_ROOT/bin/docker"

run_refresh() {
    : > "$FAKE_STATE/calls"
    PATH="$TEST_ROOT/bin:$PATH" FAKE_STATE="$FAKE_STATE" REPO_DIR="$FAKE_REPO" \
        bash -c 'set -euo pipefail; source "$1"; refresh_caddy' _ "$TEST_ROOT/refresh.sh" > "$FAKE_STATE/out" 2>&1 \
        || { cat "$FAKE_STATE/out" >&2; fail "refresh_caddy exited non-zero ($1)"; }
}
calls() { cat "$FAKE_STATE/calls"; }

repo_caddyfile_digest() { (cd "$FAKE_REPO/deploy/caddy" && $sum_cmd Caddyfile); }
repo_sites_digest() { (cd "$FAKE_REPO/deploy/caddy" && $sum_cmd aliases/public-alias.caddy previews/duckdns.caddy | LC_ALL=C sort); }

sync_live() {
    touch "$FAKE_STATE/running"
    rm -f "$FAKE_STATE/exec_fails"
    repo_caddyfile_digest > "$FAKE_STATE/live_caddyfile"
    repo_sites_digest > "$FAKE_STATE/loaded_sites"
}

# 1. Unchanged config: validate only, no recreate and no reload.
sync_live
run_refresh unchanged
calls | grep -q 'caddy validate' || fail 'unchanged: caddy validate must still run'
calls | grep -q 'force-recreate' && fail 'unchanged: Caddy must not be recreated'
calls | grep -q 'caddy reload' && fail 'unchanged: Caddy must not be reloaded'
calls | grep -Eq 'compose up' && fail 'unchanged: nothing may be started'
grep -q 'unchanged; keeping it' "$FAKE_STATE/out" && pass 'unchanged config keeps Caddy untouched' || fail 'unchanged: missing log line'

# 2. Changed include: reload only.
sync_live
echo 'alias v2' > "$FAKE_REPO/deploy/caddy/aliases/public-alias.caddy"
run_refresh include
calls | grep -q 'caddy reload' || fail 'changed include: expected a reload'
calls | grep -q 'force-recreate' && fail 'changed include: must not recreate'
pass 'changed include reloads only'
echo 'alias' > "$FAKE_REPO/deploy/caddy/aliases/public-alias.caddy"

# 3. Changed Caddyfile: force-recreate.
sync_live
echo 'main v2' > "$FAKE_REPO/deploy/caddy/Caddyfile"
run_refresh caddyfile
calls | grep -q 'up -d --no-deps --force-recreate caddy' || fail 'changed Caddyfile: expected force-recreate'
calls | grep -q 'caddy reload' && fail 'changed Caddyfile: must not only reload'
pass 'changed Caddyfile force-recreates'
echo 'main' > "$FAKE_REPO/deploy/caddy/Caddyfile"

# 4. exec failing counts as "differs": never silently skip the refresh.
sync_live
touch "$FAKE_STATE/exec_fails"
run_refresh exec-fails
calls | grep -q 'up -d --no-deps --force-recreate caddy' && pass 'a failing exec forces a recreate' || fail 'failing exec must force-recreate'

# 5. Not running: start without force-recreate.
sync_live
rm -f "$FAKE_STATE/running"
run_refresh not-running
calls | grep -q 'up -d --no-deps caddy' || fail 'not running: expected up -d --no-deps caddy'
calls | grep -q 'force-recreate' && fail 'not running: must not force-recreate'
pass 'a stopped Caddy is started'

# 6. Ordering: the refresh_caddy call precedes every drain_agent_turns call; validate stays.
call_line="$(grep -n '^refresh_caddy$' "$UPDATE" | cut -d: -f1 | head -n1)"
[[ -n "$call_line" ]] || fail 'refresh_caddy call line not found in qaap-vps-update.sh'
[[ "$(grep -c '^refresh_caddy$' "$UPDATE")" == 1 ]] || fail 'refresh_caddy must be called exactly once'
# The drains live inside dispatch_theia_switch(), a function body that only runs when the dispatcher is CALLED. So the
# rule is: every call of dispatch_theia_switch comes after refresh_caddy, and no drain call sits outside that function
# ahead of refresh_caddy.
dispatch_start="$(grep -n '^dispatch_theia_switch() {$' "$UPDATE" | cut -d: -f1 | head -n1)"
dispatch_end="$(awk -v s="$dispatch_start" 'NR > s && /^}$/ { print NR; exit }' "$UPDATE")"
[[ -n "$dispatch_start" && -n "$dispatch_end" ]] || fail 'dispatch_theia_switch body not found'
dispatch_calls="$(grep -nE '^[[:space:]]+dispatch_theia_switch$' "$UPDATE" | cut -d: -f1)"
[[ -n "$dispatch_calls" ]] || fail 'dispatch_theia_switch call lines not found'
for line in $dispatch_calls; do
    (( call_line < line )) || fail "refresh_caddy (line $call_line) must come before dispatch_theia_switch (line $line)"
done
drain_lines="$(grep -nE '^[[:space:]]+drain_agent_turns$' "$UPDATE" | cut -d: -f1)"
[[ -n "$drain_lines" ]] || fail 'drain_agent_turns call lines not found'
for line in $drain_lines; do
    if (( line > dispatch_start && line < dispatch_end )); then continue; fi
    (( call_line < line )) || fail "refresh_caddy (line $call_line) must come before drain_agent_turns (line $line)"
done
pass 'refresh_caddy runs before every drain_agent_turns'
sed -n '/^refresh_caddy() {$/,/^}$/p' "$UPDATE" | grep -q 'caddy validate' && pass 'refresh_caddy keeps caddy validate' || fail 'caddy validate was dropped'

echo 'all Caddy refresh checks passed'
