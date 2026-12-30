#!/usr/bin/env bash
# Update a Qaap VPS deployment (Docker Compose).
# Run on the VPS from the repo root, e.g. /opt/qaap:
#   ./scripts/qaap-vps-update.sh
#   ./scripts/qaap-vps-update.sh --branch cursor/agent-trace-cursor-parity-ae9f
#   ./scripts/qaap-vps-update.sh --revision <sha> --image ghcr.io/owner/qaap:<sha>@sha256:<digest>
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

BRANCH="${QAAP_VPS_BRANCH:-master}"
NO_CACHE=0
IMAGE_REF="${QAAP_THEIA_IMAGE:-}"
REVISION=""
IMAGE_OPTION_SET=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --branch)
            [[ $# -ge 2 ]] || { echo "--branch requires a value" >&2; exit 1; }
            BRANCH="$2"
            shift 2
            ;;
        --no-cache)
            NO_CACHE=1
            shift
            ;;
        --image)
            [[ $# -ge 2 ]] || { echo "--image requires a value" >&2; exit 1; }
            IMAGE_REF="$2"
            IMAGE_OPTION_SET=1
            shift 2
            ;;
        --revision)
            [[ $# -ge 2 ]] || { echo "--revision requires a value" >&2; exit 1; }
            REVISION="$2"
            shift 2
            ;;
        -h|--help)
            echo "Usage: $0 [--branch <name>] [--revision <sha>] [--image <ref>] [--no-cache]"
            echo "  QAAP_VPS_BRANCH  default branch if --branch omitted (default: master)"
            echo "  QAAP_THEIA_IMAGE immutable prebuilt image; omit to build from source"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 1
            ;;
    esac
done

if ! command -v docker >/dev/null; then
    echo "docker not found" >&2
    exit 1
fi

ensure_docker_pull_space() {
    local minimum_free_gb="${QAAP_DOCKER_MIN_FREE_GB:-25}"
    if [[ ! "$minimum_free_gb" =~ ^[0-9]+$ ]]; then
        echo "QAAP_DOCKER_MIN_FREE_GB must be a non-negative integer: $minimum_free_gb" >&2
        exit 1
    fi

    local docker_root
    docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
    if [[ -z "$docker_root" || ! -d "$docker_root" ]]; then
        docker_root="/"
    fi

    local available_kb
    available_kb="$(df -Pk "$docker_root" | awk 'NR == 2 { print $4 }')"
    if [[ ! "$available_kb" =~ ^[0-9]+$ ]]; then
        echo "Could not determine free space for Docker root: $docker_root" >&2
        exit 1
    fi

    local minimum_free_kb=$((minimum_free_gb * 1024 * 1024))
    echo "[qaap-vps-update] Docker free space: $((available_kb / 1024 / 1024)) GiB (minimum: ${minimum_free_gb} GiB)"
    if (( available_kb >= minimum_free_kb )); then
        return
    fi

    echo "[qaap-vps-update] low Docker disk space; pruning build cache only (retain rollback/migration images)"
    docker builder prune --all --force | tail -n 1

    available_kb="$(df -Pk "$docker_root" | awk 'NR == 2 { print $4 }')"
    echo "[qaap-vps-update] Docker free space after prune: $((available_kb / 1024 / 1024)) GiB"
    if (( available_kb < minimum_free_kb )); then
        echo "Insufficient Docker disk space after pruning: need ${minimum_free_gb} GiB under $docker_root" >&2
        exit 1
    fi
}

ensure_caddy_image() {
    # Caddy is built locally (deploy/caddy/Dockerfile adds the DuckDNS DNS provider for isolated
    # preview hosts). Build it before any `up --no-build`, so a failed build stops the deploy while
    # the current containers keep serving. Cached layers make this a no-op after the first build.
    if ! docker compose config --services | grep -Fxq caddy; then
        return 0
    fi
    echo "[qaap-vps-update] building Caddy image"
    docker compose build caddy
}

# sha256 listing "<hash>  <path>" of the files matching the (unexpanded) glob arguments, relative to
# deploy/caddy, sorted: same format as the container-side listing in refresh_caddy.
caddy_host_digest() {
    local sum=sha256sum pattern file
    command -v sha256sum >/dev/null 2>&1 || sum='shasum -a 256'
    (
        cd "$REPO_DIR/deploy/caddy" || exit 0
        for pattern in "$@"; do
            for file in $pattern; do
                [[ -f "$file" ]] && $sum "$file"
            done
        done | LC_ALL=C sort
    ) || true
}

CADDY_SITES_DIGEST_FILE=/config/qaap-sites.sha256

# Remember which included-sites digest the running Caddy has loaded (best effort, never fatal).
caddy_record_sites_digest() {
    printf '%s\n' "$1" | docker compose exec -T caddy sh -c "cat > $CADDY_SITES_DIGEST_FILE" >/dev/null 2>&1 || true
}

refresh_caddy() {
    # Git replaces a checked-out bind-mounted file by inode. A running Caddy container can keep
    # the old inode, so `docker compose up -d` may leave the previous Caddyfile active even though
    # the repository contains the new one. Validate the fresh bind mount first (this runs BEFORE the
    # switch, so a bad Caddyfile fails the deploy while the old release still serves), then touch the
    # running Caddy only when its live configuration differs from the repository: an unchanged Caddy
    # keeps serving (and holding requests) through the Theia switch. `--no-deps` is deliberate: a
    # config refresh must never rebuild the Theia image.
    if ! docker compose config --services | grep -Fxq caddy; then
        return 0
    fi

    echo "[qaap-vps-update] validating Caddy configuration"
    docker compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

    if [[ -z "$(docker compose ps -q --status running caddy 2>/dev/null | tr -d '\r')" ]]; then
        echo "[qaap-vps-update] Caddy is not running; starting it"
        docker compose up -d --no-deps caddy
        caddy_record_sites_digest "$(caddy_host_digest 'aliases/*.caddy' 'previews/*.caddy')"
        return 0
    fi

    # A failing `exec` yields an empty/different digest, which counts as "differs" (never skip a refresh).
    local want live
    want="$(caddy_host_digest Caddyfile)"
    live="$(docker compose exec -T caddy sh -c 'cd /etc/caddy && sha256sum Caddyfile' 2>/dev/null | tr -d '\r' || true)"
    if [[ -z "$want" || "$want" != "$live" ]]; then
        echo "[qaap-vps-update] Caddyfile differs from the running one; recreating Caddy to refresh the bind mount"
        docker compose up -d --no-deps --force-recreate caddy
        caddy_record_sites_digest "$(caddy_host_digest 'aliases/*.caddy' 'previews/*.caddy')"
        return 0
    fi

    # aliases/ and previews/ are directory mounts, so the container already sees new files and cannot
    # tell what Caddy has LOADED. Compare against the digest recorded in the caddy_config volume after
    # the last load; a missing record counts as "differs" (a reload of an identical config is harmless).
    want="$(caddy_host_digest 'aliases/*.caddy' 'previews/*.caddy')"
    live="$(docker compose exec -T caddy cat "$CADDY_SITES_DIGEST_FILE" 2>/dev/null | tr -d '\r' || true)"
    if [[ "$want" != "$live" ]]; then
        echo "[qaap-vps-update] Caddy included sites changed; reloading Caddy"
        if docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
            caddy_record_sites_digest "$want"
        else
            echo "[qaap-vps-update] Caddy reload failed; recreating Caddy" >&2
            docker compose up -d --no-deps --force-recreate caddy
            caddy_record_sites_digest "$want"
        fi
        return 0
    fi

    echo "[qaap-vps-update] Caddy config unchanged; keeping it"
}

# Tenant image seeding of the rootless daemon (preload_tenant_image); sourced so it can be tested
# with a fake docker.
# Optional read-only GHCR login for the pulls (no-op unless QAAP_GHCR_USERNAME/QAAP_GHCR_READ_TOKEN are set).
# shellcheck source=scripts/qaap-ghcr-read-auth.sh
source "$REPO_DIR/scripts/qaap-ghcr-read-auth.sh"

# shellcheck source=scripts/qaap-vps-tenant-image.sh
source "$REPO_DIR/scripts/qaap-vps-tenant-image.sh"

# The new control plane hands tenants the new image as soon as it serves, and seeding the rootless
# daemon takes minutes (a registry pull of the changed layers, or `docker save | docker load` of
# the whole image as fallback). Seed the rootless daemon through the
# still-serving container first so tenants never ask for an image it does not have yet
# ("Tenant backend unavailable ... No such image"). Best effort: a first deploy has no running
# container, and the post-switch preload still runs either way.
preload_tenant_image_before_switch() {
    local running="${ACTIVE_ID:-}"
    if [[ -z "$running" ]]; then
        echo '[qaap-vps-update] no running Theia container; tenant image will be seeded after the switch'
        return 0
    fi
    echo '[qaap-vps-update] seeding tenant image into rootless Docker before switching the control plane'
    if ! preload_tenant_image "$running" "${QAAP_TENANT_DOCKER_IMAGE:-}"; then
        echo '[qaap-vps-update] pre-switch tenant image seed failed; retrying after the switch' >&2
        return 0
    fi
    # Before the switch: the users who are connected wake their backend on the new image right after it.
    warm_tenant_image "$running" "${QAAP_TENANT_DOCKER_IMAGE:-}"
}

# Joins the background prefetch started next to the host pull (if any) and shows its output.
wait_tenant_image_prefetch() {
    if [[ -n "${TENANT_PREFETCH_PID:-}" ]]; then
        wait "$TENANT_PREFETCH_PID" || true
        TENANT_PREFETCH_PID=''
        grep -v -E ' (Downloading|Extracting|Waiting|Verifying Checksum) ' "$TENANT_PREFETCH_LOG" || true
    fi
    if [[ -n "${TENANT_PREFETCH_LOG:-}" ]]; then
        rm -f -- "$TENANT_PREFETCH_LOG"
    fi
}

# Post-deploy image cleanup (prune_old_qaap_images); sourced so it can be tested with a fake docker.
# shellcheck source=scripts/qaap-vps-image-prune.sh
source "$REPO_DIR/scripts/qaap-vps-image-prune.sh"
source "$REPO_DIR/scripts/qaap-vps-prewarm.sh"
source "$REPO_DIR/scripts/qaap-theia-service.sh"

# Resolve service and container together. A caller must never independently query the
# active color and then accidentally use an ID from another Compose result.
select_active_theia() {
    local active
    active="$(qaap_theia_single_running)" || return $?
    ACTIVE_SERVICE="${active%% *}"
    ACTIVE_ID="${active#* }"
    [[ "$ACTIVE_SERVICE" == theia || "$ACTIVE_SERVICE" == theia-green ]] &&
        [[ "$ACTIVE_ID" =~ ^[0-9a-f]{64}$ ]]
}

# Right after `compose up -d` the new container can still be `restarting` (a crash-looping first boot) or not listed as
# `running` yet, so an empty inventory (rc 1) is retried like the health loop below does (default 60 x 5 s, ~5 min). Any
# other failure (docker error, several colors running, an invalid id) is final.
select_active_theia_after_up() {
    local attempts="${QAAP_SELECT_ACTIVE_ATTEMPTS:-60}" interval="${QAAP_SELECT_ACTIVE_INTERVAL_SECONDS:-5}" attempt rc
    for (( attempt = 1; attempt <= attempts; attempt++ )); do
        rc=0
        select_active_theia && return 0 || rc=$?
        (( rc == 1 )) || return "$rc"
        (( attempt == attempts )) || sleep "$interval"
    done
    return 1
}

# Serial path while green serves: Compose only knows blue as the default service, and a blue that starts next to a live
# green would block on green's writer lock forever. Stop green gracefully first (its own drain already ran), so the
# `up -d` that follows starts blue (alias, restart policy and lock env all come from Compose). GREEN_RESTORE_ID stays set
# until blue is confirmed, so a failure or a dying updater puts green back instead of leaving an outage.
GREEN_RESTORE_ID=''
serial_leave_green() {
    local green_id="$1"
    echo '[qaap-vps-update] green Theia is serving; stopping it so the serial deploy ends on blue'
    GREEN_RESTORE_ID="$green_id"
    qaap_theia_compose stop -t 20 "$QAAP_THEIA_GREEN_SERVICE" || return $?
}

serial_restore_green() {
    [[ -n "$GREEN_RESTORE_ID" ]] || return 0
    local green_id="$GREEN_RESTORE_ID"
    GREEN_RESTORE_ID=''
    echo "[qaap-vps-update] serial update did not complete; restarting the previous green container" >&2
    # A half-started blue would take the writer lock from green.
    qaap_theia_compose stop -t 20 "$QAAP_THEIA_BLUE_SERVICE" >/dev/null 2>&1 || true
    docker start "$green_id" >/dev/null 2>&1 || echo '[qaap-vps-update] could not restart green; see docs: doc/qaap-prewarm-handoff-runbook.md' >&2
}

# `unchanged` plan (same SHA as the active color): the active Theia keeps serving, but .env and Compose changes of every
# other service still apply. Caddy has its own refresh_caddy path (validated, reloaded without dropping held requests).
apply_other_services_unchanged() {
    local services service
    local -a others=()
    services="$(docker compose config --services)" || return $?
    while IFS= read -r service; do
        case "$service" in
            ''|theia|theia-green|caddy) continue ;;
        esac
        others+=("$service")
    done <<< "$services"
    if (( ${#others[@]} == 0 )); then
        return 0
    fi
    echo "[qaap-vps-update] applying configuration of other services: ${others[*]}"
    docker compose up -d --no-build --no-deps "${others[@]}"
}

# This switch dispatcher is also exercised by the Docker-free updater contract tests.
dispatch_theia_switch() {
    case "${QAAP_PREWARM_PLAN:-serial}" in
        bootstrap)
            [[ "$ACTIVE_SERVICE" == theia ]] || { echo '[qaap-vps-update] bootstrap is only valid on blue' >&2; return 1; }
            export QAAP_WRITER_LOCK_FILE="${QAAP_PREWARM_LOCK:-/home/theia/.qaap/deploy/writer.lock}"
            wait_tenant_image_prefetch
            preload_tenant_image_before_switch
            drain_agent_turns
            start_switch_samplers || true
            docker compose up -d --no-build || return $?
            select_active_theia_after_up || { echo '[qaap-vps-update] cannot identify exactly one active Theia color after bootstrap' >&2; return 1; }
            end_drain_after_switch
            ;;
        unchanged)
            wait_tenant_image_prefetch
            echo '[qaap-vps-update] prewarm image is unchanged; keeping the active container'
            apply_other_services_unchanged || return $?
            ;;
        switch)
            wait_tenant_image_prefetch
            preload_tenant_image_before_switch
            start_switch_samplers || true
            # The drain itself starts inside the coordinator's commit, which runs detached and owns it (and its recovery)
            # once the recovery journal exists. Until then this updater is the only owner (see undo_drain_on_failure).
            PREWARM_DRAIN_OWNED=1
            qaap_prewarm_run "$ACTIVE_ID" "$IMAGE_REF" "$BEFORE" "$(switch_public_host)" || return $?
            PREWARM_DRAIN_OWNED=0
            ACTIVE_ID="$QAAP_PREWARM_NEW_ID"
            ACTIVE_SERVICE="$QAAP_PREWARM_IDLE_SERVICE"
            DRAIN_ACTIVE=0
            ;;
        serial)
            wait_tenant_image_prefetch
            preload_tenant_image_before_switch
            drain_agent_turns
            start_switch_samplers || true
            local rc=0
            if [[ "$ACTIVE_SERVICE" == "$QAAP_THEIA_GREEN_SERVICE" ]]; then
                serial_leave_green "$ACTIVE_ID" || return $?
            fi
            if [[ -n "$IMAGE_REF" ]]; then
                docker compose up -d --no-build || { rc=$?; serial_restore_green; return "$rc"; }
            else
                docker compose up -d || { rc=$?; serial_restore_green; return "$rc"; }
            fi
            select_active_theia_after_up || {
                echo '[qaap-vps-update] cannot identify exactly one active Theia color after serial update' >&2
                serial_restore_green
                return 1
            }
            if [[ -n "$GREEN_RESTORE_ID" ]]; then
                # Blue serves now; drop the stopped green so it does not pin its image or confuse the selectors.
                GREEN_RESTORE_ID=''
                qaap_theia_compose rm -f "$QAAP_THEIA_GREEN_SERVICE" >/dev/null 2>&1 \
                    || echo '[qaap-vps-update] could not remove the stopped green container (ignored)' >&2
            fi
            end_drain_after_switch
            ;;
        *) echo "[qaap-vps-update] invalid prewarm plan: ${QAAP_PREWARM_PLAN:-}" >&2; return 1 ;;
    esac
}

# Deploy drain state (see the comment at the drain_agent_turns call site).
DRAIN_TIMEOUT_SECONDS="${QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS:-900}"
DRAIN_ACTIVE=0

drain_request() {
    # $1 method, $2 runtime sub-path, $3 optional JSON body. Prints the JSON answer; non-zero when the
    # serving container has no drain endpoint (older image) or is unreachable.
    # The serving backend writes a per-process token readable only by its own user (the one `exec`
    # runs as); images older than the token simply ignore the header.
    docker exec -i "$ACTIVE_ID" node -e '
        const [method, path, body] = process.argv.slice(1);
        const os = require("os");
        const tokenFile = process.env.QAAP_DEPLOY_TOKEN_FILE || require("path").join(os.homedir(), ".qaap", "deploy", "drain.token");
        let token = "";
        try { token = require("fs").readFileSync(tokenFile, "utf8").trim(); } catch { /* older image */ }
        const headers = { "content-type": "application/json" };
        if (token) { headers["x-qaap-deploy-token"] = token; }
        const req = require("http").request({
            host: "127.0.0.1", port: process.env.PORT || 4873, method,
            path: "/qaap/api/cloud/runtime/" + path,
            headers, timeout: 5000,
        }, res => {
            let data = "";
            res.on("data", chunk => data += chunk);
            res.on("end", () => { if (res.statusCode !== 200) { process.exit(2); } process.stdout.write(data); });
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", () => process.exit(1));
        if (body) { req.write(body); }
        req.end();
    ' "$1" "$2" "${3:-}" 2>/dev/null
}

# Who ends the drain when the updater exits early (failure, SIGHUP from a dropped SSH session, cancelled job):
#  - serial / bootstrap plans: this updater, always (DRAIN_ACTIVE).
#  - switch plan: the drain starts inside the coordinator's detached commit, which owns it from the moment the recovery
#    journal exists (a dying updater must not race it: its rollback or the recover unit ends the drain). Before the
#    journal exists nothing was handed off, so ending the drain here is safe and idempotent.
PREWARM_DRAIN_OWNED=0
prewarm_handed_off() {
    [[ -n "${QAAP_PREWARM_JOURNAL:-}" && ( -e "$QAAP_PREWARM_JOURNAL" || -L "$QAAP_PREWARM_JOURNAL" ) ]]
}
undo_drain_on_failure() {
    local owned=0
    [[ "$DRAIN_ACTIVE" -eq 1 ]] && owned=1
    [[ "$PREWARM_DRAIN_OWNED" -eq 1 ]] && ! prewarm_handed_off && owned=1
    if (( owned )); then
        echo "[qaap-vps-update] deploy failed before the switch completed; ending agent drain" >&2
        drain_request POST drain '{"draining":false}' >/dev/null || true
    fi
    serial_restore_green || true
}
# Installs the automatic recovery unit of an interrupted handoff (qaap_prewarm_install_recover, from qaap-vps-prewarm.sh).
# $1 = 1 when the handoff flag is on: then a unit that cannot be installed fails the deploy (a handoff without recovery
# is not allowed). Flag off: nothing to recover (no handoff ran, the coordinator state is not initialized), so the unit is
# not touched and a flag-off deploy can never fail because of it.
ensure_prewarm_recover_unit() {
    if [[ "${1:-0}" != 1 ]]; then
        return 0
    fi
    qaap_prewarm_install_recover || {
        echo '[qaap-vps-update] could not install the prewarm recovery unit; refusing a handoff deploy without automatic recovery' >&2
        return 1
    }
}

# The contract test sources only the real selectors/dispatcher, never the deployment body.
if [[ "${QAAP_VPS_UPDATE_TEST_SOURCE_ONLY:-}" == 1 && "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0 2>/dev/null || exit 0
fi

preserve_legacy_bind_mounts() {
    local container_id="$1"
    local legacy_root='/opt/qaap-runtime'
    local workspace_mount auth_mount theia_user_mount worktrees_mount parallel_mount tenant_homes_mount
    workspace_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"
    auth_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/home/theia/.qaap"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"
    theia_user_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/home/theia/.theia"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"
    worktrees_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/tmp/qaap-worktrees"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"
    parallel_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/tmp/qaap-parallel"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"
    tenant_homes_mount="$(docker inspect "$container_id" --format '{{range .Mounts}}{{if eq .Destination "/home/qaap-tenants"}}{{.Type}}|{{.Source}}|{{.RW}}{{end}}{{end}}')"

    if [[ "$workspace_mount" == "bind|$legacy_root/workspace|true" &&
        "$auth_mount" == "bind|$legacy_root/auth|true" &&
        "$theia_user_mount" == "bind|$legacy_root/theia-user|true" &&
        "$worktrees_mount" == "bind|$legacy_root/worktrees|true" &&
        "$parallel_mount" == "bind|$legacy_root/parallel|true" &&
        "$tenant_homes_mount" == "bind|$legacy_root/tenant-homes|true" ]]; then
        # These directories are already persistent. Keep the old sources so an update does not
        # replace populated auth, settings, workspace or task state with empty named volumes.
        export QAAP_WORKSPACE_SOURCE="$legacy_root/workspace"
        export QAAP_AUTH_DATA_SOURCE="$legacy_root/auth"
        export QAAP_THEIA_USER_SOURCE="$legacy_root/theia-user"
        export QAAP_WORKTREES_SOURCE="$legacy_root/worktrees"
        export QAAP_PARALLEL_SOURCE="$legacy_root/parallel"
        export QAAP_TENANT_HOMES_SOURCE="$legacy_root/tenant-homes"
        echo "[qaap-vps-update] preserving legacy bind-mounted runtime at $legacy_root"
    fi
}

run_runtime_state_check() {
    local selected_id="${1:-}" container_ids
    if [[ -n "$selected_id" ]]; then
        container_ids=("$selected_id")
    else
        mapfile -t container_ids < <(docker compose ps -aq theia | tr -d '\r' | sed '/^$/d')
    fi
    if (( ${#container_ids[@]} > 1 )); then
        echo '[qaap-vps-update] expected exactly one existing Theia container for runtime-state migration' >&2
        exit 1
    fi
    if (( ${#container_ids[@]} == 1 )); then
        preserve_legacy_bind_mounts "${container_ids[0]}"
    fi

    if command -v node >/dev/null 2>&1; then
        local -a check_args=(--check)
        [[ -z "$selected_id" ]] || check_args+=(--container-id "$selected_id")
        node scripts/qaap-persist-runtime-state.mjs "${check_args[@]}"
        return
    fi

    # Node.js is a runtime dependency of the image, not of the VPS host. Run the exact migration
    # check from the current checkout in a temporary Theia container when the host has no Node.
    # This also works before the new image is built because the scripts directory is bind-mounted.
    if (( ${#container_ids[@]} == 0 )); then
        echo '[qaap-vps-update] host Node.js not found; no existing Theia container, skipping runtime-state migration check'
        return
    fi

    local container_id compose_config docker_host docker_socket docker_socket_target docker_socket_owner=''
    container_id="${container_ids[0]}"
    preserve_legacy_bind_mounts "$container_id"
    compose_config="$(docker compose config --format json)"
    docker_host="${DOCKER_HOST:-}"
    if [[ -z "$docker_host" ]]; then
        docker_host="$(docker context inspect --format '{{ .Endpoints.docker.Host }}' 2>/dev/null | sed -n '1p' || true)"
    fi
    if [[ -z "$docker_host" ]]; then
        docker_host='unix:///var/run/docker.sock'
    fi
    if [[ "$docker_host" == unix://* ]]; then
        docker_socket="${docker_host#unix://}"
        if [[ ! -S "$docker_socket" ]]; then
            echo "Docker endpoint is not a local socket accessible to the temporary container: $docker_host" >&2
            exit 1
        fi
        docker_socket_owner="$(stat -c '%u' "$docker_socket")"
    fi
    echo '[qaap-vps-update] host Node.js not found; running runtime-state check in a temporary Theia container'
    local -a docker_socket_args=(-e "DOCKER_HOST=$docker_host")
    # Rootful Docker sockets are normally owned by uid 0, while the supported rootless socket is
    # owned by uid 1000 (theia). Match the temporary container user to the socket owner so either
    # daemon can be queried without weakening the permanent service's isolation policy.
    if [[ "$docker_host" == unix://* && "$docker_socket_owner" == 0 ]]; then
        docker_socket_args+=(--user 0)
    else
        docker_socket_args+=(--user 1000)
    fi
    if [[ "$docker_host" == unix://* ]]; then
        docker_socket_target="${QAAP_DOCKER_SOCKET_TARGET:-/run/user/1000/docker.sock}"
        if [[ "$docker_socket" != "$docker_socket_target" ]]; then
            docker_socket_args+=(-v "$docker_socket:$docker_socket")
        fi
    fi
    printf '%s' "$compose_config" | docker compose run --rm --no-deps -T "${docker_socket_args[@]}" \
        -v "$REPO_DIR/scripts:/tmp/qaap-migration-scripts:ro" \
        theia node /tmp/qaap-migration-scripts/qaap-persist-runtime-state.mjs \
        --check --container-id "$container_id" --compose-config-stdin
}

# Rootless tenants reach the host loopback through slirp4netns (10.0.2.2 -> 127.0.0.1) as the
# rootless UID; without this guard they reached the unauthenticated control plane on :4873.
# Installs deploy/rootless/qaap-tenant-loopback-guard.* (allow-list: tenant relay, DNS, replies)
# as a boot-time unit plus a re-assert timer. Idempotent; fails the deploy if a rootless daemon
# exists but cannot be guarded. QAAP_TENANT_LOOPBACK_GUARD=0 skips it with a warning.
ensure_tenant_loopback_guard() {
    local mode="${QAAP_TENANT_LOOPBACK_GUARD:-auto}"
    local guard_uid="${QAAP_TENANT_LOOPBACK_UID:-1000}"
    local source="$REPO_DIR/deploy/rootless"
    local unit_dir="${QAAP_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
    local bin="${QAAP_TENANT_LOOPBACK_GUARD_BIN:-/usr/local/sbin/qaap-tenant-loopback-guard}"
    local defaults="${QAAP_TENANT_LOOPBACK_GUARD_DEFAULTS:-/etc/default/qaap-tenant-loopback-guard}"
    local socket="${QAAP_ROOTLESS_DOCKER_SOCKET:-/run/user/$guard_uid/docker.sock}"
    local -a sudo=()
    case "$mode" in
        0|false)
            echo "[qaap-vps-update] WARNING: QAAP_TENANT_LOOPBACK_GUARD=$mode; tenants may reach host loopback services" >&2
            return 0
            ;;
        auto)
            if [[ ! -S "$socket" ]]; then
                echo "[qaap-vps-update] no rootless Docker socket at $socket; tenant loopback guard not needed"
                return 0
            fi
            ;;
        1|true) ;;
        *)
            echo "QAAP_TENANT_LOOPBACK_GUARD must be auto, 1 or 0: $mode" >&2
            exit 1
            ;;
    esac
    if [[ "$(id -u)" != 0 ]]; then
        if ! command -v sudo >/dev/null || ! sudo -n true 2>/dev/null; then
            echo "[qaap-vps-update] installing the tenant loopback guard needs root (or passwordless sudo)" >&2
            exit 1
        fi
        sudo=(sudo -n)
    fi
    echo "[qaap-vps-update] installing tenant loopback guard for UID $guard_uid"
    "${sudo[@]}" install -D -m 0755 "$source/qaap-tenant-loopback-guard.sh" "$bin"
    "${sudo[@]}" install -D -m 0644 "$source/qaap-tenant-loopback-guard.service" "$unit_dir/qaap-tenant-loopback-guard.service"
    "${sudo[@]}" install -D -m 0644 "$source/qaap-tenant-loopback-guard.timer" "$unit_dir/qaap-tenant-loopback-guard.timer"
    # Operator-owned settings: written once, never overwritten (e.g. extra relay ports).
    if [[ ! -e "$defaults" ]]; then
        printf 'QAAP_TENANT_LOOPBACK_UID=%s\nQAAP_TENANT_LOOPBACK_ALLOW_TCP=%s\n' \
            "$guard_uid" "${QAAP_TENANT_LOOPBACK_ALLOW_TCP-14873}" | "${sudo[@]}" tee "$defaults" >/dev/null
    fi
    "${sudo[@]}" systemctl daemon-reload
    "${sudo[@]}" systemctl enable qaap-tenant-loopback-guard.service qaap-tenant-loopback-guard.timer
    # The unit's apply verifies itself, so a guard that cannot be enforced fails the deploy here.
    "${sudo[@]}" systemctl restart qaap-tenant-loopback-guard.service
    "${sudo[@]}" systemctl start qaap-tenant-loopback-guard.timer
    "${sudo[@]}" sh -c 'set -a; . "$1"; exec "$2" check' qaap-tenant-loopback-guard "$defaults" "$bin"
}

echo "[qaap-vps-update] repo: $REPO_DIR"
echo "[qaap-vps-update] branch: $BRANCH"

git fetch origin
if [[ -n "$REVISION" ]]; then
    if ! git cat-file -e "${REVISION}^{commit}" 2>/dev/null; then
        echo "Revision not found after fetch: $REVISION" >&2
        exit 1
    fi
    git checkout --detach "$REVISION"
else
    git checkout "$BRANCH"
    git pull --ff-only origin "$BRANCH"
fi

SOURCE_SHA="$(git rev-parse HEAD)"
BEFORE="$(git rev-parse --short=12 HEAD)"
if [[ -n "$REVISION" && "$(git rev-parse "${REVISION}^{commit}")" != "$SOURCE_SHA" ]]; then
    echo "Checked-out commit $SOURCE_SHA does not match requested revision $REVISION" >&2
    exit 1
fi
echo "[qaap-vps-update] commit: $BEFORE"

PREWARM_ENABLED=0
QAAP_PREWARM_PLAN=serial
if qaap_prewarm_enabled; then
    PREWARM_ENABLED=1
    qaap_prewarm_init
    ensure_prewarm_recover_unit 1 || exit 1
    if (( ! IMAGE_OPTION_SET )) || [[ ! "$IMAGE_REF" =~ ^.+@sha256:[0-9a-f]{64}$ ]]; then
        echo '[qaap-vps-update] prewarm handoff requires --image with an immutable @sha256 digest' >&2
        exit 1
    fi
fi
ACTIVE_SERVICE='theia'
ACTIVE_ID=''
if (( PREWARM_ENABLED )); then
    select_active_theia || { echo '[qaap-vps-update] cannot identify exactly one active Theia color' >&2; exit 1; }
    qaap_prewarm_plan "$ACTIVE_ID" "$BEFORE"
    echo "[qaap-vps-update] prewarm plan: ${QAAP_PREWARM_PLAN} (active: ${ACTIVE_SERVICE})"
    export QAAP_WRITER_LOCK_FILE="$QAAP_PREWARM_LOCK"
else
    active_status=0
    active_line="$(qaap_theia_single_running 2>/dev/null)" || active_status=$?
    if (( active_status > 1 )); then
        echo '[qaap-vps-update] cannot identify exactly one active Theia color; refusing serial update' >&2
        exit 1
    fi
    ACTIVE_SERVICE="${active_line%% *}"
    ACTIVE_ID="${active_line#* }"
    # Green active is fine: the serial path drains and stops green, starts blue and always ends on blue.
    if [[ "$ACTIVE_SERVICE" == theia-green ]]; then
        echo '[qaap-vps-update] green Theia is active; this serial update will end on blue'
    fi
    [[ -z "$active_line" || "$ACTIVE_SERVICE" == theia || "$ACTIVE_SERVICE" == theia-green ]] || { echo '[qaap-vps-update] ambiguous active Theia service' >&2; exit 1; }
fi

# Deploy drain: before the control-plane container is replaced, stop it from starting new agent
# turns (they queue and persist, and resume on the new container) and wait for in-flight turns to
# finish, so a deploy never cuts a running turn. Tenant backends are separate containers and are
# protected on their side: a stale backend is not recreated while it reports running turns.
# (drain_request, undo_drain_on_failure and their state are defined above, before the test-source early return.)

# Switch outage measurement (best effort, never fails or slows the deploy): two background samplers
# watch the backend while `docker compose up -d` replaces it. One polls the loopback readiness probe
# every 250 ms (the real backend outage); one polls through Caddy every second (what users see: with
# held requests the codes stay 200 and only the hold time grows). Each caps itself at 300 s and is
# stopped via a stop file by collect_switch_metrics, which prints one greppable summary line.
SWITCH_METRICS_DIR=''
SWITCH_METRICS_PIDS=()

switch_now_ms() {
    local now
    now="$(date +%s%3N 2>/dev/null || true)"
    [[ "$now" =~ ^[0-9]+$ ]] || now="$(date +%s)000"
    printf '%s' "$now"
}

switch_sampler_loopback() {
    local out="$1" url="http://127.0.0.1:${THEIA_PORT:-4873}/qaap/api/health?probe=ready"
    local end=$((SECONDS + 300)) fail_ms='' ok_ms=''
    while (( SECONDS < end )) && [[ -d "$SWITCH_METRICS_DIR" && ! -e "$SWITCH_METRICS_DIR/stop" ]]; do
        if curl -fsS --max-time 1 "$url" >/dev/null 2>&1; then
            if [[ -n "$fail_ms" ]]; then
                ok_ms="$(switch_now_ms)"
                break
            fi
        elif [[ -z "$fail_ms" ]]; then
            fail_ms="$(switch_now_ms)"
        fi
        sleep 0.25
    done
    if [[ -n "$fail_ms" && -z "$ok_ms" ]]; then
        ok_ms="$(switch_now_ms)" # never recovered while sampling: report a lower bound
    fi
    echo "${fail_ms:--} ${ok_ms:--}" > "$out"
}

switch_sampler_caddy() {
    local out="$1" host="$2" end=$((SECONDS + 300)) non200=0 max_hold=0 result code hold
    while (( SECONDS < end )) && [[ -d "$SWITCH_METRICS_DIR" && ! -e "$SWITCH_METRICS_DIR/stop" ]]; do
        result="$(curl -sS -o /dev/null -w '%{http_code} %{time_total}' --max-time 90 \
            --resolve "$host:443:127.0.0.1" "https://$host/qaap/api/health?probe=ready" 2>/dev/null || true)"
        code="${result%% *}"
        hold="${result#* }"
        [[ "$hold" =~ ^[0-9]+([.][0-9]+)?$ ]] || hold=0
        [[ "$code" == 200 ]] || non200=$((non200 + 1))
        max_hold="$(awk -v a="$max_hold" -v b="$hold" 'BEGIN { print (b > a ? b : a) }')"
        sleep 1
    done
    echo "$non200 $max_hold" > "$out"
}

# Public host for the Caddy sampler: QAAP_PUBLIC_HOST from this shell, else the value in "$REPO_DIR/.env"
# (the compose env file, which this script does not source). Only that one line is parsed, never sourced;
# the last occurrence wins, and one pair of surrounding quotes and a trailing CR are stripped. Prints
# nothing when neither source has it.
switch_public_host() {
    local host="${QAAP_PUBLIC_HOST:-}" env_file="$REPO_DIR/.env" line=''
    if [[ -z "$host" && -r "$env_file" ]]; then
        line="$(grep '^QAAP_PUBLIC_HOST=' "$env_file" | tail -n 1 | tr -d '\r' || true)"
        host="${line#QAAP_PUBLIC_HOST=}"
        host="$(printf '%s' "$host" | sed -E -e "s/^'(.*)'\$/\\1/" -e 's/^"(.*)"$/\1/')"
    fi
    printf '%s' "$host"
}

# Outage phases (best effort, never fails or slows the deploy): ONE greppable line,
#   [qaap-vps-update] QAAP_DEPLOY_PHASES mode=<serial|bootstrap|unchanged> stop_ms=... recreate_ms=...  (switch plan:
#   QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=...) boot_ms=... ready_ms=...
# Evidence is queried after the switch, so nothing runs in the background (nothing for the EXIT trap to
# leak): start_switch_samplers records T0 (just before `docker compose up -d`) and the old theia container
# id; collect_switch_metrics replays `docker events --since T0 --until now` (finite, 5 s cap) for the
# compose service `theia` and reads the backend's `[qaap-lifecycle] serving at <iso> after N ms` line from
# `docker compose logs --since T0` (8 s cap). Phase definitions (ms, GNU date/coreutils only):
#   stop_ms     old container `kill` event -> its `die` event (graceful shutdown: drain, listener close, exit)
#   recreate_ms old container `die` event -> first `start` event of the new container (create/rename/start)
#   boot_ms     new container `start` event -> the backend's "serving at" timestamp (node boot until listening)
#   ready_ms    backend "serving at" timestamp -> first successful loopback readiness probe after the outage
#               (the loopback sampler's ok time; clamped at 0, includes up to one 250 ms sampling interval)
# Any phase whose evidence is missing prints n/a. Old container = the id captured before the switch; if
# unknown (first deploy), the first container to die is treated as the old one.
SWITCH_PHASES_T0_MS=''
SWITCH_PHASES_OLD_ID=''

switch_phases_begin() {
    if [[ "${QAAP_PREWARM_PLAN:-}" == switch ]]; then
        SWITCH_PHASES_T0_MS=''
        SWITCH_PHASES_OLD_ID=''
        return 0
    fi
    SWITCH_PHASES_T0_MS="$(switch_now_ms)"
    SWITCH_PHASES_OLD_ID="$(timeout 5 docker compose ps -q theia 2>/dev/null | head -n 1 | tr -d '\r' || true)"
}

switch_phases_line() {
    local ok_ms="${1:-}" t0="${SWITCH_PHASES_T0_MS:-}" old_id="${SWITCH_PHASES_OLD_ID:-}"
    local stop_ms=n/a recreate_ms=n/a boot_ms=n/a ready_ms=n/a
    local mode="${QAAP_PREWARM_PLAN:-serial}"
    if [[ "$mode" == switch ]]; then
        # Handoff: the old color stops after the new one is warm and holds the lock, so the only outage phase is
        # stop -> new color ready, measured by the switch itself and archived in the last-operation evidence.
        local stop_to_ready=n/a
        if [[ -n "${QAAP_PREWARM_EVIDENCE:-}" && -r "$QAAP_PREWARM_EVIDENCE" ]]; then
            stop_to_ready="$(grep -o '"stop_to_ready_ms": *[0-9]*' "$QAAP_PREWARM_EVIDENCE" | tail -n 1 | sed 's/.*: *//' || true)"
            [[ "$stop_to_ready" =~ ^[0-9]+$ ]] || stop_to_ready=n/a
        fi
        echo "[qaap-vps-update] QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=$stop_to_ready"
        return 0
    fi
    if [[ "$t0" =~ ^[0-9]+$ ]] && command -v docker >/dev/null 2>&1; then
        local since until_s events events_err events_status=0 events_first ts act id is_old kill_ms='' die_ms='' start_ms=''
        local since_iso logs iso serving_ms=''
        since="$((t0 / 1000)).$(printf '%03d' $((t0 % 1000)))"
        until_s="$(date +%s 2>/dev/null || true)"
        [[ "$until_s" =~ ^[0-9]+$ ]] || until_s=''
        if [[ -n "$until_s" ]]; then
            # The daemon keeps only a ~256-event ring buffer, and healthcheck churn fills it in ~8-10 min, so this
            # query must run right after the switch, as it does here. Docker 29 rejects {{.ID}} on events (exit 64);
            # the container id is {{.Actor.ID}}, which still matches `docker compose ps -q theia`. Stderr is kept so
            # a failure prints one note line instead of a silent n/a; it never fails the deploy.
            events_err="$(mktemp -t qaap-deploy-events.XXXXXXXX 2>/dev/null || echo /dev/null)"
            events="$(timeout 5 docker events --since "$since" --until "$((until_s + 1))" --filter type=container \
                --filter label=com.docker.compose.service=theia --filter event=kill --filter event=die \
                --filter event=start --format '{{.TimeNano}} {{.Action}} {{.Actor.ID}}' 2>"$events_err")" || events_status=$?
            if (( events_status != 0 )); then
                events_first="$(sed -n '1p' "$events_err" | tr -d '\r')"
                echo "[qaap-vps-update] QAAP_DEPLOY_PHASES note: docker events failed: ${events_first:-exit status $events_status}"
            fi
            [[ "$events_err" == /dev/null ]] || rm -f -- "$events_err"
            while read -r ts act id; do
                [[ "$ts" =~ ^[0-9]+$ ]] || continue
                ts=$((ts / 1000000))
                if [[ -n "$old_id" ]]; then
                    [[ "$id" == "$old_id" ]] && is_old=1 || is_old=0
                else
                    [[ -z "$die_ms" ]] && is_old=1 || is_old=0
                fi
                if [[ "$act" == kill && "$is_old" == 1 && -z "$kill_ms" ]]; then
                    kill_ms="$ts"
                elif [[ "$act" == die && "$is_old" == 1 && -z "$die_ms" ]]; then
                    die_ms="$ts"
                elif [[ "$act" == start && "$is_old" == 0 && -n "$die_ms" && -z "$start_ms" ]]; then
                    start_ms="$ts"
                fi
            done <<< "$events"
        fi
        [[ -n "$kill_ms" && -n "$die_ms" && "$die_ms" -ge "$kill_ms" ]] && stop_ms=$((die_ms - kill_ms))
        [[ -n "$die_ms" && -n "$start_ms" && "$start_ms" -ge "$die_ms" ]] && recreate_ms=$((start_ms - die_ms))
        since_iso="$(date -u -d "@$((t0 / 1000))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
        if [[ -n "$since_iso" ]]; then
            logs="$(timeout 8 docker compose logs --no-color --since "$since_iso" theia 2>/dev/null \
                | grep -F '[qaap-lifecycle] serving at ' | tail -n 1 || true)"
            iso="$(printf '%s' "$logs" | sed -n 's/.*serving at \([^ ]*\) after.*/\1/p')"
            if [[ -n "$iso" ]]; then
                serving_ms="$(date -d "$iso" +%s%3N 2>/dev/null || true)"
                [[ "$serving_ms" =~ ^[0-9]+$ ]] || serving_ms=''
            fi
        fi
        [[ -n "$start_ms" && -n "$serving_ms" && "$serving_ms" -ge "$start_ms" ]] && boot_ms=$((serving_ms - start_ms))
        if [[ -n "$serving_ms" && "$ok_ms" =~ ^[0-9]+$ ]]; then
            ready_ms=$((ok_ms - serving_ms))
            (( ready_ms < 0 )) && ready_ms=0
        fi
    fi
    echo "[qaap-vps-update] QAAP_DEPLOY_PHASES mode=$mode stop_ms=$stop_ms recreate_ms=$recreate_ms boot_ms=$boot_ms ready_ms=$ready_ms"
    return 0
}

start_switch_samplers() {
    SWITCH_METRICS_PIDS=()
    switch_phases_begin || true
    command -v curl >/dev/null 2>&1 || return 0
    SWITCH_METRICS_DIR="$(mktemp -d -t qaap-switch-metrics.XXXXXXXX 2>/dev/null)" || { SWITCH_METRICS_DIR=''; return 0; }
    if [[ "${QAAP_PREWARM_PLAN:-}" != switch ]]; then
        ( switch_sampler_loopback "$SWITCH_METRICS_DIR/loopback" >/dev/null 2>&1 ) &
        SWITCH_METRICS_PIDS+=("$!")
    fi
    local public_host
    public_host="$(switch_public_host)"
    if [[ -n "$public_host" ]]; then
        ( switch_sampler_caddy "$SWITCH_METRICS_DIR/caddy" "$public_host" >/dev/null 2>&1 ) &
        SWITCH_METRICS_PIDS+=("$!")
    fi
}

collect_switch_metrics() {
    [[ -n "$SWITCH_METRICS_DIR" ]] || { switch_phases_line '' || true; return 0; }
    : > "$SWITCH_METRICS_DIR/stop"
    local pid fail_ms='' ok_ms='' non200 max_hold outage_ms=n/a caddy_non200=n/a caddy_hold=n/a
    for pid in "${SWITCH_METRICS_PIDS[@]}"; do
        wait "$pid" || true
    done
    if [[ -s "$SWITCH_METRICS_DIR/loopback" ]]; then
        read -r fail_ms ok_ms < "$SWITCH_METRICS_DIR/loopback" || true
        if [[ "$fail_ms" == - ]]; then
            outage_ms=0
        elif [[ "$fail_ms" =~ ^[0-9]+$ && "$ok_ms" =~ ^[0-9]+$ ]]; then
            outage_ms=$((ok_ms - fail_ms))
        fi
    fi
    if [[ -s "$SWITCH_METRICS_DIR/caddy" ]]; then
        read -r non200 max_hold < "$SWITCH_METRICS_DIR/caddy" || true
        caddy_non200="${non200:-n/a}"
        caddy_hold="${max_hold:-n/a}"
    fi
    echo "[qaap-vps-update] switch metrics: QAAP_DEPLOY_OUTAGE_MS=$outage_ms caddy_non200=$caddy_non200 caddy_max_hold_s=$caddy_hold"
    switch_phases_line "$ok_ms" || true
    rm -rf "$SWITCH_METRICS_DIR" || true
    SWITCH_METRICS_DIR=''
    SWITCH_METRICS_PIDS=()
}

# Failed deploy: stop the samplers instead of letting them run out their 300 s cap.
abort_switch_samplers() {
    [[ -n "$SWITCH_METRICS_DIR" ]] || return 0
    : > "$SWITCH_METRICS_DIR/stop" 2>/dev/null || true
    rm -rf "$SWITCH_METRICS_DIR" 2>/dev/null || true
}

trap 'undo_drain_on_failure; abort_switch_samplers; qaap_ghcr_logout' EXIT
# A dropped SSH session (HUP) or a cancelled job must run the EXIT trap too.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

drain_agent_turns() {
    if [[ -z "${ACTIVE_ID:-}" ]]; then
        return 0
    fi
    local answer running status=0
    answer="$(drain_request POST drain '{"draining":true}')" || status=$?
    if (( status == 2 )); then
        echo "[qaap-vps-update] serving container refused the agent drain (an image without the endpoint," \
            "or a missing/mismatched deploy token); switching without drain" >&2
        return 0
    elif (( status != 0 )); then
        echo "[qaap-vps-update] serving container did not answer the agent drain request; switching without drain" >&2
        return 0
    fi
    DRAIN_ACTIVE=1
    local deadline=$((SECONDS + DRAIN_TIMEOUT_SECONDS))
    while :; do
        running="$(printf '%s' "$answer" | sed -n 's/.*"runningTasks":\([0-9][0-9]*\).*/\1/p')"
        if [[ "${running:-0}" -eq 0 ]]; then
            echo "[qaap-vps-update] no agent turns running; switching"
            return 0
        fi
        if (( SECONDS >= deadline )); then
            echo "[qaap-vps-update] drain timed out after ${DRAIN_TIMEOUT_SECONDS}s with $running turn(s) running;" \
                "switching anyway (interrupted turns resume on the new container)" >&2
            return 0
        fi
        echo "[qaap-vps-update] waiting for $running agent turn(s) to finish..."
        sleep 10
        answer="$(drain_request GET drain-status)" || answer='{"runningTasks":0}'
    done
}

# A switch that keeps the same image (re-run of a deploy, unchanged commit) leaves `compose up` a
# no-op: the drained container keeps serving and would queue every new agent turn forever. End the
# drain explicitly; a freshly created container starts undrained and may not answer yet, which is fine.
end_drain_after_switch() {
    if [[ "$DRAIN_ACTIVE" -eq 1 ]]; then
        drain_request POST drain '{"draining":false}' >/dev/null             && echo "[qaap-vps-update] agent drain ended on the serving container"             || echo "[qaap-vps-update] serving container did not answer the drain end (new container starts undrained)"
    fi
    DRAIN_ACTIVE=0
}

# Image serving before this deploy: retained by the post-deploy cleanup for rollback.
PRE_DEPLOY_IMAGE_ID=''
# A stopped control-plane container (a crashed or hand-stopped color) still pins the image that must be retained.
PRE_DEPLOY_CONTAINER_ID="${ACTIVE_ID:-$(qaap_theia_containers 2>/dev/null | sed -n '1p' || true)}"
if [[ -n "$PRE_DEPLOY_CONTAINER_ID" ]]; then
    PRE_DEPLOY_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$PRE_DEPLOY_CONTAINER_ID" 2>/dev/null || true)"
fi

# Bake the deployed commit into the image (served via /qaap/api/auth/config and shown in the
# Work Hub footer) so "which build is serving?" is answerable at a glance. docker compose reads
# this from the environment for the QAAP_BUILD_SHA build arg.
export QAAP_BUILD_SHA="$BEFORE"

# Guard the host loopback before anything else changes, so a failed release still leaves it closed.
ensure_tenant_loopback_guard
# Read-only GHCR login before the pulls (logged out again on exit). No-op without QAAP_GHCR_* settings.
qaap_ghcr_login
# Pull and verify the CI-built image before anything runs `docker compose run|up theia`. The
# runtime-state check below starts a temporary `theia` container; with QAAP_THEIA_IMAGE still
# unset, Compose resolved the fallback `qaap-theia:local`, which the post-deploy prune deletes,
# and silently rebuilt the whole image from source on the VPS (deploy of 3452a58d3, Oct 6 2026).
if [[ -n "$IMAGE_REF" ]]; then
    export QAAP_THEIA_IMAGE="$IMAGE_REF"
    echo "[qaap-vps-update] image: $QAAP_THEIA_IMAGE"
    ensure_docker_pull_space
    # Rootless tenant daemon: start pulling the same digest now, through the still-serving
    # container, so it downloads alongside the host pull instead of after it.
    TENANT_PREFETCH_PID=''
    TENANT_PREFETCH_LOG="$(mktemp -t qaap-tenant-prefetch.XXXXXXXX)"
    TENANT_PREFETCH_DIGEST="$(tenant_image_digest_ref "$IMAGE_REF")"
    TENANT_PREFETCH_CONTAINER="$ACTIVE_ID"
    if [[ -n "$TENANT_PREFETCH_DIGEST" && -n "$TENANT_PREFETCH_CONTAINER" ]]; then
        echo "[qaap-vps-update] prefetching tenant image into rootless Docker in parallel with the host pull"
        prefetch_tenant_image_digest "$TENANT_PREFETCH_CONTAINER" "$TENANT_PREFETCH_DIGEST" >"$TENANT_PREFETCH_LOG" 2>&1 &
        TENANT_PREFETCH_PID=$!
    fi
    docker compose pull theia
    IMAGE_REVISION="$(docker image inspect "$QAAP_THEIA_IMAGE" \
        --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true)"
    if [[ -z "$IMAGE_REVISION" ]]; then
        echo "Image has no org.opencontainers.image.revision label: $QAAP_THEIA_IMAGE" >&2
        exit 1
    fi
    if [[ "$IMAGE_REVISION" != "$SOURCE_SHA" ]]; then
        echo "Image revision $IMAGE_REVISION does not match checked-out commit $SOURCE_SHA" >&2
        exit 1
    fi
fi

# Fail before replacing the old container if runtime state is still in its writable layer.
run_runtime_state_check "$ACTIVE_ID"
ensure_caddy_image
# Validate and refresh Caddy BEFORE the switch (and before any drain): a bad Caddyfile must fail the
# deploy while the old release still serves, and an untouched Caddy holds requests during the switch.
refresh_caddy

# Pin this build to the exact upstream QAIQ commit so the image is reproducible and never frozen:
# same SHA → the qaiq layer stays cached, an advanced SHA → a fresh clone. The Dockerfile clones
# QAIQ in its own CACHE_BUST-keyed layer, so this only re-clones qaiq (not the whole toolchain).
if [[ -n "$IMAGE_REF" ]]; then
    # Tenant backends run in the rootless daemon. It pulls this digest itself (or, as fallback,
    # receives it through `docker save | docker load`, which drops the tag and RepoDigests). Hand
    # tenants the tag alone: the seed tags the rootless copy with it, the host carries it too, and
    # QAAP_TENANT_IMAGE_SOURCE_REF tells the seed which immutable digest that tag must be.
    if [[ "$IMAGE_REF" == *@* && -z "${QAAP_TENANT_DOCKER_IMAGE:-}" ]]; then
        export QAAP_TENANT_DOCKER_IMAGE="${IMAGE_REF%@*}"
        docker tag "$IMAGE_REF" "$QAAP_TENANT_DOCKER_IMAGE"
        QAAP_TENANT_IMAGE_SOURCE_REF="$IMAGE_REF"
        echo "[qaap-vps-update] tenant image: $QAAP_TENANT_DOCKER_IMAGE"
    fi
    dispatch_theia_switch
else
    # Pin source builds to the exact upstream QAIQ commit. CI-built GHCR images already receive
    # this build arg in the publish job, so the pull path skips all build work on the VPS.
    QAIQ_REPO_URL="${QAIQ_REPO:-https://github.com/juancristobalgd1/qaiq.git}"
    CACHE_BUST="${QAIQ_COMMIT:-$(sed -n 's/^ARG QAIQ_COMMIT=//p' Dockerfile | tr -d '\r')}"
    if [[ -n "${QAIQ_REF:-}" ]]; then
        CACHE_BUST="$(git ls-remote "$QAIQ_REPO_URL" "$QAIQ_REF" | cut -f1)"
    fi
    if [[ ! "$CACHE_BUST" =~ ^[0-9a-f]{40}$ ]]; then
        echo "[qaap-vps-update] cannot resolve an exact QAIQ commit; refusing an unpinned build" >&2
        exit 1
    fi
    echo "[qaap-vps-update] qaiq pinned at ${CACHE_BUST:0:12}"

    if [[ "$NO_CACHE" -eq 1 ]]; then
        docker compose build --no-cache --build-arg "QAIQ_COMMIT=$CACHE_BUST" --build-arg "CACHE_BUST=$CACHE_BUST" theia
    else
        docker compose build --build-arg "QAIQ_COMMIT=$CACHE_BUST" --build-arg "CACHE_BUST=$CACHE_BUST" theia
    fi
    dispatch_theia_switch
fi
# Safety net (a no-op when the pre-switch seed succeeded): seed through the new container.
preload_tenant_image
# Opt-in tenant egress proxy: a no-op unless QAAP_TENANT_EGRESS_PROXY_IMAGE is set. Not fatal: the
# switch already happened, and a previous deploy's proxy image (same tag) keeps tenants working.
if ! build_tenant_egress_proxy_image "" "$REPO_DIR/deploy/qaap-tenant-egress"; then
    echo '[qaap-vps-update] WARNING: tenant egress proxy image build failed; tenants that need a new proxy will fail to start until it is built' >&2
fi
qaap_theia_compose ps

# Loopback :4873 only. Public HTTPS health is asserted by Actions against
# QAAP_VPS_PUBLIC_URL (Caddy / sslip.io), never against a public :4873 bind.
echo "[qaap-vps-update] waiting for health..."
for _ in $(seq 1 60); do
    if docker exec -i "$ACTIVE_ID" node -e "const p=process.env.PORT||4873;require('http').get('http://127.0.0.1:'+p+'/',r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))" 2>/dev/null; then
        # The switch is over once the new backend answers: collect the outage samplers (they never fail the deploy).
        collect_switch_metrics || true
        echo "[qaap-vps-update] verifying integrated terminal shell..."
        if ! docker exec -i "$ACTIVE_ID" node -e '
            const { constants, accessSync } = require("fs");
            const { spawnSync } = require("child_process");
            const { ShellProcess } = require("/app/packages/terminal/lib/node/shell-process");
            const shell = ShellProcess.getShellExecutablePath();
            if (!shell) {
                throw new Error("Theia did not resolve a terminal shell (THEIA_SHELL and SHELL are empty)");
            }
            accessSync(shell, constants.X_OK);
            const probe = spawnSync(shell, ["-lc", "printf QAAP_TERMINAL_OK"], { encoding: "utf8" });
            if (probe.status !== 0 || probe.stdout !== "QAAP_TERMINAL_OK") {
                throw new Error(`Terminal shell probe failed for ${shell}: ${probe.stderr || `exit ${probe.status}`}`);
            }
            console.log(`[qaap-vps-update] terminal shell: ${shell} (OK)`);
        '; then
            echo "[qaap-vps-update] integrated terminal shell check failed" >&2
            exit 1
        fi
        THEIA_CONTAINER_ID="$ACTIVE_ID"
        THEIA_RESTART_COUNT="$(docker inspect -f '{{.RestartCount}}' "$THEIA_CONTAINER_ID" 2>/dev/null || echo unknown)"
        if [[ "$THEIA_RESTART_COUNT" != "0" ]]; then
            echo "[qaap-vps-update] theia restarted ${THEIA_RESTART_COUNT} time(s) during startup; refusing to report a healthy deploy" >&2
            docker logs --tail=120 "$THEIA_CONTAINER_ID" >&2
            exit 1
        fi
        THEIA_MEMORY="$(docker stats --no-stream --format '{{.MemUsage}}' "$THEIA_CONTAINER_ID" 2>/dev/null || echo unknown)"
        echo "[qaap-vps-update] theia memory: $THEIA_MEMORY; restarts: $THEIA_RESTART_COUNT"
        echo "[qaap-vps-update] ready at commit $BEFORE"
        # Report searxng health (non-fatal — the IDE runs without it, only @qaiq web search needs it).
        SX_HEALTH="$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q searxng 2>/dev/null)" 2>/dev/null || echo unknown)"
        echo "[qaap-vps-update] searxng health: ${SX_HEALTH:-unknown}"
        if [[ "$SX_HEALTH" == "unhealthy" ]]; then
            echo "[qaap-vps-update] WARNING: searxng is unhealthy — @qaiq web search will fail (docker compose logs searxng)" >&2
        fi
        # Only after a healthy deploy, and never fatal: a cleanup problem must not fail the release.
        prune_old_qaap_images "$THEIA_CONTAINER_ID" \
            || echo '[qaap-vps-update] WARNING: post-deploy image cleanup failed (ignored)' >&2
        echo "[qaap-vps-update] running launch gate (backup cron + isolation snapshot)..."
        chmod +x "$REPO_DIR/scripts/qaap-vps-launch-gate.sh" "$REPO_DIR/scripts/qaap-vps-ensure-backup-cron.sh" || true
        "$REPO_DIR/scripts/qaap-vps-launch-gate.sh"
        exit 0
    fi
    sleep 5
done

echo "[qaap-vps-update] container started but health check timed out; see: docker logs -f $ACTIVE_ID" >&2
exit 1
