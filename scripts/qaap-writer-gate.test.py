#!/usr/bin/env python3
"""Two real local processes and disposable SQLite exercise for the optional writer gate."""
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import time
import unittest

GATE = pathlib.Path(__file__).with_name('qaap-writer-gate.py')


class WriterGateProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix='qaap-writer-gate-')
        self.root = pathlib.Path(self.temp.name)
        self.db = self.root / 'disposable.sqlite'
        with sqlite3.connect(self.db) as connection:
            connection.execute('PRAGMA user_version=7')
            connection.execute('CREATE TABLE jobs (id INTEGER PRIMARY KEY, claimed INTEGER NOT NULL)')
            connection.execute('INSERT INTO jobs VALUES (1, 0)')
            connection.execute('CREATE TABLE state (value INTEGER NOT NULL)')
            connection.execute('INSERT INTO state VALUES (0)')
        self.lock = self.root / 'writer.lock'
        self.marker = self.root / 'opened'

    def tearDown(self) -> None:
        self.temp.cleanup()

    def env(self, **extra: str) -> dict[str, str]:
        result = os.environ.copy()
        result.update({'QAAP_BG_WRITER_LOCK_PATH': str(self.lock),
                       'QAAP_BG_WRITER_SCHEMA_DB': str(self.db),
                       'QAAP_BG_WRITER_SCHEMA_VERSION': '7',
                       'QAAP_BG_WRITER_MODE': 'promote'})
        result.update(extra)
        return result

    def writer(self, hold: int, claim: bool = False) -> list[str]:
        code = ("import sqlite3,sys,time; p,marker,hold,claim=sys.argv[1],sys.argv[2],int(sys.argv[3]),sys.argv[4]=='1'; "
                "c=sqlite3.connect(p); c.execute('UPDATE state SET value=value+1'); "
                "changed=c.execute('UPDATE jobs SET claimed=1 WHERE id=1 AND claimed=0').rowcount if claim else 0; c.commit(); "
                "open(marker,'a').write('opened:'+str(changed)+'\\n'); time.sleep(hold); c.close()")
        return ['python3', str(GATE), 'python3', '-c', code, str(self.db), str(self.marker), str(hold), '1' if claim else '0']

    def wait_for(self, predicate, seconds: float = 3) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(.02)
        self.fail('timed out waiting for process evidence')

    def test_contender_does_not_open_database_until_successor_and_claim_is_once(self) -> None:
        first = subprocess.Popen(self.writer(1), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(self.marker.exists)
        second = subprocess.Popen(self.writer(0, claim=True), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        time.sleep(.2)
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0'])
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute('SELECT value FROM state').fetchone()[0], 1)
            self.assertEqual(connection.execute('SELECT claimed FROM jobs').fetchone()[0], 0)
        self.assertEqual(first.wait(timeout=4), 0, first.stderr.read().decode())
        self.assertEqual(second.wait(timeout=4), 0, second.stderr.read().decode())
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0', 'opened:1'])
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute('SELECT claimed FROM jobs').fetchone()[0], 1)
            self.assertEqual(connection.execute('SELECT value FROM state').fetchone()[0], 2)

    def test_process_crash_releases_lock(self) -> None:
        first = subprocess.Popen(self.writer(30), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.wait_for(self.marker.exists)
        first.kill()
        first.wait(timeout=3)
        successor = subprocess.run(self.writer(0, claim=True), env=self.env(), timeout=5,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(successor.returncode, 0, successor.stderr)
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0', 'opened:1'])

    def test_incompatible_schema_and_unavailable_lock_fail_closed(self) -> None:
        incompatible = subprocess.run(self.writer(0), env=self.env(QAAP_BG_WRITER_SCHEMA_VERSION='8'),
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(incompatible.returncode, 78)
        self.assertFalse(self.marker.exists())
        no_lock = subprocess.run(self.writer(0), env=self.env(QAAP_BG_WRITER_LOCK_PATH=str(self.root / 'missing' / 'lock')),
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(no_lock.returncode, 73)
        self.assertFalse(self.marker.exists())


if __name__ == '__main__':
    unittest.main()
