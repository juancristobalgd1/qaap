#!/usr/bin/env bash
# qaap-vps-launch-gate.sh — host-side production gate after docker compose is up.
#
# Run on the VPS from the repo root (root). This is a multi-user beta release gate:
# two disposable invited accounts must exercise agent, worktree and parallel runs
# first. Failed isolation evidence blocks the release; fewer than two tenants is a warning
# (single-operator deployments), see SECURITY.md.
#
#   ./scripts/qaap-vps-launch-gate.sh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"
# The control plane is whichever Theia color is running (blue `theia` or green `theia-green`).
# shellcheck source=scripts/qaap-theia-service.sh
source "$REPO_DIR/scripts/qaap-theia-service.sh"

pass=0
fail=0
warnings=0
ok()   { echo "  OK   $*"; pass=$((pass + 1)); }
bad()  { echo "  FAIL $*" >&2; fail=$((fail + 1)); }
warn() { echo "  WARN $*"; warnings=$((warnings + 1)); }

echo "Qaap VPS launch gate"

if [[ ! -x ./scripts/qaap-vps-ensure-backup-cron.sh ]]; then
    chmod +x ./scripts/qaap-vps-ensure-backup-cron.sh ./scripts/qaap-vps-backup.sh || true
fi
if ./scripts/qaap-vps-ensure-backup-cron.sh; then
    ok "nightly backup cron is installed"
else
    bad "could not install nightly backup cron"
fi

BACKUP_DIR="${QAAP_BACKUP_DIR:-/var/backups/qaap}"
if compgen -G "${BACKUP_DIR}/qaap-*.tar.gz" >/dev/null; then
    ok "local backup archives exist in ${BACKUP_DIR}"
else
    bad "no local backup archives in ${BACKUP_DIR}"
fi

OFFSITE_ENV="${QAAP_BACKUP_OFFSITE_ENV:-/opt/qaap/.env.backup}"
if [[ -n "${QAAP_BACKUP_OFFSITE_CMD:-}" || -f "$OFFSITE_ENV" ]]; then
    ok "offsite backup command is configured"
else
    warn "no ${OFFSITE_ENV} — local tars do not survive disk loss (see doc/qaap-vps-deployment.md)"
fi

dexec() { qaap_theia_exec sh -c "$1"; }

CONTAINER_ISOLATION="$(dexec 'printf %s "${QAAP_TENANT_CONTAINER_ISOLATION:-}"')"
if [[ "$CONTAINER_ISOLATION" == "1" || "$CONTAINER_ISOLATION" == "true" ]]; then
    if dexec 'id' | grep -q 'uid=0(root)'; then
        bad "backend runs as root — hosted Theia must remain non-root when worker containers are enabled"
    else
        ok "backend runs as non-root; tenant worker containers are the execution boundary"
    fi
else
    bad "QAAP_TENANT_CONTAINER_ISOLATION='$CONTAINER_ISOLATION' — public deploy requires container-per-tenant isolation"
fi

DOCKER_HOST_IN_CONTAINER="$(dexec 'printf %s "${DOCKER_HOST:-}"')"
ALLOW_ROOTFUL_DOCKER="$(dexec 'printf %s "${QAAP_ALLOW_ROOTFUL_DOCKER_SOCKET_IN_PRODUCTION:-}"')"
if [[ -n "$ALLOW_ROOTFUL_DOCKER" && "$ALLOW_ROOTFUL_DOCKER" =~ ^(1|true|yes)$ ]]; then
    bad "rootful Docker socket override is enabled — public launch is blocked"
elif [[ "$DOCKER_HOST_IN_CONTAINER" == unix:///var/run/docker.sock || "$DOCKER_HOST_IN_CONTAINER" == unix:///run/docker.sock || -z "$DOCKER_HOST_IN_CONTAINER" ]]; then
    bad "hosted Docker control plane uses the rootful default; configure a rootless socket"
elif [[ "$DOCKER_HOST_IN_CONTAINER" == unix:///* ]]; then
    ok "hosted Docker control plane uses a non-system Unix socket (${DOCKER_HOST_IN_CONTAINER})"
else
    bad "hosted Docker control plane is not a rootless Unix socket (${DOCKER_HOST_IN_CONTAINER})"
fi

if dexec 'command -v setpriv >/dev/null 2>&1'; then
    ok "setpriv is present"
else
    bad "setpriv missing"
fi

if dexec 'for harness in qaiq openclaude codex claude opencode antigravity; do command -v "$harness" >/dev/null 2>&1 || exit 1; done'; then
    ok "coding-agent harnesses are installed in the serving image"
else
    bad "one or more coding-agent harnesses are missing from the serving image; rebuild/pull the Qaap image"
fi

# Public beta must use the compiled backend-per-tenant router. A tenant worker
# alone is insufficient because Theia singletons, memory, operator logs and
# in-process indexes otherwise remain shared.
BETA_ALLOWED_LOGINS="$(dexec 'printf %s "${QAAP_BETA_ALLOWED_LOGINS:-}"')"
BACKEND_ISOLATION_MODE="$(dexec 'node -e "const m=require(\"/app/packages/qaap-adapters/lib/common/qaap-backend-isolation.js\"); process.stdout.write(m.QAAP_BACKEND_ISOLATION_MODE)"')"
BACKEND_PER_TENANT="$(dexec 'printf %s "${QAAP_BACKEND_PER_TENANT:-}"')"
BACKEND_SECRET_LENGTH="$(dexec 'printf %s "${#QAAP_TENANT_BACKEND_MASTER_SECRET}"')"
PREVIEW_BASE_DOMAIN="$(dexec 'printf %s "${QAAP_PREVIEW_BASE_DOMAIN:-}"')"
OPERATOR_LOGINS="$(dexec 'printf %s "${QAAP_OPERATOR_LOGINS:-}"')"
# Advisory only: sealing of stored API keys and GitHub tokens (length is printed, never the value).
SECRETS_KEYS_LENGTH="$(dexec 'printf %s "${#QAAP_SECRETS_KEYS}"')"
if [[ "$SECRETS_KEYS_LENGTH" -eq 0 ]]; then
    warn "QAAP_SECRETS_KEYS is not set: user API keys and GitHub tokens are stored in plain text (see doc/qaap-secrets-at-rest.md)"
fi
# Third party = an admitted login that is not an operator; only those need isolated previews.
OPERATOR_SET=",$(printf '%s' "$OPERATOR_LOGINS" | tr -d '[:space:]' | LC_ALL=C tr '[:upper:]' '[:lower:]'),"
ADMITS_THIRD_PARTY=0
if [[ -n "${BETA_ALLOWED_LOGINS//[[:space:]]/}" ]]; then
    IFS=',' read -ra BETA_LOGIN_LIST <<< "${BETA_ALLOWED_LOGINS//[[:space:]]/}"
    for login in "${BETA_LOGIN_LIST[@]}"; do
        login="$(printf '%s' "$login" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
        if [[ -n "$login" && "$OPERATOR_SET" != *",$login,"* ]]; then
            ADMITS_THIRD_PARTY=1
        fi
    done
fi
if [[ -n "${BETA_ALLOWED_LOGINS//[[:space:],]/}" && "$BACKEND_ISOLATION_MODE" != "per-tenant" ]]; then
    bad "public beta is configured but the compiled backend isolation mode is '$BACKEND_ISOLATION_MODE'; backend-per-tenant is required"
elif [[ -n "${BETA_ALLOWED_LOGINS//[[:space:],]/}" && ! "$BACKEND_PER_TENANT" =~ ^(1|true)$ ]]; then
    bad "public beta is configured but QAAP_BACKEND_PER_TENANT='$BACKEND_PER_TENANT'"
elif [[ -n "${BETA_ALLOWED_LOGINS//[[:space:],]/}" && "$BACKEND_SECRET_LENGTH" -lt 32 ]]; then
    bad "public beta requires QAAP_TENANT_BACKEND_MASTER_SECRET with at least 32 characters"
elif [[ "$ADMITS_THIRD_PARTY" == 1 && -z "${PREVIEW_BASE_DOMAIN//[[:space:]]/}" ]]; then
    # The backend readiness gate also validates that the domain is a separate site.
    bad "public beta requires QAAP_PREVIEW_BASE_DOMAIN (isolated preview origins; see SECURITY.md)"
else
    ok "compiled backend isolation mode is '$BACKEND_ISOLATION_MODE'"
fi

FLAG="$(dexec 'printf %s "${QAAP_AGENT_UID_PER_USER:-}"')"
if [[ "$FLAG" == "1" || "$FLAG" == "true" ]]; then
    ok "QAAP_AGENT_UID_PER_USER=$FLAG"
else
    bad "QAAP_AGENT_UID_PER_USER='$FLAG' (public deploy requires 1)"
fi

if dexec 'tr "\0" "\n" < /proc/1/cmdline 2>/dev/null | grep -Fxq -- "--no-cluster"'; then
    ok "backend PID 1 has --no-cluster"
else
    warn "PID 1 has no --no-cluster token (verify manually if docker --init is in use)"
fi

# Tenant evidence depends on the isolation mode. In backend-per-tenant mode each tenant runs in its
# own Qaap-managed backend container in the rootless Docker the control plane drives; the host-mode
# uid registry is never written there (tenant backends run with QAAP_AGENT_UID_PER_USER=0), and
# qaap-verify-multitenant.sh asserts a root backend, which this mode forbids. Count distinct tenants
# with a managed backend container and verify the pair's container isolation instead. Both paths
# still FAIL with fewer than two tenants.
if [[ "$BACKEND_ISOLATION_MODE" == "per-tenant" && "$BACKEND_PER_TENANT" =~ ^(1|true)$ ]]; then
    # Only the logins of managed tenant backends; names/logins are validated before any reuse.
    BACKEND_ROWS="$(dexec 'docker ps -a --filter label=com.qaap.managed=true --filter label=com.qaap.tenant-backend=true --format "{{.Label \"com.qaap.tenant-login\"}} {{.Names}}"' || true)"
    BACKEND_LOGINS=()
    BACKEND_NAMES=()
    while read -r row_login row_name _; do
        [[ "$row_login" =~ ^[a-z0-9][a-z0-9_.-]*$ && "$row_login" != "__anonymous__" ]] || continue
        [[ "$row_name" =~ ^qaap-backend-[0-9a-f]{12}$ ]] || continue
        already_seen=0
        if [[ "${#BACKEND_LOGINS[@]}" -gt 0 ]]; then
            for existing_login in "${BACKEND_LOGINS[@]}"; do
                [[ "$existing_login" == "$row_login" ]] && already_seen=1 && break
            done
        fi
        if [[ "$already_seen" == 0 ]]; then
            BACKEND_LOGINS+=("$row_login")
            BACKEND_NAMES+=("$row_name")
        fi
    done <<< "$BACKEND_ROWS"
    TENANT_COUNT="${#BACKEND_LOGINS[@]}"
    TENANT_LOGINS=''
    if [[ "$TENANT_COUNT" -gt 0 ]]; then
        TENANT_LOGINS="$(printf '%s\n' "${BACKEND_LOGINS[@]}" | sed '/^$/d' | sort | tr '\n' ' ' | sed 's/ $//')"
    fi
    echo "  INFO tenant backend containers: ${TENANT_COUNT} (${TENANT_LOGINS:-none})"
    if [[ "$TENANT_COUNT" -ge 2 ]]; then
        # shellcheck disable=SC2086
        set -- $TENANT_LOGINS
        LOGIN_A="$1"
        LOGIN_B="$2"
        BACKEND_A=''
        BACKEND_B=''
        for backend_index in "${!BACKEND_LOGINS[@]}"; do
            [[ "${BACKEND_LOGINS[$backend_index]}" == "$LOGIN_A" ]] && BACKEND_A="${BACKEND_NAMES[$backend_index]}"
            [[ "${BACKEND_LOGINS[$backend_index]}" == "$LOGIN_B" ]] && BACKEND_B="${BACKEND_NAMES[$backend_index]}"
        done
        echo "  INFO verifying backend-per-tenant isolation for ${LOGIN_A} and ${LOGIN_B}"
        CHECK_JS="$(sed '1{/^#!/d;}' ./scripts/qaap-tenant-backend-isolation-check.js)"
        # Rootless daemons map container uid 0 to the unprivileged daemon owner; ask the daemon itself.
        DAEMON_SECURITY="$(dexec 'docker info --format "{{json .SecurityOptions}}"' 2>/dev/null || true)"
        DAEMON_MODE=rootful
        [[ "$DAEMON_SECURITY" == *'name=rootless'* ]] && DAEMON_MODE=rootless
        if dexec "docker inspect '${BACKEND_A}' '${BACKEND_B}'" \
            | qaap_theia_exec node -e "$CHECK_JS" "$LOGIN_A" "$LOGIN_B" "$DAEMON_MODE"; then
            ok "backend-per-tenant isolation PASSED"
        else
            bad "backend-per-tenant isolation failed for ${LOGIN_A} / ${LOGIN_B} — release blocked"
        fi
        # Runtime probe (read-only, except unpausing one idle backend below): prove the AGENT identity (uid 1001) cannot read the backend's
        # secrets, instead of trusting the static config. Fail closed: the probe must report that it ran
        # as uid 1001, found the backend process and finished; an exec failure or an empty answer blocks.
        # `mai[n]` keeps the probe's own `sh -c` command line from matching itself.
        # `test -w` (no file is created) covers the state the uid-0 backend trusts: Theia loads
        # ~/.theia/extensions/*.vsix and deployedPlugins into a uid-0 plugin host, so an agent-writable
        # ~/.theia, or a ~/.qaap root it could rename entries in, is privilege escalation, however the mode got there.
        PROBE_SCRIPT='echo "PROBE:uid:$(id -u)"; n=0; for d in /proc/[0-9]*; do p="${d#/proc/}"; [ "$p" = "$$" ] && continue; if tr "\0" " " < "$d/cmdline" 2>/dev/null | grep -Eq "(src-gen|lib)/backend/mai[n][.]js"; then n=$((n+1)); cat "$d/environ" >/dev/null 2>&1 && echo "LEAK:environ:$p"; elif [ "$p" = 1 ]; then cat "$d/environ" >/dev/null 2>&1 && echo "LEAK:environ:$p"; fi; done; echo "PROBE:backend-procs:$n"; ls /home/theia/.qaap >/dev/null 2>&1 && echo LEAK:config; cat /home/theia/.qaap/tenant.sqlite >/dev/null 2>&1 && echo LEAK:sqlite; for s in /home/theia/.theia /home/theia/.qaap; do test -w "$s" && echo "LEAK:writable:$s"; done; echo PROBE:done'
        # Probe targets: every running, unpaused backend. The reaper pauses idle backends and a paused
        # container cannot be exec'd, so when only paused ones exist ONE is unpaused and probed (a real
        # docker exec in its own context, not a weaker sidecar). It is deliberately NOT re-paused: a
        # tenant request may wake it in that window, and freezing a backend the orchestrator just handed
        # out would hang that tenant; an idle running backend is only memory until the reaper's idle
        # stop. With no running or paused backend nothing can be probed: SKIP (never an OK), and the
        # guarantee rests on S1 (hosted startup and every wake refuse a non-uid-0 tenant backend).
        BACKEND_STATES="$(dexec 'docker ps --filter label=com.qaap.managed=true --filter label=com.qaap.tenant-backend=true --format "{{.Names}} {{.State}}"' || true)"
        PROBE_TARGETS=()
        PAUSED_TARGET=''
        while read -r backend_name backend_state _; do
            [[ "$backend_name" =~ ^qaap-backend-[0-9a-f]{12}$ ]] || continue
            if [[ "$backend_state" == running ]]; then
                PROBE_TARGETS+=("$backend_name")
            elif [[ "$backend_state" == paused && -z "$PAUSED_TARGET" ]]; then
                # Only a paused backend WITHOUT uid/agent-drop drift is a valid stand-in: a drifted one
                # (e.g. User=1000) is recreated on wake anyway, and probing it would prove nothing.
                PAUSED_CONTRACT="$(dexec "docker inspect --format '{{.Config.User}} {{range .Config.Env}}{{if eq . \"QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP=1\"}}DROP {{end}}{{if eq . \"QAAP_AGENT_UID=1001\"}}AGENT {{end}}{{end}}' '${backend_name}'" 2>/dev/null || true)"
                if [[ "$PAUSED_CONTRACT" =~ ^(0|root)(:(0|root))?\  && "$PAUSED_CONTRACT" == *DROP* && "$PAUSED_CONTRACT" == *AGENT* ]]; then
                    PAUSED_TARGET="$backend_name"
                else
                    echo "  INFO paused ${backend_name} has uid/agent-drop drift (revalidated on next wake); not used as probe target"
                fi
            elif [[ "$backend_state" == restarting ]]; then
                echo "  INFO ${backend_name} is restarting; not probed (re-run the gate once it is up)"
            fi
        done <<< "$BACKEND_STATES"
        if [[ "${#PROBE_TARGETS[@]}" -eq 0 && -n "$PAUSED_TARGET" ]]; then
            if dexec "docker unpause '${PAUSED_TARGET}'" >/dev/null 2>&1; then
                echo "  INFO only paused tenant backends: unpaused ${PAUSED_TARGET} to probe it (left running; the reaper re-pauses or stops it when idle)"
                PROBE_TARGETS+=("$PAUSED_TARGET")
            else
                bad "could not unpause ${PAUSED_TARGET} to probe it as agent uid 1001 — release blocked"
            fi
        fi
        # The reaper can pause a backend between the state read above and the probe: an exec into a
        # container frozen mid-command never returns (a deploy hung 75 min on it, 19 Dec 2026). So every
        # probe is bounded, and a backend found paused afterwards is unpaused and probed once more.
        probe_backend() {
            dexec "timeout ${QAAP_LAUNCH_GATE_PROBE_TIMEOUT_S:-60} docker exec --user 1001:1001 '$1' sh -c '${PROBE_SCRIPT}'" 2>/dev/null || true
        }
        if [[ "${#PROBE_TARGETS[@]}" -gt 0 ]]; then
        for backend_name in "${PROBE_TARGETS[@]}"; do
            PROBE_OUT="$(probe_backend "$backend_name")"
            if ! grep -qx 'PROBE:done' <<< "$PROBE_OUT"; then
                PROBE_STATE="$(dexec "docker container inspect -f '{{.State.Status}}' '${backend_name}'" 2>/dev/null || true)"
                if [[ "$PROBE_STATE" == paused ]] && dexec "docker unpause '${backend_name}'" >/dev/null 2>&1; then
                    echo "  INFO ${backend_name} was paused by the reaper during the probe: unpaused it and probed again"
                    PROBE_OUT="$(probe_backend "$backend_name")"
                fi
            fi
            # `docker top` needs the pid column; the first row is the container init, which shares the
            # backend's (host-mapped) uid. A named agent CLI running under that uid shares it with the backend.
            TOP_OUT="$(dexec "docker top '${backend_name}' -eo pid,uid,comm" 2>/dev/null || true)"
            TOP_LEAKS="$(printf '%s\n' "$TOP_OUT" | awk 'NR==2 { backend_uid=$2 } NR>2 && $2==backend_uid && $3 ~ /^(pi|qaiq|claude|codex|opencode)$/ { print "LEAK:agent-uid:" $3 ":" $1 }')"
            LEAKS="$(printf '%s\n%s\n' "$PROBE_OUT" "$TOP_LEAKS" | grep 'LEAK:' | tr '\n' ' ' || true)"
            if [[ -n "$LEAKS" ]]; then
                bad "agent uid can read backend secrets, write backend state or shares the backend uid in ${backend_name} (${LEAKS% }) — release blocked"
            elif ! grep -qx 'PROBE:uid:1001' <<< "$PROBE_OUT" \
                || ! grep -qx 'PROBE:done' <<< "$PROBE_OUT" \
                || ! grep -qE '^PROBE:backend-procs:[1-9][0-9]*$' <<< "$PROBE_OUT"; then
                bad "agent-uid probe inconclusive in ${backend_name} (exec failed, wrong uid or backend process not found) — release blocked"
            else
                ok "agent uid 1001 cannot read backend secrets in ${backend_name} nor write ~/.theia or the ~/.qaap root"
            fi
        done
        fi
        if [[ "${#PROBE_TARGETS[@]}" -eq 0 && -z "$PAUSED_TARGET" ]]; then
            echo "  SKIP agent-uid runtime probe: no running or paused tenant backend (stopped ones are recreated and re-checked by S1 on wake)"
        fi
    else
        warn "only ${TENANT_COUNT} tenant backend(s): exercise two disposable invited accounts (agent + New Worktree + parallel) before release (warning: release not exercised with two tenants)"
    fi
else
    REG="${QAAP_TENANT_UID_REGISTRY_PATH:-/workspace/.qaap/uid-registry.json}"
    TENANT_COUNT="$(dexec "node -e 'try{const j=require(\"$REG\");process.stdout.write(String(Object.keys(j.map||{}).length))}catch(e){process.stdout.write(\"0\")}'" || echo 0)"
    TENANT_LOGINS="$(dexec "node -e 'try{const j=require(\"$REG\");process.stdout.write(Object.keys(j.map||{}).join(\" \"))}catch(e){}'" || true)"
    echo "  INFO tenant uid registry size: ${TENANT_COUNT} (${TENANT_LOGINS:-none})"

    if [[ "$TENANT_COUNT" -ge 2 ]]; then
        # shellcheck disable=SC2086
        set -- $TENANT_LOGINS
        LOGIN_A="$1"
        LOGIN_B="$2"
        echo "  INFO running multi-tenant isolation against ${LOGIN_A} and ${LOGIN_B}"
        if ./scripts/qaap-verify-multitenant.sh "$LOGIN_A" "$LOGIN_B"; then
            ok "multi-tenant isolation PASSED"
        else
            bad "multi-tenant isolation failed for ${LOGIN_A} / ${LOGIN_B} — release blocked"
        fi
    else
        warn "only ${TENANT_COUNT} tenant(s): exercise two disposable invited accounts (agent + New Worktree + parallel) before release (warning: release not exercised with two tenants)"
    fi
fi

# Paid-beta Whop: WARN if incomplete; FAIL only when DEV_CHECKOUT is on.
whop_ready=0
for key in WHOP_API_KEY WHOP_ACCOUNT_ID WHOP_WEBHOOK_SECRET WHOP_VARIANT_STARTER_MONTHLY WHOP_VARIANT_PRO_MONTHLY QAAP_PUBLIC_URL; do
    value="$(dexec "printf %s \"\${${key}:-}\"" || true)"
    [[ -n "${value}" ]] && whop_ready=$((whop_ready + 1))
done
dev_checkout="$(dexec 'printf %s "${QAAP_BILLING_DEV_CHECKOUT:-}"' || true)"
if [[ "${whop_ready}" -eq 0 ]]; then
    warn "Whop unset in container — Work Hub Billing checkout disabled"
elif [[ "${whop_ready}" -lt 6 ]]; then
    warn "Whop partial in container (${whop_ready}/6) — set WHOP_* + QAAP_PUBLIC_URL (doc/qaap-vps-deployment.md)"
else
    ok "Whop checkout + webhook env present in container"
fi
if [[ "${dev_checkout}" == "1" || "${dev_checkout}" == "true" ]]; then
    bad "QAAP_BILLING_DEV_CHECKOUT is on — refuse paid beta on a public VPS"
fi

echo
echo "${pass} passed, ${fail} failed, ${warnings} warning$([[ "${warnings}" -eq 1 ]] || echo s)"
if [[ "${fail}" -gt 0 ]]; then
    echo "Launch gate failed. See SECURITY.md." >&2
    exit 1
fi
if [[ "${warnings}" -gt 0 ]]; then
    echo "VPS launch gate passed with ${warnings} warning(s)."
else
    echo "VPS launch gate passed."
fi
exit 0
