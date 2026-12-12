#!/usr/bin/env bash
# Run by qaap-prewarm-recover.service (and usable by hand): reconcile every interrupted pre-warmed handoff.
# For each <state>/<project>.recovery.json the switch `recover` runs under the project's host lock
# (<project>.lock, the one qaap-vps-update.sh holds for the whole deploy): while a deployment or its
# detached switch worker is alive it exits 75 and nothing is touched. A recovered journal is archived
# as <project>.last-operation.json by the switch itself (under the same lock).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state="${QAAP_PREWARM_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/qaap-deploy/prewarm}"
status=0
shopt -s nullglob
for journal in "$state"/*.recovery.json; do
    base="${journal%.recovery.json}"
    [[ -f "$journal" && ! -L "$journal" ]] || { echo "[qaap-prewarm-recover] skipping unsafe journal path $journal" >&2; status=1; continue; }
    rc=0
    python3 "$here/qaap-prewarm-switch.py" recover --journal "$journal" --lock-file "$base.lock" \
        --archive "$base.last-operation.json" || rc=$?
    case "$rc" in
        0) echo "[qaap-prewarm-recover] recovered $(basename "$journal")" ;;
        75) echo "[qaap-prewarm-recover] a deployment is running; $(basename "$journal") left to it" ;;
        *) echo "[qaap-prewarm-recover] $(basename "$journal") needs attention (exit $rc); journal retained" >&2; status=1 ;;
    esac
done
exit "$status"
