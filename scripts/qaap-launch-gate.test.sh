#!/usr/bin/env bash
# Regression checks for release gate decisions; no Docker daemon or real tenant data.
set -euo pipefail
SOURCE="$(cd "$(dirname "$0")" && pwd)"
TEST_ROOT="$(mktemp -d -t qaap-launch-gate.XXXXXXXX)"
cleanup() {
    case "$TEST_ROOT" in */qaap-launch-gate.*) rm -rf -- "$TEST_ROOT" ;; *) exit 2 ;; esac
}
trap cleanup EXIT
mkdir -p "$TEST_ROOT/scripts" "$TEST_ROOT/bin" "$TEST_ROOT/backups"
sed 's/\r$//' "$SOURCE/qaap-vps-launch-gate.sh" > "$TEST_ROOT/scripts/qaap-vps-launch-gate.sh"
sed 's/\r$//' "$SOURCE/qaap-verify-launch-readiness.sh" > "$TEST_ROOT/scripts/qaap-verify-launch-readiness.sh"
cp "$SOURCE/qaap-theia-service.sh" "$TEST_ROOT/scripts/qaap-theia-service.sh"
cp "$SOURCE/qaap-release-config-check.js" "$TEST_ROOT/scripts/qaap-release-config-check.js"
cp "$SOURCE/qaap-tenant-backend-isolation-check.js" "$TEST_ROOT/scripts/qaap-tenant-backend-isolation-check.js"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_ROOT/scripts/qaap-vps-ensure-backup-cron.sh"
printf '#!/usr/bin/env bash\nexit "${TEST_ISOLATION_EXIT:-0}"\n' > "$TEST_ROOT/scripts/qaap-verify-multitenant.sh"
cat > "$TEST_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
# The per-tenant isolation check really runs (node -e <source> A B) against fixture inspect JSON.
# The gate execs into the ACTIVE Theia color (scripts/qaap-theia-service.sh): blue is the running one here.
if [[ "$1 $2 $3 $4" == 'compose --profile green ps' ]]; then
    [[ "$*" == *'--status running theia' && "$*" != *theia-green* ]] && echo 'cafe00000001'
    exit 0
fi
if [[ "$1 $2 $3 $4" == 'exec -i cafe00000001 node' && "$5" == -e ]]; then
    shift 5
    exec node -e "$@"
fi
case "$*" in
    *'docker exec --user 1001:1001'*)
        # TEST_PROBE_FIRST_OUTPUT: what the first probe prints (e.g. nothing: the reaper paused the backend mid-exec).
        if [[ -n "${TEST_PROBE_FIRST_OUTPUT+x}" && ! -e "$TEST_PROBE_CALLS" ]]; then
            : > "$TEST_PROBE_CALLS"
            printf '%b' "$TEST_PROBE_FIRST_OUTPUT"
        else
            printf '%b' "${TEST_PROBE_OUTPUT-PROBE:uid:1001\nPROBE:backend-procs:1\nPROBE:done\n}"
        fi
        [[ "$*" == *'timeout '*' docker exec'* ]] || echo "unbounded probe: $*" >> "$TEST_UNPAUSE_LOG" ;;
    *'docker container inspect'*) printf '%s' "${TEST_BACKEND_STATE-running}" ;;
    *'docker top'*) printf '%b' "${TEST_TOP_OUTPUT-PID UID COMMAND\n1 1000 docker-init\n2 1000 node\n3 101001 claude\n}" ;;
    *'docker unpause'*) echo "$*" >> "$TEST_UNPAUSE_LOG"; exit "${TEST_UNPAUSE_EXIT:-0}" ;;
    *'docker ps --filter'*) printf '%b' "${TEST_RUNNING_BACKENDS-qaap-backend-aaaaaaaaaaaa running
qaap-backend-bbbbbbbbbbbb running
}" ;;
    *'docker ps -a'*tenant-backend*) printf '%b' "${TEST_TENANT_BACKENDS-alice qaap-backend-aaaaaaaaaaaa
bob qaap-backend-bbbbbbbbbbbb
}" ;;
    *'docker inspect --format'*) printf '%s' "${TEST_PAUSED_CONTRACT-0:0 DROP AGENT }" ;;
    *'docker inspect'*) cat "$TEST_INSPECT_FILE" ;;
    *'docker info'*SecurityOptions*) printf '%s' "${TEST_DAEMON_SECURITY-[\"name=seccomp,profile=builtin\",\"name=rootless\"]}" ;;
    *' sh -c id') echo 'uid=1000(theia)' ;;
    *'command -v'* )
        if [[ "${TEST_HARNESSES:-1}" == 1 ]]; then exit 0; else printf 'missing-harness\n'; exit 1; fi ;;
    *QAAP_TENANT_CONTAINER_ISOLATION*) printf 1 ;;
    *DOCKER_HOST*) printf 'unix:///run/user/1000/docker.sock' ;;
    *QAAP_AGENT_UID_PER_USER*) printf 1 ;;
    *QAAP_BETA_ALLOWED_LOGINS*) printf '%s' "${TEST_BETA_ALLOWED_LOGINS:-}" ;;
    *QAAP_BACKEND_PER_TENANT*) printf '%s' "${TEST_BACKEND_PER_TENANT:-}" ;;
    *QAAP_TENANT_BACKEND_MASTER_SECRET*) printf '%s' "${TEST_BACKEND_SECRET_LEN:-0}" ;;
    *QAAP_PREVIEW_BASE_DOMAIN*) printf '%s' "${TEST_PREVIEW_BASE_DOMAIN:-}" ;;
    *QAAP_OPERATOR_LOGINS*) printf '%s' "${TEST_OPERATOR_LOGINS:-}" ;;
    *qaap-backend-isolation.js*) printf '%s' "${TEST_BACKEND_ISOLATION_MODE:-per-tenant}" ;;
    *Object.keys*length*) printf '%s' "${TEST_TENANTS:-2}" ;;
    *Object.keys*join*) printf 'alice bob' ;;
esac
exit 0
MOCK
cat > "$TEST_ROOT/bin/curl" <<'MOCK'
#!/usr/bin/env bash
case "$*" in
    */legal/*) echo '<h1>Legal</h1>' ;;
    *) printf '%s' "${TEST_AUTH_CONFIG}" ;;
esac
MOCK
chmod +x "$TEST_ROOT/scripts/"*.sh "$TEST_ROOT/bin/"*
touch "$TEST_ROOT/backups/qaap-test.tar.gz" "$TEST_ROOT/offsite.env"
export PATH="$TEST_ROOT/bin:$PATH"
export QAAP_BACKUP_DIR="$TEST_ROOT/backups" QAAP_BACKUP_OFFSITE_ENV="$TEST_ROOT/offsite.env"
export QAAP_ENV_FILE="$TEST_ROOT/missing.env" QAAP_BASE_URL=http://test.invalid
expect_status() {
    local expected="$1" script="$2" actual=0
    bash "$TEST_ROOT/scripts/$script" > "$TEST_ROOT/output" 2>&1 || actual=$?
    if [[ "$actual" != "$expected" ]]; then
        cat "$TEST_ROOT/output"
        echo "Expected exit $expected; got $actual" >&2
        exit 1
    fi
}
write_inspect() { # $1=variant
    TEST_INSPECT_FILE="$TEST_ROOT/inspect-$1.json" node - "$1" <<'NODE'
const variant = process.argv[2];
const backend = (login, hash) => ({
    Name: `/qaap-backend-${hash}`,
    State: { Running: true },
    Config: {
        User: '0:0',
        Env: [
            'QAAP_TENANT_BACKEND_MODE=1', `QAAP_TENANT_BACKEND_SECRET=secret-${login}`, `QAAP_TENANT_LOGIN=${login}`,
            'QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP=1', 'QAAP_AGENT_UID=1001',
        ],
        Labels: { 'com.qaap.managed': 'true', 'com.qaap.tenant-backend': 'true', 'com.qaap.tenant-login': login },
    },
    HostConfig: {
        CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], ReadonlyRootfs: true, Privileged: false,
        NetworkMode: `qaap-tenant-net-${hash}`,
    },
    Mounts: [
        { Source: `/srv/repos/users/${login}`, Destination: `/workspace/repos/users/${login}`, RW: true },
        { Source: `/srv/worktrees/${login}`, Destination: `/tmp/qaap-worktrees/${login}`, RW: true },
        { Source: `/srv/parallel/${login}`, Destination: `/tmp/qaap-parallel/${login}`, RW: true },
        { Source: `/srv/tenants/${login}`, Destination: '/home/theia/.qaap', RW: true },
        { Source: `/srv/tenants/${login}/theia-home`, Destination: '/home/theia/.theia', RW: true },
    ],
});
const [a, b] = [backend('alice', 'aaaaaaaaaaaa'), backend('bob', 'bbbbbbbbbbbb')];
if (variant === 'uid1000') { b.Config.User = '1000:1000'; }
if (variant === 'noflag') { b.Config.Env = b.Config.Env.filter(entry => !entry.startsWith('QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP=')); }
if (variant === 'privileged') { b.HostConfig.Privileged = true; }
// Idle-stopped backend from the previous release: no agent-drop flag, recreated on its next wake.
if (variant === 'stopped-noflag' || variant === 'stopped-privileged') {
    b.State.Running = false;
    b.Config.Env = b.Config.Env.filter(entry => !entry.startsWith('QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP='));
}
if (variant === 'stopped-privileged') { b.HostConfig.Privileged = true; }
if (variant === 'paused-noflag' || variant === 'paused-privileged') {
    b.State.Paused = true;
    b.Config.Env = b.Config.Env.filter(entry => !entry.startsWith('QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP='));
}
if (variant === 'paused-privileged') { b.HostConfig.Privileged = true; }
if (variant === 'shared') { b.Mounts[0].Source = '/srv/repos/users/alice'; }
if (variant === 'secret') { a.Config.Env.push('QAAP_TENANT_BACKEND_MASTER_SECRET=x'); }
if (variant === 'socket') { a.Mounts[4] = { Source: '/run/user/1000/docker.sock', Destination: '/home/theia/.theia', RW: true }; }
require('fs').writeFileSync(process.env.TEST_INSPECT_FILE, JSON.stringify([a, b]));
NODE
    export TEST_INSPECT_FILE="$TEST_ROOT/inspect-$1.json"
}
write_inspect good
export TEST_TENANTS=1
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'WARN only 1 tenant(s)' "$TEST_ROOT/output" && grep -q 'warning: release not exercised with two tenants' "$TEST_ROOT/output" \
    || { cat "$TEST_ROOT/output"; echo 'expected single-tenant warning' >&2; exit 1; }
grep -Eq '^[0-9]+ passed, 0 failed, [0-9]+ warnings?$' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected 0 failed in summary' >&2; exit 1; }
export TEST_TENANTS=2 TEST_ISOLATION_EXIT=1
expect_status 1 qaap-vps-launch-gate.sh
export TEST_ISOLATION_EXIT=0
expect_status 0 qaap-vps-launch-gate.sh
export TEST_HARNESSES=0
expect_status 1 qaap-vps-launch-gate.sh
export TEST_HARNESSES=1
export TEST_BETA_ALLOWED_LOGINS=alice TEST_BACKEND_ISOLATION_MODE=shared-control-plane
expect_status 1 qaap-vps-launch-gate.sh
export TEST_BACKEND_ISOLATION_MODE=per-tenant TEST_BACKEND_PER_TENANT=1 TEST_BACKEND_SECRET_LEN=32
expect_status 1 qaap-vps-launch-gate.sh
export TEST_OPERATOR_LOGINS=Alice
expect_status 0 qaap-vps-launch-gate.sh
unset TEST_OPERATOR_LOGINS
export TEST_PREVIEW_BASE_DOMAIN=qaap-previews.example
expect_status 0 qaap-vps-launch-gate.sh
export TEST_BACKEND_SECRET_LEN=31
expect_status 1 qaap-vps-launch-gate.sh

# Backend-per-tenant mode: evidence is Qaap-managed tenant backend containers, not the host-mode
# uid registry (which stays empty there). Fewer than two tenants is a warning; any isolation break still fails.
export TEST_TENANTS=0 TEST_BACKEND_PER_TENANT=1 TEST_BACKEND_SECRET_LEN=32
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'tenant backend containers: 2 (alice bob)' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected backend evidence' >&2; exit 1; }
grep -q 'uid registry' "$TEST_ROOT/output" && { cat "$TEST_ROOT/output"; echo 'per-tenant mode must not read the uid registry' >&2; exit 1; }
export TEST_TENANT_BACKENDS='alice qaap-backend-aaaaaaaaaaaa
'
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'WARN only 1 tenant backend(s)' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected one-tenant warning' >&2; exit 1; }
# Two containers of the same tenant, anonymous or malformed rows are not two tenants (warning, not a pass).
export TEST_TENANT_BACKENDS='alice qaap-backend-aaaaaaaaaaaa
alice qaap-backend-cccccccccccc
__anonymous__ qaap-backend-dddddddddddd
bob not-a-backend
'
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'tenant backend containers: 1 (alice)' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected one distinct tenant' >&2; exit 1; }
export TEST_TENANT_BACKENDS=''
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'tenant backend containers: 0 (none)' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected zero-tenant warning' >&2; exit 1; }
unset TEST_TENANT_BACKENDS
# Container uid 0 is accepted only when the daemon reports rootless (it maps to the daemon owner).
write_inspect good
expect_status 0 qaap-vps-launch-gate.sh
export TEST_DAEMON_SECURITY='["name=seccomp,profile=builtin"]'
expect_status 1 qaap-vps-launch-gate.sh
unset TEST_DAEMON_SECURITY
# A shared backend/agent uid (1000 on rootless) or a missing REQUIRE_AGENT_DROP flag blocks the release.
for variant in uid1000 noflag; do
    write_inspect "$variant"
    expect_status 1 qaap-vps-launch-gate.sh
done
# A STOPPED backend with uid/flag drift does not block (the wake recreates it) but is reported;
# any other contract break on it still blocks.
write_inspect stopped-noflag
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'INFO backend qaap-backend-bbbbbbbbbbbb (bob) is stopped and will be recreated on next wake' "$TEST_ROOT/output" \
    || { cat "$TEST_ROOT/output"; echo 'expected stopped-backend INFO' >&2; exit 1; }
write_inspect stopped-privileged
expect_status 1 qaap-vps-launch-gate.sh
# Same for a reaper-paused backend: uid/flag drift is INFO, any other break blocks.
write_inspect paused-noflag
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'INFO backend qaap-backend-bbbbbbbbbbbb (bob) is paused; revalidated on next wake' "$TEST_ROOT/output" \
    || { cat "$TEST_ROOT/output"; echo 'expected paused-backend INFO' >&2; exit 1; }
write_inspect paused-privileged
expect_status 1 qaap-vps-launch-gate.sh
write_inspect good
# Runtime probe: a LEAK line from the agent-uid probe, or an agent CLI sharing the backend uid, fails.
write_inspect good
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'agent uid 1001 cannot read backend secrets' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected probe evidence' >&2; exit 1; }
export TEST_PROBE_OUTPUT='LEAK:environ:1\n'
expect_status 1 qaap-vps-launch-gate.sh
grep -q 'LEAK:environ:1' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected LEAK in output' >&2; exit 1; }
unset TEST_PROBE_OUTPUT
# Agent-writable backend state blocks the release; locked state passes (the default fixture above is that case).
grep -q 'nor write ~/.theia or the ~/.qaap root' "$TEST_ROOT/output" && { cat "$TEST_ROOT/output"; echo 'LEAK run must not report the probe OK' >&2; exit 1; }
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'nor write ~/.theia or the ~/.qaap root' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected locked-state evidence' >&2; exit 1; }
for state_dir in /home/theia/.theia /home/theia/.qaap; do
    export TEST_PROBE_OUTPUT="PROBE:uid:1001\nPROBE:backend-procs:1\nLEAK:writable:${state_dir}\nPROBE:done\n"
    expect_status 1 qaap-vps-launch-gate.sh
    grep -q "LEAK:writable:${state_dir}" "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected writable LEAK in output' >&2; exit 1; }
done
unset TEST_PROBE_OUTPUT
# The fixtures above never run PROBE_SCRIPT: run the real one over a throwaway home, as the current uid.
# Root passes every `test -w`, so this part only means something (and only runs) unprivileged.
if [[ "$(id -u)" != 0 ]]; then
    PROBE_HOME="$TEST_ROOT/probe-home"
    mkdir -p "$PROBE_HOME/.theia" "$PROBE_HOME/.qaap"
    PROBE_BODY="$(sed -n "s/^ *PROBE_SCRIPT='\(.*\)'$/\1/p" "$TEST_ROOT/scripts/qaap-vps-launch-gate.sh")"
    [[ -n "$PROBE_BODY" ]] || { echo 'could not extract PROBE_SCRIPT from the gate' >&2; exit 1; }
    PROBE_BODY="${PROBE_BODY//\/home\/theia/$PROBE_HOME}"
    chmod 555 "$PROBE_HOME/.theia" "$PROBE_HOME/.qaap"
    probe_writable="$(sh -c "$PROBE_BODY" 2>/dev/null | grep '^LEAK:writable:' || true)"
    [[ -z "$probe_writable" ]] || { echo "locked state reported as writable: $probe_writable" >&2; exit 1; }
    for state_dir in .theia .qaap; do
        chmod 755 "$PROBE_HOME/$state_dir"
        probe_writable="$(sh -c "$PROBE_BODY" 2>/dev/null | grep '^LEAK:writable:' || true)"
        [[ "$probe_writable" == "LEAK:writable:$PROBE_HOME/$state_dir" ]] || { echo "expected only $state_dir writable, got: $probe_writable" >&2; exit 1; }
        chmod 555 "$PROBE_HOME/$state_dir"
    done
    # Read-only: the probe left nothing behind in a directory it was able to write to.
    chmod 755 "$PROBE_HOME/.theia" "$PROBE_HOME/.qaap"
    sh -c "$PROBE_BODY" >/dev/null 2>&1 || true
    [[ -z "$(find "$PROBE_HOME" -mindepth 2)" ]] || { find "$PROBE_HOME"; echo 'probe must not create files' >&2; exit 1; }
fi
export TEST_TOP_OUTPUT='PID UID COMMAND\n1 1000 docker-init\n2 1000 node\n3 1000 claude\n'
expect_status 1 qaap-vps-launch-gate.sh
unset TEST_TOP_OUTPUT
# Fail closed: an exec failure (no answer), a wrong probe uid, a probe that never found the backend
# process, or no running backend at all blocks the release instead of passing silently.
for probe in '' 'PROBE:uid:0\nPROBE:backend-procs:1\nPROBE:done\n' 'PROBE:uid:1001\nPROBE:backend-procs:0\nPROBE:done\n' 'PROBE:uid:1001\nPROBE:backend-procs:1\n'; do
    export TEST_PROBE_OUTPUT="$probe"
    expect_status 1 qaap-vps-launch-gate.sh
    grep -q 'probe inconclusive' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected inconclusive probe' >&2; exit 1; }
done
unset TEST_PROBE_OUTPUT
export TEST_UNPAUSE_LOG="$TEST_ROOT/unpaused"
# Only paused backends: one is unpaused (and left running), then really probed; paused ones are never exec'd.
rm -f "$TEST_ROOT/unpaused"
export TEST_RUNNING_BACKENDS='qaap-backend-aaaaaaaaaaaa paused\nqaap-backend-bbbbbbbbbbbb paused\n'
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'unpaused qaap-backend-aaaaaaaaaaaa to probe it' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected unpause INFO' >&2; exit 1; }
grep -q 'agent uid 1001 cannot read backend secrets in qaap-backend-aaaaaaaaaaaa' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected probe after unpause' >&2; exit 1; }
[[ "$(wc -l < "$TEST_ROOT/unpaused")" -eq 1 ]] || { cat "$TEST_ROOT/unpaused"; echo 'expected exactly one unpause' >&2; exit 1; }
grep -q "unpause 'qaap-backend-aaaaaaaaaaaa'" "$TEST_ROOT/unpaused" || { cat "$TEST_ROOT/unpaused"; echo 'wrong unpause target' >&2; exit 1; }
# ...and the unpaused one still fails closed on an inconclusive probe or a failed unpause.
export TEST_PROBE_OUTPUT=''
expect_status 1 qaap-vps-launch-gate.sh
unset TEST_PROBE_OUTPUT
export TEST_UNPAUSE_EXIT=1
expect_status 1 qaap-vps-launch-gate.sh
grep -q 'could not unpause qaap-backend-aaaaaaaaaaaa' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected unpause failure' >&2; exit 1; }
unset TEST_UNPAUSE_EXIT
# Paused backends with uid/flag drift are never a probe stand-in: none unpaused, explicit SKIP.
rm -f "$TEST_ROOT/unpaused"
for contract in '1000:1000 DROP AGENT ' '0:0 AGENT ' '0:0 DROP ' ''; do
    export TEST_PAUSED_CONTRACT="$contract"
    expect_status 0 qaap-vps-launch-gate.sh
    grep -q 'has uid/agent-drop drift' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected drift INFO' >&2; exit 1; }
    grep -q 'SKIP agent-uid runtime probe' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected SKIP' >&2; exit 1; }
    grep -q 'agent uid 1001 cannot read' "$TEST_ROOT/output" && { cat "$TEST_ROOT/output"; echo 'drifted paused backend must not yield a probe OK' >&2; exit 1; }
    [[ ! -e "$TEST_ROOT/unpaused" ]] || { cat "$TEST_ROOT/unpaused"; echo 'must not unpause a drifted backend' >&2; exit 1; }
done
unset TEST_PAUSED_CONTRACT
# The reaper pauses a running backend during its probe: the bounded probe gives up, the backend is found
# paused, unpaused and probed again (the 19 Dec 2026 deploy hung 75 min on such an exec).
rm -f "$TEST_ROOT/unpaused"
export TEST_PROBE_CALLS="$TEST_ROOT/probe-calls"
rm -f "$TEST_PROBE_CALLS"
export TEST_RUNNING_BACKENDS='qaap-backend-aaaaaaaaaaaa running\n'
export TEST_PROBE_FIRST_OUTPUT=''
export TEST_BACKEND_STATE=paused
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'qaap-backend-aaaaaaaaaaaa was paused by the reaper during the probe' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected re-probe after pause' >&2; exit 1; }
grep -q 'agent uid 1001 cannot read backend secrets in qaap-backend-aaaaaaaaaaaa' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected OK after re-probe' >&2; exit 1; }
grep -q "unpause 'qaap-backend-aaaaaaaaaaaa'" "$TEST_ROOT/unpaused" || { cat "$TEST_ROOT/unpaused"; echo 'expected unpause of the re-probed backend' >&2; exit 1; }
grep -q 'unbounded probe' "$TEST_ROOT/unpaused" && { cat "$TEST_ROOT/unpaused"; echo 'every probe must be bounded by timeout' >&2; exit 1; }
# Still running but no answer (not paused): no unpause, fails closed.
rm -f "$TEST_ROOT/unpaused" "$TEST_PROBE_CALLS"
export TEST_BACKEND_STATE=running
expect_status 1 qaap-vps-launch-gate.sh
grep -q 'probe inconclusive in qaap-backend-aaaaaaaaaaaa' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected inconclusive' >&2; exit 1; }
[[ ! -e "$TEST_ROOT/unpaused" ]] || { cat "$TEST_ROOT/unpaused"; echo 'must not unpause a running backend' >&2; exit 1; }
unset TEST_PROBE_FIRST_OUTPUT TEST_BACKEND_STATE TEST_RUNNING_BACKENDS
rm -f "$TEST_PROBE_CALLS"
# A restarting backend is reported, not silently skipped.
export TEST_RUNNING_BACKENDS='qaap-backend-aaaaaaaaaaaa restarting\n'
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'qaap-backend-aaaaaaaaaaaa is restarting; not probed' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected restarting INFO' >&2; exit 1; }
grep -q 'SKIP agent-uid runtime probe' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected SKIP' >&2; exit 1; }
export TEST_RUNNING_BACKENDS='qaap-backend-aaaaaaaaaaaa paused\nqaap-backend-bbbbbbbbbbbb running\n'
# A running backend is preferred: no unpause at all.
rm -f "$TEST_ROOT/unpaused"
export TEST_RUNNING_BACKENDS='qaap-backend-aaaaaaaaaaaa paused\nqaap-backend-bbbbbbbbbbbb running\n'
expect_status 0 qaap-vps-launch-gate.sh
[[ ! -e "$TEST_ROOT/unpaused" ]] || { cat "$TEST_ROOT/unpaused"; echo 'must not unpause when a running backend exists' >&2; exit 1; }
# No running or paused backend: explicit SKIP, never an OK for the probe (S1 carries the guarantee).
export TEST_RUNNING_BACKENDS=''
expect_status 0 qaap-vps-launch-gate.sh
grep -q 'SKIP agent-uid runtime probe' "$TEST_ROOT/output" || { cat "$TEST_ROOT/output"; echo 'expected explicit SKIP' >&2; exit 1; }
grep -q 'agent uid 1001 cannot read' "$TEST_ROOT/output" && { cat "$TEST_ROOT/output"; echo 'SKIP must not report a probe OK' >&2; exit 1; }
unset TEST_RUNNING_BACKENDS
for variant in shared secret socket privileged; do
    write_inspect "$variant"
    expect_status 1 qaap-vps-launch-gate.sh
done
unset TEST_TENANTS TEST_INSPECT_FILE
unset TEST_BETA_ALLOWED_LOGINS TEST_BACKEND_ISOLATION_MODE TEST_BACKEND_PER_TENANT TEST_BACKEND_SECRET_LEN TEST_PREVIEW_BASE_DOMAIN
export TEST_AUTH_CONFIG='{"ok":true,"ready":true,"skipAuth":false,"oauthConfigured":true,"githubOAuth":true,"productionRuntime":true,"agentUidPerUser":true,"backendIsolationReady":true,"backendIsolationMode":"per-tenant","build":"abcdef123456","betaAccessRequired":true,"betaAccessConfigured":false}'
expect_status 1 qaap-verify-launch-readiness.sh
export TEST_AUTH_CONFIG='{"ok":true,"ready":true,"skipAuth":false,"oauthConfigured":true,"githubOAuth":true,"productionRuntime":true,"agentUidPerUser":true,"backendIsolationReady":true,"backendIsolationMode":"per-tenant","build":"abcdef123456","betaAccessRequired":true,"betaAccessConfigured":true}'
expect_status 0 qaap-verify-launch-readiness.sh
echo 'PASS: fewer than two tenants (warning), missing tenants, uid/flag/LEAK/writable-state/inconclusive probes, stopped/paused-backend drift, paused-only/drifted-paused/paused-during-probe/restarting/none probe targets, failed isolation, per-tenant backend evidence/isolation, successful isolation, missing preview domain, operator-only allowlist, missing invitations, configured invitations'
