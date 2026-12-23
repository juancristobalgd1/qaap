#!/usr/bin/env bash
# Backup → restore round trip with live SQLite databases. restic is a small stand-in that copies files, so the test
# needs no network and no restic: it checks what is sent, what is left out and what comes back.
set -euo pipefail
SOURCE="$(cd "$(dirname "$0")" && pwd)"
TEST_ROOT="$(mktemp -d -t qaap-offsite-test.XXXXXXXX)"
cleanup() { case "$TEST_ROOT" in */qaap-offsite-test.*) rm -rf -- "$TEST_ROOT" ;; *) exit 2 ;; esac; }
trap cleanup EXIT
fail() { echo "FAILED: $*" >&2; [[ ! -f "$TEST_ROOT/output" ]] || cat "$TEST_ROOT/output" >&2; exit 1; }

STATE="$TEST_ROOT/state"
mkdir -p "$TEST_ROOT/bin" "$STATE/auth/users/ada" "$STATE/workspace/repos/users/ada/shop/node_modules/x"
printf 'KEY=value\n' > "$TEST_ROOT/deploy.env"
printf 'secret' > "$TEST_ROOT/password"
printf 'dep' > "$STATE/workspace/repos/users/ada/shop/node_modules/x/index.js"
printf 'not a database' > "$STATE/auth/users/ada/notes.db"
git -C "$STATE/workspace/repos/users/ada/shop" init -q
# A database in WAL mode with a row that only its WAL holds, kept open by a writer during the backup.
python3 - "$STATE/auth/users/ada/tenant [1]\$x.sqlite" "$TEST_ROOT/ready" "$TEST_ROOT/stop" <<'PY' &
import os, sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA journal_mode=WAL'); db.execute('PRAGMA wal_autocheckpoint=0')
db.execute('CREATE TABLE t (v TEXT)'); db.commit()
db.execute("INSERT INTO t VALUES ('only in the wal')"); db.commit()
open(sys.argv[2], 'w').close()
while not os.path.exists(sys.argv[3]):
    time.sleep(0.05)
PY
WRITER=$!
for _ in $(seq 100); do [[ -f "$TEST_ROOT/ready" ]] && break; sleep 0.1; done
[[ -f "$TEST_ROOT/ready" ]] || fail 'the test writer did not start'

cat > "$TEST_ROOT/bin/restic" <<'MOCK'
#!/usr/bin/env python3
import fnmatch, os, re, shutil, sys
repo = os.environ['RESTIC_REPOSITORY']; args = sys.argv[1:]; command = args[0]
open(repo + '.log', 'a').write(' '.join(args) + '\n')
if command == 'cat':
    sys.exit(0 if os.path.isdir(repo) else 10)
if command == 'init':
    os.mkdir(repo)
elif command == 'backup':
    paths = []; names = []; patterns = []; index = 1
    while index < len(args):
        if args[index] in ('--tag', '--host'): index += 2
        elif args[index] == '--exclude': names.append(args[index + 1]); index += 2
        elif args[index] == '--exclude-file':
            patterns = [re.sub(r'\\(.)', r'\1', line.replace('$$', '$')) for line in open(args[index + 1]).read().splitlines()]; index += 2
        elif args[index].startswith('--'): index += 1
        else: paths.append(args[index]); index += 1
    for root in paths:
        for directory, _, _ in os.walk(root):
            if not any(f'/{name}' in directory for name in names):
                os.makedirs(repo + directory, exist_ok=True)
        entries = [root] if os.path.isfile(root) else [os.path.join(d, f) for d, _, fs in os.walk(root) for f in fs]
        for entry in entries:
            if entry in patterns or any(f'/{name}/' in entry for name in names):
                continue
            os.makedirs(os.path.dirname(repo + entry), exist_ok=True); shutil.copy2(entry, repo + entry)
    sys.exit(int(os.environ.get('TEST_RESTIC_EXIT', '0')))
elif command == 'restore':
    shutil.copytree(repo, args[args.index('--target') + 1], dirs_exist_ok=True)
elif command == 'snapshots':
    print('ID\n--\nabcd1234')
MOCK
printf '#!/usr/bin/env bash\nexit "${TEST_LOCK_EXIT:-0}"\n' > "$TEST_ROOT/bin/flock"
chmod +x "$TEST_ROOT/bin/"*
export PATH="$TEST_ROOT/bin:$PATH" QAAP_BACKUP_OFFSITE_ENV="$TEST_ROOT/missing.env"
export QAAP_OFFSITE_STATE_ROOTS="$STATE/workspace:$STATE/auth" QAAP_OFFSITE_DEPLOY_ENV="$TEST_ROOT/deploy.env" QAAP_OFFSITE_WORK_DIR="$TEST_ROOT/work"
export RESTIC_PASSWORD_FILE="$TEST_ROOT/password"
run() { bash "$SOURCE/qaap-vps-offsite-backup.sh" "$@" > "$TEST_ROOT/output" 2>&1; }

run backup || fail 'an unconfigured server must not fail'
grep -q skipped "$TEST_ROOT/output" || fail 'an unconfigured server must say so'
export RESTIC_REPOSITORY="$TEST_ROOT/repo"

TEST_LOCK_EXIT=1 run backup && fail 'two backups at once must be refused'
RESTIC_PASSWORD_FILE=/nonexistent run backup && fail 'a missing password must fail'
run backup || fail 'backup'
[[ -z "$(find "$RESTIC_REPOSITORY" -path '*/node_modules/*')" ]] || fail 'node_modules must stay out'
[[ -z "$(find "$RESTIC_REPOSITORY" -name '*-wal')" ]] || fail 'live WAL files must stay out'
[[ ! -d "$TEST_ROOT/work/sqlite" && -s "$TEST_ROOT/work/last-success" ]] || fail 'staged copies must be removed and success noted'
grep -q '^forget .*--prune' "$RESTIC_REPOSITORY.log" || fail 'retention'

run restore "$TEST_ROOT/restored" || fail 'restore'
run restore "$TEST_ROOT/restored" && fail 'restore must refuse an existing directory'
python3 - "$TEST_ROOT/restored$STATE/auth/users/ada/tenant [1]\$x.sqlite" <<'PY' || fail 'the row held by the WAL is missing from the copy'
import sqlite3, sys
assert sqlite3.connect(sys.argv[1]).execute('SELECT v FROM t').fetchall() == [('only in the wal',)]
PY
cmp -s "$TEST_ROOT/restored$STATE/auth/users/ada/notes.db" "$STATE/auth/users/ada/notes.db" || fail 'a file that only looks like a database must be kept'
run drill || fail 'drill'
grep -q 'drill passed: .* 1 repositories' "$TEST_ROOT/output" || fail 'drill summary'
[[ -z "$(find "$TEST_ROOT/work" -name 'drill.*')" ]] || fail 'the drill must clean up'
printf 'untouched' > "$TEST_ROOT/victim"
ln -sf "$TEST_ROOT/victim" "$STATE/auth/offsite-backup.json"
run drill || fail 'second drill'
python3 - "$STATE/auth/offsite-backup.json" <<'PY' || fail 'the app must be able to read the dates'
import json, os, sys
status = json.load(open(sys.argv[1]))
assert all(status[key].endswith('Z') for key in ('lastSuccess', 'drillStarted', 'lastDrill')), status
assert status['lastDrill'] >= status['drillStarted'] and os.stat(sys.argv[1]).st_mode & 0o777 == 0o644
PY
[[ "$(cat "$TEST_ROOT/victim")" == untouched ]] || fail 'a link at the status path must not be followed'

rm "$TEST_ROOT/work/last-success"
TEST_RESTIC_EXIT=3 run backup || fail 'files changing during the backup are a warning'
rm "$TEST_ROOT/work/last-success"
TEST_RESTIC_EXIT=1 run backup && fail 'a restic failure must fail the backup'
[[ ! -e "$TEST_ROOT/work/last-success" ]] || fail 'a failed backup must not be noted as done'
# A damaged database in the copy fails the drill.
find "$RESTIC_REPOSITORY" -name 'tenant*.sqlite' -exec python3 -c 'import sys; f = open(sys.argv[1], "r+b"); f.seek(4096); f.write(b"\xff" * 4096)' {} \;
run drill && fail 'a damaged copy must fail the drill'
grep -q 'damaged database in the copy' "$TEST_ROOT/output" || fail 'the drill must name the damaged database'
# So does one that no longer looks like a database at all, and one that is not there.
find "$RESTIC_REPOSITORY" -name 'tenant*.sqlite' -exec python3 -c 'import sys; open(sys.argv[1], "w").close()' {} \;
run drill && fail 'a database with a damaged header must fail the drill'
grep -q 'missing or damaged database' "$TEST_ROOT/output" || fail 'the drill must name the unreadable database'

# Without an override, Docker says where the state is: here, named volumes.
unset QAAP_OFFSITE_STATE_ROOTS
export TEST_VOLUMES="$TEST_ROOT/volumes" TEST_MISSING_MOUNT=''
for volume in workspace auth user worktrees parallel homes; do mkdir -p "$TEST_VOLUMES/$volume"; done
printf 'from a named volume' > "$TEST_VOLUMES/workspace/example"
cat > "$TEST_ROOT/bin/docker" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" != inspect ]]; then [[ -n "${TEST_APP_DOWN:-}" ]] || echo abcdef012345; exit 0; fi
for pair in /workspace:workspace /home/theia/.qaap:auth /home/theia/.theia:user /tmp/qaap-worktrees:worktrees /tmp/qaap-parallel:parallel /home/qaap-tenants:homes; do
    [[ "${pair%%:*}" == "$TEST_MISSING_MOUNT" ]] || echo "${pair%%:*}|$TEST_VOLUMES/${pair##*:}"
done
MOCK
chmod +x "$TEST_ROOT/bin/docker"
run backup || fail 'backup of named volumes'
[[ "$(cat "$RESTIC_REPOSITORY$TEST_VOLUMES/workspace/example")" == 'from a named volume' ]] || fail 'the mounts Docker reports must be backed up'
TEST_MISSING_MOUNT=/home/theia/.qaap run backup && fail 'state without a persistent mount must fail, not be left out'
TEST_APP_DOWN=1 run backup || fail 'with the app stopped, the last known directories are used'
touch "$TEST_ROOT/stop"; wait "$WRITER"
# A deploy stashes every untracked file that is not ignored: the configuration would vanish and the copies stop in silence.
git -C "$SOURCE/.." check-ignore -q .env.backup || fail '.env.backup must be git-ignored'
echo 'qaap-vps-offsite-backup tests passed'
