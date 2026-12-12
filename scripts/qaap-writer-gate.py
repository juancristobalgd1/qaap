#!/usr/bin/env python3
"""Optional Linux local-filesystem single-writer gate for an isolated rehearsal."""
import fcntl
import os
import sqlite3
import sys


def main() -> int:
    mode = os.environ.get('QAAP_BG_WRITER_MODE', 'prepare').strip().lower()
    lock_path = os.environ.get('QAAP_BG_WRITER_LOCK_PATH', '').strip()
    if mode == 'prepare':
        os.execvp(sys.argv[1], sys.argv[1:])
    if mode != 'promote':
        print('writer promotion refused: QAAP_BG_WRITER_MODE must be prepare or promote', file=sys.stderr)
        return 78
    if not lock_path:
        print('writer promotion refused: QAAP_BG_WRITER_LOCK_PATH is required', file=sys.stderr)
        return 73
    if len(sys.argv) < 2:
        print('writer gate requires a command', file=sys.stderr)
        return 2
    try:
        # Keep this inode stable and never replace/unlink it while any contender may run.
        lock_file = open(lock_path, 'a+b')
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
    except OSError as error:
        print(f'writer promotion refused: cannot acquire lock: {error}', file=sys.stderr)
        return 73

    database = os.environ.get('QAAP_BG_WRITER_SCHEMA_DB', '').strip()
    expected = os.environ.get('QAAP_BG_WRITER_SCHEMA_VERSION', '').strip()
    if not database or not expected or not expected.isdecimal():
        print('writer promotion refused: schema database and expected version are required', file=sys.stderr)
        return 78
    try:
        uri = 'file:' + database.replace('?', '%3f').replace('#', '%23') + '?mode=ro'
        connection = sqlite3.connect(uri, uri=True, timeout=1)
        try:
            actual = connection.execute('PRAGMA user_version').fetchone()[0]
        finally:
            connection.close()
        if actual != int(expected):
            print(f'writer promotion refused: SQLite schema version {actual}, expected {expected}', file=sys.stderr)
            return 78
    except (OSError, sqlite3.Error) as error:
        print(f'writer promotion refused: schema compatibility check failed: {error}', file=sys.stderr)
        return 78

    # The descriptor (and therefore flock) survives exec and remains held for the writer lifetime.
    os.set_inheritable(lock_file.fileno(), True)
    os.execvp(sys.argv[1], sys.argv[1:])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
