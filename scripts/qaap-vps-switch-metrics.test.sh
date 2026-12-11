#!/usr/bin/env bash
# Regression for switch_public_host in scripts/qaap-vps-update.sh: the Caddy switch sampler needs
# QAAP_PUBLIC_HOST, which on the VPS lives only in "$REPO_DIR/.env". Extracts the function and never touches a daemon.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UPDATE="$ROOT/scripts/qaap-vps-update.sh"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

pass() { echo "ok - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

sed -n '/^switch_public_host() {$/,/^}$/p' "$UPDATE" > "$TEST_ROOT/host.sh"
grep -q '^switch_public_host() {' "$TEST_ROOT/host.sh" || fail 'switch_public_host() not found in qaap-vps-update.sh'

# Runs switch_public_host with REPO_DIR pointing at a fake repo. Arg: .env content in printf format
# (empty means no .env file).
resolve() {
    local repo="$TEST_ROOT/repo-$RANDOM"
    mkdir -p "$repo"
    if [[ -n "$1" ]]; then
        printf "$1" > "$repo/.env"
    fi
    env -u QAAP_PUBLIC_HOST REPO_DIR="$repo" bash -c 'set -euo pipefail; source "$1"; switch_public_host' _ "$TEST_ROOT/host.sh"
}

expect() {
    local got="$1" want="$2" name="$3"
    [[ "$got" == "$want" ]] || fail "$name: got '$got', want '$want'"
    pass "$name"
}

expect "$(resolve 'QAAP_PUBLIC_HOST="qaaq.dev"\n')" 'qaaq.dev' 'double-quoted value is unquoted'
expect "$(resolve "QAAP_PUBLIC_HOST='qaaq.dev'\n")" 'qaaq.dev' 'single-quoted value is unquoted'
expect "$(resolve 'QAAP_PUBLIC_HOST=qaaq.dev\r\n')" 'qaaq.dev' 'trailing CR is stripped'
expect "$(resolve 'QAAP_PUBLIC_HOST=old.example\nKEEP=1\nQAAP_PUBLIC_HOST=qaaq.dev\n')" 'qaaq.dev' 'last occurrence wins'
expect "$(resolve 'QAAP_PUBLIC_HOST=qaaq.dev\n')" 'qaaq.dev' 'bare value is read'
expect "$(resolve 'KEEP=1\n')" '' 'missing key prints nothing'
expect "$(resolve '')" '' 'missing .env prints nothing'

# An exported QAAP_PUBLIC_HOST takes precedence over the file.
repo="$TEST_ROOT/repo-export"
mkdir -p "$repo"
printf 'QAAP_PUBLIC_HOST=from-file.example\n' > "$repo/.env"
got="$(QAAP_PUBLIC_HOST=from-env.example REPO_DIR="$repo" bash -c 'set -euo pipefail; source "$1"; switch_public_host' _ "$TEST_ROOT/host.sh")"
expect "$got" 'from-env.example' 'exported QAAP_PUBLIC_HOST takes precedence over .env'

# The file is parsed, never sourced: a shell command in the value must not run.
repo="$TEST_ROOT/repo-inject"
mkdir -p "$repo"
printf 'QAAP_PUBLIC_HOST=$(touch %s/pwned)\n' "$TEST_ROOT" > "$repo/.env"
env -u QAAP_PUBLIC_HOST REPO_DIR="$repo" bash -c 'set -euo pipefail; source "$1"; switch_public_host >/dev/null' _ "$TEST_ROOT/host.sh"
[[ ! -e "$TEST_ROOT/pwned" ]] || fail '.env value was executed'
pass '.env is not sourced'

echo 'all switch metrics host checks passed'
