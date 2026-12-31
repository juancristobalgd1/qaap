#!/usr/bin/env bash
# qaap-verify-launch-readiness.sh — fail-closed checks before opening a Qaap VPS to users.
#
#   QAAP_BASE_URL=https://your.host ./scripts/qaap-verify-launch-readiness.sh
#
# Exit 0 = the public auth/config probe looks like a production login path.
# Exit 1 = do not launch (skip-auth on, OAuth missing, placeholder client id, etc.).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# Without QAAP_BASE_URL the probe runs inside the ACTIVE Theia container (blue or green, see
# scripts/qaap-theia-service.sh): the host's 127.0.0.1:4873 is only published by blue.
if [[ -n "${QAAP_BASE_URL:-}" ]]; then
    BASE="${QAAP_BASE_URL%/}"
    fetch_page() { curl -fsS --max-time 8 "${BASE}$1"; }
else
    # shellcheck source=scripts/qaap-theia-service.sh
    source "$SCRIPT_DIR/qaap-theia-service.sh"
    BASE='the active Theia container (loopback)'
    fetch_page() { qaap_theia_http GET "$1" body; }
fi
ENV_FILE="${QAAP_ENV_FILE:-.env}"

pass=0
fail=0
ok()  { echo "  OK   $*"; pass=$((pass + 1)); }
bad() { echo "  FAIL $*" >&2; fail=$((fail + 1)); }

echo "Qaap launch readiness — ${BASE}"

TMP="$(mktemp)"
HEALTH_TMP="$(mktemp)"
trap 'rm -f "$TMP" "$HEALTH_TMP"' EXIT
if fetch_page /qaap/api/health >"$HEALTH_TMP" 2>/dev/null; then
    ok "GET /qaap/api/health"
else
    bad "GET /qaap/api/health failed — a release must expose health"
fi
if ! fetch_page /qaap/api/auth/config >"$TMP"; then
    echo "  FAIL cannot GET ${BASE}/qaap/api/auth/config" >&2
    exit 1
fi

if node "$SCRIPT_DIR/qaap-release-config-check.js" "$TMP" "$HEALTH_TMP"; then
    ok "production configuration and health payloads"
else
    bad "production readiness or release identity is invalid"
fi

# The page is read whole before it is searched: `fetch | grep -q` closes the pipe at the first match, and under
# `pipefail` a curl still writing then dies of SIGPIPE, which failed deploys at random over a page served in full.
legal_page_ok() {
    local page="$1" attempt html
    for attempt in 1 2 3 4 5; do
        if html="$(fetch_page "/legal/${page}.html")" && [[ "$html" == *'<h1>'* ]]; then
            return 0
        fi
        sleep 3
    done
    return 1
}

for page in terms privacy; do
    if legal_page_ok "$page"; then
        ok "GET /legal/${page}.html"
    else
        bad "GET /legal/${page}.html is missing or empty — login terms/privacy must resolve"
    fi
done

if [[ -f "${ENV_FILE}" ]]; then
    if grep -E 'QAAP_GITHUB_CLIENT_ID=your-dev-oauth' "${ENV_FILE}" >/dev/null 2>&1; then
        bad "${ENV_FILE} still has the placeholder OAuth client id"
    else
        ok "${ENV_FILE} does not use the documented placeholder client id"
    fi
    if grep -E '^QAAP_SKIP_AUTH=(true|1)' "${ENV_FILE}" >/dev/null 2>&1; then
        bad "${ENV_FILE} sets QAAP_SKIP_AUTH — refused in production unless explicitly overridden"
    fi
    if ! grep -E '^QAAP_OAUTH_PUBLIC_URL=.+' "${ENV_FILE}" >/dev/null 2>&1; then
        bad "${ENV_FILE} is missing QAAP_OAUTH_PUBLIC_URL"
    fi
    # Paid-beta Whop: fail when any Whop/public URL var is present but incomplete;
    # warn when none are set (single-user free box is allowed).
    whop_keys=0
    for key in WHOP_API_KEY WHOP_ACCOUNT_ID WHOP_WEBHOOK_SECRET WHOP_VARIANT_STARTER_MONTHLY WHOP_VARIANT_PRO_MONTHLY QAAP_PUBLIC_URL; do
        if grep -E "^${key}=.+" "${ENV_FILE}" >/dev/null 2>&1; then
            whop_keys=$((whop_keys + 1))
        fi
    done
    if [[ "${whop_keys}" -eq 0 ]]; then
        echo "  WARN ${ENV_FILE} has no Whop / QAAP_PUBLIC_URL — Billing checkout stays disabled"
    elif [[ "${whop_keys}" -lt 6 ]]; then
        bad "${ENV_FILE} has partial Whop config (${whop_keys}/6) — set WHOP_API_KEY, WHOP_ACCOUNT_ID, WHOP_WEBHOOK_SECRET, WHOP_VARIANT_STARTER_MONTHLY, WHOP_VARIANT_PRO_MONTHLY, QAAP_PUBLIC_URL"
    else
        ok "${ENV_FILE} has Whop checkout + webhook vars"
        if grep -E '^QAAP_BILLING_DEV_CHECKOUT=(true|1)' "${ENV_FILE}" >/dev/null 2>&1; then
            bad "${ENV_FILE} sets QAAP_BILLING_DEV_CHECKOUT — must be unset on a public VPS"
        else
            ok "${ENV_FILE} does not enable QAAP_BILLING_DEV_CHECKOUT"
        fi
    fi
else
    echo "  WARN no ${ENV_FILE} next to cwd — skipped placeholder scan (set QAAP_ENV_FILE)"
fi

echo
echo "${pass} passed, ${fail} failed"
if [[ "${fail}" -gt 0 ]]; then
    echo "Do not open this instance to users until the FAILs are fixed. See SECURITY.md." >&2
    exit 1
fi
echo "Launch probe passed. Still run scripts/qaap-verify-multitenant.sh before a second tenant."
exit 0
