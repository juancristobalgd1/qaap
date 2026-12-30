#!/usr/bin/env bash
# Staging rehearsal of QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: two deploys in a row with a user connected.
# Run on the VPS. The steps, and what to look at in each one: doc/qaap-keep-serving-staging.md.
# It only ever touches staging (/opt/qaap-staging and containers labelled com.qaap.namespace=stg).
#
#   qaap-staging-keep-serving-check.sh first    <A> <B>   check that B is newer, flags on, deploy A (staging tenants start clean)
#   qaap-staging-keep-serving-check.sh second   <A> <B>   deploy B and leave the running tenant backends alone
#   qaap-staging-keep-serving-check.sh rollback <A>       deploy A again, leaving them alone
#   qaap-staging-keep-serving-check.sh status             images, backends and the log lines that matter
#   qaap-staging-keep-serving-check.sh restore            flags off, deploy the image production runs now
# QAAP_CHECK_LIMIT_MINUTES=<n> with `first` shortens the limit of a kept backend (2 h by default).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATE="${QAAP_STAGING_UPDATE_SCRIPT:-$SCRIPT_DIR/qaap-staging-update.sh}"
STAGE="${QAAP_STAGING_DIR:-/opt/qaap-staging}"
export QAAP_REPO_DIR="${QAAP_REPO_DIR:-/opt/qaap}"
ROOTLESS="unix://${QAAP_ROOTLESS_DOCKER_SOCK:-/run/user/1000/docker.sock}"
CONTAINER="${QAAP_STAGING_CONTAINER:-qaap-staging-theia}"
FLAGS=(QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY=1 QAAP_TENANT_BACKEND_REFRESH=1 QAAP_TENANT_KEEP_SERVING_MAX_MS=7200000)
if [[ "${QAAP_CHECK_LIMIT_MINUTES:-}" =~ ^[1-9][0-9]*$ ]]; then
    FLAGS[2]="QAAP_TENANT_KEEP_SERVING_MAX_MS=$((QAAP_CHECK_LIMIT_MINUTES * 60000))"
fi
OWN="$STAGE/.keep-serving-check"

# Removes the flags only if this script added them ($OWN says so). staging.env is generated, but it is rebuilt from scratch only when the OAuth
# credentials are passed (CI), so on the VPS the flags would survive there.
remove_flags() {
    local file flag
    [[ -f "$OWN" ]] || return 0
    for file in "$STAGE/staging.extra.env" "$STAGE/staging.env"; do
        [[ -f "$file" ]] || continue
        for flag in "${FLAGS[@]}"; do
            sed -i.bak "/^${flag%%=*}=/d" "$file" && rm -f "$file.bak"
        done
    done
    rm -f "$OWN"
}

add_flags() {
    local flag
    remove_flags
    for flag in "${FLAGS[@]}"; do
        if grep -q "^${flag%%=*}=" "$STAGE/staging.extra.env" 2>/dev/null; then
            echo "staging.extra.env already sets ${flag%%=*}: remove it first, this script only undoes its own lines" >&2
            exit 1
        fi
    done
    : > "$OWN"
    ( umask 077; for flag in "${FLAGS[@]}"; do printf '%s\n' "$flag"; done >> "$STAGE/staging.extra.env" )
}

# A backend is only kept when the serving image was created later than its own. A build that takes every layer from the
# cache can keep the old date, and the rehearsal would then show a recreation that proves nothing.
require_newer() {
    local image a b
    for image in "$1" "$2"; do
        docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >/dev/null
    done
    a="$(docker image inspect "$1" --format '{{.Created}}')"
    b="$(docker image inspect "$2" --format '{{.Created}}')"
    python3 - "$a" "$b" <<'PY' || { echo "image B ($b) is not newer than image A ($a): build B again with a change that is compiled into it" >&2; exit 1; }
import datetime, re, sys
def at(value):
    whole, fraction, zone = re.fullmatch(r'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)', value).groups()
    return datetime.datetime.fromisoformat(whole + ('+00:00' if zone == 'Z' else zone)).timestamp() + float(fraction or 0)
sys.exit(0 if at(sys.argv[2]) > at(sys.argv[1]) else 1)
PY
}

status() {
    echo "== control plane (staging)"
    docker inspect "$CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' \
        | grep -E '^QAAP_(BUILD_SHA|TENANT_KEEP_SERVING[A-Z_]*|TENANT_BACKEND_REFRESH)=' || true
    echo "== tenant backends (staging): name, start time, hash of its configuration and protocol, build"
    local id
    for id in $(docker -H "$ROOTLESS" ps -q --filter label=com.qaap.namespace=stg --filter label=com.qaap.tenant-backend=true); do
        docker -H "$ROOTLESS" inspect "$id" --format '{{.Name}} {{.State.StartedAt}} paused={{.State.Paused}} spec={{index .Config.Labels "com.qaap.tenant-backend-spec"}}{{println}}{{range .Config.Env}}{{println .}}{{end}}' \
            | grep -E '^/|^QAAP_BUILD_SHA='
    done
    echo "== last wakes and refreshes"
    docker logs --since "${QAAP_CHECK_SINCE:-60m}" "$CONTAINER" 2>&1 \
        | grep -E 'backend (wake|refresh)|keeps serving|Recreating stale|Deferring recreation|protocol files' | tail -n 20 || true
}

case "${1:-}" in
    first)
        [[ -n "${2:-}" && -n "${3:-}" ]] || { echo "usage: $0 first <image A> <image B>" >&2; exit 2; }
        require_newer "$2" "$3"
        add_flags
        if ! bash "$UPDATE" deploy --image "$2"; then
            remove_flags
            echo "deploying A failed: the flags are out of the files again; run '$0 restore' to leave staging as production" >&2
            exit 1
        fi
        status
        ;;
    second)
        [[ -n "${2:-}" && -n "${3:-}" ]] || { echo "usage: $0 second <image A> <image B>" >&2; exit 2; }
        require_newer "$2" "$3"
        bash "$UPDATE" deploy --image "$3" --keep-tenants true
        status
        ;;
    rollback)
        [[ -n "${2:-}" ]] || { echo "usage: $0 rollback <image A>" >&2; exit 2; }
        bash "$UPDATE" deploy --image "$2" --keep-tenants true
        status
        ;;
    status) status ;;
    restore)
        remove_flags
        image="$(bash "$UPDATE" resolve-prod-image | tail -n 1)"
        bash "$UPDATE" deploy --image "$image"
        status
        if docker inspect "$CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -q '^QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY=1'; then
            echo "staging still has the flag on" >&2
            exit 1
        fi
        echo "staging restored to production's image: $image"
        ;;
    *) sed -n '2,13p' "$0" >&2; exit 2 ;;
esac
