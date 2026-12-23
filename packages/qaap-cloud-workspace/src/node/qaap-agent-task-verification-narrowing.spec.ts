// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapGenericCommandResult } from './qaap-agent-task-runner';
import { runVerificationScriptsExtracted } from './qaap-agent-task-runner-activity2';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { QAAP_VERIFY_SLOW_SCRIPT_MS, QaapSlowVerificationScripts, resolveNarrowedVerificationScripts } from './qaap-agent-task-verification-narrowing';

describe('qaap-agent-task-verification-narrowing', () => {

    let directory: string;
    let previous: string | undefined;
    let repo: string;

    const write = (file: string, content: unknown): void => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), typeof content === 'string' ? content : JSON.stringify(content));
    };
    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' }).trim();

    beforeEach(() => {
        directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-narrowing-')));
        previous = process.env.QAAP_SQLITE_STORE_PATH;
        process.env.QAAP_SQLITE_STORE_PATH = path.join(directory, 'store.sqlite');
        repo = path.join(directory, 'repo');
        fs.mkdirSync(repo);
        write('package.json', { name: 'root', private: true, workspaces: ['packages/*'], scripts: { test: 'npm run test --workspaces' } });
        write('packages/core/package.json', { name: '@app/core', version: '1.0.0', scripts: { test: 'node -e "console.log(\'ran core\')"' } });
        write('packages/ui/package.json', { name: '@app/ui', version: '1.0.0', dependencies: { '@app/core': '*' }, scripts: { test: 'node -e "console.log(\'ran ui\')"' } });
        write('packages/docs/package.json', { name: '@app/docs', version: '1.0.0', scripts: { test: 'node -e "console.log(\'ran docs\')"' } });
        git('init', '-q');
        git('add', '-A');
        git('commit', '-qm', 'init');
    });

    afterEach(() => {
        if (previous === undefined) {
            delete process.env.QAAP_SQLITE_STORE_PATH;
        } else {
            process.env.QAAP_SQLITE_STORE_PATH = previous;
        }
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    });

    it('selects the affected packages in a form npm runs', () => {
        const variant = resolveNarrowedVerificationScripts({ cwd: repo }, ['test'], ['packages/core/index.js']).get('test')!;
        expect(variant.suffix).to.equal(' -w @app/core -w @app/ui');
        const run = spawnSync(`npm run test${variant.suffix}`, { cwd: repo, shell: true, encoding: 'utf8' });
        expect(run.status, run.stderr).to.equal(0);
        expect(['core', 'ui', 'docs'].map(name => new RegExp(`^ran ${name}$`, 'm').test(run.stdout))).to.deep.equal([true, true, false]);
    }).timeout(30_000);

    it('selects nothing for workspace patterns it does not understand', () => {
        write('package.json', { workspaces: ['packages/{core,ui}'], scripts: { test: 'npm run test --workspaces' } });
        expect(resolveNarrowedVerificationScripts({ cwd: repo }, ['test'], ['packages/core/index.js']).size).to.equal(0);
    });

    it('remembers a slow script for every worktree of the repository until a whole run is quick again', () => {
        const linked = path.join(directory, 'linked');
        git('worktree', 'add', '-q', '--detach', linked);
        new QaapSlowVerificationScripts().record(repo, 'test', QAAP_VERIFY_SLOW_SCRIPT_MS);
        const store = new QaapSlowVerificationScripts();
        expect([store.isSlow(linked, 'test'), store.isSlow(linked, 'lint'), store.isSlow(directory, 'test')]).to.deep.equal([true, false, false]);
        expect(store.isSlow(repo, 'test', Date.now() + 15 * 24 * 60 * 60 * 1000), 'timed again after two weeks').to.equal(false);
        store.record(linked, 'test', 1000);
        expect(store.isSlow(repo, 'test')).to.equal(false);
    });

    describe('running the scripts', () => {

        const OK: QaapGenericCommandResult = { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        const TIMEOUT: QaapGenericCommandResult = { exitCode: 1, stdout: '', stderr: '', timedOut: true };

        async function run(results: Record<string, QaapGenericCommandResult>, slowBefore = false): Promise<{ runs: string[]; limits: number[]; failure?: string; used?: boolean; slowAfter: boolean }> {
            const runs: string[] = [];
            const limits: number[] = [];
            const slow = new QaapSlowVerificationScripts();
            if (slowBefore) {
                slow.record(repo, 'test', QAAP_VERIFY_SLOW_SCRIPT_MS);
            }
            const ctx = {
                isTaskStillRunning: () => true,
                runGenericCommand: async (command: string, _cwd: string, _env: unknown, _id: string, limit: number) => {
                    runs.push(command);
                    limits.push(limit);
                    return results[command] ?? OK;
                },
            } as unknown as QaapAgentTaskRunnerContext;
            const variant = { suffix: ' -w a', packages: ['a'], used: undefined as boolean | undefined };
            const failed = await runVerificationScriptsExtracted(ctx, { id: 't', cwd: repo } as QaapAgentTask, {}, ['build', 'test', 'lint'], Date.now(), new Map([['test', variant]]), slow);
            return { runs, limits, failure: failed?.command, used: variant.used, slowAfter: slow.isSlow(repo, 'test') };
        }

        it('runs the whole script while it is quick', async () => {
            const outcome = await run({});
            expect(outcome.runs).to.deep.equal(['npm run build', 'npm run test', 'npm run lint']);
            expect([outcome.used, outcome.slowAfter, outcome.limits[1]]).to.deep.equal([undefined, false, QAAP_VERIFY_SLOW_SCRIPT_MS]);
            expect(outcome.limits[0], 'a script that cannot be narrowed keeps the whole time limit').to.be.greaterThan(QAAP_VERIFY_SLOW_SCRIPT_MS);
        });

        it('switches to the affected part when the whole run is too slow, and starts there the next time', async () => {
            const first = await run({ 'npm run test': TIMEOUT });
            expect(first.runs).to.deep.equal(['npm run build', 'npm run test', 'npm run test -w a', 'npm run lint']);
            expect([first.failure, first.used, first.slowAfter]).to.deep.equal([undefined, true, true]);
            expect((await run({}, true)).runs).to.deep.equal(['npm run build', 'npm run test -w a', 'npm run lint']);
        });

        it('reports a real failure of either run', async () => {
            const red = { ...OK, exitCode: 1, stdout: '● Board › renders' };
            expect((await run({ 'npm run test': red })).runs, 'a red whole run is not repeated').to.deep.equal(['npm run build', 'npm run test']);
            expect((await run({ 'npm run test -w a': red }, true)).failure).to.equal('npm run test -w a');
        });

        it('does not pass a script whose narrowed run could not start', async () => {
            const outcome = await run({ 'npm run test': TIMEOUT, 'npm run test -w a': { ...OK, exitCode: 1, stderr: 'npm error No workspaces found' } });
            expect(outcome.failure).to.equal('npm run test');
        });
    });
});
