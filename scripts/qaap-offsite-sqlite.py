#!/usr/bin/env python3
"""Consistent copies of the live SQLite databases for scripts/qaap-vps-offsite-backup.sh.

stage <staged-dir> <exclude-file> <state-root>...  copy every database with SQLite's online backup and list the live
                                                   files that the copy replaces, so the snapshot does not hold both
unstage <staged-dir> <restore-root>                put the copies back at their original paths under a restored tree
verify <restore-root>                              check every database the backup listed, damaged headers included
"""
import json
import os
import shutil
import sqlite3
import sys

SUFFIXES = ('.sqlite', '.sqlite3', '.db')
SKIPPED_DIRECTORIES = {'node_modules', '.pnpm-store'}
MAGIC = b'SQLite format 3\x00'
# Written with the copies: what the drill must find, so a copy that no longer looks like a database is not skipped.
MANIFEST = 'qaap-databases.json'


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


def stage(staged, exclude_file, *roots):
    found = []
    copied = failed = 0
    with open(exclude_file, 'w', encoding='utf-8', errors='surrogateescape') as excludes:
        for path in (path for root in roots for path in databases(root)):
            found.append(os.path.abspath(path))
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
    os.makedirs(staged, exist_ok=True)
    with open(os.path.join(staged, MANIFEST), 'w', encoding='ascii') as manifest:
        json.dump(found, manifest)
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
            moved += name != MANIFEST
    if not os.path.exists(os.path.join(root, MANIFEST)):
        sys.exit('[qaap-offsite] FAILED: the snapshot holds no list of databases')
    shutil.rmtree(staged)
    print(f'[qaap-offsite] {moved} databases put back in place')


def verify(root):
    with open(os.path.join(root, MANIFEST), encoding='ascii') as manifest:
        listed = json.load(manifest)
    if not listed:
        sys.exit('[qaap-offsite] FAILED: the backup listed no databases')
    for original in listed:
        path = root + original
        if not is_database(path):
            sys.exit(f'[qaap-offsite] FAILED: missing or damaged database in the copy: {original}')
        connection = sqlite3.connect('file:' + quote(path) + '?mode=ro', uri=True)
        try:
            result = connection.execute('PRAGMA quick_check').fetchone()[0]
        except sqlite3.Error as error:
            result = str(error)
        finally:
            connection.close()
        if result != 'ok':
            sys.exit(f'[qaap-offsite] FAILED: damaged database in the copy: {original}: {result}')
    print(f'[qaap-offsite] {len(listed)} databases checked')


COMMANDS = {'stage': (stage, 3), 'unstage': (unstage, 2), 'verify': (verify, 1)}
if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
    sys.exit(__doc__)
command, expected = COMMANDS[sys.argv[1]]
if len(sys.argv) - 2 < expected or (len(sys.argv) - 2 > expected and command is not stage):
    sys.exit(__doc__)
command(*sys.argv[2:])
