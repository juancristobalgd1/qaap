// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { runVerificationScriptOnBaselineExtracted } from './qaap-agent-task-runner-activity2';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';

function git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    }
    return result.stdout.trim();
}

/** The runner's command seam, run through a real shell (what `runGenericCommand` does as the tenant user). */
function shellContext(log: string[]): QaapAgentTaskRunnerContext {
    return {
        runGenericCommand: async (command: string, cwd: string) => {
            log.push(command);
            const result = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', env: { ...process.env, npm_config_loglevel: 'silent' } });
            return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: false };
        },
        appendAndFireOutput: () => undefined,
    } as unknown as QaapAgentTaskRunnerContext;
}

describe('runVerificationScriptOnBaselineExtracted (real git)', function (): void {
    this.timeout(60_000);

    let repo: string;

    beforeEach(function (): void {
        if (process.platform === 'win32' || spawnSync('npm', ['--version']).status !== 0) {
            this.skip();
        }
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-verify-baseline-'));
        git(repo, 'init', '-q');
        git(repo, 'config', 'user.email', 'qa@example.com');
        git(repo, 'config', 'user.name', 'QA');
        git(repo, 'config', 'commit.gpgsign', 'false');
    });

    afterEach(() => {
        if (repo) {
            fs.rmSync(repo, { recursive: true, force: true });
        }
    });

    function commitPackage(testScript: string): string {
        fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: testScript } }));
        git(repo, 'add', '-A');
        git(repo, 'commit', '-q', '-m', `test: ${testScript}`);
        return git(repo, 'rev-parse', 'HEAD');
    }

    const task = (base: string): QaapAgentTask => ({
        id: 'task/1', title: 't', command: 'c', cwd: repo, state: 'running', createdAt: 0, agentId: 'codex', worktreeBaselineHead: base,
    });

    it('returns a red result when the pre-turn commit is already red, and removes its checkout', async () => {
        const base = commitPackage('node -e "process.exit(1)"');
        // The turn later "fixes" nothing relevant: the working tree moves on, the baseline stays red.
        commitPackage('node -e "process.exit(0)"');
        const log: string[] = [];
        const result = await runVerificationScriptOnBaselineExtracted(shellContext(log), task(base), {}, 'test', 30_000);
        expect(result?.exitCode).to.not.equal(0);
        expect(git(repo, 'worktree', 'list').split('\n')).to.have.length(1);
        expect(fs.existsSync(path.join(repo, '.git', 'qaap-verify-baseline', 'task_1'))).to.equal(false);
        expect(log.some(command => command.startsWith('git worktree add --force --detach'))).to.equal(true);
    });

    it('returns a green result when the pre-turn commit was green', async () => {
        const base = commitPackage('node -e "process.exit(0)"');
        commitPackage('node -e "process.exit(1)"');
        const result = await runVerificationScriptOnBaselineExtracted(shellContext([]), task(base), {}, 'test', 30_000);
        expect(result?.exitCode).to.equal(0);
        expect(git(repo, 'worktree', 'list').split('\n')).to.have.length(1);
    });

    it('cannot tell (undefined) for an unknown commit or an unsafe script name', async () => {
        commitPackage('node -e "process.exit(0)"');
        expect(await runVerificationScriptOnBaselineExtracted(shellContext([]), task('b'.repeat(40)), {}, 'test', 30_000)).to.equal(undefined);
        expect(await runVerificationScriptOnBaselineExtracted(shellContext([]), task(git(repo, 'rev-parse', 'HEAD')), {}, 'test; rm -rf /', 30_000))
            .to.equal(undefined);
    });
});
