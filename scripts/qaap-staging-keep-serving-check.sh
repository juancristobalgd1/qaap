#!/usr/bin/env bash
# Staging rehearsal of QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: two deploys in a row with a user connected.
# Run on the VPS. The steps, and what to look at in each one: doc/qaap-keep-serving-staging.md.
# It only ever touches staging (/opt/qaap-staging and containers labelled com.qaap.namespace=stg).
#
#   qaap-staging-keep-serving-check.sh first  <image A>   flags on, deploy A as usual (staging tenants start clean)
#   qaap-staging-keep-serving-check.sh second <image B>   deploy B and leave the running tenant backends alone
#   qaap-staging-keep-serving-check.sh status             images, backends and the log lines that matter
#   qaap-staging-keep-serving-check.sh restore            flags off, deploy the image production runs now
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATE="${QAAP_STAGING_UPDATE_SCRIPT:-$SCRIPT_DIR/qaap-staging-update.sh}"
STAGE="${QAAP_STAGING_DIR:-/opt/qaap-staging}"
export QAAP_REPO_DIR="${QAAP_REPO_DIR:-/opt/qaap}"
ROOTLESS="unix://${QAAP_ROOTLESS_DOCKER_SOCK:-/run/user/1000/docker.sock}"
CONTAINER="${QAAP_STAGING_CONTAINER:-qaap-staging-theia}"
FLAGS=(QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY=1 QAAP_TENANT_BACKEND_REFRESH=1)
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

status() {
    echo "== control plane (staging)"
    docker inspect "$CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' \
        | grep -E '^QAAP_(BUILD_SHA|TENANT_KEEP_SERVING[A-Z_]*|TENANT_BACKEND_REFRESH)=' || true
    echo "== tenant backends (staging): name, build, protocol, started"
    local id
    for id in $(docker -H "$ROOTLESS" ps -q --filter label=com.qaap.namespace=stg --filter label=com.qaap.tenant-backend=true); do
        docker -H "$ROOTLESS" inspect "$id" --format '{{.Name}} {{.State.StartedAt}} paused={{.State.Paused}}{{println}}{{range .Config.Env}}{{println .}}{{end}}' \
            | grep -E '^/|^QAAP_(BUILD_SHA|TENANT_BACKEND_CONTRACT)='
    done
    echo "== last wakes and refreshes"
    docker logs --since "${QAAP_CHECK_SINCE:-60m}" "$CONTAINER" 2>&1 \
        | grep -E 'backend (wake|refresh)|keeps serving|Recreating stale|Deferring recreation|protocol files' | tail -n 20 || true
}

case "${1:-}" in
    first)
        [[ -n "${2:-}" ]] || { echo "usage: $0 first <image A>" >&2; exit 2; }
        add_flags
        bash "$UPDATE" deploy --image "$2"
        status
        ;;
    second)
        [[ -n "${2:-}" ]] || { echo "usage: $0 second <image B>" >&2; exit 2; }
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
    *) sed -n '2,11p' "$0" >&2; exit 2 ;;
esac
