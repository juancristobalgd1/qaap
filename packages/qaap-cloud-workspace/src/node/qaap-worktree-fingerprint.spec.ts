// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFile, execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { captureWorktreeFingerprint, QaapGitReadSync } from './qaap-agent-task-runner-utils2';
import { QaapUntrackedHashCache } from './qaap-untracked-hash-cache';
import { runWorktreeFingerprintAsync, WORKTREE_FINGERPRINT_PREFIX } from './qaap-worktree-fingerprint';

// An empty file, not the null device: git for Windows cannot open that as a configuration file.
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-fingerprint-config-'));
const emptyConfig = path.join(configDir, 'gitconfig');
fs.writeFileSync(emptyConfig, '');
const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig, GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};
const gitRead: QaapGitReadSync = (cwd, args) => spawnSync('git', [...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Windows refuses symbolic links to a process without the privilege; the link states are then left out. */
const symlinks = ((): boolean => {
    try {
        fs.symlinkSync('target', path.join(configDir, 'probe'));
        return true;
    } catch {
        return false;
    }
})();

/** A clock past the racy window, so files written by the test are cacheable. */
const laterCache = (): QaapUntrackedHashCache => new QaapUntrackedHashCache(undefined, () => Date.now() + 60_000);

describe('worktree fingerprint', function (): void {
    // Hundreds of git processes per case, which Windows starts slowly.
    this.timeout(600_000);

    let root: string;
    let dir: string;
    let cache: QaapUntrackedHashCache;
    let calls: string[][];
    let outputBytes: number;

    const countingGitRead: QaapGitReadSync = (cwd, args, maxBuffer) => {
        const result = gitRead(cwd, args, maxBuffer);
        calls.push([...args]);
        outputBytes += result.stdout.length;
        return result;
    };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd: dir, env, stdio: 'pipe' });
    const tryGit = (...args: string[]) => spawnSync('git', args, { cwd: dir, env, stdio: 'pipe' });
    const at = (name: string) => path.join(dir, name);
    const write = (name: string, content: string | Buffer) => {
        fs.mkdirSync(path.dirname(at(name)), { recursive: true });
        fs.writeFileSync(at(name), content);
    };
    const remove = (name: string) => fs.rmSync(at(name), { recursive: true, force: true });
    const link = (target: string, name: string) => symlinks ? fs.symlinkSync(target, at(name)) : write(name, target);
    const init = (name: string): string => {
        const repo = path.join(root, name);
        fs.mkdirSync(repo);
        execFileSync('git', ['init', '-q'], { cwd: repo, env });
        if (symlinks) {
            execFileSync('git', ['config', 'core.symlinks', 'true'], { cwd: repo, env });
        }
        return repo;
    };
    const commit = (message: string) => {
        git('add', '-A');
        git('commit', '-qm', message);
    };

    /** Both formats of the current state. The old one hashes the full patch: it is the oracle. */
    const states: { label: string; oracle: string | undefined; actual: string | undefined }[] = [];
    const snapshot = (label: string) => {
        const oracle = captureWorktreeFingerprint(dir, gitRead, new QaapUntrackedHashCache(), 'old-format');
        const actual = captureWorktreeFingerprint(dir, gitRead, cache);
        expect(captureWorktreeFingerprint(dir, gitRead, new QaapUntrackedHashCache()), `${label}: cache`).to.equal(actual);
        states.push({ label, oracle, actual });
    };
    /** Every pair of states gets the same "changed / not changed" answer as the full patch gives. */
    const expectSameVerdicts = () => {
        for (let i = 0; i < states.length; i++) {
            expect(states[i].actual, states[i].label).to.match(new RegExp(`^${WORKTREE_FINGERPRINT_PREFIX}[0-9a-f]{64}$`));
            for (let j = i + 1; j < states.length; j++) {
                expect(states[i].actual === states[j].actual, `'${states[i].label}' vs '${states[j].label}' changed?`)
                    .to.equal(states[i].oracle === states[j].oracle);
            }
        }
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-fingerprint-'));
        dir = init('repo');
        cache = laterCache();
        calls = [];
        outputBytes = 0;
        states.length = 0;
        write('a.txt', 'one\ntwo\n');
        write('b.txt', 'bee\n');
        write('run.sh', 'echo\n');
        write('bin.dat', Buffer.from([0, 1, 2, 13, 10, 3]));
        link('a.txt', 'link');
    });

    after(() => fs.rmSync(configDir, { recursive: true, force: true }));

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('answers like the full patch for edits, staging, modes, links, deletions and type changes', () => {
        commit('init');
        snapshot('clean');
        write('a.txt', 'one\nTWO\n');
        snapshot('unstaged edit');
        git('add', 'a.txt');
        snapshot('staged edit');
        write('a.txt', 'one\ntwo\n');
        snapshot('staged, worktree put back');
        git('reset', '-q');
        fs.utimesSync(at('a.txt'), new Date(0), new Date(0));
        snapshot('clean, stale index');
        fs.chmodSync(at('run.sh'), 0o755);
        snapshot('mode only');
        git('add', 'run.sh');
        snapshot('mode staged');
        fs.chmodSync(at('run.sh'), 0o644);
        git('reset', '-q');
        write('bin.dat', Buffer.from([0, 9, 9]));
        snapshot('binary edit');
        git('checkout', '-q', 'bin.dat');
        remove('link');
        link('b.txt', 'link');
        snapshot('link retargeted');
        remove('link');
        write('link', 'a.txt');
        snapshot('link became a file');
        git('checkout', '-q', 'link');
        remove('b.txt');
        link('a.txt', 'b.txt');
        snapshot('file became a link');
        remove('b.txt');
        snapshot('deleted');
        git('add', '-A');
        snapshot('deletion staged');
        git('reset', '-q', '--hard');
        git('rm', '-q', '--cached', 'b.txt');
        snapshot('removed from the index only');
        git('reset', '-q');
        write('new.txt', 'new\n');
        snapshot('untracked');
        git('add', '-N', 'new.txt');
        snapshot('intent to add');
        git('add', 'new.txt');
        snapshot('added');
        write('new.txt', 'newer\n');
        snapshot('added then edited');
        git('reset', '-q', '--hard');
        git('update-index', '--assume-unchanged', 'a.txt');
        write('a.txt', 'hidden\n');
        snapshot('assume-unchanged edit');
        git('update-index', '--no-assume-unchanged', 'a.txt');
        snapshot('assume-unchanged lifted');
        git('checkout', '-q', 'a.txt');
        git('config', 'core.filemode', 'false');
        fs.chmodSync(at('run.sh'), 0o755);
        snapshot('mode ignored by configuration');
        expectSameVerdicts();
    });

    it('answers like the full patch for submodules and a conflicted index', () => {
        const sub = init('sub');
        const main = dir;
        dir = sub;
        write('s.txt', 's\n');
        commit('s');
        dir = main;
        git('submodule', '--quiet', 'add', sub, 'mod');
        commit('init');
        snapshot('clean');
        write('mod/s.txt', 'dirty\n');
        snapshot('dirty submodule');
        dir = at('mod');
        commit('moved');
        dir = main;
        snapshot('moved submodule');
        git('add', 'mod');
        snapshot('moved submodule staged');
        git('commit', '-qm', 'bump');
        snapshot('committed');
        git('checkout', '-qb', 'other');
        write('a.txt', 'other\n');
        commit('other');
        git('checkout', '-q', '-');
        write('a.txt', 'mine\n');
        commit('mine');
        snapshot('before the merge');
        tryGit('merge', '-q', 'other');
        snapshot('conflict');
        write('a.txt', 'mine\n');
        snapshot('conflict, content of HEAD');
        write('a.txt', 'resolved\n');
        snapshot('conflict resolved, not added');
        git('add', 'a.txt');
        snapshot('conflict resolved and added');
        expectSameVerdicts();
    });

    for (const [name, setUp] of [
        ['core.autocrlf', () => git('config', 'core.autocrlf', 'true')],
        ['text=auto', () => write('.gitattributes', '* text=auto\n')],
        ['eol attributes', () => write('.gitattributes', '*.txt text eol=lf\nbin.dat text\n')],
        ['a clean filter', () => {
            git('config', 'filter.upper.clean', 'tr a-z A-Z');
            write('.gitattributes', '*.txt filter=upper\n');
        }],
        ['ident', () => write('.gitattributes', '*.txt ident\n')],
    ] as const) {
        it(`answers like the full patch with ${name}`, () => {
            setUp();
            commit('init');
            snapshot('clean');
            write('a.txt', 'one\r\ntwo\r\n');
            snapshot('CRLF rewrite');
            write('a.txt', 'ONE\ntwo\n');
            snapshot('case change');
            write('a.txt', 'one\ntwo\n$Id$\n');
            snapshot('extra line');
            git('add', 'a.txt');
            snapshot('staged');
            write('a.txt', 'one\r\ntwo\r\n$Id: abc $\r\n');
            snapshot('same content, other bytes');
            write('bin.dat', Buffer.from([0, 1, 2, 10, 3]));
            snapshot('binary line ending');
            git('reset', '-q', '--hard');
            snapshot('reset');
            expectSameVerdicts();
        });
    }

    it('answers like the full patch for a committed CRLF file under autocrlf', () => {
        write('a.txt', 'one\r\ntwo\r\n');
        commit('init');
        git('config', 'core.autocrlf', 'true');
        snapshot('clean');
        write('a.txt', 'one\ntwo\n');
        snapshot('to LF');
        write('a.txt', 'one\r\nTWO\r\n');
        snapshot('edit keeping CRLF');
        git('add', 'a.txt');
        snapshot('staged');
        expectSameVerdicts();
    });

    for (const [name, setUp] of [
        ['core.autocrlf=true', () => git('config', 'core.autocrlf', 'true')],
        ['core.autocrlf=input', () => git('config', 'core.autocrlf', 'input')],
        ['text=auto', () => write('.gitattributes', '* text=auto\n')],
        ['text=auto eol=crlf', () => write('.gitattributes', '* text=auto eol=crlf\n')],
        ['eol=crlf', () => write('.gitattributes', '*.txt eol=crlf\n*.dat eol=crlf\n')],
        ['text', () => write('.gitattributes', '* text\n')],
        ['no conversion', () => undefined],
    ] as const) {
        it(`answers like the full patch for line ending rewrites with ${name}`, () => {
            setUp();
            // Looks like text apart from one NUL byte, so git treats it as binary under automatic detection.
            write('looks.dat', 'text\n\0\ntext\n');
            commit('init');
            const rewrite = (label: string, lines: string[], ending: (index: number) => string) => {
                write('a.txt', lines.map((line, index) => line + ending(index)).join(''));
                snapshot(label);
            };
            const endings = (label: string, lines: string[]) => {
                rewrite(`${label}, LF`, lines, () => '\n');
                rewrite(`${label}, CRLF`, lines, () => '\r\n');
                rewrite(`${label}, mixed`, lines, index => index ? '\n' : '\r\n');
                rewrite(`${label}, LF again`, lines, () => '\n');
            };
            snapshot('clean');
            endings('committed lines', ['one', 'two']);
            endings('edited lines', ['one', 'edited']);
            git('add', 'a.txt');
            snapshot('staged');
            endings('staged then rewritten', ['one', 'edited']);
            git('reset', '-q', '--hard');
            for (const [label, content] of [['LF', 'text\n\0\nmore\n'], ['CRLF', 'text\r\n\0\r\nmore\r\n'], ['no NUL', 'text\nmore\n']]) {
                write('looks.dat', content);
                snapshot(`binary look-alike, ${label}`);
            }
            expectSameVerdicts();
        });
    }

    it('answers like the full patch over random edits', () => {
        const names = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
        names.forEach(name => write(name, `${name}\n`));
        commit('init');
        let seed = 7;
        const random = (bound: number) => (seed = (seed * 48271) % 2147483647) % bound;
        for (let step = 0; step < 60; step++) {
            const name = names[random(names.length)];
            const operation = random(8);
            if (operation === 0) {
                write(name, `${random(3)}\n`);
            } else if (operation === 1) {
                write(name, `${name}\n`);
            } else if (operation === 2) {
                remove(name);
            } else if (operation === 3) {
                tryGit('add', name);
            } else if (operation === 4) {
                tryGit('reset', '-q', '--', name);
            } else if (operation === 5 && fs.existsSync(at(name))) {
                fs.chmodSync(at(name), random(2) ? 0o755 : 0o644);
            } else if (operation === 6 && step % 3 === 0) {
                git('commit', '-qm', 'step', '--allow-empty');
            }
            snapshot(`step ${step}`);
        }
        expectSameVerdicts();
    });

    it('builds no patch for plain changes and reads each changed file once', () => {
        const names = Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`);
        names.forEach(name => write(name, 'x\n'.repeat(2000)));
        commit('init');
        names.forEach(name => write(name, 'y\n'.repeat(2000)));
        const patchCalls = () => calls.filter(args => args.includes('--binary'));
        const hashed = () => calls.filter(args => args.includes('hash-object')).reduce((n, args) => n + args.length - args.indexOf('--') - 1, 0);

        const first = captureWorktreeFingerprint(dir, countingGitRead, cache);
        expect(patchCalls()).to.deep.equal([]);
        expect(hashed()).to.equal(300);
        // Object ids, attributes and paths only: a small multiple of the number of files, not of their size (2.4 MB of patch).
        expect(outputBytes).to.be.lessThan(300 * 500);

        calls = [];
        expect(captureWorktreeFingerprint(dir, countingGitRead, cache)).to.equal(first);
        expect(hashed()).to.equal(0);
        expect(calls.length).to.be.at.most(6);
    });

    it('patches only the paths git converts', () => {
        write('.gitattributes', '*.lfs filter=upper\n');
        write('x.lfs', 'a\n');
        git('config', 'filter.upper.clean', 'tr a-z A-Z');
        commit('init');
        write('x.lfs', 'b\n');
        write('a.txt', 'changed\n');
        captureWorktreeFingerprint(dir, countingGitRead, cache);
        const patches = calls.filter(args => args.includes('--binary'));
        expect(patches).to.have.length(1);
        expect(patches[0].slice(patches[0].indexOf('HEAD') + 2)).to.deep.equal(['x.lfs']);
    });

    it('passes no pathspec when every change needs the patch, with the same bytes as when it does', () => {
        write('.gitattributes', '*.txt text=auto\n');
        const names = ['a.txt', 'z.txt', 'C.txt', 'dir/é.txt', 'dir-x.txt', '\uff01.txt', '\u{1f600}.txt'];
        names.forEach(name => write(name, 'x\n'));
        commit('init');
        names.forEach(name => write(name, 'y\n'));
        const patches = () => calls.filter(args => args.includes('--binary'));
        const all = captureWorktreeFingerprint(dir, countingGitRead, cache);
        expect(patches()).to.have.length(1);
        expect(patches()[0]).to.not.include('--literal-pathspecs');
        // The bytes are those of the patches restricted to the paths, in git's byte order.
        const inByteOrder = [...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
        const restricted = inByteOrder.map(name => gitRead(dir, ['--literal-pathspecs', 'diff', '--binary', 'HEAD', '--', name]).stdout).join('');
        expect(gitRead(dir, patches()[0]).stdout).to.equal(restricted);
        write('run.sh', 'edited\n');
        calls = [];
        expect(captureWorktreeFingerprint(dir, countingGitRead, cache)).to.not.equal(all);
        expect(patches()[0]).to.include('--literal-pathspecs').and.not.include('run.sh');
    });

    it('gives the same value off the event loop', async () => {
        commit('init');
        write('a.txt', 'changed\n');
        write('untracked.txt', 'u\n');
        remove('link');
        link('b.txt', 'link');
        // Shaped like the runner's asynchronous reader: a non-zero exit also carries the error.
        const run = (args: readonly string[]) => new Promise<{ status: number; stdout: string; error?: Error }>(resolve => {
            execFile('git', [...args], { cwd: dir, env, encoding: 'utf8' }, (error, stdout) =>
                resolve(error ? { status: Number(error.code), stdout, error } : { status: 0, stdout }));
        });
        for (const baseline of [undefined, 'old-format']) {
            const expected = captureWorktreeFingerprint(dir, gitRead, laterCache(), baseline);
            expect(await runWorktreeFingerprintAsync(dir, run, laterCache(), baseline)).to.equal(expected);
        }
    });

    it('stays correct when a file is written during the read, and for two reads of one worktree at once', async () => {
        commit('init');
        write('a.txt', 'first\n');
        const run = (args: readonly string[]) => Promise.resolve(gitRead(dir, args));
        const caches = laterCache();
        const overtaken = await runWorktreeFingerprintAsync(dir, async args => {
            const result = await run(args);
            if (args.includes('hash-object')) {
                write('a.txt', 'second write, after the hash\n');
            }
            return result;
        }, caches);
        const settled = await runWorktreeFingerprintAsync(dir, run, caches);
        expect(settled).to.not.equal(overtaken);
        expect(settled).to.equal(captureWorktreeFingerprint(dir, gitRead, laterCache()));
        expect(await Promise.all([1, 2].map(() => runWorktreeFingerprintAsync(dir, run, caches)))).to.deep.equal([settled, settled]);
    });

    it('has no verdict when git is missing or times out', async () => {
        commit('init');
        write('a.txt', 'changed\n');
        for (const code of ['ENOENT', 'ETIMEDOUT']) {
            const failed = { status: null, stdout: '', error: Object.assign(new Error(code), { code }) };
            expect(await runWorktreeFingerprintAsync(dir, () => Promise.resolve(failed), laterCache())).to.equal(undefined);
        }
    });

    it('compares a stored old-format baseline in the old format', () => {
        commit('init');
        write('a.txt', 'changed\n');
        const stored = captureWorktreeFingerprint(dir, gitRead, cache, 'old-format')!;
        expect(stored).to.match(/^[0-9a-f]{64}$/);
        expect(captureWorktreeFingerprint(dir, gitRead, cache, stored)).to.equal(stored);
    });

    it('has no verdict for an unborn HEAD or when a git call fails', () => {
        expect(captureWorktreeFingerprint(dir, gitRead, cache)).to.equal(undefined);
        commit('init');
        write('a.txt', 'changed\n');
        for (const failing of ['rev-parse', '--raw', 'check-attr', 'hash-object']) {
            const broken: QaapGitReadSync = (cwd, args, maxBuffer) => args.includes(failing)
                ? gitRead(cwd, ['definitely-not-a-command'], maxBuffer)
                : gitRead(cwd, args, maxBuffer);
            expect(captureWorktreeFingerprint(dir, broken, laterCache()), failing).to.equal(undefined);
        }
    });
});
