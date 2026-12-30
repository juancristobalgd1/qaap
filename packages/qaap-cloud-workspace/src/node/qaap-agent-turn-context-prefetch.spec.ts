// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFile, execFileSync, spawnSync, SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    buildTurnGitPrefetchCalls,
    prefetchTurnContext,
    takePrefetchedOr,
    TURN_PREFETCH_GIT_MAX_BUFFER,
    TurnContextPrefetchCache,
    turnPrefetchKey,
    type TurnPrefetchCall,
    type TurnPrefetchResult,
} from './qaap-agent-turn-context-prefetch';
import { qaapGitReadEnv } from './qaap-child-process-env';
import { captureWorktreeFingerprint, captureWorktreeStatus, QaapGitReadSync, readGitStatusSnapshot } from './qaap-agent-task-runner-utils2';
import { buildRelevantFilesRgArgs, QaapReadProcessSync, readRelevantFiles } from './qaap-agent-task-runner-utils3';

function syncReturn(status: number | null, stdout: string): SpawnSyncReturns<string> {
    return { pid: 0, output: [null, stdout, ''], stdout, stderr: '', status, signal: null } as unknown as SpawnSyncReturns<string>;
}

/** Async run with the same argv, cwd, environment and buffer limit as the synchronous git reader. */
function runGitAsync(call: TurnPrefetchCall): Promise<TurnPrefetchResult> {
    return new Promise<TurnPrefetchResult>(resolve => {
        execFile('git', [...call.args], { cwd: call.cwd, encoding: 'utf8', timeout: 4000, maxBuffer: call.maxBuffer, env: qaapGitReadEnv() }, (error, stdout, stderr) => {
            if (!error) {
                resolve({ status: 0, stdout, stderr });
                return;
            }
            const code = (error as NodeJS.ErrnoException).code;
            resolve({ status: typeof code === 'number' ? code : null, stdout, stderr, error });
        });
    });
}

/** The synchronous git reader the turn used before the prefetch existed, minus the tenant wrapping. */
const plainGitRead: QaapGitReadSync = (cwd, args, maxBuffer = TURN_PREFETCH_GIT_MAX_BUFFER) => spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: 4000,
    maxBuffer,
    env: qaapGitReadEnv(),
});

function git(cwd: string, args: string[]): void {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
}

describe('turn-context prefetch cache', () => {

    it('hands a stored value out once and never again', () => {
        const cache = new TurnContextPrefetchCache();
        cache.put('k', { status: 0, stdout: 'x', stderr: '' });
        expect(cache.take('k')?.stdout).to.equal('x');
        expect(cache.take('k')).to.equal(undefined);
    });

    it('does not return a value after its time to live', () => {
        let clock = 1_000;
        const cache = new TurnContextPrefetchCache(() => clock, 64, 30_000);
        cache.put('k', { status: 0, stdout: 'x', stderr: '' });
        clock += 29_999;
        expect(cache.take('k')).to.not.equal(undefined);
        cache.put('k', { status: 0, stdout: 'y', stderr: '' });
        clock += 30_000;
        expect(cache.take('k')).to.equal(undefined);
    });

    it('keeps at most maxEntries values and evicts the oldest first', () => {
        const cache = new TurnContextPrefetchCache(() => 0, 2, 30_000);
        cache.put('a', { status: 0, stdout: 'a', stderr: '' });
        cache.put('b', { status: 0, stdout: 'b', stderr: '' });
        cache.put('c', { status: 0, stdout: 'c', stderr: '' });
        expect(cache.size).to.equal(2);
        expect(cache.take('a')).to.equal(undefined);
        expect(cache.take('c')?.stdout).to.equal('c');
    });

    it('falls back to the synchronous read when nothing was prefetched', () => {
        const cache = new TurnContextPrefetchCache();
        const call: TurnPrefetchCall = { kind: 'git', cwd: os.tmpdir(), file: 'git', args: ['status'], maxBuffer: 10 };
        const fallback = syncReturn(0, 'from sync');
        expect(takePrefetchedOr(call, () => fallback, cache)).to.equal(fallback);
    });

    it('keys a call by its resolved directory, arguments and buffer limit', () => {
        const base: TurnPrefetchCall = { kind: 'git', cwd: path.join(os.tmpdir(), 'repo'), file: 'git', args: ['status'], maxBuffer: 10 };
        expect(turnPrefetchKey({ ...base, cwd: `${base.cwd}${path.sep}` })).to.equal(turnPrefetchKey(base));
        expect(turnPrefetchKey({ ...base, args: ['status', '-s'] })).to.not.equal(turnPrefetchKey(base));
        expect(turnPrefetchKey({ ...base, maxBuffer: 11 })).to.not.equal(turnPrefetchKey(base));
        expect(turnPrefetchKey({ ...base, kind: 'process' })).to.not.equal(turnPrefetchKey(base));
    });
});

describe('turn-context prefetch timing', () => {

    it('starts every call before any of them finishes', async () => {
        const events: string[] = [];
        const calls: TurnPrefetchCall[] = ['a', 'b', 'c'].map(name => ({ kind: 'git', cwd: os.tmpdir(), file: 'git', args: [name], maxBuffer: 10 }));
        await prefetchTurnContext({
            calls,
            cache: new TurnContextPrefetchCache(),
            run: call => {
                events.push(`start:${call.args[0]}`);
                return new Promise<TurnPrefetchResult>(resolve => setTimeout(() => {
                    events.push(`end:${call.args[0]}`);
                    resolve({ status: 0, stdout: '', stderr: '' });
                }, 20));
            },
        });
        expect(events.slice(0, 3)).to.have.members(['start:a', 'start:b', 'start:c']);
        expect(events.slice(3)).to.have.members(['end:a', 'end:b', 'end:c']);
    });

    it('returns at the deadline when a call hangs, and discards the batch so the turn falls back', async () => {
        const cache = new TurnContextPrefetchCache();
        const call: TurnPrefetchCall = { kind: 'git', cwd: os.tmpdir(), file: 'git', args: ['hang'], maxBuffer: 10 };
        const started = Date.now();
        await prefetchTurnContext({
            calls: [call],
            cache,
            timeoutMs: 30,
            run: () => new Promise<TurnPrefetchResult>(resolve => setTimeout(() => resolve({ status: 0, stdout: 'late', stderr: '' }), 150)),
        });
        expect(Date.now() - started).to.be.lessThan(120);
        const fallback = syncReturn(0, 'sync');
        expect(takePrefetchedOr(call, () => fallback, cache)).to.equal(fallback);
        // The late result must not reappear after the deadline either.
        await new Promise<void>(resolve => setTimeout(resolve, 200));
        expect(cache.size).to.equal(0);
    });

    it('stores a failed call as a failed result, so the reader reproduces its own failure path', async () => {
        const cache = new TurnContextPrefetchCache();
        const call: TurnPrefetchCall = { kind: 'process', cwd: os.tmpdir(), file: 'rg', args: ['x'], maxBuffer: 10 };
        await prefetchTurnContext({ calls: [call], cache, run: () => Promise.reject(new Error('ENOENT')) });
        const hit = takePrefetchedOr(call, () => syncReturn(0, 'sync'), cache);
        expect(hit.status).to.equal(null);
        expect(hit.error?.message).to.equal('ENOENT');
    });
});

describe('turn-context prefetch equivalence', () => {

    const repos: string[] = [];

    function makeRepo(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-turn-prefetch-'));
        repos.push(dir);
        git(dir, ['init', '-q']);
        // Git for Windows turns line ending conversion on system-wide, which changes which reads a fingerprint makes.
        git(dir, ['config', 'core.autocrlf', 'false']);
        fs.writeFileSync(path.join(dir, 'tracked.txt'), 'one\n');
        git(dir, ['add', 'tracked.txt']);
        git(dir, ['-c', 'user.name=Qaap Test', '-c', 'user.email=qaap-test@example.invalid', 'commit', '-q', '-m', 'init']);
        fs.writeFileSync(path.join(dir, 'tracked.txt'), 'two\n');
        fs.writeFileSync(path.join(dir, 'untracked.txt'), 'new\n');
        return dir;
    }

    after(() => {
        for (const dir of repos) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('gives the same git context with the prefetch as without it, and the prefetched calls do not run again', async function (): Promise<void> {
        this.timeout(20_000);
        const dir = makeRepo();
        const expectedStatus = readGitStatusSnapshot(dir, plainGitRead);
        const expectedBaseline = captureWorktreeStatus(dir, plainGitRead);
        const expectedFingerprint = captureWorktreeFingerprint(dir, plainGitRead);

        const cache = new TurnContextPrefetchCache();
        await prefetchTurnContext({ calls: buildTurnGitPrefetchCalls(dir), run: runGitAsync, cache });

        let syncReads = 0;
        const prefetchedGitRead: QaapGitReadSync = (cwd, args, maxBuffer) => {
            const call: TurnPrefetchCall = { kind: 'git', cwd, file: 'git', args, maxBuffer: maxBuffer ?? TURN_PREFETCH_GIT_MAX_BUFFER };
            return takePrefetchedOr(call, () => {
                syncReads++;
                return plainGitRead(cwd, args, maxBuffer);
            }, cache);
        };

        expect(readGitStatusSnapshot(dir, prefetchedGitRead)).to.equal(expectedStatus);
        expect(captureWorktreeStatus(dir, prefetchedGitRead)).to.equal(expectedBaseline);
        expect(syncReads).to.equal(0);
        // What the fingerprint hashes depends on the listings, so those reads stay synchronous here (the pre-spawn
        // step makes them off the event loop): core.autocrlf, the attributes of the changed file and one hash-object.
        expect(captureWorktreeFingerprint(dir, prefetchedGitRead)).to.equal(expectedFingerprint);
        expect(syncReads).to.equal(3);
    });

    it('leaves out reads that got no answer, except hints and repeated timeouts', async () => {
        const lost: TurnPrefetchResult = { status: 255, stdout: '', stderr: 'lost', error: new Error('lost') };
        const timeout: TurnPrefetchResult = { status: null, stdout: '', stderr: '', error: Object.assign(new Error('late'), { killed: true }) }; // eslint-disable-line no-null/no-null
        const kept = async (result: TurnPrefetchResult): Promise<string[]> => {
            const cache = new TurnContextPrefetchCache();
            const calls: TurnPrefetchCall[] = [...buildTurnGitPrefetchCalls('/project'), { kind: 'process', cwd: '/project', file: 'rg', args: ['x'], maxBuffer: 1 }];
            await prefetchTurnContext({ calls, cache, run: async () => result });
            return calls.filter(call => cache.take(turnPrefetchKey(call))).map(call => [call.file, ...call.args].join(' '));
        };
        const hints = ['git rev-parse --abbrev-ref HEAD', 'git log --oneline -5', 'rg x'];
        expect(await kept(lost)).to.deep.equal(hints);
        const afterTimeout = await kept(timeout);
        expect(afterTimeout).to.include.members(hints);
        expect(afterTimeout).to.not.include('git status --porcelain -z --untracked-files=all');
        expect(afterTimeout).to.not.include('git rev-parse --verify --quiet HEAD^{commit}');
        // An exit code of git is an answer: no commit yet, not a repository.
        for (const status of [0, 1, 128]) {
            expect(await kept({ status, stdout: '', stderr: '' })).to.have.length(buildTurnGitPrefetchCalls('/project').length + 1);
        }
    });

    it('gives the same relevant-files hint with the prefetched search, which the reader then does not run again', async function (): Promise<void> {
        const rgArgs = buildRelevantFilesRgArgs('widget');
        if (!rgArgs) {
            // Retrieval switched off (QAAP_AGENT_RETRIEVAL=0): the reader runs no search at all.
            this.skip();
            return;
        }
        const rgOutput = 'src/widget.ts:4\nsrc/other.ts:1\n';
        const expected = readRelevantFiles('/project', 'widget', () => syncReturn(0, rgOutput));
        expect(expected).to.be.a('string');

        const cache = new TurnContextPrefetchCache();
        await prefetchTurnContext({
            calls: [{ kind: 'process', cwd: '/project', file: 'rg', args: rgArgs, maxBuffer: 4 * 1024 * 1024 }],
            cache,
            run: () => Promise.resolve({ status: 0, stdout: rgOutput, stderr: '' }),
        });
        let syncRuns = 0;
        const readerWithPrefetch: QaapReadProcessSync = (cwd, file, args, maxBuffer) => takePrefetchedOr(
            { kind: 'process', cwd, file, args, maxBuffer },
            () => {
                syncRuns++;
                return syncReturn(0, rgOutput);
            },
            cache,
        );
        expect(readRelevantFiles('/project', 'widget', readerWithPrefetch)).to.equal(expected);
        expect(syncRuns).to.equal(0);
    });
});
