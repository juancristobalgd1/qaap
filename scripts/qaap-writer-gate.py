#!/usr/bin/env python3
"""Optional Linux local-filesystem single-writer gate for an isolated rehearsal."""
import fcntl
import math
import os
import stat
import sqlite3
import sys
import time
from urllib.parse import quote


def main() -> int:
    mode = os.environ.get('QAAP_BG_WRITER_MODE', 'prepare').strip().lower()
    lock_path = os.environ.get('QAAP_BG_WRITER_LOCK_PATH', '').strip()
    if mode == 'prepare':
        os.execvp(sys.argv[1], sys.argv[1:])
    if mode != 'promote':
        print('writer promotion refused: QAAP_BG_WRITER_MODE must be prepare or promote', file=sys.stderr)
        return 78
    if not lock_path or not os.path.isabs(lock_path):
        print('writer promotion refused: QAAP_BG_WRITER_LOCK_PATH must be an absolute path', file=sys.stderr)
        return 73
    if len(sys.argv) < 2:
        print('writer gate requires a command', file=sys.stderr)
        return 2
    try:
        before = os.stat(lock_path, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            raise OSError('lock path is not a regular file')
        lock_file = open(lock_path, 'r+b')
        opened = os.fstat(lock_file.fileno())
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise OSError('lock file identity changed while opening')
        timeout = float(os.environ.get('QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS', '30'))
        if not math.isfinite(timeout) or timeout <= 0 or timeout > 300:
            raise ValueError('QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS must be between 0 and 300')
        deadline = time.monotonic() + timeout
        waiting_file = os.environ.get('QAAP_BG_WRITER_WAITING_FILE', '').strip()
        announced_waiting = False
        while True:
            try:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if waiting_file and not announced_waiting:
                    with open(waiting_file, 'x', encoding='utf-8') as signal_file:
                        signal_file.write('waiting\n')
                    announced_waiting = True
                if time.monotonic() >= deadline:
                    raise TimeoutError('timed out waiting for writer lock')
                time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        after = os.stat(lock_path, follow_symlinks=False)
        held = os.fstat(lock_file.fileno())
        if (after.st_dev, after.st_ino) != (before.st_dev, before.st_ino) or \
                (held.st_dev, held.st_ino) != (before.st_dev, before.st_ino) or \
                not stat.S_ISREG(after.st_mode):
            raise OSError('lock file identity changed while acquiring lock')
    except TimeoutError as error:
        print(f'writer promotion refused: {error}', file=sys.stderr)
        return 75
    except OSError as error:
        print(f'writer promotion refused: cannot acquire lock: {error}', file=sys.stderr)
        return 73
    except ValueError as error:
        print(f'writer promotion refused: {error}', file=sys.stderr)
        return 78

    database = os.environ.get('QAAP_BG_WRITER_SCHEMA_DB', '').strip()
    expected = os.environ.get('QAAP_BG_WRITER_SCHEMA_VERSION', '').strip()
    if not database or not expected or not expected.isdecimal():
        print('writer promotion refused: schema database and expected version are required', file=sys.stderr)
        return 78
    try:
        uri = 'file:' + quote(os.path.abspath(database), safe='/') + '?mode=ro'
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
