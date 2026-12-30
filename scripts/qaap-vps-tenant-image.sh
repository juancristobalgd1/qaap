#!/usr/bin/env bash
# Sourced by qaap-vps-update.sh (and qaap-vps-tenant-image.test.sh). Defines preload_tenant_image
# and warm_tenant_image.
# Callers may set QAAP_TENANT_IMAGE_SOURCE_REF (the deployed `name:tag@sha256:…` reference) before
# calling it.

# ---------------------------------------------------------------------------------------------
# Tenant backends run in the rootless Docker daemon (socket mounted into the Theia container),
# not in the host daemon that pulls the serving image. That daemon must hold the same image.
#
# Copying it with `docker save | docker exec -i <theia> docker load` streams every layer of the
# multi-GB image (uncompressed) through the exec stdin on every deploy, because each deploy is a
# new image: tens of minutes per deploy. When the deployed image is an immutable GHCR digest, the
# rootless daemon pulls that same digest itself instead. A registry pull only downloads layers
# it does not already have (the toolchain base layers stay from earlier deploys), compressed.
#
# Credentials: none. The GHCR package is public, so both pull paths run anonymously with an empty
# DOCKER_CONFIG: the deploy's `docker login` token (host ~/.docker/config.json) is never sent to the
# rootless daemon, whose uid is the uid tenant containers map to, and nothing is written into the
# Theia container or any tenant. The pull goes from the host Docker CLI to the rootless socket, or
# inside Theia when the host cannot reach it. Any failure (a private package included), or a
# pulled image that is not the pinned digest of the host image, falls back to
# `docker save | docker load`. With a pinned digest the tenant image is never pulled by tag.
# ---------------------------------------------------------------------------------------------

# `name@sha256:…` from `name:tag@sha256:…` (a registry port is not a tag). Empty unless digest-pinned.
tenant_image_digest_ref() {
    local ref="$1" name last
    [[ "$ref" =~ @sha256:[0-9a-f]{64}$ ]] || return 0
    name="${ref%@*}"
    last="${name##*/}"
    if [[ "$last" == *:* ]]; then
        name="${name%:*}"
    fi
    printf '%s@%s\n' "$name" "${ref##*@}"
}

# Host path of the rootless Docker socket the container talks to (DOCKER_HOST bind mount source).
tenant_docker_socket_on_host() {
    local container_id="$1" docker_host target
    docker_host="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' \
        | sed -n 's/^DOCKER_HOST=//p' | sed -n '1p')"
    [[ "$docker_host" == unix://* ]] || return 0
    target="${docker_host#unix://}"
    docker inspect "$container_id" \
        --format "{{range .Mounts}}{{if eq .Destination \"$target\"}}{{.Source}}{{end}}{{end}}"
}

# Anonymous pull of the digest into the rootless daemon, retried: a registry pull keeps the layers
# it already finished, so a retry after a dropped connection is cheap, while the save | load
# fallback streams the whole image (8.5 min after one IPv6 "connection reset by peer", Oct 15 2026).
rootless_pull_digest() {
    local container_id="$1" digest_ref="$2" socket anonymous attempt status
    local attempts="${QAAP_TENANT_IMAGE_PULL_ATTEMPTS:-3}" delay="${QAAP_TENANT_IMAGE_PULL_RETRY_DELAY_SECONDS:-5}"
    local -a limit=()
    if command -v timeout >/dev/null; then
        limit=(timeout "${QAAP_TENANT_IMAGE_PULL_TIMEOUT_SECONDS:-1800}")
    fi
    socket="$(tenant_docker_socket_on_host "$container_id" || true)"
    for ((attempt = 1; attempt <= attempts; attempt++)); do
        status=0
        if [[ -n "$socket" && -S "$socket" && -w "$socket" && "${QAAP_GHCR_AUTHENTICATED:-0}" == 1 ]]; then
            # Read-only GHCR login made by qaap_ghcr_login (qaap-ghcr-read-auth.sh): the host client
            # carries that PAT as X-Registry-Auth for this one pull; the daemon does not keep it.
            echo "[qaap-vps-update] pulling $digest_ref into rootless Docker (host client, authenticated read-only login, changed layers only)"
            ${limit[@]+"${limit[@]}"} docker -H "unix://$socket" pull "$digest_ref" || status=1
        elif [[ -n "$socket" && -S "$socket" && -w "$socket" ]]; then
            echo "[qaap-vps-update] pulling $digest_ref into rootless Docker (host client, anonymous, changed layers only)"
            # Empty client config: the deploy's registry login is not sent as X-Registry-Auth.
            anonymous="$(mktemp -d -t qaap-anonymous-pull.XXXXXXXX)" || return 1
            DOCKER_CONFIG="$anonymous" ${limit[@]+"${limit[@]}"} docker -H "unix://$socket" pull "$digest_ref" || status=1
            rm -rf -- "$anonymous"
        else
            echo "[qaap-vps-update] rootless socket not reachable from the host; anonymous pull of $digest_ref inside Theia"
            ${limit[@]+"${limit[@]}"} docker exec -e DOCKER_CONFIG=/nonexistent/qaap-anonymous-pull "$container_id" \
                docker pull "$digest_ref" || status=1
        fi
        (( status == 0 )) && return 0
        if (( attempt < attempts )); then
            echo "[qaap-vps-update] rootless pull attempt $attempt/$attempts failed; retrying in $((delay * attempt))s" >&2
            sleep "$((delay * attempt))"
        fi
    done
    return 1
}

# Starts pulling the deployed digest into the rootless daemon through the still-serving container
# while the host daemon pulls the same image, instead of one after the other (~3 min per deploy).
# Only downloads: preload_tenant_image still verifies and tags it. Best effort, never fails.
prefetch_tenant_image_digest() {
    local container_id="$1" digest_ref="$2" rootless
    [[ -n "$container_id" && -n "$digest_ref" ]] || return 0
    rootless="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
        | sed -n 's/^QAAP_DOCKER_ROOTLESS=//p' || true)"
    [[ "$rootless" =~ ^(1|true)$ ]] || return 0
    docker exec "$container_id" docker info >/dev/null 2>&1 || return 0
    rootless_pull_digest "$container_id" "$digest_ref" \
        || echo '[qaap-vps-update] tenant image prefetch failed; the pre-switch seed pulls it again' >&2
    return 0
}

# Pulls the digest into the rootless daemon, anonymously, and tags it as the tenant image.
# Non-zero on any failure, including a pulled image that is not the host image of that digest.
pull_tenant_image_digest() {
    local container_id="$1" tenant_image="$2" digest_ref="$3" host_image_id="$4" pulled_id repo_digests
    rootless_pull_digest "$container_id" "$digest_ref" || return 1
    pulled_id="$(docker exec "$container_id" docker image inspect "$digest_ref" --format '{{.Id}}' 2>/dev/null || true)"
    if [[ -z "$host_image_id" || "$pulled_id" != "$host_image_id" ]]; then
        echo "[qaap-vps-update] pulled tenant image id ${pulled_id:-absent} does not match host image ${host_image_id:-absent}" >&2
        return 1
    fi
    repo_digests="$(docker exec "$container_id" docker image inspect "$digest_ref" \
        --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null || true)"
    if ! grep -Fxq -- "$digest_ref" <<< "$repo_digests"; then
        echo "[qaap-vps-update] pulled tenant image does not carry the pinned digest $digest_ref" >&2
        return 1
    fi
    docker exec "$container_id" docker tag "$digest_ref" "$tenant_image"
}

# Seeds the rootless tenant daemon through a Theia container that mounts its socket.
# Args (all optional): the container to exec into (default: the current theia service
# container), the tenant image to seed (default: that container's QAAP_TENANT_DOCKER_IMAGE) and
# the deployed digest reference (default: QAAP_TENANT_IMAGE_SOURCE_REF).
preload_tenant_image() {
    local container_id="${1:-}" tenant_image="${2:-}" source_ref="${3:-${QAAP_TENANT_IMAGE_SOURCE_REF:-}}" rootless
    if [[ -z "$container_id" ]]; then
        container_id="$(qaap_active_theia 2>/dev/null || true)"
    fi
    if [[ -z "$container_id" ]]; then
        echo '[qaap-vps-update] no Theia container available to preload the tenant image' >&2
        return 1
    fi

    rootless="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' \
        | sed -n 's/^QAAP_DOCKER_ROOTLESS=//p')"
    if [[ ! "$rootless" =~ ^(1|true)$ ]]; then
        return 0
    fi

    if [[ -z "$tenant_image" ]]; then
        tenant_image="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' \
            | sed -n 's/^QAAP_TENANT_DOCKER_IMAGE=//p')"
    fi
    if [[ -z "$tenant_image" ]]; then
        echo '[qaap-vps-update] QAAP_DOCKER_ROOTLESS is enabled but QAAP_TENANT_DOCKER_IMAGE is empty' >&2
        return 1
    fi

    # The serving image is pulled by the host Docker daemon, while tenant backends use the
    # separate rootless daemon mounted inside Theia. Wait for that daemon before seeding it;
    # otherwise a freshly recreated Theia container can accept HTTP traffic before its Docker
    # socket is ready and the first tenant request reports "No such image".
    echo '[qaap-vps-update] waiting for rootless Docker before preloading tenant image'
    for _ in $(seq 1 60); do
        if docker exec "$container_id" docker info >/dev/null 2>&1; then
            break
        fi
        sleep 1
    done
    if ! docker exec "$container_id" docker info >/dev/null 2>&1; then
        echo '[qaap-vps-update] rootless Docker did not become ready' >&2
        return 1
    fi

    local host_image_id tenant_image_id digest_ref=''
    host_image_id="$(docker image inspect "$tenant_image" --format '{{.Id}}' 2>/dev/null || true)"
    tenant_image_id="$(docker exec "$container_id" docker image inspect "$tenant_image" --format '{{.Id}}' 2>/dev/null || true)"
    if [[ -n "$tenant_image_id" && ( -z "$host_image_id" || "$tenant_image_id" == "$host_image_id" ) ]]; then
        echo "[qaap-vps-update] tenant image already present in rootless Docker: $tenant_image"
        return 0
    fi

    # Only the digest this deploy pinned for exactly this tenant tag; never an operator override.
    if [[ -n "$source_ref" && "${source_ref%@*}" == "$tenant_image" ]]; then
        digest_ref="$(tenant_image_digest_ref "$source_ref")"
    fi
    if [[ -n "$digest_ref" ]]; then
        if pull_tenant_image_digest "$container_id" "$tenant_image" "$digest_ref" "$host_image_id"; then
            echo "[qaap-vps-update] tenant image pulled into rootless Docker: $tenant_image ($digest_ref)"
            return 0
        fi
        echo '[qaap-vps-update] rootless digest pull failed; falling back to docker save | docker load' >&2
    fi

    # A locally built serving image (e.g. qaap-theia:local) keeps its tag across deploys, so the tag
    # alone says nothing about freshness: copy the host build into the rootless daemon whenever the
    # ids differ. Existing tenant containers notice the new id and are recreated on their next use.
    if [[ -n "$host_image_id" ]]; then
        echo "[qaap-vps-update] loading host build of $tenant_image into rootless Docker (${tenant_image_id:-absent} -> $host_image_id)"
        docker save "$tenant_image" | docker exec -i "$container_id" docker load
        return 0
    fi

    if [[ -n "$digest_ref" ]]; then
        # A pinned deploy never falls back to the mutable tag.
        echo "[qaap-vps-update] no host image of $tenant_image to copy and the digest pull failed" >&2
        return 1
    fi
    echo "[qaap-vps-update] preloading tenant image into rootless Docker: $tenant_image"
    docker exec "$container_id" docker pull "$tenant_image"
}

# Boots the seeded tenant image once in a throwaway container, so the files a tenant backend loads
# (~3,800 files, ~33 MB, unbundled) are read from disk here and not by the first user who arrives
# after the switch: their backend then starts from the page cache. The container is not a tenant: no
# network, no mounts, no tenant environment or credentials, no capabilities, a read-only root and no
# `com.qaap.*` label (the reaper and the refresher never see it). It stops by itself, at the latest
# after 60 s, and is removed by `--rm`. Best effort: it never fails the deploy.
# QAAP_TENANT_IMAGE_WARM=0 (environment or .env) skips it.
# Args: the Theia container to exec into, the tenant image (default: that container's QAAP_TENANT_DOCKER_IMAGE).
warm_tenant_image() {
    local container_id="${1:-}" tenant_image="${2:-}" enabled="${QAAP_TENANT_IMAGE_WARM:-}" backend_entry="${QAAP_TENANT_BACKEND_ENTRY:-}" environment script status=0
    local -a limit=()
    [[ -n "$container_id" ]] || return 0
    if [[ -z "$enabled" ]] && declare -F qaap_env_value >/dev/null; then
        enabled="$(qaap_env_value QAAP_TENANT_IMAGE_WARM || true)"
    fi
    if [[ "$enabled" =~ ^(0|false|off|no)$ ]]; then
        echo '[qaap-vps-update] tenant image warm-up is off (QAAP_TENANT_IMAGE_WARM)'
        return 0
    fi
    if [[ -z "${QAAP_TENANT_BACKEND_ENTRY+x}" ]] && declare -F qaap_env_value >/dev/null; then
        backend_entry="$(qaap_env_value QAAP_TENANT_BACKEND_ENTRY || true)"
    fi
    backend_entry="$(printf '%s' "$backend_entry" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
    local backend_script='src-gen/backend/main.js'
    [[ "$backend_entry" == 'bundle' ]] && backend_script='lib/backend/main.js'
    environment="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null || true)"
    grep -Eq '^QAAP_DOCKER_ROOTLESS=(1|true)$' <<< "$environment" || return 0
    if [[ -z "$tenant_image" ]]; then
        tenant_image="$(sed -n 's/^QAAP_TENANT_DOCKER_IMAGE=//p' <<< "$environment")"
    fi
    [[ -n "$tenant_image" ]] || return 0
    # Same entry and plugins as tenant backends (qaap-docker-orchestrator.ts, tenantBackendEntry()).
    # The shell is PID 1: when it exits the container ends, and the backend with it.
    script='mkdir -p "$HOME"; s=$(date +%s%N)
node __QAAP_BACKEND_ENTRY__ --hostname=127.0.0.1 --port=4873 --no-cluster --plugins=local-dir:/app/plugins > /tmp/warm.log 2>&1 &
p=$!; i=0
while [ $i -lt 120 ]; do
    if grep -q "contributions settled" /tmp/warm.log; then echo "tenant image warmed: boot $(( ($(date +%s%N) - s) / 1000000 )) ms"; exit 0; fi
    kill -0 $p 2>/dev/null || { echo "warm-up backend exited early"; exit 1; }
    sleep 0.5; i=$((i + 1))
done
echo "warm-up backend did not settle in 60 s"; exit 1'
    script="${script/__QAAP_BACKEND_ENTRY__/$backend_script}"
    if command -v timeout >/dev/null; then
        limit=(timeout -k 5 90)
    fi
    echo "[qaap-vps-update] warming tenant image in rootless Docker: $tenant_image"
    ${limit[@]+"${limit[@]}"} docker exec "$container_id" docker run --rm --pull never \
        --network none --read-only --tmpfs /tmp:size=256m --user 0:0 --cap-drop ALL \
        --security-opt no-new-privileges:true --memory 1g --cpus 2 --cpu-shares 256 --pids-limit 256 \
        --no-healthcheck --workdir /app/examples/browser \
        --env HOME=/tmp/home --env THEIA_CONFIG_DIR=/tmp/home/.theia --env NODE_ENV=development \
        --env QAAP_CLOUD_MODE=local --env QAAP_SKIP_AUTH=true \
        --entrypoint sh "$tenant_image" -c "$script" || status=$?
    (( status == 0 )) \
        || echo "[qaap-vps-update] tenant image warm-up failed (status $status, ignored); the first tenant boot reads it from disk" >&2
    return 0
}

# Builds the tenant egress Squid proxy (deploy/qaap-tenant-egress) into the rootless tenant daemon,
# tagged QAAP_TENANT_EGRESS_PROXY_IMAGE, which the orchestrator then starts on demand. The tag comes
# from this shell or, like QAAP_TENANT_DOCKER_IMAGE above, from the running Theia container (the
# deploy shell does not read the VPS .env). Does nothing when it is empty or blank: tenant egress
# stays direct. Args: the Theia container to build through (default: the running theia service
# container) and the build context (the repository's deploy/qaap-tenant-egress).
build_tenant_egress_proxy_image() {
    local image="${QAAP_TENANT_EGRESS_PROXY_IMAGE:-}" container_id="${1:-}" context="${2:-}" socket
    if [[ -z "$container_id" ]]; then
        container_id="$(qaap_active_theia 2>/dev/null || true)"
    fi
    if [[ -z "${image//[[:space:]]/}" && -n "$container_id" ]]; then
        image="$(docker inspect "$container_id" --format '{{range .Config.Env}}{{println .}}{{end}}' \
            | sed -n 's/^QAAP_TENANT_EGRESS_PROXY_IMAGE=//p')"
    fi
    image="${image//[[:space:]]/}"
    if [[ -z "$image" ]]; then
        return 0
    fi
    if [[ -z "$container_id" ]]; then
        echo '[qaap-vps-update] no Theia container available to build the tenant egress proxy' >&2
        return 1
    fi
    if [[ -z "$context" || ! -f "$context/Dockerfile" ]]; then
        echo "[qaap-vps-update] tenant egress proxy build context has no Dockerfile: ${context:-empty}" >&2
        return 1
    fi

    socket="$(tenant_docker_socket_on_host "$container_id" || true)"
    if [[ -n "$socket" && -S "$socket" && -w "$socket" ]]; then
        echo "[qaap-vps-update] building tenant egress proxy $image into rootless Docker (host client)"
        docker -H "unix://$socket" build -t "$image" "$context"
    else
        echo "[qaap-vps-update] rootless socket not reachable from the host; building tenant egress proxy $image inside Theia"
        tar -C "$context" -c . | docker exec -i "$container_id" docker build -t "$image" -
    fi
}
