#!/usr/bin/env bash
# Manage the VPS staging container (deploy, rollback, stop, resolve-prod-image) under a host lock.
# Run from the repository root on the VPS (e.g. /opt/qaap), or invoke via SSH from CI.
set -euo pipefail

REPO_DIR="${QAAP_REPO_DIR:-$(pwd)}"
STAGE="${QAAP_STAGING_DIR:-/opt/qaap-staging}"
RUNTIME_DIR="${QAAP_RUNTIME_DIR:-/opt/qaap-runtime}"
ENABLED_DIR="${QAAP_STAGING_CADDY_ENABLED_DIR:-$REPO_DIR/deploy/caddy/staging-enabled}"
CADDY_SRC="${QAAP_STAGING_CADDY_SRC:-deploy/caddy/staging.caddy}"
PREVIEW_CADDY_SRC="${QAAP_STAGING_PREVIEW_CADDY_SRC:-deploy/caddy/staging-previews.caddy}"
COMPOSE_FILE="${QAAP_STAGING_COMPOSE_FILE:-deploy/staging/compose.staging.yml}"
# Staging config of the release being deployed (CI): a base64 tar.gz of deploy/staging/compose.staging.yml,
# deploy/caddy/staging.caddy and deploy/caddy/staging-previews.caddy. Staging is deployed before the VPS
# checkout moves to the new release, so without it every staging config change applied one deploy late.
if [[ -n "${QAAP_STAGING_CONFIG_B64:-}" ]]; then
    STAGING_CONFIG_DIR="$(mktemp -d)"
    trap 'rm -rf "$STAGING_CONFIG_DIR"' EXIT
    printf '%s' "$QAAP_STAGING_CONFIG_B64" | base64 -d | tar -xzf - -C "$STAGING_CONFIG_DIR"
    [[ -f "$STAGING_CONFIG_DIR/deploy/staging/compose.staging.yml" ]] && COMPOSE_FILE="$STAGING_CONFIG_DIR/deploy/staging/compose.staging.yml"
    [[ -f "$STAGING_CONFIG_DIR/deploy/caddy/staging.caddy" ]] && CADDY_SRC="$STAGING_CONFIG_DIR/deploy/caddy/staging.caddy"
    [[ -f "$STAGING_CONFIG_DIR/deploy/caddy/staging-previews.caddy" ]] && PREVIEW_CADDY_SRC="$STAGING_CONFIG_DIR/deploy/caddy/staging-previews.caddy"
fi
ROOTLESS_SOCK="${QAAP_ROOTLESS_DOCKER_SOCK:-/run/user/1000/docker.sock}"
HEALTH_URL="${QAAP_STAGING_HEALTH_URL:-http://127.0.0.1:4874/qaap/api/health}"
HEALTH_ATTEMPTS="${QAAP_STAGING_HEALTH_ATTEMPTS:-60}"
HEALTH_SLEEP="${QAAP_STAGING_HEALTH_SLEEP:-5}"
CADDY_CONTAINER="${QAAP_CADDY_CONTAINER:-qaap-caddy-1}"
STAGING_CONTAINER="${QAAP_STAGING_CONTAINER:-qaap-staging-theia}"
ENV_FILE="${QAAP_VPS_ENV_FILE:-.env}"

reload_caddy() {
    docker exec "$CADDY_CONTAINER" caddy reload --config /etc/caddy/Caddyfile
}

# Staging previews get their own hosts (*.staging.<preview domain>, deploy/caddy/staging-previews.caddy).
# Published only when Caddy already serves the production preview hosts, so its domain and DuckDNS
# token are set; otherwise the file stays out and staging has no isolated previews, as before.
publish_staging_caddy() {
    cp "$CADDY_SRC" "$ENABLED_DIR/staging.caddy"
    if [[ -f "$PREVIEW_CADDY_SRC" ]] \
        && [[ "$(docker exec "$CADDY_CONTAINER" printenv QAAP_PREVIEW_CADDY_SITE 2>/dev/null || true)" == "duckdns" ]]; then
        cp "$PREVIEW_CADDY_SRC" "$ENABLED_DIR/staging-previews.caddy"
    else
        rm -f "$ENABLED_DIR/staging-previews.caddy"
    fi
}

unpublish_staging_caddy() {
    rm -f "$ENABLED_DIR/staging.caddy" "$ENABLED_DIR/staging-previews.caddy"
}

validate_immutable_image() {
    local img="${1:-}"
    if ! [[ "$img" =~ ^ghcr\.io/[a-z0-9._/-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]]; then
        echo "::error::image must be an immutable ghcr.io reference with @sha256 digest (got: ${img:-<empty>})" >&2
        return 1
    fi
}

with_staging_lock() {
    mkdir -p "$STAGE"
    local lock_file="$STAGE/.deploy.lock"
    if command -v flock >/dev/null 2>&1; then
        exec 9>"$lock_file"
        flock -x 9
    else
        local lock_dir="$STAGE/.deploy.lock.d"
        local waited=0
        while ! mkdir "$lock_dir" 2>/dev/null; do
            waited=$((waited + 1))
            if (( waited > 120 )); then
                echo "::error::timed out waiting for staging lock $lock_dir" >&2
                return 1
            fi
            sleep 1
        done
        trap 'rmdir "'"$lock_dir"'" 2>/dev/null || true' EXIT
    fi
}

read_public_host() {
    sed -n 's/^QAAP_PUBLIC_HOST=//p' "$ENV_FILE" | head -n 1
}

resolve_staging_running_image() {
    if [[ -s "$STAGE/.current-image" ]]; then
        local recorded
        recorded="$(head -n 1 "$STAGE/.current-image" | tr -d '[:space:]')"
        if [[ "$recorded" =~ ^ghcr\.io/[a-z0-9._/-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]]; then
            printf '%s\n' "$recorded"
            return 0
        fi
    fi
    local cid img_id rev repo_digest
    cid="$(docker inspect -f '{{.Image}}' "$STAGING_CONTAINER" 2>/dev/null || true)"
    [[ -n "$cid" ]] || return 0
    rev="$(docker image inspect "$cid" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true)"
    repo_digest="$(docker image inspect "$cid" --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null \
        | grep -E '@sha256:[0-9a-f]{64}$' | head -n 1 || true)"
    if [[ -n "$repo_digest" && "$rev" =~ ^[0-9a-f]{40}$ ]]; then
        printf '%s:%s@%s\n' "${repo_digest%@*}" "$rev" "${repo_digest##*@}"
    elif [[ -n "$repo_digest" ]]; then
        printf '%s\n' "$repo_digest"
    fi
}

record_previous_state() {
    local target_image="$1"
    local op_id="${2:-}"
    local prev_image prev_published=0
    local existing_op_id="" existing_target="" existing_prev="" existing_prev_pub=""
    if [[ -f "$STAGE/.previous-state" ]]; then
        existing_op_id="$(sed -n 's/^OP_ID=//p' "$STAGE/.previous-state" | head -n 1)"
        existing_target="$(sed -n 's/^TARGET_IMAGE=//p' "$STAGE/.previous-state" | head -n 1)"
        existing_prev="$(sed -n 's/^PREV_IMAGE=//p' "$STAGE/.previous-state" | head -n 1)"
        existing_prev_pub="$(sed -n 's/^PREV_PUBLISHED=//p' "$STAGE/.previous-state" | head -n 1)"
    fi
    prev_image="$(resolve_staging_running_image || true)"
    if [[ -f "$ENABLED_DIR/staging.caddy" ]]; then
        prev_published=1
    fi
    # Do not overwrite PREV_IMAGE with the same broken candidate if the same operation retries mid-failure.
    if [[ -n "$op_id" && "$existing_op_id" == "$op_id" && -n "$prev_image" && "$prev_image" == "$target_image" && -f "$STAGE/.previous-state" && "$existing_target" == "$target_image" && -n "$existing_prev" && "$existing_prev" != "$target_image" ]]; then
        prev_image="$existing_prev"
        prev_published="${existing_prev_pub:-$prev_published}"
    fi
    (
        umask 077
        printf 'OP_ID=%s\nTARGET_IMAGE=%s\nPREV_IMAGE=%s\nPREV_PUBLISHED=%s\n' \
            "$op_id" "$target_image" "$prev_image" "$prev_published" > "$STAGE/.previous-state"
    )
}

do_stop() {
    local public_host
    public_host="$(read_public_host)"
    unpublish_staging_caddy
    reload_caddy || true
    QAAP_STAGING_IMAGE=unused QAAP_PUBLIC_HOST="$public_host" \
        docker compose -p qaap-staging -f "$COMPOSE_FILE" down || true
    local r="docker -H unix://$ROOTLESS_SOCK"
    $r ps -aq --filter label=com.qaap.namespace=stg | xargs -r $r rm -f || true
    $r network ls -q --filter label=com.qaap.namespace=stg | xargs -r $r network rm || true
    rm -f "$STAGE/.current-image" "$STAGE/.previous-state"
    echo "staging stopped and unpublished"
}

do_deploy() {
    local image="$1"
    local copy_data="${2:-false}"
    local publish_caddy="${3:-1}"
    local op_id="${4:-}"
    local record_prev="${5:-1}"
    # Only the keep-serving rehearsal (qaap-staging-keep-serving-check.sh): leave the running tenant backends alone, as a
    # production deploy does. Every other staging deploy starts them clean.
    local keep_tenants="${6:-false}"
    validate_immutable_image "$image"

    local public_host
    public_host="$(read_public_host)"
    if [[ -z "$public_host" ]]; then
        echo "::error::QAAP_PUBLIC_HOST is missing from $ENV_FILE" >&2
        return 1
    fi

    if [[ -z "${STAGING_CLIENT_ID:-}" || -z "${STAGING_CLIENT_SECRET:-}" ]] && [[ ! -f "$STAGE/staging.env" ]]; then
        echo "::error::no staging OAuth app: set QAAP_STAGING_GITHUB_CLIENT_ID/SECRET in the Preview environment" >&2
        return 1
    fi

    if [[ "$record_prev" == "1" ]]; then
        record_previous_state "$image" "$op_id"
    fi

    mkdir -p "$STAGE"/{workspace/repos,worktrees,parallel,auth/users,theia-user,tenant-homes}
    if [[ ! -s "$STAGE/tenant-secret.env" ]]; then
        ( umask 077; printf 'QAAP_TENANT_BACKEND_MASTER_SECRET=%s\n' "$(openssl rand -hex 32)" > "$STAGE/tenant-secret.env" )
    fi
    if [[ -n "${STAGING_CLIENT_ID:-}" && -n "${STAGING_CLIENT_SECRET:-}" ]]; then
        ( umask 077; printf 'QAAP_GITHUB_CLIENT_ID=%s\nQAAP_GITHUB_CLIENT_SECRET=%s\n' "$STAGING_CLIENT_ID" "$STAGING_CLIENT_SECRET" > "$STAGE/staging.env" )
    fi
    test -f "$STAGE/staging.env" || { echo "::error::no staging OAuth app: set QAAP_STAGING_GITHUB_CLIENT_ID/SECRET in the Preview environment" >&2; return 1; }

    sed -i.bak '/^QAAP_TENANT_CONTAINER_[UG]ID=/d' "$STAGE/staging.env" && rm -f "$STAGE/staging.env.bak"
    printf 'QAAP_TENANT_CONTAINER_UID=0\nQAAP_TENANT_CONTAINER_GID=0\n' >> "$STAGE/staging.env"

    if [[ ! -s "$STAGE/secrets-key.env" ]]; then
        ( umask 077; printf 'QAAP_SECRETS_KEYS=stg1:%s\n' "$(openssl rand -base64 32)" > "$STAGE/secrets-key.env" )
    fi
    sed -i.bak '/^QAAP_SECRETS_KEYS=/d' "$STAGE/staging.env" && rm -f "$STAGE/staging.env.bak"
    cat "$STAGE/secrets-key.env" >> "$STAGE/staging.env"

    if [[ -s "$STAGE/staging.extra.env" ]]; then
        grep -E '^[A-Z][A-Z0-9_]*=' "$STAGE/staging.extra.env" | grep -vE '^(QAAP_GITHUB_CLIENT_ID|QAAP_GITHUB_CLIENT_SECRET|QAAP_SECRETS_KEYS|QAAP_TENANT_CONTAINER_[UG]ID)=' >> "$STAGE/staging.env" || true
    fi

    if [ -f scripts/qaap-staging-mirror-prod-flags.sh ]; then
        bash scripts/qaap-staging-mirror-prod-flags.sh "$STAGE/staging.env"
    else
        echo "::warning::staging feature-flag mirror skipped: script not in checkout yet"
    fi

    if [[ "$keep_tenants" != "true" ]]; then
        docker -H "unix://$ROOTLESS_SOCK" ps -aq --filter label=com.qaap.namespace=stg \
            | xargs -r docker -H "unix://$ROOTLESS_SOCK" rm -f || true
    fi

    if [[ "$copy_data" == "true" ]]; then
        QAAP_COPY_SRC_ROOT="$RUNTIME_DIR/auth/users" QAAP_COPY_DST_ROOT="$STAGE/auth/users" python3 - <<'PY'
import os, shutil, sqlite3
src_root = os.environ['QAAP_COPY_SRC_ROOT']
dst_root = os.environ['QAAP_COPY_DST_ROOT']
SKIP_DIRS = {'.qaap-agent-storage/cache', '.qaap-agent-storage/data/opencode/snapshot',
             '.qaap-agent-storage/data/opencode/log', '.qaap-agent-storage/data/opencode/repos'}
SIDE_FILES = ('-wal', '-shm', '-journal')
for login in ('juancristobalgd1', 'jcristgd'):
    src_user = os.path.join(src_root, login)
    if not os.path.isfile(os.path.join(src_user, 'tenant.sqlite')):
        continue
    dst_user = os.path.join(dst_root, login)
    for dirpath, dirnames, filenames in os.walk(src_user):
        rel = os.path.relpath(dirpath, src_user)
        dirnames[:] = [d for d in dirnames if os.path.normpath(os.path.join(rel, d)) not in SKIP_DIRS]
        os.makedirs(os.path.join(dst_user, rel), exist_ok=True)
        shutil.copymode(dirpath, os.path.join(dst_user, rel))
        src_stat = os.lstat(dirpath)
        os.lchown(os.path.join(dst_user, rel), src_stat.st_uid, src_stat.st_gid)
        for name in filenames:
            src, dst = os.path.join(dirpath, name), os.path.join(dst_user, rel, name)
            if name.endswith(SIDE_FILES) or os.path.islink(src):
                continue
            if name.endswith(('.sqlite', '.db')):
                with sqlite3.connect(f'file:{src}?mode=ro', uri=True) as s, sqlite3.connect(dst) as d:
                    s.backup(d)
            else:
                shutil.copy2(src, dst)
            src_stat = os.lstat(src)
            os.lchown(dst, src_stat.st_uid, src_stat.st_gid)
    print('copied', login)
PY
    fi

    local owner
    owner="$(stat -c %u:%g "$RUNTIME_DIR/auth" 2>/dev/null || stat -f '%u:%g' "$RUNTIME_DIR/auth")"
    find "$STAGE"/workspace "$STAGE"/worktrees "$STAGE"/parallel "$STAGE"/auth "$STAGE"/theia-user "$STAGE"/tenant-homes \
        -uid 0 -exec chown -h "$owner" {} + || true

    docker pull "$image"
    QAAP_STAGING_IMAGE="$image" QAAP_PUBLIC_HOST="$public_host" \
        docker compose -p qaap-staging -f "$COMPOSE_FILE" up -d --no-build --force-recreate

    local healthy=0 i
    for i in $(seq 1 "$HEALTH_ATTEMPTS"); do
        if curl -fsS -m 5 "$HEALTH_URL" >/dev/null; then
            healthy=1
            break
        fi
        sleep "$HEALTH_SLEEP"
    done
    if [[ "$healthy" != 1 ]]; then
        echo "::error::staging did not become healthy" >&2
        docker logs --tail 80 "$STAGING_CONTAINER" || true
        return 1
    fi

    # shellcheck source=scripts/qaap-vps-tenant-image.sh
    . scripts/qaap-vps-tenant-image.sh
    for _ in $(seq 1 60); do
        docker exec "$STAGING_CONTAINER" docker info >/dev/null 2>&1 && break
        sleep 1
    done
    local host_id
    host_id="$(docker image inspect "$image" --format '{{.Id}}')"
    pull_tenant_image_digest "$STAGING_CONTAINER" "${image%@*}" "$(tenant_image_digest_ref "$image")" "$host_id"
    if ! docker exec "$STAGING_CONTAINER" docker image inspect "$image" >/dev/null 2>&1; then
        echo "::error::staging tenant image missing from rootless Docker" >&2
        return 1
    fi
    echo "staging tenant image ready in rootless Docker"

    mkdir -p "$ENABLED_DIR"
    if [[ "$publish_caddy" == "1" ]]; then
        publish_staging_caddy
        reload_caddy
    fi
    ( umask 077; printf '%s\n' "$image" > "$STAGE/.current-image" )
    echo "staging healthy at https://staging.$public_host ($image)"
}

do_rollback() {
    local req_op_id="${1:-}"
    local recorded_op_id="" prev_image="" prev_published="1"
    if [[ -n "$req_op_id" ]]; then
        if [[ ! -f "$STAGE/.previous-state" ]]; then
            echo "[qaap-staging] rollback skipped: no state recorded for operation $req_op_id (staging untouched)"
            return 0
        fi
        recorded_op_id="$(sed -n 's/^OP_ID=//p' "$STAGE/.previous-state" | head -n 1)"
        if [[ "$recorded_op_id" != "$req_op_id" ]]; then
            echo "[qaap-staging] rollback skipped: state belongs to operation '${recorded_op_id:-none}', not '$req_op_id' (staging untouched)"
            return 0
        fi
    fi
    if [[ -f "$STAGE/.previous-state" ]]; then
        prev_image="$(sed -n 's/^PREV_IMAGE=//p' "$STAGE/.previous-state" | head -n 1)"
        prev_published="$(sed -n 's/^PREV_PUBLISHED=//p' "$STAGE/.previous-state" | head -n 1)"
    fi
    if [[ -n "$prev_image" ]]; then
        echo "[qaap-staging] rolling back staging to previous image: $prev_image (published=${prev_published:-1})"
        do_deploy "$prev_image" "false" "${prev_published:-1}" "" "0"
        if [[ "${prev_published:-1}" != "1" ]]; then
            unpublish_staging_caddy
            reload_caddy || true
        fi
        rm -f "$STAGE/.previous-state"
    else
        echo "[qaap-staging] no previous staging image recorded; stopping staging to avoid leaving a broken candidate live"
        do_stop
        rm -f "$STAGE/.previous-state"
    fi
}

do_resolve_prod_image() {
    # shellcheck source=scripts/qaap-theia-service.sh
    source "$REPO_DIR/scripts/qaap-theia-service.sh"
    local container="" image_id="" rev="" repo_digest=""
    container="$(qaap_active_theia 2>/dev/null || true)"
    if [[ -z "$container" ]]; then
        container="$(qaap_theia_containers 2>/dev/null | head -n 1 || true)"
    fi
    if [[ -z "$container" ]]; then
        echo "::error::no active production Theia container found" >&2
        return 1
    fi
    image_id="$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null || true)"
    if [[ -z "$image_id" ]]; then
        echo "::error::could not inspect image for production container $container" >&2
        return 1
    fi
    rev="$(docker image inspect "$image_id" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true)"
    repo_digest="$(docker image inspect "$image_id" --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null \
        | grep -E '@sha256:[0-9a-f]{64}$' | head -n 1 || true)"
    if [[ -z "$repo_digest" ]]; then
        echo "::error::production image $image_id has no immutable RepoDigest" >&2
        return 1
    fi
    if [[ "$rev" =~ ^[0-9a-f]{40}$ ]]; then
        printf '%s:%s@%s\n' "${repo_digest%@*}" "$rev" "${repo_digest##*@}"
    else
        printf '%s\n' "$repo_digest"
    fi
}

do_reconcile() {
    local req_op_id="${1:-}"
    if [[ -z "$req_op_id" ]]; then
        echo "::error::reconcile requires --op-id" >&2
        return 2
    fi
    if [[ ! -f "$STAGE/.previous-state" ]]; then
        echo "[qaap-staging] reconcile skipped: no state recorded for operation $req_op_id (staging untouched)"
        return 0
    fi
    local recorded_op_id=""
    recorded_op_id="$(sed -n 's/^OP_ID=//p' "$STAGE/.previous-state" | head -n 1)"
    if [[ "$recorded_op_id" != "$req_op_id" ]]; then
        echo "[qaap-staging] reconcile skipped: state belongs to operation '${recorded_op_id:-none}', not '$req_op_id' (staging untouched)"
        return 0
    fi

    local prod_image=""
    if prod_image="$(do_resolve_prod_image 2>/dev/null)" && [[ -n "$prod_image" ]]; then
        echo "[qaap-staging] reconciling staging to active production image: $prod_image (op=$req_op_id)"
        do_deploy "$prod_image" "false" 1 "" "0"
        rm -f "$STAGE/.previous-state"
    else
        echo "::warning::Could not resolve active production image; rolling staging back to previous state."
        do_rollback "$req_op_id"
    fi
}

main() {
    cd "$REPO_DIR"
    local cmd="${1:-}"
    if [[ -z "$cmd" ]]; then
        echo "Usage: $0 <deploy|rollback|reconcile|stop|resolve-prod-image> [options]" >&2
        exit 2
    fi
    shift

    case "$cmd" in
        deploy)
            local image="" copy_data="false" op_id="" keep_tenants="false"
            while [[ $# -gt 0 ]]; do
                case "$1" in
                    --image) image="${2:-}"; shift 2 ;;
                    --keep-tenants) keep_tenants="${2:-false}"; shift 2 ;;
                    --copy-operator-data) copy_data="${2:-false}"; shift 2 ;;
                    --op-id) op_id="${2:-}"; shift 2 ;;
                    *) echo "Unknown deploy option: $1" >&2; exit 2 ;;
                esac
            done
            with_staging_lock
            do_deploy "$image" "$copy_data" 1 "$op_id" 1 "$keep_tenants"
            ;;
        rollback)
            local op_id=""
            while [[ $# -gt 0 ]]; do
                case "$1" in
                    --op-id) op_id="${2:-}"; shift 2 ;;
                    *) echo "Unknown rollback option: $1" >&2; exit 2 ;;
                esac
            done
            with_staging_lock
            do_rollback "$op_id"
            ;;
        reconcile)
            local op_id=""
            while [[ $# -gt 0 ]]; do
                case "$1" in
                    --op-id) op_id="${2:-}"; shift 2 ;;
                    *) echo "Unknown reconcile option: $1" >&2; exit 2 ;;
                esac
            done
            if [[ -z "$op_id" ]]; then
                echo "::error::reconcile requires --op-id" >&2
                exit 2
            fi
            with_staging_lock
            do_reconcile "$op_id"
            ;;
        stop)
            with_staging_lock
            do_stop
            ;;
        resolve-prod-image)
            do_resolve_prod_image
            ;;
        *)
            echo "Unknown command: $cmd" >&2
            exit 2
            ;;
    esac
}

main "$@"
