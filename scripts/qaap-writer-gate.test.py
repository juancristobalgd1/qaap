#!/usr/bin/env python3
"""Exercise the Linux writer gate with real Node processes through its wrapper."""
import os
import pathlib
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest

GATE = pathlib.Path(__file__).with_name('qaap-writer-gate.py')
NODE_CODE = r'''const fs=require('node:fs');const [db,marker,hold,claim]=process.argv.slice(1);const sqlite=require('node:sqlite');const c=new sqlite.DatabaseSync(db);c.exec("UPDATE state SET value=value+1");let changed=0;if(claim==='1'){changed=c.prepare('UPDATE jobs SET claimed=1 WHERE id=1 AND claimed=0').run().changes}fs.appendFileSync(marker,`opened:${changed}\n`);setTimeout(()=>c.close(),Number(hold)*1000);'''


class WriterGateProcessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.node = os.environ.get('QAAP_TEST_NODE') or shutil.which('node')
        if not cls.node:
            raise unittest.SkipTest('Node 22.22.2 is required for writer-gate process tests')
        version = subprocess.run([cls.node, '--version'], check=True, capture_output=True, text=True).stdout.strip()
        major, minor = (int(part) for part in version.lstrip('v').split('.')[:2])
        if (major, minor) < (22, 13):
            raise unittest.SkipTest(f'writer-gate process tests require Node >=22.13.0, got {version}')

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix='qaap-writer-gate-')
        self.root = pathlib.Path(self.temp.name)
        self.db = self.root / 'db special%?#.sqlite'
        with sqlite3.connect(self.db) as connection:
            connection.execute('PRAGMA user_version=7')
            connection.execute('CREATE TABLE jobs (id INTEGER PRIMARY KEY, claimed INTEGER NOT NULL)')
            connection.execute('INSERT INTO jobs VALUES (1, 0)')
            connection.execute('CREATE TABLE state (value INTEGER NOT NULL)')
            connection.execute('INSERT INTO state VALUES (0)')
        self.lock = self.root / 'writer.lock'
        self.lock.touch()  # Explicitly provision the stable inode on the shared test volume.
        self.marker = self.root / 'opened'

    def tearDown(self) -> None:
        self.temp.cleanup()

    def env(self, **extra: str) -> dict[str, str]:
        result = os.environ.copy()
        result.update({'QAAP_BG_WRITER_LOCK_PATH': str(self.lock), 'QAAP_BG_WRITER_SCHEMA_DB': str(self.db),
                       'QAAP_BG_WRITER_SCHEMA_VERSION': '7', 'QAAP_BG_WRITER_MODE': 'promote',
                       'QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS': '2'})
        result.update(extra)
        return result

    def writer(self, hold: int, claim: bool = False) -> list[str]:
        return ['python3', str(GATE), self.node, '-e', NODE_CODE, str(self.db), str(self.marker), str(hold), '1' if claim else '0']

    def wait_for(self, predicate, seconds: float = 4) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(.02)
        self.fail('timed out waiting for process evidence')

    def test_contender_exec_lock_and_single_claim_after_retry(self) -> None:
        first = subprocess.Popen(self.writer(1), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(self.marker.exists)
        second = subprocess.Popen(self.writer(0, claim=True), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        time.sleep(.25)
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0'])
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute('SELECT value FROM state').fetchone()[0], 1)
            self.assertEqual(connection.execute('SELECT claimed FROM jobs').fetchone()[0], 0)
        self.assertEqual(first.wait(timeout=4), 0, first.stderr.read().decode())
        self.assertEqual(second.wait(timeout=4), 0, second.stderr.read().decode())
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0', 'opened:1'])
        # A later promotion attempt can acquire the released inode, but cannot reclaim the row.
        retry = subprocess.run(self.writer(0, claim=True), env=self.env(), capture_output=True, text=True, timeout=5)
        self.assertEqual(retry.returncode, 0, retry.stderr)
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute('SELECT claimed FROM jobs').fetchone()[0], 1)

    def test_process_crash_releases_lock(self) -> None:
        first = subprocess.Popen(self.writer(30), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.wait_for(self.marker.exists)
        first.kill(); first.wait(timeout=3)
        successor = subprocess.run(self.writer(0, claim=True), env=self.env(), timeout=5, capture_output=True, text=True)
        self.assertEqual(successor.returncode, 0, successor.stderr)

    def test_absent_symlink_and_replaced_lock_fail_closed(self) -> None:
        self.lock.unlink()
        absent = subprocess.run(self.writer(0), env=self.env(), capture_output=True, text=True)
        self.assertEqual(absent.returncode, 73); self.assertFalse(self.lock.exists())
        self.lock.touch(); self.lock.unlink(); self.lock.symlink_to(self.root / 'target')
        symlink = subprocess.run(self.writer(0), env=self.env(), capture_output=True, text=True)
        self.assertEqual(symlink.returncode, 73)
        self.lock.unlink(); self.lock.touch()
        self.assertFalse(self.marker.exists())

    def test_replacement_during_wait_fails_closed(self) -> None:
        owner = subprocess.Popen(self.writer(1), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.wait_for(self.marker.exists)
        contender = subprocess.Popen(self.writer(0), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        time.sleep(.2)
        replacement = self.root / 'replacement.lock'; replacement.touch(); os.replace(replacement, self.lock)
        self.assertEqual(owner.wait(timeout=4), 0)
        self.assertEqual(contender.wait(timeout=4), 73, contender.stderr.read().decode())
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0'])

    def test_incompatible_schema_is_read_only_and_timeout_is_bounded(self) -> None:
        with sqlite3.connect(self.db) as connection: before = connection.execute('SELECT * FROM state').fetchall()
        incompatible = subprocess.run(self.writer(0), env=self.env(QAAP_BG_WRITER_SCHEMA_VERSION='8'), capture_output=True, text=True)
        self.assertEqual(incompatible.returncode, 78); self.assertFalse(self.marker.exists())
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute('SELECT * FROM state').fetchall(), before)
            self.assertEqual(connection.execute('PRAGMA user_version').fetchone()[0], 7)
        owner = subprocess.Popen(self.writer(3), env=self.env(QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS='5'), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.wait_for(self.marker.exists)
        timed = subprocess.run(self.writer(0), env=self.env(QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS='0.2'), capture_output=True, text=True, timeout=3)
        self.assertEqual(timed.returncode, 75, timed.stderr)
        owner.kill(); owner.wait(timeout=3)

    def test_non_finite_lock_timeouts_are_rejected(self) -> None:
        for value in ('nan', 'inf', '-inf'):
            with self.subTest(value=value):
                result = subprocess.run(self.writer(0), env=self.env(QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS=value),
                                        capture_output=True, text=True, timeout=3)
                self.assertEqual(result.returncode, 78, result.stderr)
                self.assertIn('must be between 0 and 300', result.stderr)

    def test_wait_signal_is_created_only_after_lock_contention(self) -> None:
        signal = self.root / 'waiting'
        owner = subprocess.Popen(self.writer(1), env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(self.marker.exists)
        contender = subprocess.Popen(self.writer(0), env=self.env(QAAP_BG_WRITER_WAITING_FILE=str(signal)),
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(signal.exists)
        self.assertEqual(signal.read_text(), 'waiting\n')
        self.assertEqual(self.marker.read_text().splitlines(), ['opened:0'])
        self.assertEqual(owner.wait(timeout=4), 0, owner.stderr.read().decode())
        self.assertEqual(contender.wait(timeout=4), 0, contender.stderr.read().decode())


if __name__ == '__main__':
    unittest.main()
