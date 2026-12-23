#!/usr/bin/env bash
# Encrypted, incremental copy of the Qaap server state on another provider (restic). Run as root on the VPS host.
#
#   qaap-vps-offsite-backup.sh backup            take a snapshot, then apply retention (nightly cron)
#   qaap-vps-offsite-backup.sh drill             restore the latest snapshot into a scratch directory and check it
#   qaap-vps-offsite-backup.sh restore <new-dir> restore the latest snapshot into a directory that does not exist yet
#
# Config: /opt/qaap/.env.backup (chmod 600), see scripts/qaap-vps-backup.env.example. Without RESTIC_REPOSITORY it
# does nothing. Everything is encrypted before it leaves this host with the password in RESTIC_PASSWORD_FILE.
# WITHOUT THAT PASSWORD THE COPIES CANNOT BE READ: keep a second copy of it outside this server.
#
# What it adds to the nightly local archive (qaap-vps-backup.sh):
#   - it survives the loss of this server;
#   - it holds the deployment's .env, whose keys unseal the stored tokens;
#   - each SQLite database is copied with SQLite's own backup, so it is consistent while the app is running.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${QAAP_BACKUP_OFFSITE_ENV:-/opt/qaap/.env.backup}"
if [[ -f "$ENV_FILE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
fi
DEPLOY_ENV="${QAAP_OFFSITE_DEPLOY_ENV:-/opt/qaap/.env}"
WORK_DIR="${QAAP_OFFSITE_WORK_DIR:-/var/lib/qaap-offsite}"
export RESTIC_PASSWORD_FILE="${RESTIC_PASSWORD_FILE:-/root/.qaap-restic-password}"
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-$WORK_DIR/cache}"
STAGED="$WORK_DIR/sqlite"
# Host directories of the last backup, for a night when the app is not running.
ROOTS_FILE="$WORK_DIR/state-roots"
TAG=qaap-state

log() { echo "[qaap-offsite] $(date -u +%FT%TZ) $*"; }
die() { log "FAILED: $*" >&2; exit 1; }

COMMAND="${1:-}"
[[ "$COMMAND" == backup || "$COMMAND" == drill || "$COMMAND" == restore ]] || { sed -n '2,8p' "$0" >&2; exit 2; }
if [[ -z "${RESTIC_REPOSITORY:-}" ]]; then
    log "skipped: no RESTIC_REPOSITORY in $ENV_FILE"
    exit 0
fi
command -v restic >/dev/null || die 'restic is not installed (apt-get install restic)'
[[ -s "$RESTIC_PASSWORD_FILE" ]] || die "no password in $RESTIC_PASSWORD_FILE"
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"
exec 9>"$WORK_DIR/.lock"
flock -n 9 || die 'another offsite backup is running'

# Fills STATE_ROOTS with the host directories behind the app's persistent mounts, whether they are named volumes or bind
# mounts: asked to Docker, so a deployment that keeps its state elsewhere is never backed up as an empty directory.
resolve_state_roots() {
    if [[ -n "${QAAP_OFFSITE_STATE_ROOTS:-}" ]]; then
        IFS=: read -r -a STATE_ROOTS <<< "$QAAP_OFFSITE_STATE_ROOTS"
    else
        local container mounts destination source
        # shellcheck source=scripts/qaap-theia-service.sh
        source "$SCRIPT_DIR/qaap-theia-service.sh"
        container="$(cd "$SCRIPT_DIR/.." && qaap_theia_running | sed -n '1p' | cut -d' ' -f2)"
        if [[ -n "$container" ]]; then
            mounts="$(docker inspect -f '{{range .Mounts}}{{.Destination}}|{{.Source}}{{println}}{{end}}' "$container")"
            STATE_ROOTS=()
            for destination in /workspace /home/theia/.qaap /home/theia/.theia /tmp/qaap-worktrees /tmp/qaap-parallel /home/qaap-tenants; do
                source="$(sed -n "s#^$destination|##p" <<< "$mounts")"
                [[ -n "$source" ]] || die "the app has no persistent mount at $destination"
                STATE_ROOTS+=("$source")
            done
        elif [[ -s "$ROOTS_FILE" ]]; then
            log 'warning: the app is not running; using the directories of the last backup'
            STATE_ROOTS=()
            while IFS= read -r source; do STATE_ROOTS+=("$source"); done < "$ROOTS_FILE"
        else
            die 'the app is not running and there is no earlier backup to tell where its state is'
        fi
    fi
    local root
    for root in "${STATE_ROOTS[@]}"; do
        [[ -d "$root" ]] || die "$root is missing"
    done
    printf '%s\n' "${STATE_ROOTS[@]}" > "$ROOTS_FILE"
}

# The host side of the app's ~/.qaap: second in the list above.
status_directory() { sed -n '2p' "$ROOTS_FILE" 2>/dev/null; }

# Leaves the dates where the app can read them (~/.qaap/offsite-backup.json): it warns the operators when the copies
# stop or a drill does not finish. Written aside and renamed, so a link planted at that path is replaced, not followed.
write_status() {
    local directory="${STATUS_DIR:-}" partial
    [[ -n "$directory" && -d "$directory" ]] || return 0
    partial="$(mktemp "$directory/.offsite-backup.XXXXXX")"
    printf '{"lastSuccess":"%s","drillStarted":"%s","lastDrill":"%s"}\n' "$(cat "$WORK_DIR/last-success" 2>/dev/null)" \
        "$(cat "$WORK_DIR/drill-started" 2>/dev/null)" "$(cat "$WORK_DIR/last-drill" 2>/dev/null)" > "$partial"
    chmod 644 "$partial"
    mv -f -- "$partial" "$directory/offsite-backup.json"
}

# Restores into $1, which must not exist, and puts the consistent databases back in their places.
restore_into() {
    local target="$1"
    [[ ! -e "$target" ]] || die "$target already exists; restore only into a new directory"
    mkdir -p "$target"
    restic restore latest --tag "$TAG" --target "$target" --quiet
    python3 -I "$SCRIPT_DIR/qaap-offsite-sqlite.py" unstage "$target$STAGED" "$target"
}

case "$COMMAND" in
backup)
    resolve_state_roots
    [[ -f "$DEPLOY_ENV" ]] || die "$DEPLOY_ENV is missing"
    # `cat config` fails for a missing repository and for a wrong password or address: only `init` tells them apart,
    # and it refuses to touch a repository that exists.
    restic cat config >/dev/null 2>&1 || restic init >/dev/null || die 'cannot open or create the repository'
    EXCLUDES="$WORK_DIR/live-databases.exclude"
    trap 'rm -rf -- "$STAGED"' EXIT
    rm -rf -- "$STAGED"
    python3 -I "$SCRIPT_DIR/qaap-offsite-sqlite.py" stage "$STAGED" "$EXCLUDES" "${STATE_ROOTS[@]}"
    code=0
    nice -n 10 restic backup "${STATE_ROOTS[@]}" "$DEPLOY_ENV" "$STAGED" --tag "$TAG" --host qaap --quiet \
        --exclude node_modules --exclude '.qaap-agent-storage/cache' --exclude '.pnpm-store' --exclude 'pnpm/store' \
        --exclude-file "$EXCLUDES" || code=$?
    # 3: the snapshot was written, but a file vanished or changed while the app was working. Anything else is a failure.
    [[ "$code" == 0 || "$code" == 3 ]] || die "restic backup exited with $code"
    [[ "$code" == 0 ]] || log 'warning: some files changed while they were read; the snapshot has the rest'
    restic forget --tag "$TAG" --host qaap --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune --quiet
    date -u +%FT%TZ > "$WORK_DIR/last-success"
    STATUS_DIR="$(status_directory)" write_status
    log "snapshot stored: $(restic snapshots --tag "$TAG" --latest 1 --compact | sed -n '3p')"
    ;;
restore)
    [[ -n "${2:-}" ]] || die 'usage: restore <new-dir>'
    restore_into "$2"
    log "restored into $2 (server paths kept below it); nothing on the live deployment was changed"
    ;;
drill)
    date -u +%FT%TZ > "$WORK_DIR/drill-started"
    STATUS_DIR="$(status_directory)" write_status
    SCRATCH="$(mktemp -d "$WORK_DIR/drill.XXXXXX")"
    trap 'rm -rf -- "$SCRATCH"' EXIT
    restic check --read-data-subset=5% --quiet
    restore_into "$SCRATCH/restored"
    [[ -s "$SCRATCH/restored$DEPLOY_ENV" ]] || die 'the restored .env is missing or empty'
    python3 -I "$SCRIPT_DIR/qaap-offsite-sqlite.py" verify "$SCRATCH/restored"
    repos=0
    while IFS= read -r -d '' git_dir; do
        git -c safe.directory='*' --git-dir="$git_dir" rev-parse --verify --quiet HEAD >/dev/null \
            || git -c safe.directory='*' --git-dir="$git_dir" symbolic-ref HEAD >/dev/null || die "unreadable repository in the copy: ${git_dir#"$SCRATCH/restored"}"
        repos=$((repos + 1))
    done < <(find "$SCRATCH/restored" -type d -name .git -prune -print0)
    date -u +%FT%TZ > "$WORK_DIR/last-drill"
    STATUS_DIR="$(status_directory)" write_status
    log "drill passed: $(find "$SCRATCH/restored" -type f | wc -l | tr -d ' ') files, $repos repositories, .env present"
    ;;
esac
