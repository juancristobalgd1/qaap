// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { captureWorktreeFingerprint, QaapGitReadSync, WORKTREE_FINGERPRINT_HASH_BATCH_SIZE } from './qaap-agent-task-runner-utils2';
import {
    TURN_GIT_FINGERPRINT_HEAD_ARGS,
    TURN_GIT_FINGERPRINT_PATCH_ARGS,
    TURN_GIT_FINGERPRINT_UNTRACKED_ARGS,
} from './qaap-agent-turn-context-prefetch';
import { QaapUntrackedHashCache } from './qaap-untracked-hash-cache';

const gitRead: QaapGitReadSync = (cwd, args) => spawnSync('git', [...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The fingerprint as computed before the cache: every untracked file is hashed by git on every call. */
function uncachedFingerprint(cwd: string): string | undefined {
    const run = (args: readonly string[]): string | undefined => {
        const result = gitRead(cwd, args);
        return result.status === 0 && !result.error ? result.stdout : undefined;
    };
    const head = run(TURN_GIT_FINGERPRINT_HEAD_ARGS);
    const diff = run(TURN_GIT_FINGERPRINT_PATCH_ARGS);
    const untracked = run(TURN_GIT_FINGERPRINT_UNTRACKED_ARGS);
    if (head === undefined || diff === undefined || untracked === undefined) {
        return undefined;
    }
    const hash = createHash('sha256');
    hash.update('head\0').update(head).update('\0diff\0').update(diff).update('\0untracked\0');
    const regular: string[] = [];
    for (const relativePath of untracked.split('\0').filter(Boolean)) {
        const absolute = path.resolve(cwd, relativePath);
        const stat = fs.lstatSync(absolute, { bigint: true });
        hash.update(relativePath).update('\0');
        hash.update(`${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`).update('\0');
        if (stat.isFile()) {
            regular.push(relativePath);
        } else if (stat.isSymbolicLink()) {
            hash.update(fs.readlinkSync(absolute)).update('\0');
        }
    }
    for (let offset = 0; offset < regular.length; offset += WORKTREE_FINGERPRINT_HASH_BATCH_SIZE) {
        const hashes = run(['hash-object', '--no-filters', '--', ...regular.slice(offset, offset + WORKTREE_FINGERPRINT_HASH_BATCH_SIZE)]);
        if (hashes === undefined) {
            return undefined;
        }
        hash.update('content\0').update(hashes).update('\0');
    }
    return hash.digest('hex');
}

describe('untracked file hash cache', function (): void {
    this.timeout(30_000);

    let dir: string;
    let hashed: string[];

    const countingGitRead: QaapGitReadSync = (cwd, args, maxBuffer) => {
        if (args[0] === 'hash-object') {
            hashed.push(...args.slice(args.indexOf('--') + 1));
        }
        return gitRead(cwd, args, maxBuffer);
    };
    /** A clock past the racy window, so files written by the test are cacheable. */
    const laterCache = (maxEntries?: number): QaapUntrackedHashCache => new QaapUntrackedHashCache(maxEntries, () => Date.now() + 60_000);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    const write = (name: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    };
    const check = (cache: QaapUntrackedHashCache) => {
        hashed = [];
        // 'old-format' selects the full-patch format this oracle reproduces.
        const actual = captureWorktreeFingerprint(dir, countingGitRead, cache, 'old-format');
        expect(actual).to.be.a('string').and.equal(uncachedFingerprint(dir));
        const current = captureWorktreeFingerprint(dir, gitRead, cache);
        expect(current).to.be.a('string').and.equal(captureWorktreeFingerprint(dir, gitRead, new QaapUntrackedHashCache()));
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-untracked-hash-'));
        hashed = [];
        git('init', '-q');
        write('tracked.txt', 'tracked');
        git('add', '-A');
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    });

    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('hashes only the files that changed since the previous scan', () => {
        const cache = laterCache();
        for (let i = 0; i < 300; i++) {
            write(`out/f${i}.txt`, `file ${i}`);
        }
        check(cache);
        expect(hashed.length).to.equal(300);
        check(cache);
        expect(hashed).to.deep.equal([]);

        write('out/f7.txt', 'changed');
        write('out/new.txt', 'new');
        check(cache);
        expect(hashed).to.have.members(['out/f7.txt', 'out/new.txt']);
    });

    it('rehashes a same size rewrite, a restored mtime and a file replaced by rename', () => {
        const cache = laterCache();
        const file = path.join(dir, 'a.txt');
        write('a.txt', 'aaaa');
        write('b.txt', 'bbbb');
        check(cache);

        const before = fs.statSync(file);
        fs.writeFileSync(file, 'cccc');
        fs.utimesSync(file, before.atime, before.mtime);
        check(cache);
        expect(hashed).to.deep.equal(['a.txt']);

        fs.renameSync(path.join(dir, 'b.txt'), file);
        check(cache);
        expect(hashed).to.deep.equal(['a.txt']);
    });

    it('does not cache a file that was written within the racy window', () => {
        const cache = new QaapUntrackedHashCache();
        write('a.txt', 'aaaa');
        check(cache);
        check(cache);
        expect(hashed).to.deep.equal(['a.txt']);
        write('a.txt', 'bbbb');
        check(cache);
        expect(cache.size).to.equal(0);
    });

    it('handles symlinks, mode changes, deletions and a bounded size', () => {
        const cache = laterCache(3);
        write('a.txt', 'a');
        write('b.txt', 'b');
        fs.symlinkSync('a.txt', path.join(dir, 'link'));
        check(cache);
        fs.chmodSync(path.join(dir, 'a.txt'), 0o755);
        fs.rmSync(path.join(dir, 'link'));
        fs.symlinkSync('b.txt', path.join(dir, 'link'));
        check(cache);
        fs.rmSync(path.join(dir, 'b.txt'));
        check(cache);
        expect(cache.size).to.equal(1);
        for (let i = 0; i < 5; i++) {
            write(`c${i}.txt`, `${i}`);
        }
        check(cache);
        expect(cache.size).to.equal(3);
        check(cache);
        expect(hashed.length).to.equal(3);
    });

    it('returns undefined for a file deleted mid-scan, as before', () => {
        write('a.txt', 'a');
        const deleting: QaapGitReadSync = (cwd, args, maxBuffer) => {
            if (args[0] === 'hash-object') {
                fs.rmSync(path.join(dir, 'a.txt'));
            }
            return gitRead(cwd, args, maxBuffer);
        };
        expect(captureWorktreeFingerprint(dir, deleting, laterCache())).to.equal(undefined);
    });

    it('matches the uncached fingerprint over random edits', () => {
        const cache = laterCache();
        let seed = 7;
        const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
        for (let step = 0; step < 60; step++) {
            const name = `r/${random(12)}.txt`;
            const target = path.join(dir, name);
            const action = random(5);
            if (action === 0) {
                fs.rmSync(target, { force: true });
            } else if (action === 1 && fs.existsSync(target)) {
                fs.renameSync(target, path.join(dir, `r/${random(12)}.txt`));
            } else if (action === 2) {
                git('add', '-A');
            } else {
                write(name, 'x'.repeat(random(4)) + random(3));
            }
            check(cache);
        }
    }).timeout(120_000); // About 420 git processes: close to 30 s on the Windows runners.
});
