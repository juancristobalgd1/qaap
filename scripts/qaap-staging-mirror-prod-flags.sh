#!/usr/bin/env bash
# Mirror production's feature flags into the generated staging env (run on the VPS by
# .github/workflows/qaap-staging-deploy.yml, after staging.env is rewritten and staging.extra.env is appended).
#
# Rule: staging mirrors prod feature flags (allowlist), never secrets/self-repair.
#
# - Only names matching the allowlist are copied. The denylist is checked first and always wins.
# - A name staging already sets in staging.env (including operator overrides from staging.extra.env,
#   appended before this runs) is left alone, so staging-specific overrides win.
# - /opt/qaap/.env is parsed as data, never sourced. KEY=VALUE lines only; CR and matching quotes are
#   stripped; the last occurrence of a key wins.
# - Only NAMES are logged, never values.
#
# Usage: qaap-staging-mirror-prod-flags.sh [prod-env] [staging-env]
set -euo pipefail

PROD_ENV="${1:-/opt/qaap/.env}"
STAGING_ENV="${2:-/opt/qaap-staging/staging.env}"

# Allowlist: exact names and glob patterns. Every candidate is still checked against is_denied first.
is_allowed() {
    case "$1" in
        QAAP_PLUGINS | QAAP_TASK_SANDBOX | QAAP_TENANT_RUNTIME | QAAP_TENANT_IDLE_TIMEOUT_MS | QAAP_TENANT_PAUSE_AFTER_MS | \
        QAAP_COALESCE_WINDOW_MS | QAAP_DEFAULT_AGENT | QAAP_GOOGLE_MODEL_METADATA | \
        QAAP_HARNESS_* | QAAP_MAX_* | QAAP_PREVIEW_MAX_* | QAAP_AGENT_*)
            return 0 ;;
    esac
    return 1
}

# Denylist: secrets and credentials, self-repair, VAPID, external tasks, Docker paths/hosts/images/
# logins/allowlists, billing, prewarm and writer locks. Matched anywhere in the name, so it also
# blocks allowlisted patterns such as QAAP_AGENT_*_URL or QAAP_AGENT_*_SECRET.
is_denied() {
    case "$1" in
        QAAP_SELF_REPAIR_* | QAAP_VAPID_* | QAAP_EXTERNAL_TASKS_* | QAAP_DOCKER_* | QAAP_PREWARM_* | QAAP_WRITER_LOCK_*)
            return 0 ;;
        *SECRET* | *TOKEN* | *KEY* | *PASSWORD* | *PRIVATE* | *CLIENT* | *WEBHOOK* | *DSN* | *URL* | *COMMAND*)
            return 0 ;;
        *BILLING* | *AIRWALLEX* | *STRIPE* | *PAYMENT*)
            return 0 ;;
        *PATH* | *ROOT* | *HOST* | *IMAGE* | *SHA* | *LOGIN* | *ALLOW* | *DIR*)
            return 0 ;;
    esac
    return 1
}

if [ ! -f "$PROD_ENV" ]; then
    echo "warning: $PROD_ENV not found; staging feature flags were not mirrored from production" >&2
    exit 0
fi
if [ ! -f "$STAGING_ENV" ]; then
    echo "error: $STAGING_ENV not found; write the staging env before mirroring flags" >&2
    exit 1
fi

# Emits name<TAB>value per key, first-seen order, last occurrence wins. Read as data, never sourced.
parsed="$(awk '
    BEGIN { q = sprintf("%c", 39); dq = sprintf("%c", 34) }
    /^[A-Z][A-Z0-9_]*=/ {
        line = $0
        sub(/\r$/, "", line)
        eq = index(line, "=")
        name = substr(line, 1, eq - 1)
        value = substr(line, eq + 1)
        first = substr(value, 1, 1)
        last = substr(value, length(value), 1)
        if (length(value) >= 2 && (first == dq || first == q) && last == first) {
            value = substr(value, 2, length(value) - 2)
        }
        if (!(name in seen)) {
            seen[name] = 1
            order[++count] = name
        }
        values[name] = value
    }
    END {
        for (i = 1; i <= count; i++) {
            printf "%s\t%s\n", order[i], values[order[i]]
        }
    }
' "$PROD_ENV")"

mirrored=""
mirrored_count=0
while IFS=$'\t' read -r name value; do
    if [ -z "$name" ]; then
        continue
    fi
    if is_denied "$name"; then
        continue
    fi
    if ! is_allowed "$name"; then
        continue
    fi
    # Empty in production means "use the default": nothing to mirror.
    if [ -z "$value" ]; then
        continue
    fi
    # Staging already sets it (staging.env or an operator override): staging wins.
    if grep -q "^${name}=" "$STAGING_ENV"; then
        continue
    fi
    printf '%s=%s\n' "$name" "$value" >> "$STAGING_ENV"
    mirrored="${mirrored:+$mirrored }$name"
    mirrored_count=$((mirrored_count + 1))
done <<< "$parsed"

echo "mirrored $mirrored_count production feature flag(s) into staging env: ${mirrored:-none}"
