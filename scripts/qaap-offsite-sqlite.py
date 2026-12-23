#!/usr/bin/env python3
"""Consistent copies of the live SQLite databases for scripts/qaap-vps-offsite-backup.sh.

stage <state-root> <staged-dir> <exclude-file>  copy every database with SQLite's online backup and list the live
                                                files that the copy replaces, so the snapshot does not hold both
unstage <staged-dir> <restore-root>             put the copies back at their original paths under a restored tree
verify <state-root>                             open every database of a restored tree and check it
"""
import os
import shutil
import sqlite3
import sys

SUFFIXES = ('.sqlite', '.sqlite3', '.db')
SKIPPED_DIRECTORIES = {'node_modules', '.pnpm-store'}
MAGIC = b'SQLite format 3\x00'


def databases(root):
    for directory, names, files in os.walk(root):
        names[:] = [name for name in names if name not in SKIPPED_DIRECTORIES
                    and not (name == 'cache' and os.path.basename(directory) == '.qaap-agent-storage')
                    and not (name == 'store' and os.path.basename(directory) == 'pnpm')]
        for name in files:
            path = os.path.join(directory, name)
            if name.endswith(SUFFIXES) and not os.path.islink(path) and is_database(path):
                yield path


def is_database(path):
    try:
        with open(path, 'rb') as file:
            return file.read(16) == MAGIC
    except OSError:
        return False


def escape_pattern(path):
    # restic reads the exclude file as glob patterns and expands $VARIABLES in it.
    for character in ('\\', '*', '?', '['):
        path = path.replace(character, '\\' + character)
    return path.replace('$', '$$')


def stage(root, staged, exclude_file):
    copied = failed = 0
    with open(exclude_file, 'w', encoding='utf-8', errors='surrogateescape') as excludes:
        for path in databases(root):
            target = staged + os.path.abspath(path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            try:
                source = sqlite3.connect('file:' + quote(path) + '?mode=ro', uri=True, timeout=30)
                try:
                    copy = sqlite3.connect(target)
                    try:
                        source.backup(copy, pages=2000)
                    finally:
                        copy.close()
                finally:
                    source.close()
                info = os.stat(path)
                os.chown(target, info.st_uid, info.st_gid)
                os.chmod(target, info.st_mode & 0o7777)
            except (sqlite3.Error, OSError) as error:
                # The live file stays in the snapshot: a copy that may need recovery is better than none.
                failed += 1
                if os.path.exists(target):
                    os.remove(target)
                print(f'[qaap-offsite] warning: {os.path.basename(path)} copied as a plain file ({type(error).__name__})')
                continue
            copied += 1
            for suffix in ('', '-wal', '-shm'):
                excludes.write(escape_pattern(os.path.abspath(path)) + suffix + '\n')
    print(f'[qaap-offsite] {copied} databases copied consistently, {failed} as plain files')


def quote(path):
    from urllib.parse import quote as url_quote
    return url_quote(path, errors='surrogateescape')


def unstage(staged, root):
    moved = 0
    for directory, _, files in os.walk(staged):
        for name in files:
            source = os.path.join(directory, name)
            target = os.path.join(root, os.path.relpath(source, staged))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.move(source, target)
            moved += 1
    if moved == 0:
        sys.exit('[qaap-offsite] FAILED: the snapshot holds no databases')
    shutil.rmtree(staged)
    print(f'[qaap-offsite] {moved} databases put back in place')


def verify(root):
    checked = 0
    for path in databases(root):
        connection = sqlite3.connect('file:' + quote(path) + '?mode=ro', uri=True)
        try:
            result = connection.execute('PRAGMA quick_check').fetchone()[0]
        except sqlite3.Error as error:
            result = str(error)
        finally:
            connection.close()
        if result != 'ok':
            sys.exit(f'[qaap-offsite] FAILED: damaged database in the copy: {os.path.relpath(path, root)}: {result}')
        checked += 1
    if checked == 0:
        sys.exit('[qaap-offsite] FAILED: no databases in the restored copy')
    print(f'[qaap-offsite] {checked} databases checked')


COMMANDS = {'stage': (stage, 3), 'unstage': (unstage, 2), 'verify': (verify, 1)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS or len(sys.argv) - 2 != COMMANDS[sys.argv[1]][1]:
    sys.exit(__doc__)
COMMANDS[sys.argv[1]][0](*sys.argv[2:])
