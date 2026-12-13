#!/usr/bin/env bash
# Regression for scripts/qaap-staging-mirror-prod-flags.sh: staging mirrors production's feature flags
# through an allowlist, never copies secrets or self-repair/Docker/billing settings, lets staging's own
# values win, parses /opt/qaap/.env as data (never sourced), and tolerates a missing production env.
# Uses temp files only.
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

PROD="$TEST_ROOT/prod.env"
STG="$TEST_ROOT/staging.env"
MARK="$TEST_ROOT/injected"

# ---- 1. Allowlisted flags are copied; secrets and denylisted names never are ----
cat > "$PROD" <<EOF
QAAP_PLUGINS=1
QAAP_AGENT_DELEGATION=1
QAAP_HARNESS_ACP_COPILOT=1
QAAP_HARNESS_ACP_GROK=0
QAAP_MAX_BATCH_SIZE=4
QAAP_TENANT_IDLE_TIMEOUT_MS=900000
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
bash "$SCRIPT" "$PROD" "$STG" > "$TEST_ROOT/out1" 2>&1

expect_line "$STG" 'QAAP_PLUGINS=1' 'allowlisted exact name copied'
expect_line "$STG" 'QAAP_AGENT_DELEGATION=1' 'allowlisted QAAP_AGENT_* copied'
expect_line "$STG" 'QAAP_HARNESS_ACP_COPILOT=1' 'allowlisted QAAP_HARNESS_* copied'
expect_line "$STG" 'QAAP_HARNESS_ACP_GROK=0' 'explicit 0 copied (not treated as empty)'
expect_line "$STG" 'QAAP_MAX_BATCH_SIZE=4' 'allowlisted QAAP_MAX_* copied'
expect_line "$STG" 'QAAP_TENANT_IDLE_TIMEOUT_MS=900000' 'allowlisted tenant timeout copied'
expect_line "$STG" 'QAAP_TASK_SANDBOX=1' 'allowlisted QAAP_TASK_SANDBOX copied'
expect_line "$STG" 'QAAP_PUBLIC_HOST=staging.example' 'existing staging line untouched'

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
cat > "$PROD" <<EOF
QAAP_PLUGINS=1
QAAP_MAX_CONCURRENT_AGENTS=6
EOF
cat > "$STG" <<EOF
QAAP_PLUGINS=0
QAAP_TENANT_TMPFS_SIZE=256m
EOF
bash "$SCRIPT" "$PROD" "$STG" > /dev/null 2>&1
expect_line "$STG" 'QAAP_PLUGINS=0' 'staging override wins over production value'
if [ "$(grep -c '^QAAP_PLUGINS=' "$STG")" = 1 ]; then pass 'override not duplicated'; else fail 'override not duplicated'; fi
expect_line "$STG" 'QAAP_TENANT_TMPFS_SIZE=256m' 'staging-only tmpfs size preserved'
expect_line "$STG" 'QAAP_MAX_CONCURRENT_AGENTS=6' 'unset staging name mirrored next to the override'

# ---- 3. Quotes, CR, last occurrence wins, and no sourcing ----
printf 'QAAP_MAX_BATCH_SIZE=2\r\nQAAP_DEFAULT_AGENT="claude"\r\nQAAP_COALESCE_WINDOW_MS='"'"'250'"'"'\r\nQAAP_MAX_BATCH_SIZE=7\r\nQAAP_GOOGLE_MODEL_METADATA=0\r\n' > "$PROD"
: > "$STG"
bash "$SCRIPT" "$PROD" "$STG" > /dev/null 2>&1
expect_line "$STG" 'QAAP_MAX_BATCH_SIZE=7' 'last occurrence wins'
expect_line "$STG" 'QAAP_COALESCE_WINDOW_MS=250' 'single quotes stripped'
expect_line "$STG" 'QAAP_GOOGLE_MODEL_METADATA=0' 'CR stripped from value'
expect_line "$STG" 'QAAP_DEFAULT_AGENT=claude' 'double quotes stripped'

# Command substitution in an allowlisted value must stay literal text: the file is data, never sourced.
printf 'QAAP_DEFAULT_AGENT=$(touch %s)\n' "$MARK" > "$PROD"
: > "$STG"
bash "$SCRIPT" "$PROD" "$STG" > /dev/null 2>&1
if [ -e "$MARK" ]; then fail 'prod env is never sourced (command substitution ran)'; else pass 'prod env is never sourced'; fi
expect_line "$STG" "QAAP_DEFAULT_AGENT=\$(touch $MARK)" 'command substitution kept as literal text'

# ---- 4. Missing production env: warn, succeed, leave staging alone ----
printf 'QAAP_PUBLIC_HOST=staging.example\n' > "$STG"
if bash "$SCRIPT" "$TEST_ROOT/does-not-exist.env" "$STG" > "$TEST_ROOT/out4" 2>&1; then
    pass 'missing production env exits 0'
else
    fail 'missing production env exits 0'
fi
if grep -q 'warning' "$TEST_ROOT/out4"; then pass 'missing production env prints a warning'; else fail 'missing production env prints a warning'; fi
if [ "$(cat "$STG")" = 'QAAP_PUBLIC_HOST=staging.example' ]; then pass 'missing production env leaves staging env unchanged'; else fail 'missing production env leaves staging env unchanged'; fi

if [ "$failures" -gt 0 ]; then
    echo "$failures check(s) failed"
    exit 1
fi
echo "all staging mirror checks passed"
