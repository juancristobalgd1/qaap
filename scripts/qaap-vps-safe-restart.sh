#!/usr/bin/env bash
# Restart the deployed Theia service without building or pulling another image.
# Run on the VPS from the repository root (or through this script's own path).
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

ROTATE_MASTER_SECRET=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --rotate-master-secret)
            ROTATE_MASTER_SECRET=1
            shift
            ;;
        -h|--help)
            echo "Usage: $0 [--rotate-master-secret]"
            echo "  --rotate-master-secret  back up .env, rotate QAAP_TENANT_BACKEND_MASTER_SECRET, and restart"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 2
            ;;
    esac
done

# shellcheck source=scripts/qaap-theia-service.sh
source "$REPO_DIR/scripts/qaap-theia-service.sh"

for command in docker python3; do
    if ! command -v "$command" >/dev/null 2>&1; then
        echo "Required command not found: $command" >&2
        exit 1
    fi
done

# Restart the color that is serving (blue `theia` or green `theia-green`), whatever its container is called.
# Green is never recreated in place: a Compose-recreated green has no `theia` alias on the Caddy network (the handoff
# attaches it by hand), restart policy `no` and, outside the updater, no writer lock. When green serves, the restart
# therefore converges to blue (see below), which Compose creates correctly by construction.
SERVICE="$(qaap_active_theia_service)" || { echo 'Refusing restart: exactly one Theia color must be running' >&2; exit 1; }
CONTAINER="$(qaap_theia_service_container "$SERVICE" running)"
IMAGE="$(docker inspect "$CONTAINER" --format '{{.Config.Image}}' 2>/dev/null || true)"
if [[ ! "$IMAGE" =~ ^ghcr\.io/[^[:space:]]+@sha256:[0-9a-f]{64}$ ]]; then
    echo "Refusing restart: $CONTAINER does not use an immutable GHCR image: ${IMAGE:-<empty>}" >&2
    exit 1
fi

CONTAINER_ENV="$(docker inspect "$CONTAINER" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null || true)"
BUILD_SHA="$(sed -n 's/^QAAP_BUILD_SHA=//p' <<< "$CONTAINER_ENV" | tail -n 1)"
if [[ ! "$BUILD_SHA" =~ ^[0-9a-f]{12}$ ]]; then
    echo "Refusing restart: $CONTAINER has no valid 12-character QAAP_BUILD_SHA" >&2
    exit 1
fi

echo "[qaap-vps-safe-restart] preserving image $IMAGE (build $BUILD_SHA)"
export QAAP_THEIA_IMAGE="$IMAGE"
export QAAP_BUILD_SHA="$BUILD_SHA"

PORT="$(sed -n 's/^PORT=//p' <<< "$CONTAINER_ENV" | tail -n 1)"
PORT="${PORT:-4873}"
if [[ ! "$PORT" =~ ^[0-9]{1,5}$ ]] || (( PORT < 1 || PORT > 65535 )); then
    echo "Refusing restart: invalid container PORT: $PORT" >&2
    exit 1
fi
export THEIA_PORT="$PORT"

# Keep the writer lock configuration of the serving container (the updater exports it for a handoff deploy). Left unset
# when the container had none, so Compose falls back to .env (QAAP_WRITER_LOCK_FILE), the supported source of truth.
for LOCK_VAR in QAAP_WRITER_LOCK_FILE QAAP_WRITER_LOCK_TIMEOUT_SEC; do
    LOCK_VALUE="$(sed -n "s/^${LOCK_VAR}=//p" <<< "$CONTAINER_ENV" | tail -n 1)"
    if [[ -n "$LOCK_VALUE" ]]; then
        export "$LOCK_VAR=$LOCK_VALUE"
    fi
done

TENANT_IMAGE="$(sed -n 's/^QAAP_TENANT_DOCKER_IMAGE=//p' <<< "$CONTAINER_ENV" | tail -n 1)"
if [[ -n "$TENANT_IMAGE" ]]; then
    export QAAP_TENANT_DOCKER_IMAGE="$TENANT_IMAGE"
else
    unset QAAP_TENANT_DOCKER_IMAGE || true
fi

HEALTH_TIMEOUT="${QAAP_SAFE_RESTART_TIMEOUT_SECONDS:-240}"
HEALTH_POLL="${QAAP_SAFE_RESTART_POLL_SECONDS:-2}"
if [[ ! "$HEALTH_TIMEOUT" =~ ^[1-9][0-9]*$ || ! "$HEALTH_POLL" =~ ^[1-9][0-9]*$ ]]; then
    echo 'QAAP_SAFE_RESTART_TIMEOUT_SECONDS and QAAP_SAFE_RESTART_POLL_SECONDS must be positive integers' >&2
    exit 2
fi

# Put a stopped green back when blue could not take over (a blue that is up would hold the writer lock, so stop it first).
restore_green() {
    [[ -n "${GREEN_CONTAINER:-}" ]] || return 0
    qaap_theia_compose stop -t 20 "$QAAP_THEIA_BLUE_SERVICE" >/dev/null 2>&1 || true
    docker start "$GREEN_CONTAINER" >/dev/null 2>&1 \
        && echo '[qaap-vps-safe-restart] restarted the previous green container' >&2 \
        || echo "[qaap-vps-safe-restart] could not restart green; run: docker start $GREEN_CONTAINER" >&2
}

GREEN_CONTAINER=''
TEMP_ENV=''
cleanup() {
    if [[ -n "$TEMP_ENV" && -f "$TEMP_ENV" ]]; then
        rm -f -- "$TEMP_ENV"
    fi
}
trap cleanup EXIT

if (( ROTATE_MASTER_SECRET )); then
    ENV_FILE="$REPO_DIR/.env"
    if [[ ! -f "$ENV_FILE" ]]; then
        echo "Cannot rotate master secret: $ENV_FILE does not exist" >&2
        exit 1
    fi

    BACKUP_FILE="$(mktemp "${ENV_FILE}.backup.$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
    cat -- "$ENV_FILE" > "$BACKUP_FILE"
    echo "[qaap-vps-safe-restart] backed up .env to $BACKUP_FILE (mode 0600)"

    NEW_SECRET="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
    if [[ ! "$NEW_SECRET" =~ ^[0-9a-f]{64}$ ]]; then
        echo "Could not generate a 32-byte master secret" >&2
        exit 1
    fi
    TEMP_ENV="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
    awk -v secret="$NEW_SECRET" '
        BEGIN { written = 0 }
        /^[[:space:]]*QAAP_TENANT_BACKEND_MASTER_SECRET=/ {
            if (!written) {
                print "QAAP_TENANT_BACKEND_MASTER_SECRET=" secret
                written = 1
            }
            next
        }
        { print }
        END {
            if (!written) {
                print "QAAP_TENANT_BACKEND_MASTER_SECRET=" secret
            }
        }
    ' "$ENV_FILE" > "$TEMP_ENV"
    mv -- "$TEMP_ENV" "$ENV_FILE"
    TEMP_ENV=''
    echo '[qaap-vps-safe-restart] rotated QAAP_TENANT_BACKEND_MASTER_SECRET'
fi

if [[ "$SERVICE" == "$QAAP_THEIA_GREEN_SERVICE" ]]; then
    # Green serves: stop it gracefully (the lock is released when it exits) and bring blue up in its place. Blue is the
    # Compose default color, so its alias, restart policy, loopback publish and lock env need no manual reattachment, and
    # the idle color stays unroutable. The next deploy may hand off to green again.
    GREEN_CONTAINER="$CONTAINER"
    echo '[qaap-vps-safe-restart] green is serving: stopping it and restarting on blue (the Compose default color)'
    qaap_theia_compose stop -t 20 "$QAAP_THEIA_GREEN_SERVICE"
    SERVICE="$QAAP_THEIA_BLUE_SERVICE"
fi

# Force recreation makes this a restart even when Compose sees no config delta. The immutable
# image was read from the serving container above; never build, pull, or resolve a mutable tag.
RECREATE_OK=0
if qaap_theia_compose up -d --no-build --pull never --no-deps --force-recreate "$SERVICE"; then
    CONTAINER="$(qaap_theia_service_container "$SERVICE" running)"
    [[ -z "$CONTAINER" ]] || RECREATE_OK=1
fi
if (( ! RECREATE_OK )); then
    echo "$SERVICE has no running container after the restart; see: docker compose --profile green logs --tail=120 $SERVICE" >&2
    restore_green
    exit 1
fi

echo '[qaap-vps-safe-restart] waiting for theia healthcheck'
DEADLINE=$((SECONDS + HEALTH_TIMEOUT))
while :; do
    if ! HEALTH="$(docker inspect "$CONTAINER" --format '{{.State.Health.Status}}' 2>/dev/null)"; then
        echo "Could not inspect health for $CONTAINER" >&2
        exit 1
    fi
    case "$HEALTH" in
        healthy)
            break
            ;;
        unhealthy)
            echo "Theia became unhealthy; see: docker compose --profile green logs --tail=120 $SERVICE" >&2
            exit 1
            ;;
        starting)
            ;;
        *)
            echo "Theia has no usable Docker healthcheck status: ${HEALTH:-<empty>}" >&2
            exit 1
            ;;
    esac
    if (( SECONDS >= DEADLINE )); then
        echo "Theia did not become healthy within ${HEALTH_TIMEOUT}s; see: docker compose --profile green logs --tail=120 $SERVICE" >&2
        exit 1
    fi
    sleep "$HEALTH_POLL"
done

echo "[qaap-vps-safe-restart] checking /qaap/api/auth/config on port $PORT"
# Through the container's own loopback: only blue publishes 127.0.0.1:4873 on the host.
if ! RESPONSE="$(qaap_theia_http GET /qaap/api/auth/config body)"; then
    echo "Could not read /qaap/api/auth/config from $SERVICE after restart" >&2
    exit 1
fi
if ! ACTUAL_BUILD="$(printf '%s' "$RESPONSE" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("build") or "")')"; then
    echo 'The auth config endpoint returned invalid JSON' >&2
    exit 1
fi
if [[ "$ACTUAL_BUILD" != "$BUILD_SHA" ]]; then
    echo "Theia build mismatch after restart: expected $BUILD_SHA, got ${ACTUAL_BUILD:-<empty>}" >&2
    exit 1
fi

if [[ -n "$GREEN_CONTAINER" ]]; then
    # Blue serves and is verified: drop the stopped green so it does not pin its image or confuse the color selectors.
    qaap_theia_compose rm -f "$QAAP_THEIA_GREEN_SERVICE" >/dev/null 2>&1 \
        || echo '[qaap-vps-safe-restart] could not remove the stopped green container (ignored)' >&2
fi

echo "[qaap-vps-safe-restart] healthy; auth/config confirms build $BUILD_SHA"
