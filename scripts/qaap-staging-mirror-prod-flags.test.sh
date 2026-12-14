#!/usr/bin/env bash
# Regression for scripts/qaap-staging-mirror-prod-flags.sh: staging mirrors production's EFFECTIVE feature
# flags (docker inspect of the running production theia container, /opt/qaap/.env as fallback) through an
# allowlist, never copies secrets or self-repair/Docker/billing settings, lets staging's own values win,
# parses its input as data (never sourced), and tolerates a missing production source.
# Uses temp files and a fake docker CLI only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/qaap-staging-mirror-prod-flags.sh"
TEST_ROOT="$(mktemp -d -t qaap-staging-mirror-test.XXXXXXXX)"
cleanup() { case "$TEST_ROOT" in */qaap-staging-mirror-test.*) rm -rf -- "$TEST_ROOT" ;; *) exit 2 ;; esac; }
trap cleanup EXIT

failures=0
pass() { echo "ok - $1"; }
fail() { echo "not ok - $1"; failures=$((failures + 1)); }
expect_line() { # file, exact line, description
    if grep -qxF -- "$2" "$1"; then pass "$3"; else fail "$3 (missing: $2)"; fi
}
expect_absent() { # file, name, description
    if grep -q "^$2=" "$1"; then fail "$3 ($2 was copied)"; else pass "$3"; fi
}
count_of() { # file, name
    grep -c "^$2=" "$1" || true
}

# Fake docker CLI. FAKE_MODE: ok (running container, inspect works), inspect-fail (container found,
# inspect fails), no-container (nothing running). Every call is logged to $FAKE_LOG.
FAKE_DOCKER="$TEST_ROOT/docker"
cat > "$FAKE_DOCKER" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "${1:-}" in
    compose | ps)
        if [ "${FAKE_MODE:-ok}" = no-container ]; then exit 0; fi
        echo "0123456789abcdef"
        exit 0 ;;
    inspect)
        if [ "${FAKE_MODE:-ok}" = inspect-fail ]; then exit 1; fi
        cat "$FAKE_DUMP"
        exit 0 ;;
esac
exit 0
FAKE
chmod +x "$FAKE_DOCKER"
export FAKE_LOG="$TEST_ROOT/docker.log"
export FAKE_DUMP="$TEST_ROOT/inspect-dump.env"
export QAAP_DOCKER_BIN="$FAKE_DOCKER"
export QAAP_PROD_COMPOSE_FILE="$TEST_ROOT/docker-compose.yml"
export QAAP_PROD_FALLBACK_ENV="$TEST_ROOT/prod.env"
MARK="$TEST_ROOT/injected"

STG="$TEST_ROOT/staging.env"

# ---- 1. Effective environment dump: compose defaults are mirrored, denylist never ----
# The dump is what `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}'` prints:
# compose interpolation defaults (not in .env) appear here with their effective values.
cat > "$FAKE_DUMP" <<'EOF'
PATH=/usr/local/sbin:/usr/local/bin:/usr/bin
NODE_VERSION=22.13.0
QAAP_PLUGINS=1
QAAP_AGENT_DELEGATION=1
QAAP_AGENT_PREVIEW_TOOLS=1
QAAP_AGENT_CLI_UPDATE_CHECK=0
QAAP_HARNESS_ACP_COPILOT=1
QAAP_HARNESS_ACP_GROK=0
QAAP_MAX_CONCURRENT_AGENTS=3
QAAP_MAX_BATCH_SIZE=1
QAAP_COALESCE_WINDOW_MS=400
QAAP_TENANT_IDLE_TIMEOUT_MS=21600000
QAAP_TASK_SANDBOX=1
QAAP_SELF_REPAIR_REPO=juancristobalgd1/qaap
QAAP_SELF_REPAIR_TOKEN=ghp_leak1
QAAP_VAPID_PUBLIC_KEY=vapid-leak
QAAP_EXTERNAL_TASKS_SECRET=ext-leak
QAAP_DOCKER_NAMESPACE=prod
QAAP_DOCKER_REMOTE_REPOS_ROOT=/opt/qaap-runtime/workspace/repos
QAAP_PREWARM_IMAGE=prewarm-leak
QAAP_WRITER_LOCK_TTL_MS=1000
QAAP_SECRETS_KEYS=prod1:leakkey
QAAP_GITHUB_CLIENT_SECRET=gh-leak
QAAP_AGENT_API_KEY=agent-key-leak
QAAP_AGENT_WEBHOOK_URL=https://hooks.example/leak
QAAP_AGENT_COMMAND_PATH=/bin/leak
QAAP_HARNESS_PRIVATE_NOTE=private-leak
QAAP_BILLING_PLAN=pro-leak
QAAP_AIRWALLEX_ACCOUNT=acct-leak
QAAP_TENANT_BACKEND_MASTER_SECRET=master-leak
QAAP_MAX_STRIPE_TOKEN=token-leak
EOF
printf 'QAAP_PUBLIC_HOST=staging.example\n' > "$STG"
FAKE_MODE=ok bash "$SCRIPT" "$STG" "$FAKE_DUMP" > "$TEST_ROOT/out1" 2>&1

expect_line "$STG" 'QAAP_PLUGINS=1' 'allowlisted exact name copied'
expect_line "$STG" 'QAAP_AGENT_DELEGATION=1' 'allowlisted QAAP_AGENT_* copied'
expect_line "$STG" 'QAAP_AGENT_PREVIEW_TOOLS=1' 'compose-default flag (not in .env) copied'
expect_line "$STG" 'QAAP_AGENT_CLI_UPDATE_CHECK=0' 'explicit 0 copied (not treated as empty)'
expect_line "$STG" 'QAAP_HARNESS_ACP_COPILOT=1' 'allowlisted QAAP_HARNESS_* copied'
expect_line "$STG" 'QAAP_HARNESS_ACP_GROK=0' 'QAAP_HARNESS_* 0 copied'
expect_line "$STG" 'QAAP_MAX_CONCURRENT_AGENTS=3' 'compose-default QAAP_MAX_* copied'
expect_line "$STG" 'QAAP_MAX_BATCH_SIZE=1' 'compose-default batch size copied'
expect_line "$STG" 'QAAP_COALESCE_WINDOW_MS=400' 'compose-default coalesce window copied'
expect_line "$STG" 'QAAP_TENANT_IDLE_TIMEOUT_MS=21600000' 'allowlisted tenant timeout copied'
expect_line "$STG" 'QAAP_TASK_SANDBOX=1' 'allowlisted QAAP_TASK_SANDBOX copied'
expect_line "$STG" 'QAAP_PUBLIC_HOST=staging.example' 'existing staging line untouched'
expect_absent "$STG" 'PATH' 'non-allowlisted image environment not copied'
expect_absent "$STG" 'NODE_VERSION' 'image build variable not copied'

for name in QAAP_SELF_REPAIR_REPO QAAP_SELF_REPAIR_TOKEN QAAP_VAPID_PUBLIC_KEY QAAP_EXTERNAL_TASKS_SECRET \
    QAAP_DOCKER_NAMESPACE QAAP_DOCKER_REMOTE_REPOS_ROOT QAAP_PREWARM_IMAGE QAAP_WRITER_LOCK_TTL_MS \
    QAAP_SECRETS_KEYS QAAP_GITHUB_CLIENT_SECRET QAAP_AGENT_API_KEY QAAP_AGENT_WEBHOOK_URL \
    QAAP_AGENT_COMMAND_PATH QAAP_HARNESS_PRIVATE_NOTE QAAP_BILLING_PLAN QAAP_AIRWALLEX_ACCOUNT \
    QAAP_TENANT_BACKEND_MASTER_SECRET QAAP_MAX_STRIPE_TOKEN; do
    expect_absent "$STG" "$name" "denylisted $name never copied"
done
if grep -q 'leak' "$STG"; then fail "no secret value leaked into staging env"; else pass "no secret value leaked into staging env"; fi
if grep -q 'leak' "$TEST_ROOT/out1"; then fail "log prints no values"; else pass "log prints no values"; fi

# ---- 2. Staging's own value wins over the mirrored one ----
cat > "$FAKE_DUMP" <<'EOF'
QAAP_PLUGINS=1
QAAP_MAX_CONCURRENT_AGENTS=6
EOF
cat > "$STG" <<'EOF'
QAAP_PLUGINS=0
QAAP_TENANT_TMPFS_SIZE=256m
EOF
FAKE_MODE=ok bash "$SCRIPT" "$STG" "$FAKE_DUMP" > /dev/null 2>&1
expect_line "$STG" 'QAAP_PLUGINS=0' 'staging override wins over production value'
if [ "$(count_of "$STG" QAAP_PLUGINS)" = 1 ]; then pass 'override not duplicated'; else fail 'override not duplicated'; fi
expect_line "$STG" 'QAAP_TENANT_TMPFS_SIZE=256m' 'staging-only tmpfs size preserved'
expect_line "$STG" 'QAAP_MAX_CONCURRENT_AGENTS=6' 'unset staging name mirrored next to the override'

# ---- 3. Quotes, CR, last occurrence wins, and no sourcing ----
printf 'QAAP_MAX_BATCH_SIZE=2\r\nQAAP_DEFAULT_AGENT="claude"\r\nQAAP_COALESCE_WINDOW_MS='"'"'250'"'"'\r\nQAAP_MAX_BATCH_SIZE=7\r\nQAAP_GOOGLE_MODEL_METADATA=0\r\n' > "$FAKE_DUMP"
: > "$STG"
FAKE_MODE=ok bash "$SCRIPT" "$STG" "$FAKE_DUMP" > /dev/null 2>&1
expect_line "$STG" 'QAAP_MAX_BATCH_SIZE=7' 'last occurrence wins'
expect_line "$STG" 'QAAP_COALESCE_WINDOW_MS=250' 'single quotes stripped'
expect_line "$STG" 'QAAP_GOOGLE_MODEL_METADATA=0' 'CR stripped from value'
expect_line "$STG" 'QAAP_DEFAULT_AGENT=claude' 'double quotes stripped'

printf 'QAAP_DEFAULT_AGENT=$(touch %s)\n' "$MARK" > "$FAKE_DUMP"
: > "$STG"
FAKE_MODE=ok bash "$SCRIPT" "$STG" "$FAKE_DUMP" > /dev/null 2>&1
if [ -e "$MARK" ]; then fail 'input is never sourced (command substitution ran)'; else pass 'input is never sourced'; fi
expect_line "$STG" "QAAP_DEFAULT_AGENT=\$(touch $MARK)" 'command substitution kept as literal text'

# ---- 4. Docker mode: the running production theia container is the source ----
cat > "$FAKE_DUMP" <<'EOF'
QAAP_AGENT_PREVIEW_TOOLS=1
QAAP_MAX_PARALLEL_VARIANTS=3
EOF
printf 'QAAP_PLUGINS=1\n' > "$QAAP_PROD_FALLBACK_ENV"
: > "$FAKE_LOG"
: > "$STG"
FAKE_MODE=ok bash "$SCRIPT" "$STG" > "$TEST_ROOT/out4" 2>&1
expect_line "$STG" 'QAAP_AGENT_PREVIEW_TOOLS=1' 'docker mode mirrors the container environment'
expect_line "$STG" 'QAAP_MAX_PARALLEL_VARIANTS=3' 'docker mode mirrors compose-default values'
if grep -q '^QAAP_PLUGINS=' "$STG"; then fail 'docker mode does not read the .env fallback when the container answers'; else pass 'docker mode does not read the .env fallback when the container answers'; fi
if grep -q '^compose -f .* ps -q' "$FAKE_LOG" && grep -q '^inspect 0123456789abcdef' "$FAKE_LOG"; then
    pass 'container resolved with compose ps and inspected'
else
    fail 'container resolved with compose ps and inspected'
fi

# ---- 5. Fallback: docker inspect fails, /opt/qaap/.env is used with a warning ----
printf 'QAAP_PLUGINS=1\nQAAP_SELF_REPAIR_TOKEN=ghp_leak2\n' > "$QAAP_PROD_FALLBACK_ENV"
: > "$STG"
FAKE_MODE=inspect-fail bash "$SCRIPT" "$STG" > "$TEST_ROOT/out5" 2>"$TEST_ROOT/err5"
expect_line "$STG" 'QAAP_PLUGINS=1' 'fallback mirrors .env when docker inspect fails'
expect_absent "$STG" 'QAAP_SELF_REPAIR_TOKEN' 'fallback still never copies denylisted names'
if grep -q 'warning' "$TEST_ROOT/err5"; then pass 'fallback prints a warning'; else fail 'fallback prints a warning'; fi
if grep -q 'leak' "$TEST_ROOT/err5" "$TEST_ROOT/out5"; then fail 'fallback logs no values'; else pass 'fallback logs no values'; fi

# ---- 6. No container and no fallback file: warn, succeed, staging unchanged ----
printf 'QAAP_PUBLIC_HOST=staging.example\n' > "$STG"
rm -f "$QAAP_PROD_FALLBACK_ENV"
if FAKE_MODE=no-container bash "$SCRIPT" "$STG" > "$TEST_ROOT/out6" 2>"$TEST_ROOT/err6"; then
    pass 'no production source exits 0'
else
    fail 'no production source exits 0'
fi
if grep -q 'warning' "$TEST_ROOT/err6"; then pass 'no production source prints a warning'; else fail 'no production source prints a warning'; fi
if [ "$(cat "$STG")" = 'QAAP_PUBLIC_HOST=staging.example' ]; then pass 'no production source leaves staging env unchanged'; else fail 'no production source leaves staging env unchanged'; fi

# ---- 6b. The deploy workflow keeps the guard: a missing script warns, a failing script fails the deploy ----
WF="$ROOT/.github/workflows/qaap-staging-deploy.yml"
UPDATER="$ROOT/scripts/qaap-staging-update.sh"
if grep -qF 'scripts/qaap-staging-update.sh' "$WF" \
    && grep -qF 'bash "$TMP_SCRIPT" deploy' "$WF" \
    && grep -qF 'if [ -f scripts/qaap-staging-mirror-prod-flags.sh ]; then' "$UPDATER" \
    && grep -qF 'bash scripts/qaap-staging-mirror-prod-flags.sh "$STAGE/staging.env"' "$UPDATER" \
    && grep -qF '::warning::staging feature-flag mirror skipped: script not in checkout yet' "$UPDATER"; then
    pass 'deploy workflow skips the mirror with a warning only when the script is absent'
else
    fail 'deploy workflow skips the mirror with a warning only when the script is absent'
fi
if grep -q 'qaap-staging-mirror-prod-flags.sh.*||' "$WF" "$UPDATER"; then
    fail 'deploy workflow never swallows a mirror failure (|| on the script call)'
else
    pass 'deploy workflow never swallows a mirror failure (|| on the script call)'
fi

# ---- 7. Missing staging env is an error ----
if FAKE_MODE=ok bash "$SCRIPT" "$TEST_ROOT/absent-staging.env" "$FAKE_DUMP" > /dev/null 2>&1; then
    fail 'missing staging env fails'
else
    pass 'missing staging env fails'
fi

if [ "$failures" -gt 0 ]; then
    echo "$failures check(s) failed"
    exit 1
fi
echo "all staging mirror checks passed"
