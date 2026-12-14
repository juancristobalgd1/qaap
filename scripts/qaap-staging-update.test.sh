#!/usr/bin/env bash
# Offline tests for scripts/qaap-staging-update.sh with fake docker/curl/openssl.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_ROOT="$(mktemp -d -t qaap-staging-update-test.XXXXXXXX)"
cleanup() { case "$TEST_ROOT" in */qaap-staging-update-test.*) rm -rf -- "$TEST_ROOT" ;; *) exit 2 ;; esac; }
trap cleanup EXIT

hex() { printf "$1%.0s" $(seq 1 "$2"); }
REV_PREV="$(hex 1 40)"
REV_CAND="$(hex 2 40)"
DIGEST_PREV="sha256:$(hex a 64)"
DIGEST_CAND="sha256:$(hex b 64)"
IMG_PREV="ghcr.io/juancristobalgd1/qaap:${REV_PREV}@${DIGEST_PREV}"
IMG_CAND="ghcr.io/juancristobalgd1/qaap:${REV_CAND}@${DIGEST_CAND}"

REPO="$TEST_ROOT/repo"
STAGE="$TEST_ROOT/staging"
RUNTIME="$TEST_ROOT/runtime"
ENABLED="$TEST_ROOT/caddy-enabled"
mkdir -p "$REPO/scripts" "$REPO/deploy/staging" "$REPO/deploy/caddy" "$RUNTIME/auth/users/juancristobalgd1" "$ENABLED" "$TEST_ROOT/bin"

cp "$ROOT/scripts/qaap-staging-update.sh" "$ROOT/scripts/qaap-theia-service.sh" "$REPO/scripts/"
chmod +x "$REPO/scripts/qaap-staging-update.sh"

# Minimal stub helpers sourced by qaap-staging-update.sh
cat > "$REPO/scripts/qaap-staging-mirror-prod-flags.sh" <<'EOF'
#!/usr/bin/env bash
echo "mirror-flags $1" >> "$FAKE_STATE/calls"
EOF
cat > "$REPO/scripts/qaap-vps-tenant-image.sh" <<'EOF'
#!/usr/bin/env bash
tenant_image_digest_ref() { printf '%s\n' "$1"; }
pull_tenant_image_digest() { echo "pull-tenant $1 $2 $3 $4" >> "$FAKE_STATE/calls"; }
EOF
chmod +x "$REPO/scripts/"*.sh

cat > "$REPO/.env" <<'EOF'
QAAP_PUBLIC_HOST=161.97.69.219.sslip.io
EOF
cat > "$REPO/deploy/caddy/staging.caddy" <<'EOF'
# staging caddy
EOF
cat > "$REPO/deploy/staging/compose.staging.yml" <<'EOF'
name: qaap-staging
EOF

cat > "$TEST_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >> "$FAKE_STATE/calls"
case "$1" in
    -H)
        # rootless docker ps/rm/network
        exit 0
        ;;
    pull)
        if [[ -n "${FAKE_FAIL_PULL:-}" ]]; then
            exit 1
        fi
        exit 0
        ;;
    compose)
        if [[ "${*: -1}" == "theia" ]] || [[ "${*: -1}" == "theia-green" ]]; then
            [[ "${*: -1}" == "${FAKE_ACTIVE:-theia}" ]] && printf '%s\n' "$(printf 'a%.0s' $(seq 1 64))" || true
            exit 0
        fi
        exit 0
        ;;
    inspect)
        if [[ "${4:-}" == "$(printf 'a%.0s' $(seq 1 64))" ]]; then
            echo "sha256:prodimageid"
            exit 0
        fi
        exit 1
        ;;
    image)
        if [[ "$2" == "inspect" ]]; then
            if [[ "$3" == "sha256:prodimageid" ]]; then
                case "${5:-}" in
                    *revision*) echo "$FAKE_PROD_REV" ;;
                    *RepoDigests*) echo "ghcr.io/juancristobalgd1/qaap@$FAKE_PROD_DIGEST" ;;
                esac
                exit 0
            fi
            if [[ "${5:-}" == "{{.Id}}" ]]; then
                echo "sha256:hostid"
            fi
            exit 0
        fi
        exit 0
        ;;
    exec)
        exit 0
        ;;
    logs)
        exit 0
        ;;
esac
exit 0
MOCK

cat > "$TEST_ROOT/bin/curl" <<'MOCK'
#!/usr/bin/env bash
echo "curl $*" >> "$FAKE_STATE/calls"
if [[ -n "${FAKE_UNHEALTHY:-}" ]]; then
    exit 1
fi
exit 0
MOCK

chmod +x "$TEST_ROOT/bin/"*
export PATH="$TEST_ROOT/bin:$PATH"

export QAAP_REPO_DIR="$REPO"
export QAAP_STAGING_DIR="$STAGE"
export QAAP_RUNTIME_DIR="$RUNTIME"
export QAAP_STAGING_CADDY_ENABLED_DIR="$ENABLED"
export QAAP_STAGING_HEALTH_ATTEMPTS=2
export QAAP_STAGING_HEALTH_SLEEP=0
export STAGING_CLIENT_ID="stg-client-id"
export STAGING_CLIENT_SECRET="stg-client-secret"
export FAKE_PROD_REV="$REV_PREV"
export FAKE_PROD_DIGEST="$DIGEST_PREV"

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
pass() { echo "ok - $*"; }

reset_state() {
    export FAKE_STATE="$TEST_ROOT/state-$1"
    mkdir -p "$FAKE_STATE"
    : > "$FAKE_STATE/calls"
    unset FAKE_UNHEALTHY FAKE_FAIL_PULL || true
}

# 1) Reject mutable image tag (no @sha256:...)
reset_state reject-mutable
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "ghcr.io/juancristobalgd1/qaap:master" >/dev/null 2>&1; then
    fail "accepted mutable image tag"
else
    pass "rejects mutable image tag without @sha256 digest"
fi

# 2) Deploy previous image succeeds, records .current-image, enables staging.caddy
reset_state deploy-prev
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >"$FAKE_STATE/out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "records .current-image on deploy" || fail "missing .current-image"
    [[ -f "$ENABLED/staging.caddy" ]] && pass "enables staging.caddy" || fail "missing staging.caddy"
    grep -q "mirror-flags $STAGE/staging.env" "$FAKE_STATE/calls" && pass "mirrors prod feature flags" || fail "did not mirror flags"
    grep -q "pull-tenant qaap-staging-theia" "$FAKE_STATE/calls" && pass "seeds rootless tenant image" || fail "did not seed tenant image"
else
    fail "deploy-prev failed: $(cat "$FAKE_STATE/out")"
fi

# 3) Failed candidate deploy followed by rollback restores IMG_PREV
reset_state deploy-fail-rollback
export FAKE_UNHEALTHY=1
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false >"$FAKE_STATE/out" 2>&1; then
    fail "unhealthy candidate should have failed"
else
    pass "unhealthy candidate fails deploy"
fi
unset FAKE_UNHEALTHY
if bash "$REPO/scripts/qaap-staging-update.sh" rollback >"$FAKE_STATE/rb-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "rollback restores previous staging image" || fail "rollback did not restore .current-image"
    grep -q "docker pull $IMG_PREV" "$FAKE_STATE/calls" && pass "rollback pulls previous immutable image" || fail "rollback did not pull previous image"
else
    fail "rollback failed: $(cat "$FAKE_STATE/rb-out")"
fi

# 4) Rollback with no previous image stops staging
reset_state rollback-empty
rm -f "$STAGE/.previous-state" "$STAGE/.current-image"
if bash "$REPO/scripts/qaap-staging-update.sh" rollback >"$FAKE_STATE/out" 2>&1; then
    [[ ! -f "$ENABLED/staging.caddy" ]] && pass "rollback with no previous image unpublishes staging" || fail "staging.caddy still present"
else
    fail "rollback-empty failed: $(cat "$FAKE_STATE/out")"
fi

# 5) resolve-prod-image returns exact immutable ref of active prod container
reset_state resolve-prod
resolved="$(bash "$REPO/scripts/qaap-staging-update.sh" resolve-prod-image)"
if [[ "$resolved" == "$IMG_PREV" ]]; then
    pass "resolve-prod-image returns active production immutable ref"
else
    fail "resolve-prod-image returned '$resolved' expected '$IMG_PREV'"
fi

echo
echo "staging-update tests finished with $failures failure(s)."
(( failures == 0 ))
