#!/usr/bin/env bash
# Test the rootless tenant image seed (scripts/qaap-vps-tenant-image.sh) against a fake Docker CLI
# (host + rootless daemons, no daemon needed). Fails if the deploy goes back to streaming the whole
# image with `docker save | docker load` when the rootless daemon can pull the pinned digest, if it
# seeds anything but the pinned digest (never the tag), or if registry credentials could reach the
# rootless daemon or the Theia container (the GHCR package is public: every pull is anonymous).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_ROOT="$(mktemp -d -t qaap-tenant-image-test.XXXXXXXX)"
cleanup() { case "$TEST_ROOT" in */qaap-tenant-image-test.*) rm -rf -- "$TEST_ROOT" ;; *) exit 2 ;; esac; }
trap cleanup EXIT
mkdir -p "$TEST_ROOT/bin"
sed 's/\r$//' "$ROOT/scripts/qaap-vps-tenant-image.sh" > "$TEST_ROOT/qaap-vps-tenant-image.sh"
UPDATE="$ROOT/scripts/qaap-vps-update.sh"

DIGEST="sha256:$(printf 'd%.0s' $(seq 1 64))"
TAG_REF='ghcr.io/o/qaap:abc'
SOURCE_REF="$TAG_REF@$DIGEST"
DIGEST_REF="ghcr.io/o/qaap@$DIGEST"

# Images per daemon: one `reference|id` line per reference. Every call is logged to $FAKE_STATE/calls.
cat > "$TEST_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
daemon="${FAKE_DAEMON:-host}"
if [[ "${1:-}" == -H ]]; then
    [[ "$2" == "unix://$FAKE_SOCKET" ]] || exit 3
    daemon=rootless
    shift 2
fi
dir="$FAKE_STATE/$daemon"
echo "$daemon $*" >> "$FAKE_STATE/calls"
id_of() { awk -F'|' -v r="$1" '$1 == r { print $2 }' "$dir/images" | sed -n '1p'; }
case "$1" in
    exec)
        shift
        [[ "$1" == -i ]] && shift
        # The container never inherits the host client's environment; only an empty client config
        # may be passed in.
        unset DOCKER_CONFIG
        if [[ "$1" == -e ]]; then
            [[ "$2" == DOCKER_CONFIG=/nonexistent/* ]] || exit 2
            export "$2"
            shift 2
        fi
        [[ "$1" == theia ]] || exit 2
        shift
        [[ "$1" == docker ]] || exit 2
        shift
        FAKE_DAEMON=rootless exec "$0" "$@"
        ;;
    inspect)
        [[ "$2" == theia ]] || exit 2
        if [[ "$4" == *Config.Env* ]]; then
            printf 'QAAP_DOCKER_ROOTLESS=1\nDOCKER_HOST=unix:///run/user/1000/docker.sock\nQAAP_TENANT_DOCKER_IMAGE=%s\n' "$FAKE_TENANT_IMAGE"
            [[ -n "${FAKE_EGRESS_IMAGE:-}" ]] && printf 'QAAP_TENANT_EGRESS_PROXY_IMAGE=%s\n' "$FAKE_EGRESS_IMAGE"
        elif [[ "$4" == *Mounts* && "$4" == */run/user/1000/docker.sock* ]]; then
            printf '%s\n' "$FAKE_SOCKET"
        fi
        ;;
    info) exit 0 ;;
    image)
        [[ "$2" == inspect ]] || exit 2
        id="$(id_of "$3")"
        [[ -n "$id" ]] || exit 1
        if [[ "$5" == *RepoDigests* ]]; then
            [[ -n "${FAKE_NO_REPO_DIGEST:-}" ]] || awk -F'|' -v i="$id" '$2 == i && $1 ~ /@sha256:/ { print $1 }' "$dir/images"
        else
            printf '%s\n' "$id"
        fi
        ;;
    tag)
        id="$(id_of "$2")"
        [[ -n "$id" ]] || exit 1
        printf '%s|%s\n' "$3" "$id" >> "$dir/images"
        ;;
    pull)
        [[ "$daemon" == rootless && "${FAKE_PULL:-ok}" != fail ]] || exit 1
        # FAKE_PULL=flaky: the first FAKE_PULL_FAILS pulls drop the connection.
        if [[ "${FAKE_PULL:-ok}" == flaky ]]; then
            echo x >> "$FAKE_STATE/pull-attempts"
            (( $(wc -l < "$FAKE_STATE/pull-attempts") > ${FAKE_PULL_FAILS:-1} )) || exit 1
        fi
        [[ "$2" == *@sha256:* ]] || exit 1
        # The default client config (~/.docker) holds the deploy's `docker login`.
        if [[ -z "${DOCKER_CONFIG:-}" || -e "$DOCKER_CONFIG/config.json" ]]; then
            echo 'CREDENTIALED pull' >> "$FAKE_STATE/calls"
        fi
        printf '%s|%s\n' "$2" "${FAKE_PULLED_ID:-sha256:new}" >> "$dir/images"
        ;;
    build)
        # Stdin build contexts (docker exec -i ... build -) are consumed, as the daemon would.
        if [[ "${*: -1}" == - ]]; then cat > /dev/null; fi
        ;;
    save) printf 'image-tar:%s\n' "$(id_of "$2")" ;;
    load)
        read -r payload
        [[ "$payload" == image-tar:* ]] || exit 1
        printf '%s|%s\n' "$FAKE_TENANT_IMAGE" "${payload#image-tar:}" >> "$dir/images"
        ;;
    run) exit "${FAKE_RUN_STATUS:-0}" ;;
    *) exit 2 ;;
esac
MOCK
chmod +x "$TEST_ROOT/bin/docker"
export PATH="$TEST_ROOT/bin:$PATH"

# Retries of a failed pull (rootless_pull_digest) must not sleep in tests.
export QAAP_TENANT_IMAGE_PULL_RETRY_DELAY_SECONDS=0

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
pass() { echo "ok - $*"; }

SOCKET="$TEST_ROOT/docker.sock"
python3 -c 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$SOCKET"

# $1 case name; the host always holds the deployed image (pulled by `docker compose pull`).
setup() {
    export FAKE_STATE="$TEST_ROOT/state-$1"
    mkdir -p "$FAKE_STATE/host" "$FAKE_STATE/rootless"
    : > "$FAKE_STATE/calls"
    printf '%s|sha256:new\n%s|sha256:new\n' "$SOURCE_REF" "$TAG_REF" > "$FAKE_STATE/host/images"
    printf 'ghcr.io/o/qaap:old|sha256:old\n' > "$FAKE_STATE/rootless/images"
    export FAKE_SOCKET="$SOCKET" FAKE_TENANT_IMAGE="$TAG_REF" FAKE_PULL=ok FAKE_PULLED_ID=sha256:new FAKE_NO_REPO_DIGEST=''
}
# $@: preload_tenant_image arguments.
seed() {
    (
        # shellcheck source=/dev/null
        source "$TEST_ROOT/qaap-vps-tenant-image.sh"
        preload_tenant_image "$@"
    ) > "$FAKE_STATE/output" 2>&1
}
rootless_id() { awk -F'|' -v r="$1" '$1 == r { print $2 }' "$FAKE_STATE/rootless/images" | tail -n 1; }
streamed() { grep -q '^host save ' "$FAKE_STATE/calls"; }

# 1) Pinned GHCR digest, socket reachable: the rootless daemon pulls through the host client.
setup host-pull
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    grep -Fxq "rootless pull $DIGEST_REF" "$FAKE_STATE/calls" \
        && pass 'rootless daemon pulls the pinned digest (changed layers only)' || fail 'digest not pulled into rootless Docker'
    streamed && fail 'whole image still streamed with docker save | docker load' || pass 'no docker save | docker load'
    [[ "$(rootless_id "$TAG_REF")" == sha256:new ]] \
        && pass 'tenant tag points at the pulled digest' || fail 'tenant tag missing or wrong in rootless Docker'
    grep -q 'exec theia docker pull' "$FAKE_STATE/calls" \
        && fail 'pull ran inside Theia although the host client can reach the socket' || pass 'pull runs from the host client'
else
    fail "seed failed: $(cat "$FAKE_STATE/output")"
fi

# 2) Already seeded (post-switch safety net): nothing is pulled or streamed again.
: > "$FAKE_STATE/calls"
if seed theia "$TAG_REF" "$SOURCE_REF" && ! grep -Eq ' (pull|save|load) ' "$FAKE_STATE/calls"; then
    pass 'second seed is a no-op'
else
    fail "second seed did work again: $(cat "$FAKE_STATE/calls")"
fi

# 3) Socket not reachable from the host: anonymous pull inside Theia, still no stream.
setup in-container
export FAKE_SOCKET="$TEST_ROOT/missing.sock"
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    grep -Fxq "host exec -e DOCKER_CONFIG=/nonexistent/qaap-anonymous-pull theia docker pull $DIGEST_REF" "$FAKE_STATE/calls" && ! streamed \
        && pass 'falls back to an anonymous digest pull inside Theia' || fail 'in-container digest pull not used'
else
    fail "in-container seed failed: $(cat "$FAKE_STATE/output")"
fi

# 4) Registry pull fails: fall back to docker save | docker load, deploy keeps going.
setup pull-fails
export FAKE_PULL=fail
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    streamed && [[ "$(rootless_id "$TAG_REF")" == sha256:new ]] \
        && pass 'failed pull falls back to docker save | docker load' || fail 'no fallback after a failed pull'
else
    fail "fallback seed failed: $(cat "$FAKE_STATE/output")"
fi

# 4b) Transient registry error (connection reset): the pull is retried, never streamed.
setup pull-flaky
export FAKE_PULL=flaky FAKE_PULL_FAILS=2
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    [[ "$(grep -c "^rootless pull $DIGEST_REF\$" "$FAKE_STATE/calls")" == 3 ]] && ! streamed \
        && [[ "$(rootless_id "$TAG_REF")" == sha256:new ]] \
        && pass 'transient pull failures are retried before any docker save | docker load' \
        || fail "flaky pull not retried: $(cat "$FAKE_STATE/calls")"
else
    fail "flaky seed failed: $(cat "$FAKE_STATE/output")"
fi
setup pull-exhausted
export FAKE_PULL=flaky FAKE_PULL_FAILS=9 QAAP_TENANT_IMAGE_PULL_ATTEMPTS=2
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    [[ "$(grep -c "^rootless pull $DIGEST_REF\$" "$FAKE_STATE/calls")" == 2 ]] && streamed \
        && pass 'retries are bounded, then docker save | docker load' || fail "retry bound: $(cat "$FAKE_STATE/calls")"
else
    fail "exhausted seed failed: $(cat "$FAKE_STATE/output")"
fi
unset FAKE_PULL_FAILS QAAP_TENANT_IMAGE_PULL_ATTEMPTS

# 4c) Prefetch (runs beside the host pull): downloads the digest only; the seed then verifies and
# tags it without a second download. Never fails, even when the registry is down.
setup prefetch
if (
    # shellcheck source=/dev/null
    source "$TEST_ROOT/qaap-vps-tenant-image.sh"
    prefetch_tenant_image_digest theia "$DIGEST_REF"
) > "$FAKE_STATE/output" 2>&1; then
    [[ -n "$(rootless_id "$DIGEST_REF")" && -z "$(rootless_id "$TAG_REF")" ]] \
        && pass 'prefetch pulls the digest without tagging it' || fail "prefetch: $(cat "$FAKE_STATE/calls")"
    if seed theia "$TAG_REF" "$SOURCE_REF" && ! streamed && [[ "$(rootless_id "$TAG_REF")" == sha256:new ]]; then
        pass 'seed after a prefetch verifies and tags the prefetched digest'
    else
        fail "seed after prefetch: $(cat "$FAKE_STATE/output")"
    fi
else
    fail "prefetch failed: $(cat "$FAKE_STATE/output")"
fi
setup prefetch-down
export FAKE_PULL=fail
if (
    # shellcheck source=/dev/null
    source "$TEST_ROOT/qaap-vps-tenant-image.sh"
    prefetch_tenant_image_digest theia "$DIGEST_REF"
) > "$FAKE_STATE/output" 2>&1; then
    pass 'a failed prefetch never fails the deploy'
else
    fail 'prefetch failure propagated'
fi

# 5) Pulled image id differs from the serving image: never tag it, stream the host image instead.
setup id-mismatch
export FAKE_PULLED_ID=sha256:other
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    streamed && [[ "$(rootless_id "$TAG_REF")" == sha256:new ]] \
        && pass 'id mismatch falls back to the host image' || fail 'mismatching pulled image was used'
else
    fail "mismatch seed failed: $(cat "$FAKE_STATE/output")"
fi

# 5b) Pulled image does not carry the pinned digest: never tagged, host image streamed instead.
setup no-repo-digest
export FAKE_NO_REPO_DIGEST=1
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    streamed && [[ "$(rootless_id "$TAG_REF")" == sha256:new ]] \
        && pass 'pulled image without the pinned digest falls back to the host image' || fail 'unverified pulled image was used'
else
    fail "repo digest seed failed: $(cat "$FAKE_STATE/output")"
fi

# 5c) Pinned digest, pull fails and no host image to copy: clear error, never a pull by tag.
setup no-host-image
export FAKE_PULL=fail
: > "$FAKE_STATE/host/images"
if seed theia "$TAG_REF" "$SOURCE_REF"; then
    fail 'seed succeeded without any verified image'
elif grep -Fq " pull $TAG_REF" "$FAKE_STATE/calls"; then
    fail 'pinned deploy fell back to pulling the mutable tag'
else
    pass 'pinned deploy without a host image fails instead of pulling the tag'
fi

# 6) Local build (no digest) and operator-chosen tenant image: only save | load, never a pull.
setup local-build
if seed theia "$TAG_REF" '' && streamed && ! grep -q ' pull ' "$FAKE_STATE/calls"; then
    pass 'without a pinned digest the host build is copied'
else
    fail "local build seed: $(cat "$FAKE_STATE/calls")"
fi
setup override
if seed theia "$TAG_REF" "ghcr.io/o/other:abc@$DIGEST" && ! grep -q ' pull ' "$FAKE_STATE/calls"; then
    pass 'a digest for another tag is never pulled under the tenant tag'
else
    fail "override seed pulled: $(cat "$FAKE_STATE/calls")"
fi

# 7) No credentials anywhere: no login, no env injected through exec except an empty client
# config, and no pull (host client or inside Theia) that could send the deploy's registry login.
grep -rhE ' login|exec (-i )?(--env|-e [^D]|-e DOCKER_CONFIG=[^/])' "$TEST_ROOT"/state-*/calls \
    && fail 'credentials passed into the Theia container' || pass 'no credentials passed into the Theia container'
grep -rh '^CREDENTIALED' "$TEST_ROOT"/state-*/calls \
    && fail 'a digest pull sent the registry login' || pass 'digest pulls are anonymous'

# 8) Digest reference parsing (registry ports are not tags; tags without a digest are not pulled).
(
    # shellcheck source=/dev/null
    source "$TEST_ROOT/qaap-vps-tenant-image.sh"
    [[ "$(tenant_image_digest_ref "localhost:5000/o/qaap:abc@$DIGEST")" == "localhost:5000/o/qaap@$DIGEST" ]] || exit 1
    [[ "$(tenant_image_digest_ref "localhost:5000/o/qaap@$DIGEST")" == "localhost:5000/o/qaap@$DIGEST" ]] || exit 1
    [[ -z "$(tenant_image_digest_ref 'ghcr.io/o/qaap:abc')" ]] || exit 1
    [[ -z "$(tenant_image_digest_ref 'ghcr.io/o/qaap:abc@sha256:short')" ]] || exit 1
) && pass 'digest references are parsed strictly' || fail 'digest reference parsing'

# 9) The egress proxy image is built only when QAAP_TENANT_EGRESS_PROXY_IMAGE is non-empty.
build_proxy() {
    (
        # shellcheck source=/dev/null
        source "$TEST_ROOT/qaap-vps-tenant-image.sh"
        build_tenant_egress_proxy_image theia "$ROOT/deploy/qaap-tenant-egress"
    ) > "$FAKE_STATE/output" 2>&1
}
setup egress-off
if QAAP_TENANT_EGRESS_PROXY_IMAGE='' build_proxy && QAAP_TENANT_EGRESS_PROXY_IMAGE='   ' build_proxy \
    && ! grep -q build "$FAKE_STATE/calls"; then
    pass 'an empty egress proxy image builds nothing'
else
    fail 'an empty egress proxy image still built or failed'
fi
setup egress-on
if QAAP_TENANT_EGRESS_PROXY_IMAGE=qaap-tenant-egress:current build_proxy \
    && grep -Fxq "rootless build -t qaap-tenant-egress:current $ROOT/deploy/qaap-tenant-egress" "$FAKE_STATE/calls"; then
    pass 'the egress proxy image is built into the rootless daemon'
else
    fail 'the egress proxy image was not built into the rootless daemon'
fi
setup egress-container-env
if FAKE_EGRESS_IMAGE=qaap-tenant-egress:current build_proxy \
    && grep -Fxq "rootless build -t qaap-tenant-egress:current $ROOT/deploy/qaap-tenant-egress" "$FAKE_STATE/calls"; then
    pass 'the egress proxy tag is read from the Theia container env when the deploy shell lacks it'
else
    fail 'the egress proxy tag was not read from the Theia container env'
fi
grep -Fq 'if ! build_tenant_egress_proxy_image "" "$REPO_DIR/deploy/qaap-tenant-egress"; then' "$UPDATE" \
    && pass 'qaap-vps-update.sh builds the egress proxy after the tenant preload' || fail 'qaap-vps-update.sh no longer builds the egress proxy'

# 10) Deploy wiring: the update script sources the seed and hands it the pinned digest.
grep -Fxq 'source "$REPO_DIR/scripts/qaap-vps-tenant-image.sh"' "$UPDATE" \
    && grep -Fxq '        QAAP_TENANT_IMAGE_SOURCE_REF="$IMAGE_REF"' "$UPDATE" \
    && pass 'qaap-vps-update.sh seeds tenants from the pinned digest' || fail 'qaap-vps-update.sh no longer wires the digest seed'
grep -q 'prefetch_tenant_image_digest .* &$' "$UPDATE" \
    && awk '/prefetch_tenant_image_digest .* &$/ { p = NR } /^    docker compose pull theia$/ { if (p && NR > p) ok = 1 } END { exit !ok }' "$UPDATE" \
    && pass 'qaap-vps-update.sh prefetches the tenant image beside the host pull' || fail 'tenant prefetch no longer runs beside the host pull'

# 11) Warm-up boot of the seeded image: one isolated throwaway container, never fatal, can be turned off.
warm() {
    (
        set -euo pipefail
        # shellcheck source=/dev/null
        source "$TEST_ROOT/qaap-vps-tenant-image.sh"
        "${WARM_SETUP:-true}"
        warm_tenant_image "$@"
    ) > "$FAKE_STATE/output" 2>&1
}
setup warm
if warm theia "$TAG_REF" && [[ "$(grep -c '^rootless run ' "$FAKE_STATE/calls")" == 1 ]]; then
    run_call="$(grep '^rootless run ' "$FAKE_STATE/calls")"
    missing=''
    for flag in '--rm' '--pull never' '--network none' '--read-only' '--cap-drop ALL' 'no-new-privileges:true' '--memory ' \
        '--cpus ' '--pids-limit ' "--entrypoint sh $TAG_REF -c"; do
        [[ "$run_call" == *"$flag"* ]] || missing+=" $flag"
    done
    [[ -z "$missing" ]] && pass 'the warm-up boots the tenant image once, isolated' || fail "warm-up lacks:$missing"
    grep -Eq -- ' (-v|--volume|--mount|--label|--privileged|--env-file)|com\.qaap|SECRET|TOKEN' "$FAKE_STATE/calls" \
        && fail 'the warm-up container got a mount, a label or a secret' || pass 'the warm-up has no mounts, labels or secrets'
    # Another entry or plugin directory would warm the wrong files.
    ORCHESTRATOR="$ROOT/packages/qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts"
    grep -Fq "'src-gen/backend/main.js'" "$ORCHESTRATOR" && grep -Fq "'--plugins=local-dir:/app/plugins'" "$ORCHESTRATOR" \
        && grep -Fq "WorkingDir: '/app/examples/browser'" "$ORCHESTRATOR" \
        && grep -Fq 'node src-gen/backend/main.js ' "$FAKE_STATE/calls" && grep -Fq -- '--plugins=local-dir:/app/plugins' "$FAKE_STATE/calls" \
        && pass 'the warm-up boots the same entry and plugins as a tenant backend' || fail 'warm-up entry differs from the tenant backend'
else
    fail "warm-up: $(cat "$FAKE_STATE/output" "$FAKE_STATE/calls")"
fi
setup warm-default-image
warm theia && grep -Fq -- "--entrypoint sh $TAG_REF -c" "$FAKE_STATE/calls" \
    && pass 'the warm-up defaults to the serving container tenant image' || fail 'warm-up default image'
setup warm-bundle
if QAAP_TENANT_BACKEND_ENTRY='  bundle  ' warm theia "$TAG_REF" \
    && grep -Fq 'node lib/backend/main.js --hostname=127.0.0.1' "$FAKE_STATE/calls"; then
    pass 'bundle backend entry is trimmed and warmed from the bundle'
else
    fail 'bundle backend entry was not warmed'
fi
setup warm-backend-env-file
from_backend_env_file() { qaap_env_value() { [[ "$1" == QAAP_TENANT_BACKEND_ENTRY ]] && printf '  bundle  '; }; }
if WARM_SETUP=from_backend_env_file warm theia "$TAG_REF" \
    && grep -Fq 'node lib/backend/main.js --hostname=127.0.0.1' "$FAKE_STATE/calls"; then
    pass 'the warm-up reads the backend entry from .env when the shell leaves it unset'
else
    fail 'the backend entry from .env was not warmed'
fi
setup warm-backend-shell-precedence
if WARM_SETUP=from_backend_env_file QAAP_TENANT_BACKEND_ENTRY=' src-gen ' warm theia "$TAG_REF" \
    && grep -Fq 'node src-gen/backend/main.js --hostname=127.0.0.1' "$FAKE_STATE/calls"; then
    pass 'the shell backend entry takes precedence over .env and is trimmed'
else
    fail 'the shell backend entry did not take precedence over .env'
fi
setup warm-backend-other
if QAAP_TENANT_BACKEND_ENTRY='anything else' warm theia "$TAG_REF" \
    && grep -Fq 'node src-gen/backend/main.js --hostname=127.0.0.1' "$FAKE_STATE/calls"; then
    pass 'non-bundle backend entries use the generated entry'
else
    fail 'a non-bundle backend entry did not use the generated entry'
fi
setup warm-fails
if FAKE_RUN_STATUS=1 warm theia "$TAG_REF" && grep -q 'warm-up failed (status 1, ignored)' "$FAKE_STATE/output"; then
    pass 'a failed warm-up never fails the deploy'
else
    fail "failed warm-up: $(cat "$FAKE_STATE/output")"
fi
setup warm-off
from_env_file() { qaap_env_value() { [[ "$1" == QAAP_TENANT_IMAGE_WARM ]] && printf 0; }; }
if QAAP_TENANT_IMAGE_WARM=0 warm theia "$TAG_REF" && WARM_SETUP=from_env_file warm theia "$TAG_REF" \
    && ! grep -q ' run ' "$FAKE_STATE/calls"; then
    pass 'QAAP_TENANT_IMAGE_WARM=0 (environment or .env) skips the warm-up'
else
    fail 'the warm-up kill switch is ignored'
fi
awk '/^preload_tenant_image_before_switch\(\)/ { f = 1 } f && /preload_tenant_image "\$running"/ { p = NR }
    f && /warm_tenant_image "\$running"/ { if (p && NR > p) ok = 1 } f && /^}/ { exit } END { exit !ok }' "$UPDATE" \
    && pass 'qaap-vps-update.sh warms the seeded image before the switch' || fail 'the warm-up is not wired before the switch'

if (( failures > 0 )); then
    echo "$failures failure(s)" >&2
    exit 1
fi
echo 'qaap-vps-tenant-image tests passed'
