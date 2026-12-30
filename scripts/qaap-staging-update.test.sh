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
REV_MANUAL="$(hex 3 40)"
DIGEST_PREV="sha256:$(hex a 64)"
DIGEST_CAND="sha256:$(hex b 64)"
DIGEST_MANUAL="sha256:$(hex c 64)"
IMG_PREV="ghcr.io/juancristobalgd1/qaap:${REV_PREV}@${DIGEST_PREV}"
IMG_CAND="ghcr.io/juancristobalgd1/qaap:${REV_CAND}@${DIGEST_CAND}"
IMG_MANUAL="ghcr.io/juancristobalgd1/qaap:${REV_MANUAL}@${DIGEST_MANUAL}"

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
cat > "$REPO/deploy/caddy/staging-previews.caddy" <<'EOF'
# staging previews caddy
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
            if [[ -z "${FAKE_NO_PROD:-}" ]] && [[ "${*: -1}" == "${FAKE_ACTIVE:-theia}" ]]; then
                printf '%s\n' "$(printf 'a%.0s' $(seq 1 64))"
            fi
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
            elif [[ "${5:-}" == "{{.Created}}" ]]; then
                # The candidate is newer than the previous image unless a test says otherwise.
                if [[ "$3" == *"$FAKE_PROD_DIGEST" ]]; then echo '2026-01-01T10:00:00.5Z'; else echo "${FAKE_CANDIDATE_CREATED:-2026-01-01T10:00:00.75+00:00}"; fi
            fi
            exit 0
        fi
        exit 0
        ;;
    exec)
        if [[ "${3:-}" == "printenv" && "${4:-}" == "QAAP_PREVIEW_CADDY_SITE" ]]; then
            [[ -n "${FAKE_PREVIEW_SITE:-}" ]] && echo "$FAKE_PREVIEW_SITE"
            exit 0
        fi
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
    unset FAKE_UNHEALTHY FAKE_FAIL_PULL FAKE_NO_PROD FAKE_PREVIEW_SITE || true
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
    [[ ! -f "$ENABLED/staging-previews.caddy" ]] && pass "no staging preview hosts without production preview hosts" || fail "published staging-previews.caddy without QAAP_PREVIEW_CADDY_SITE=duckdns"
    grep -q "mirror-flags $STAGE/staging.env" "$FAKE_STATE/calls" && pass "mirrors prod feature flags" || fail "did not mirror flags"
    grep -q "pull-tenant qaap-staging-theia" "$FAKE_STATE/calls" && pass "seeds rootless tenant image" || fail "did not seed tenant image"
else
    fail "deploy-prev failed: $(cat "$FAKE_STATE/out")"
fi

# 3) Early failure before recording state (stale .previous-state from op-old) does NOT touch healthy staging
reset_state early-fail-stale-op
printf 'OP_ID=op-old\nTARGET_IMAGE=%s\nPREV_IMAGE=%s\nPREV_PUBLISHED=1\n' "$IMG_PREV" "ghcr.io/juancristobalgd1/qaap:$(hex 9 40)@${DIGEST_PREV}" > "$STAGE/.previous-state"
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "ghcr.io/juancristobalgd1/qaap:mutable" --op-id "op-early" >/dev/null 2>&1; then
    fail "early invalid image should fail"
fi
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-early" >"$FAKE_STATE/rb-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "early failure rollback leaves healthy staging untouched" || fail "early failure touched .current-image"
    grep -q "rollback skipped" "$FAKE_STATE/rb-out" && pass "early failure rollback logs skip reason" || fail "missing rollback skipped message"
    ! grep -q "docker pull" "$FAKE_STATE/calls" && pass "early failure rollback does not pull stale image" || fail "early failure pulled stale image"
else
    fail "early failure rollback exited non-zero"
fi

# 4) Early failure with no .previous-state at all does NOT stop healthy staging
reset_state early-fail-no-state
rm -f "$STAGE/.previous-state"
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-early-2" >"$FAKE_STATE/rb-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "early failure without .previous-state does not stop healthy staging" || fail "stopped healthy staging"
    [[ -f "$ENABLED/staging.caddy" ]] && pass "staging.caddy preserved on early failure" || fail "staging.caddy removed on early failure"
else
    fail "early failure without .previous-state failed"
fi

# 5) Partial failure (unhealthy candidate) -> rollback fails once on pull -> .previous-state preserved -> retry succeeds
reset_state deploy-fail-rollback-retry
export FAKE_UNHEALTHY=1
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-partial" >"$FAKE_STATE/out" 2>&1; then
    fail "unhealthy candidate should have failed"
else
    pass "unhealthy candidate fails deploy"
fi
unset FAKE_UNHEALTHY
export FAKE_FAIL_PULL=1
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-partial" >"$FAKE_STATE/rb1-out" 2>&1; then
    fail "rollback with failing pull should fail"
else
    grep -q "^PREV_IMAGE=$IMG_PREV$" "$STAGE/.previous-state" && pass "failed rollback preserves PREV_IMAGE (not overwritten with candidate)" || fail "PREV_IMAGE lost during failed rollback"
    grep -q "^OP_ID=op-partial$" "$STAGE/.previous-state" && pass "failed rollback preserves OP_ID for retry" || fail "OP_ID lost during failed rollback"
fi
unset FAKE_FAIL_PULL
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-partial" >"$FAKE_STATE/rb2-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "retried rollback restores previous staging image" || fail "rollback did not restore .current-image"
    grep -q "docker pull $IMG_PREV" "$FAKE_STATE/calls" && pass "rollback pulls previous immutable image" || fail "rollback did not pull previous image"
    [[ ! -f "$STAGE/.previous-state" ]] && pass "successful rollback clears consumed .previous-state" || fail ".previous-state still present after rollback"
else
    fail "rollback retry failed: $(cat "$FAKE_STATE/rb2-out")"
fi

# 6) Later failure (candidate deploy succeeds, post-deploy verification fails) -> rollback restores IMG_PREV
reset_state later-verify-fail
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-later" >"$FAKE_STATE/out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_CAND" ]] && pass "candidate deployed before verification failure" || fail "candidate not recorded"
else
    fail "candidate deploy failed unexpectedly"
fi
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-later" >"$FAKE_STATE/rb-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "later failure rollback restores IMG_PREV" || fail "later failure rollback did not restore IMG_PREV"
else
    fail "later failure rollback failed"
fi

# 7) Mirror script absent warns and succeeds; failing mirror script fails deploy
reset_state mirror-absent-and-fail
mv "$REPO/scripts/qaap-staging-mirror-prod-flags.sh" "$REPO/scripts/qaap-staging-mirror-prod-flags.sh.bak"
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false --op-id "op-old-checkout" >"$FAKE_STATE/out" 2>&1; then
    grep -q "::warning::staging feature-flag mirror skipped: script not in checkout yet" "$FAKE_STATE/out" && pass "absent mirror script warns and succeeds" || fail "missing warning when mirror script absent"
else
    fail "deploy failed when mirror script was absent"
fi
printf '#!/usr/bin/env bash\nexit 1\n' > "$REPO/scripts/qaap-staging-mirror-prod-flags.sh"
chmod +x "$REPO/scripts/qaap-staging-mirror-prod-flags.sh"
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false --op-id "op-mirror-fail" >"$FAKE_STATE/out2" 2>&1; then
    fail "failing mirror script must fail deploy"
else
    pass "failing mirror script fails deploy without swallowing error"
fi
mv "$REPO/scripts/qaap-staging-mirror-prod-flags.sh.bak" "$REPO/scripts/qaap-staging-mirror-prod-flags.sh"

# 2b) With production preview hosts, staging publishes its own preview hosts too
reset_state deploy-previews
export FAKE_PREVIEW_SITE=duckdns
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >"$FAKE_STATE/out" 2>&1; then
    [[ -f "$ENABLED/staging-previews.caddy" ]] && pass "publishes staging-previews.caddy when Caddy serves preview hosts" || fail "missing staging-previews.caddy"
else
    fail "deploy-previews failed: $(cat "$FAKE_STATE/out")"
fi
unset FAKE_PREVIEW_SITE

# 2c) A shipped config bundle (CI) wins over the VPS checkout's staging files
reset_state deploy-config-bundle
BUNDLE_SRC="$TEST_ROOT/bundle-src"
mkdir -p "$BUNDLE_SRC/deploy/caddy" "$BUNDLE_SRC/deploy/staging"
echo "# staging caddy from the release" > "$BUNDLE_SRC/deploy/caddy/staging.caddy"
echo "# staging previews from the release" > "$BUNDLE_SRC/deploy/caddy/staging-previews.caddy"
echo "name: qaap-staging" > "$BUNDLE_SRC/deploy/staging/compose.staging.yml"
export QAAP_STAGING_CONFIG_B64="$(tar -czf - -C "$BUNDLE_SRC" deploy | base64 | tr -d '\n')"
export FAKE_PREVIEW_SITE=duckdns
if bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >"$FAKE_STATE/out" 2>&1; then
    grep -q "from the release" "$ENABLED/staging.caddy" && pass "deploy publishes the shipped staging.caddy" || fail "staging.caddy came from the VPS checkout, not the release"
    grep -q "from the release" "$ENABLED/staging-previews.caddy" && pass "deploy publishes the shipped staging-previews.caddy" || fail "staging-previews.caddy came from the VPS checkout"
    grep -q "compose -p qaap-staging -f /.*/deploy/staging/compose.staging.yml up" "$FAKE_STATE/calls" && pass "deploy uses the shipped compose file" || fail "compose file not taken from the bundle"
else
    fail "deploy-config-bundle failed: $(cat "$FAKE_STATE/out")"
fi
unset QAAP_STAGING_CONFIG_B64 FAKE_PREVIEW_SITE

# 8) Rollback without --op-id and no previous image stops staging
reset_state rollback-empty
rm -f "$STAGE/.previous-state" "$STAGE/.current-image"
if bash "$REPO/scripts/qaap-staging-update.sh" rollback >"$FAKE_STATE/out" 2>&1; then
    [[ ! -f "$ENABLED/staging.caddy" ]] && pass "rollback with no previous image unpublishes staging" || fail "staging.caddy still present"
    [[ ! -f "$ENABLED/staging-previews.caddy" ]] && pass "unpublishing staging also removes its preview hosts" || fail "staging-previews.caddy still present"
else
    fail "rollback-empty failed: $(cat "$FAKE_STATE/out")"
fi

# 9) resolve-prod-image returns exact immutable ref of active prod container
reset_state resolve-prod
resolved="$(bash "$REPO/scripts/qaap-staging-update.sh" resolve-prod-image)"
if [[ "$resolved" == "$IMG_PREV" ]]; then
    pass "resolve-prod-image returns active production immutable ref"
else
    fail "resolve-prod-image returned '$resolved' expected '$IMG_PREV'"
fi

# 10) reconcile normal path: resolves prod image under flock and reconciles staging
reset_state reconcile-normal
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-reconcile" >/dev/null 2>&1
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile --op-id "op-reconcile" >"$FAKE_STATE/rec-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "reconcile normal path restores active prod image" || fail "reconcile did not restore IMG_PREV"
    [[ ! -f "$STAGE/.previous-state" ]] && pass "reconcile normal path clears .previous-state" || fail ".previous-state left behind after reconcile"
else
    fail "reconcile normal path failed: $(cat "$FAKE_STATE/rec-out")"
fi

# 11) reconcile fallback when prod image cannot be resolved -> rolls back to PREV_IMAGE under same flock
reset_state reconcile-fallback
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-fallback" >/dev/null 2>&1
export FAKE_NO_PROD=1
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile --op-id "op-fallback" >"$FAKE_STATE/rec-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && pass "reconcile fallback restores PREV_IMAGE" || fail "reconcile fallback did not restore PREV_IMAGE"
    [[ ! -f "$STAGE/.previous-state" ]] && pass "reconcile fallback clears .previous-state" || fail ".previous-state left behind after fallback"
else
    fail "reconcile fallback failed: $(cat "$FAKE_STATE/rec-out")"
fi

# 12) Interleaved manual deploy (different digest) protects staging from stale reconcile (including fallback)
reset_state reconcile-interleaved-deploy
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-interleaved" >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_MANUAL" --copy-operator-data false >/dev/null 2>&1
: > "$FAKE_STATE/calls"
export FAKE_NO_PROD=1
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile --op-id "op-interleaved" >"$FAKE_STATE/rec-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_MANUAL" ]] && pass "interleaved manual deploy preserved on reconcile" || fail "interleaved manual deploy was overwritten"
    grep -q "reconcile skipped" "$FAKE_STATE/rec-out" && pass "interleaved manual deploy logs reconcile skipped" || fail "missing reconcile skipped log"
    ! grep -q "docker pull" "$FAKE_STATE/calls" && pass "skipped reconcile does not pull or redeploy" || fail "skipped reconcile pulled an image"
else
    fail "interleaved manual deploy reconcile failed: $(cat "$FAKE_STATE/rec-out")"
fi

# 13) Interleaved manual deploy of the SAME digest protects staging from stale reconcile
reset_state reconcile-same-digest-manual
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-same-digest" >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false >/dev/null 2>&1
: > "$FAKE_STATE/calls"
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile --op-id "op-same-digest" >"$FAKE_STATE/rec-out" 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_CAND" ]] && pass "interleaved manual deploy of same digest preserved on reconcile" || fail "manual same-digest deploy overwritten"
    grep -q "reconcile skipped" "$FAKE_STATE/rec-out" && pass "manual same-digest deploy invalidates prior op ownership" || fail "missing reconcile skipped for same-digest manual deploy"
    ! grep -q "docker pull" "$FAKE_STATE/calls" && pass "same-digest manual deploy does not trigger prod reconcile pull" || fail "same-digest reconcile pulled prod image"
else
    fail "same-digest manual deploy reconcile failed: $(cat "$FAKE_STATE/rec-out")"
fi

# 14) Interleaved manual stop invalidates operation; reconcile and rollback leave staging stopped
reset_state reconcile-interleaved-stop
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-stop" >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" stop >/dev/null 2>&1
[[ ! -f "$STAGE/.previous-state" ]] && pass "manual stop clears .previous-state" || fail "manual stop left .previous-state behind"
: > "$FAKE_STATE/calls"
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile --op-id "op-stop" >"$FAKE_STATE/rec-out" 2>&1; then
    [[ ! -f "$STAGE/.current-image" ]] && [[ ! -f "$ENABLED/staging.caddy" ]] && pass "reconcile after manual stop leaves staging stopped" || fail "reconcile revived stopped staging"
    grep -q "reconcile skipped" "$FAKE_STATE/rec-out" && pass "reconcile after manual stop logs skip" || fail "missing skip log after manual stop"
    ! grep -q "docker pull" "$FAKE_STATE/calls" && pass "reconcile after manual stop does not pull" || fail "reconcile after manual stop pulled image"
else
    fail "reconcile after manual stop failed"
fi
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-stop" >"$FAKE_STATE/rb-out" 2>&1; then
    [[ ! -f "$STAGE/.current-image" ]] && [[ ! -f "$ENABLED/staging.caddy" ]] && pass "rollback after manual stop leaves staging stopped" || fail "rollback revived stopped staging"
else
    fail "rollback after manual stop failed"
fi

# 15) record_previous_state does not recycle old PREV_IMAGE from another operation when redeploying healthy version
reset_state no-recycle-prev-image
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_PREV" --copy-operator-data false >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-1" >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-2" >/dev/null 2>&1
if grep -q "^PREV_IMAGE=$IMG_CAND$" "$STAGE/.previous-state" && grep -q "^OP_ID=op-2$" "$STAGE/.previous-state"; then
    pass "redeploying healthy version under new op-id records current healthy image, not stale PREV_IMAGE"
else
    fail "recycled stale PREV_IMAGE across operations: $(cat "$STAGE/.previous-state")"
fi
if bash "$REPO/scripts/qaap-staging-update.sh" rollback --op-id "op-2" >/dev/null 2>&1; then
    [[ "$(cat "$STAGE/.current-image")" == "$IMG_CAND" ]] && pass "rollback of op-2 restores healthy IMG_CAND, not ancient IMG_PREV" || fail "rollback of op-2 restored wrong image"
else
    fail "rollback of op-2 failed"
fi
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false --op-id "op-3" >/dev/null 2>&1
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --copy-operator-data false >/dev/null 2>&1
if grep -q "^PREV_IMAGE=$IMG_CAND$" "$STAGE/.previous-state" && grep -q "^OP_ID=$" "$STAGE/.previous-state"; then
    pass "manual redeploy of healthy version records current healthy image and clears OP_ID"
else
    fail "manual redeploy recycled stale PREV_IMAGE or kept OP_ID: $(cat "$STAGE/.previous-state")"
fi

# 16) reconcile requires --op-id
reset_state reconcile-requires-op-id
if bash "$REPO/scripts/qaap-staging-update.sh" reconcile >/dev/null 2>&1; then
    fail "reconcile without --op-id should fail"
else
    pass "reconcile rejects missing --op-id"
fi

# 17) A staging deploy starts the tenants clean; --keep-tenants true leaves them running
reset_state tenants
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" >"$FAKE_STATE/out" 2>&1 || fail "deploy failed"
grep -q 'ps -aq --filter label=com.qaap.namespace=stg' "$FAKE_STATE/calls" && pass "a deploy removes staging tenants" || fail "staging tenants were left"
: > "$FAKE_STATE/calls"
bash "$REPO/scripts/qaap-staging-update.sh" deploy --image "$IMG_CAND" --keep-tenants true >"$FAKE_STATE/out" 2>&1 || fail "deploy --keep-tenants failed"
! grep -q 'ps -aq --filter label=com.qaap.namespace=stg' "$FAKE_STATE/calls" && pass "--keep-tenants true leaves them running" || fail "--keep-tenants removed the tenants"

# 18) The keep-serving rehearsal: flags on staging only, and gone after restore even when staging.env is not regenerated
reset_state rehearsal
CHECK="$ROOT/scripts/qaap-staging-keep-serving-check.sh"
export QAAP_STAGING_UPDATE_SCRIPT="$REPO/scripts/qaap-staging-update.sh"
unset STAGING_CLIENT_ID STAGING_CLIENT_SECRET
printf 'QAAP_OTHER=1\n' > "$STAGE/staging.extra.env"
if FAKE_CANDIDATE_CREATED=2026-01-01T10:00:00.5Z bash "$CHECK" first "$IMG_PREV" "$IMG_CAND" >"$FAKE_STATE/out" 2>&1; then
    fail "first accepted an image B that is not newer"
else
    ! grep -qE 'KEEP_SERVING' "$STAGE/staging.env" "$STAGE/staging.extra.env" && ! grep -q 'docker compose' "$FAKE_STATE/calls" \
        && pass "first: refuses an image B that is not newer, before touching staging" || fail "first touched staging before refusing"
fi
if FAKE_UNHEALTHY=1 bash "$CHECK" first "$IMG_PREV" "$IMG_CAND" >"$FAKE_STATE/out" 2>&1; then fail "first ignored a failed deploy"; fi
if grep -qE 'KEEP_SERVING|BACKEND_REFRESH' "$STAGE/staging.env" "$STAGE/staging.extra.env"; then fail "a failed first left the flags on"; else pass "a failed first leaves no flag"; fi
QAAP_CHECK_LIMIT_MINUTES=10 bash "$CHECK" first "$IMG_PREV" "$IMG_CAND" >"$FAKE_STATE/out" 2>&1 || fail "first: $(cat "$FAKE_STATE/out")"
grep -q '^QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY=1' "$STAGE/staging.env" && grep -q '^QAAP_TENANT_BACKEND_REFRESH=1' "$STAGE/staging.env" \
    && grep -q '^QAAP_TENANT_KEEP_SERVING_MAX_MS=600000' "$STAGE/staging.env" && pass "first: flags reach staging.env" || fail "first: flags missing"
: > "$FAKE_STATE/calls"
bash "$CHECK" second "$IMG_PREV" "$IMG_CAND" >"$FAKE_STATE/out" 2>&1 || fail "second: $(cat "$FAKE_STATE/out")"
[[ "$(cat "$STAGE/.current-image")" == "$IMG_CAND" ]] && ! grep -q 'ps -aq' "$FAKE_STATE/calls" \
    && pass "second: deploys B without removing the tenants" || fail "second removed the tenants"
: > "$FAKE_STATE/calls"
bash "$CHECK" restore >"$FAKE_STATE/out" 2>&1 || fail "restore: $(cat "$FAKE_STATE/out")"
if grep -qE 'KEEP_SERVING|BACKEND_REFRESH' "$STAGE/staging.env" "$STAGE/staging.extra.env"; then fail "restore left a flag"; else pass "restore removes the flags"; fi
grep -q '^QAAP_OTHER=1' "$STAGE/staging.extra.env" && pass "restore keeps the operator's own overrides" || fail "restore lost an override"
[[ "$(cat "$STAGE/.current-image")" == "$IMG_PREV" ]] && grep -q 'ps -aq' "$FAKE_STATE/calls" \
    && pass "restore: production's image, tenants clean" || fail "restore did not go back to production's image"
printf 'QAAP_TENANT_BACKEND_REFRESH=1\n' >> "$STAGE/staging.extra.env"
if bash "$CHECK" first "$IMG_PREV" "$IMG_CAND" >/dev/null 2>&1; then fail "took over an operator's flag"; else pass "refuses to take over an operator's flag"; fi
grep -q '^QAAP_TENANT_BACKEND_REFRESH=1' "$STAGE/staging.extra.env" && pass "and leaves it alone" || fail "removed an operator's flag"

echo
echo "staging-update tests finished with $failures failure(s)."
(( failures == 0 ))
