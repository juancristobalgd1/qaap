#!/usr/bin/env bash
# Host-side API for the journaled, writer-lock blue/green handoff.
set -euo pipefail

qaap_prewarm_error() { echo "[qaap-vps-prewarm] $*" >&2; return 1; }

qaap_prewarm_path_safe() {
    local path="$1" part current=/ component
    [[ "$path" == /* ]] || return 1
    IFS=/ read -r -a parts <<< "$path"
    for component in "${parts[@]}"; do
        [[ -z "$component" || "$component" == . ]] && continue
        [[ "$component" != .. ]] || return 1
        current="${current%/}/$component"
        if [[ -e "$current" || -L "$current" ]]; then
            # macOS exposes /var and /tmp as stable system symlinks.
            if [[ -L "$current" && "$current" != /var && "$current" != /tmp ]]; then return 1; fi
            [[ -d "$current" || "$current" == "$path" ]] || return 1
            local mode owner
            mode="$(stat -c '%a' "$current" 2>/dev/null || stat -f '%Lp' "$current")" || return 1
            owner="$(stat -c '%u' "$current" 2>/dev/null || stat -f '%u' "$current")" || return 1
            if [[ -d "$current" && "$current" != "$path" ]]; then
                # Parent directories may be searchable, but must not be group/other writable.
                (( (8#$mode & 022) == 0 )) || return 1
            else
                # The private state directory and existing files must be owner-only.
                [[ "$owner" == "$(id -u)" ]] || return 1
                (( (8#$mode & 077) == 0 )) || return 1
            fi
        fi
    done
}

qaap_prewarm_init() {
    local project state_root selector old_umask
    selector="$REPO_DIR/scripts/qaap-theia-service.sh"
    [[ -r "$selector" ]] || { qaap_prewarm_error 'Theia service selector is unavailable'; return 1; }
    if ! declare -F qaap_theia_single_running >/dev/null; then
        # shellcheck source=scripts/qaap-theia-service.sh
        source "$selector" || { qaap_prewarm_error 'Theia service selector could not be loaded'; return 1; }
    fi
    project="$(docker compose config --format json | python3 -c 'import json,sys; x=json.load(sys.stdin); print(x.get("name", ""))')" \
        || { qaap_prewarm_error 'could not resolve Compose project'; return 1; }
    [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { qaap_prewarm_error 'unsafe or missing Compose project name'; return 1; }
    state_root="${XDG_STATE_HOME:-$HOME/.local/state}/qaap-deploy/prewarm"
    [[ "$state_root" == /* ]] || { qaap_prewarm_error 'state directory must be absolute'; return 1; }
    # Create missing directories privately; never chmod an existing, possibly untrusted path.
    old_umask="$(umask)"; umask 077
    mkdir -p -- "$state_root" || { umask "$old_umask"; qaap_prewarm_error 'could not create private state directory'; return 1; }
    umask "$old_umask"
    qaap_prewarm_path_safe "$state_root" || { qaap_prewarm_error 'state path has unsafe owner, permissions, symlink, or component'; return 1; }
    QAAP_PREWARM_PROJECT="$project"
    QAAP_PREWARM_EXPECTED_LOCK="${QAAP_PREWARM_LOCK_FILE:-/home/theia/.qaap/deploy/writer.lock}"
    [[ "$QAAP_PREWARM_EXPECTED_LOCK" == /home/theia/.qaap/* && "$QAAP_PREWARM_EXPECTED_LOCK" != *//* && "$QAAP_PREWARM_EXPECTED_LOCK" != */./* && "$QAAP_PREWARM_EXPECTED_LOCK" != */../* && "$QAAP_PREWARM_EXPECTED_LOCK" != */.. && "$QAAP_PREWARM_EXPECTED_LOCK" != */ && "$QAAP_PREWARM_EXPECTED_LOCK" != *$'\n'* ]] || { qaap_prewarm_error 'expected writer lock path is invalid'; return 1; }
    QAAP_PREWARM_JOURNAL_DIR="$state_root"
    QAAP_PREWARM_JOURNAL="$state_root/${project}.recovery.json"
    QAAP_PREWARM_EVIDENCE="$state_root/${project}.last-operation.json"
    local lock="$state_root/${project}.lock"
    if [[ -e "$lock" || -L "$lock" ]]; then
        [[ -f "$lock" && ! -L "$lock" ]] || { qaap_prewarm_error 'host lock path is not a regular file'; return 1; }
        qaap_prewarm_path_safe "$lock" || { qaap_prewarm_error 'host lock file is unsafe'; return 1; }
    fi
    old_umask="$(umask)"; umask 077
    exec 9>"$lock" || { umask "$old_umask"; qaap_prewarm_error 'could not open host lock file'; return 1; }
    umask "$old_umask"
    QAAP_PREWARM_LOCK_FD=9
    flock -n -x 9 || { qaap_prewarm_error 'another deployment holds the host lock'; return 1; }
    if [[ -e "$QAAP_PREWARM_JOURNAL" || -L "$QAAP_PREWARM_JOURNAL" ]]; then
        [[ -f "$QAAP_PREWARM_JOURNAL" && ! -L "$QAAP_PREWARM_JOURNAL" ]] || { qaap_prewarm_error 'recovery journal path is unsafe'; return 1; }
        qaap_prewarm_path_safe "$QAAP_PREWARM_JOURNAL" || { qaap_prewarm_error 'recovery journal is unsafe'; return 1; }
        python3 "$REPO_DIR/scripts/qaap-prewarm-switch.py" recover --journal "$QAAP_PREWARM_JOURNAL" \
            || { qaap_prewarm_error 'interrupted handoff needs recovery; journal retained'; return 1; }
        rm -- "$QAAP_PREWARM_JOURNAL" || { qaap_prewarm_error 'recovery succeeded but journal could not be removed'; return 1; }
    fi
}

qaap_prewarm_inspect() {
    docker inspect "$1" | python3 -c 'import json,sys; x=json.load(sys.stdin); assert len(x)==1; print(json.dumps(x[0], separators=(",",":")))'
}

qaap_prewarm_plan() {
    local active_id="$1" new_sha="$2" row info active_lock
    [[ "$active_id" =~ ^[0-9a-f]{64}$ && "$new_sha" =~ ^([0-9a-fA-F]{12}|[0-9a-fA-F]{40})$ ]] || { qaap_prewarm_error 'invalid active ID or target SHA'; return 1; }
    row="$(qaap_prewarm_inspect "$active_id")" || { qaap_prewarm_error 'active container could not be inspected'; return 1; }
    info="$(python3 - "$QAAP_PREWARM_PROJECT" "$active_id" "$new_sha" 3<<< "$row" <<'PY'
import json,sys
x=json.load(open(3)); project,ident,new=sys.argv[1:]
c=x.get('Config') or {}; labels=c.get('Labels') or {}; state=x.get('State') or {}
env={k:v for item in c.get('Env') or [] if '=' in item for k,v in [item.split('=',1)]}
service=labels.get('com.docker.compose.service'); lock=env.get('QAAP_WRITER_LOCK_FILE',''); old=env.get('QAAP_BUILD_SHA','')
if x.get('Id')!=ident or state.get('Running') is not True: raise SystemExit(2)
if labels.get('com.docker.compose.project')!=project or service not in ('theia','theia-green'): raise SystemExit(3)
if not old or len(old) not in (12,40) or any(c not in '0123456789abcdefABCDEF' for c in old): raise SystemExit(4)
if service=='theia-green' and not lock: raise SystemExit(5)
if lock and (not lock.startswith('/home/theia/.qaap/') or '..' in lock.split('/') or lock.endswith('/')): raise SystemExit(6)
print(service+'\t'+old+'\t'+lock)
)" || { qaap_prewarm_error 'active identity, labels, running state, or build/lock configuration is ambiguous'; return 1; }
    IFS=$'\t' read -r QAAP_PREWARM_ACTIVE_SERVICE QAAP_PREWARM_OLD_SHA active_lock <<< "$info"
    QAAP_PREWARM_ACTIVE_ID="$active_id"; QAAP_PREWARM_NEW_SHA="$new_sha"
    QAAP_PREWARM_IDLE_SERVICE=theia
    [[ "$QAAP_PREWARM_ACTIVE_SERVICE" == theia ]] && QAAP_PREWARM_IDLE_SERVICE=theia-green
    QAAP_PREWARM_TIMEOUT_SECONDS="${QAAP_PREWARM_TIMEOUT_SECONDS:-180}"
    [[ "$QAAP_PREWARM_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] && (( QAAP_PREWARM_TIMEOUT_SECONDS > 0 && QAAP_PREWARM_TIMEOUT_SECONDS <= 1200 )) || { qaap_prewarm_error 'readiness timeout must be between 1 and 1200 seconds'; return 1; }
    local drain_timeout lock_timeout
    drain_timeout="${QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS:-900}"
    lock_timeout="$(qaap_env_value QAAP_WRITER_LOCK_TIMEOUT_SEC)"
    [[ -n "$lock_timeout" ]] || lock_timeout=1200
    [[ "$drain_timeout" =~ ^[0-9]+$ && "$lock_timeout" =~ ^[0-9]+$ ]] && (( lock_timeout > drain_timeout + 60 )) || { qaap_prewarm_error 'QAAP_WRITER_LOCK_TIMEOUT_SEC must exceed the drain timeout by at least 60 seconds'; return 1; }
    export QAAP_WRITER_LOCK_TIMEOUT_SEC="$lock_timeout"
    QAAP_PREWARM_OLD_SHA="$(printf '%s' "$QAAP_PREWARM_OLD_SHA" | tr '[:upper:]' '[:lower:]')"
    new_sha="$(printf '%s' "$new_sha" | tr '[:upper:]' '[:lower:]')"
    QAAP_PREWARM_LOCK="$QAAP_PREWARM_EXPECTED_LOCK"
    export QAAP_WRITER_LOCK_FILE="$QAAP_PREWARM_EXPECTED_LOCK"
    if [[ -z "$active_lock" ]]; then
        [[ "$QAAP_PREWARM_ACTIVE_SERVICE" == theia ]] || { qaap_prewarm_error 'green active without a writer lock is invalid'; return 1; }
        QAAP_PREWARM_PLAN=bootstrap
    else
        [[ "$active_lock" == "$QAAP_PREWARM_EXPECTED_LOCK" ]] || { qaap_prewarm_error 'active writer lock differs from Compose lock'; return 1; }
        [[ "$QAAP_PREWARM_OLD_SHA" != "$new_sha" ]] || QAAP_PREWARM_PLAN=unchanged
        [[ "$QAAP_PREWARM_OLD_SHA" == "$new_sha" ]] || QAAP_PREWARM_PLAN=switch
    fi
}

qaap_prewarm_run() {
    local active_id="$1" image_ref="$2" new_sha="$3" public_host="$4"
    [[ "${QAAP_PREWARM_PLAN:-}" == switch ]] || { qaap_prewarm_error 'run requires a switch plan'; return 1; }
    [[ "$active_id" == "$QAAP_PREWARM_ACTIVE_ID" && "$new_sha" == "$QAAP_PREWARM_NEW_SHA" ]] || { qaap_prewarm_error 'run inputs differ from the validated plan'; return 1; }
    [[ "$public_host" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ && "$public_host" != *..* ]] || { qaap_prewarm_error 'public host is invalid'; return 1; }
    local image_id caddy_id net_row network network_id url candidate_id
    image_id="$(docker image inspect --format '{{.Id}}' "$image_ref")" || { qaap_prewarm_error 'verified image is unavailable'; return 1; }
    [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || { qaap_prewarm_error 'image reference did not resolve to an immutable image ID'; return 1; }
    caddy_id="$(docker compose --profile green ps -q caddy)" || { qaap_prewarm_error 'Caddy container could not be resolved'; return 1; }
    [[ "$caddy_id" =~ ^[0-9a-f]{64}$ ]] || { qaap_prewarm_error 'Caddy identity is ambiguous'; return 1; }
    net_row="$(docker network inspect "${QAAP_PREWARM_PROJECT}_default")" || { qaap_prewarm_error 'default Compose network is unavailable'; return 1; }
    network_id="$(python3 -c 'import json,sys;x=json.load(sys.stdin);assert len(x)==1;print(x[0]["Id"])' <<< "$net_row")" || { qaap_prewarm_error 'default network identity is ambiguous'; return 1; }
    network="${QAAP_PREWARM_PROJECT}_default"
    candidate_id="$(python3 "$REPO_DIR/scripts/qaap-prewarm-candidate.py" --active-id "$active_id" --project "$QAAP_PREWARM_PROJECT" --idle-service "$QAAP_PREWARM_IDLE_SERVICE" --image-id "$image_id")" || { qaap_prewarm_error 'candidate creation failed'; return 1; }
    [[ "$candidate_id" =~ ^[0-9a-f]{64}$ ]] || { qaap_prewarm_error 'candidate ID is invalid'; return 1; }
    url="https://${public_host}/qaap/api/health?probe=ready"
    local -a common=(--active "$active_id" --candidate "$candidate_id" --caddy "$caddy_id" --network "$network" --network-id "$network_id" --project "$QAAP_PREWARM_PROJECT" --old-sha "$QAAP_PREWARM_OLD_SHA" --new-sha "$new_sha" --url "$url" --timeout "$QAAP_PREWARM_TIMEOUT_SECONDS" --journal "$QAAP_PREWARM_JOURNAL")
    if ! python3 "$REPO_DIR/scripts/qaap-prewarm-switch.py" prepare "${common[@]}"; then
        python3 "$REPO_DIR/scripts/qaap-prewarm-switch.py" recover --journal "$QAAP_PREWARM_JOURNAL" >/dev/null 2>&1 || true
        qaap_prewarm_error 'prepare failed; recovery attempted, journal retained if uncertain'
        return 1
    fi
    if ! python3 "$REPO_DIR/scripts/qaap-prewarm-switch.py" commit --journal "$QAAP_PREWARM_JOURNAL"; then
        python3 "$REPO_DIR/scripts/qaap-prewarm-switch.py" recover --journal "$QAAP_PREWARM_JOURNAL" >/dev/null 2>&1 || true
        qaap_prewarm_error 'commit failed; recovery attempted, journal retained if uncertain'
        return 1
    fi
    QAAP_PREWARM_NEW_ID="$candidate_id"
    # Move terminal evidence outside the recovery path; retain it for diagnosis.
    mv -- "$QAAP_PREWARM_JOURNAL" "$QAAP_PREWARM_EVIDENCE" || { qaap_prewarm_error 'switch committed but evidence could not be archived'; return 1; }
}

qaap_prewarm_enabled() {
    local value; value="$(qaap_env_value QAAP_PREWARM_HANDOFF)"
    [[ "$value" == 1 || "$value" == true ]]
}

qaap_env_value() {
    local key="$1" line
    [[ -n ${!key+x} ]] && { printf '%s' "${!key}"; return; }
    [[ -r "$REPO_DIR/.env" ]] || return 0
    line="$(grep -E "^${key}=" "$REPO_DIR/.env" | tail -n 1 | tr -d '\r' || true)"
    line="${line#*=}"; line="$(printf '%s' "$line" | sed -E -e "s/^'(.*)'$/\1/" -e 's/^"(.*)"$/\1/')"
    printf '%s' "$line"
}
