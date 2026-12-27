// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { spawnSync, type ChildProcess } from 'child_process';
import { enforceAgentTaskChangeScopeLimitExtracted } from './qaap-agent-task-runner-timeline2';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { QaapAgentTask, QaapAgentTaskVerification } from '../common/qaap-agent-task';

type ScriptRun = { command: string; result: { exitCode: number; stdout: string; stderr: string; timedOut: boolean } } | undefined;

class TestableQaapAgentTaskRunner extends QaapAgentTaskRunner {
    public runVerify(task: QaapAgentTask): Promise<QaapAgentTaskVerification | undefined> {
        return this.verifySuccessfulAgentTask(task);
    }
    public runGate(task: QaapAgentTask, exitCode: number | undefined): Promise<void> {
        return this.finishSuccessfulTaskAfterVerification(task, exitCode);
    }
    public releaseGateSlot(): void {
        this.releaseVerificationPass();
    }
    public worktreeFingerprint(cwd: string): string | undefined {
        return this.captureWorktreeFingerprint(cwd);
    }
    public worktreeStatus(cwd: string): string | undefined {
        return this.captureWorktreeStatus(cwd);
    }
    public worktreeBaseline(cwd: string): Pick<QaapAgentTask, 'worktreeBaselineFingerprint' | 'worktreeBaselineStatus'> {
        return this.captureWorktreeBaseline(cwd);
    }
    public hasTaskEdits(task: QaapAgentTask): Promise<boolean> {
        return this.hasEditedFilesForVerification(task, {});
    }
    public residualProcessGroupReaps = 0;
    public override reapAgentProcessGroupAfterExit(_child: ChildProcess): void {
        this.residualProcessGroupReaps++;
    }
}

const TASK: QaapAgentTask = {
    id: 't1',
    title: 'edit files',
    command: 'qaiq --prompt "do work"',
    cwd: '/repo',
    state: 'running',
    createdAt: 0,
    agentId: 'qaiq',
};

/**
 * Build a runner whose environment/edit/script probes all succeed, so `verifySuccessfulAgentTask`
 * exercises its real loop. `runVerificationScripts` and `runAgentVerificationFixTurn` are the seams
 * each test drives; `fixTurns` counts how many agent fix turns the loop spawned.
 */
function makeRunner(overrides: Partial<Record<string, unknown>> = {}): { runner: TestableQaapAgentTaskRunner; fixTurns: () => number } {
    const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
    let fixTurns = 0;
    Object.assign(runner, {
        isQaiqRunner: () => true,
        buildChildEnv: () => ({}),
        hasEditedFilesForVerification: async () => true,
        resolveVerificationScriptsForCwd: async () => ['build'],
        isTaskStillRunning: () => true,
        summarizeVerificationFailure: (command: string) => `summary for ${command}`,
        runVerificationScripts: async (): Promise<ScriptRun> => undefined,
        runAgentVerificationFixTurn: async () => {
            fixTurns++;
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        },
        ...overrides,
    });
    return { runner, fixTurns: () => fixTurns };
}

const failure = (command = 'npm run build'): ScriptRun => ({
    command,
    result: { exitCode: 1, stdout: 'boom', stderr: '', timedOut: false },
});

describe('QaapAgentTaskRunner self-verification loop', () => {

    it('passes on the first run with no fix turns', async () => {
        const { runner, fixTurns } = makeRunner();
        const result = await runner.runVerify(TASK);
        expect(result).to.deep.include({ status: 'passed', attempts: 0 });
        expect(fixTurns()).to.equal(0);
    });

    it('skips build/test verification scripts when the task only edited markdown/docs files', async () => {
        let scriptRuns = 0;
        const { runner } = makeRunner({
            listWorktreeChanges: () => [
                { path: 'dirty-before-task.ts', untracked: false },
                { path: 'TEST-E2E-FO.md', untracked: true },
            ],
            changedSensitiveFiles: () => [],
            runVerificationScripts: async (): Promise<ScriptRun> => {
                scriptRuns++;
                return undefined;
            },
        });
        const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: ['dirty-before-task.ts'] });
        expect(result).to.equal(undefined);
        expect(scriptRuns).to.equal(0);
    });

    it('skips scripts when the agent committed its markdown-only edit (clean git status after the commit)', async () => {
        let scriptRuns = 0;
        let envSeen: NodeJS.ProcessEnv | undefined;
        const { runner } = makeRunner({
            listWorktreeChanges: () => [],
            listCommittedPathsSinceBaseline: () => ['TEST-CICLO-FO-2.md'],
            changedSensitiveFiles: () => [],
            runVerificationScripts: async (_task: unknown, env: NodeJS.ProcessEnv): Promise<ScriptRun> => {
                scriptRuns++;
                envSeen = env;
                return undefined;
            },
        });
        const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: [] });
        expect(result).to.equal(undefined);
        expect(scriptRuns).to.equal(0);
        expect(envSeen).to.equal(undefined);
    });

    it('still runs scripts (with CI=1) when the agent committed a code change', async () => {
        let envSeen: NodeJS.ProcessEnv | undefined;
        const { runner } = makeRunner({
            listWorktreeChanges: () => [],
            listCommittedPathsSinceBaseline: () => ['NOTES.md', 'src/app.ts'],
            changedSensitiveFiles: () => [],
            runVerificationScripts: async (_task: unknown, env: NodeJS.ProcessEnv): Promise<ScriptRun> => {
                envSeen = env;
                return undefined;
            },
        });
        const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: [] });
        expect(result).to.deep.include({ status: 'passed', attempts: 0 });
        expect(envSeen?.CI).to.equal('1');
    });

    it('still runs verification when a code file is edited alongside markdown files', async () => {
        let scriptRuns = 0;
        const { runner } = makeRunner({
            listWorktreeChanges: () => [
                { path: 'TEST-E2E-FO.md', untracked: true },
                { path: 'src/app.ts', untracked: false },
            ],
            changedSensitiveFiles: () => [],
            runVerificationScripts: async (): Promise<ScriptRun> => {
                scriptRuns++;
                return undefined;
            },
        });
        const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: [] });
        expect(result).to.deep.include({ status: 'passed', attempts: 0 });
        expect(scriptRuns).to.equal(1);
    });

    it('runs one fix turn then passes when the first check fails', async () => {
        let scriptCalls = 0;
        const { runner, fixTurns } = makeRunner({
            runVerificationScripts: async (): Promise<ScriptRun> => {
                scriptCalls++;
                return scriptCalls === 1 ? failure() : undefined;
            },
        });
        const result = await runner.runVerify(TASK);
        expect(result).to.deep.include({ status: 'passed', attempts: 1 });
        expect(fixTurns()).to.equal(1);
    });

    it('pauses automatic verification fixes when more than five task-owned files changed', async () => {
        const previousLimit = process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES;
        process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES = '5';
        try {
        const changedFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];
        const currentChanges = changedFiles.map(filePath => ({ path: filePath, untracked: false }));
        const { runner, fixTurns } = makeRunner({
            listWorktreeChanges: () => currentChanges,
        });
        const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: ['src/preexisting.ts'] });
        expect(result).to.deep.include({ status: 'failed', command: 'Qaap change-scope limit', attempts: 0 });
        expect(result && 'summary' in result ? result.summary : '').to.contain('scope limit of 5 changed files');
        expect(fixTurns()).to.equal(0);
        } finally {
            if (previousLimit === undefined) {
                delete process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES;
            } else {
                process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES = previousLimit;
            }
        }
    });

    it('keeps the change-scope cap off unless QAAP_AGENT_TASK_MAX_CHANGED_FILES is set', async () => {
        const previousLimit = process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES;
        delete process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES;
        try {
            const changes = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts']
                .map(filePath => ({ path: filePath, untracked: false }));
            const { runner } = makeRunner({ listWorktreeChanges: () => changes });
            const result = await runner.runVerify({ ...TASK, worktreeBaselinePaths: [] });
            expect(result && 'command' in result ? result.command : undefined).to.not.equal('Qaap change-scope limit');
        } finally {
            if (previousLimit !== undefined) {
                process.env.QAAP_AGENT_TASK_MAX_CHANGED_FILES = previousLimit;
            }
        }
    });

    it('stops a live agent process when its task crosses the five-file cap', () => {
        const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];
        const events: unknown[] = [];
        const output: string[] = [];
        let killOptions: { readonly escalateAfterMs?: number } | undefined;
        const runningTask = { ...TASK, worktreeBaselinePaths: ['src/preexisting.ts'] };
        const child = new EventEmitter() as ChildProcess;
        const ctx = {
            tasks: new Map([[runningTask.id, runningTask]]),
            listWorktreeChanges: () => files.map(filePath => ({ path: filePath, untracked: false })),
            persist: async () => undefined,
            onDidChangeTaskEmitter: { fire: (event: unknown) => { events.push(event); } },
            appendAndFireOutput: (_taskId: string, chunk: string) => { output.push(chunk); },
            killAgentProcessTree: (_child: ChildProcess, options?: { readonly escalateAfterMs?: number }) => {
                killOptions = options;
            },
        } as unknown as QaapAgentTaskRunnerContext;

        const stopped = enforceAgentTaskChangeScopeLimitExtracted(
            ctx,
            runningTask.id,
            runningTask.cwd,
            runningTask.worktreeBaselinePaths,
            child,
            5,
        );
        const limitedTask = ctx.tasks.get(runningTask.id)!;

        expect(stopped).to.equal(true);
        expect(limitedTask.scopeLimitExceededFiles).to.deep.equal(files);
        expect(limitedTask.verification).to.deep.include({ status: 'failed', command: 'Qaap change-scope limit' });
        expect(killOptions?.escalateAfterMs).to.equal(0);
        expect(events).to.have.length(1);
        expect(output.join('')).to.contain('confirm before asking it to continue');
    });

    it('fails after exhausting the max fix attempts', async () => {
        const { runner, fixTurns } = makeRunner({
            runVerificationScripts: async (): Promise<ScriptRun> => failure(),
        });
        const result = await runner.runVerify(TASK);
        expect(result?.status).to.equal('failed');
        // QAAP_AGENT_VERIFY_MAX_ATTEMPTS = 2 → two fix turns, then give up.
        expect(result && 'attempts' in result ? result.attempts : -1).to.equal(2);
        expect(fixTurns()).to.equal(2);
        expect(result && 'summary' in result ? result.summary : '').to.contain('summary for');
    });

    it('verifies non-QAIQ agent tasks too (generalized gate, not QAIQ-only)', async () => {
        const { runner, fixTurns } = makeRunner();
        const claudeTask: QaapAgentTask = { ...TASK, command: 'claude --dangerously-skip-permissions "do work"', agentId: 'claude' };
        const result = await runner.runVerify(claudeTask);
        expect(result).to.deep.include({ status: 'passed', attempts: 0 });
        expect(fixTurns()).to.equal(0);
    });

    it('breaks the retry loop when the fix turn has no agent to run (graceful skip, not a crash)', async () => {
        const { runner } = makeRunner({
            runVerificationScripts: async (): Promise<ScriptRun> => failure(),
            runAgentVerificationFixTurn: async () => undefined,
        });
        const result = await runner.runVerify(TASK);
        expect(result?.status).to.equal('failed');
        // One attempt is made, the fix turn reports "no agent available", and the loop bails
        // instead of burning the remaining QAAP_AGENT_VERIFY_MAX_ATTEMPTS retrying an unfixed failure.
        expect(result && 'attempts' in result ? result.attempts : -1).to.equal(1);
    });

    it('skips when no files were edited', async () => {
        const { runner, fixTurns } = makeRunner({ hasEditedFilesForVerification: async () => false });
        expect(await runner.runVerify(TASK)).to.equal(undefined);
        expect(fixTurns()).to.equal(0);
    });

    it('skips when the project has no verification scripts', async () => {
        const { runner } = makeRunner({ resolveVerificationScriptsForCwd: async () => [] });
        expect(await runner.runVerify(TASK)).to.equal(undefined);
    });

    it('reports a failed verification that could not complete when the task stops mid-loop', async () => {
        const { runner, fixTurns } = makeRunner({ isTaskStillRunning: () => false });
        const result = await runner.runVerify(TASK);
        expect(result?.status).to.equal('failed');
        expect(result && 'summary' in result ? result.summary : '').to.contain('did not complete');
        expect(fixTurns()).to.equal(0);
    });

    const lintFailure = (stdout: string): ScriptRun => ({
        command: 'npm run lint',
        result: { exitCode: 1, stdout, stderr: '', timedOut: false },
    });
    const heroOnly = [{ path: 'src/components/Hero.tsx', untracked: false }];

    it('reports lint failures confined to files the task did not edit as preexisting, without a fix turn', async () => {
        const { runner, fixTurns } = makeRunner({
            listWorktreeChanges: () => heroOnly,
            runVerificationScripts: async (): Promise<ScriptRun> => lintFailure(
                '/repo/src/components/Newsletter.tsx\n  12:3  warning  Unexpected any  @typescript-eslint/no-explicit-any\n'
                + '/repo/src/components/ui/badge.tsx\n  4:1  warning  Fast refresh only works  react-refresh/only-export-components\n'),
        });
        const result = await runner.runVerify(TASK);
        expect(result?.status).to.equal('preexisting');
        expect(fixTurns()).to.equal(0);
    });

    it('still runs a fix turn when the lint failure names a file the task edited', async () => {
        let scriptCalls = 0;
        const { runner, fixTurns } = makeRunner({
            listWorktreeChanges: () => heroOnly,
            runVerificationScripts: async (): Promise<ScriptRun> => {
                scriptCalls++;
                return scriptCalls === 1 ? lintFailure('/repo/src/components/Hero.tsx\n  3:7  error  x is unused  no-unused-vars\n') : undefined;
            },
        });
        const result = await runner.runVerify(TASK);
        expect(result).to.deep.include({ status: 'passed', attempts: 1 });
        expect(fixTurns()).to.equal(1);
    });

    it('reports tsc errors confined to files the task did not edit as preexisting, without a fix turn', async () => {
        const { runner, fixTurns } = makeRunner({
            listWorktreeChanges: () => heroOnly,
            runVerificationScripts: async (): Promise<ScriptRun> => ({
                command: 'npm run typecheck',
                result: {
                    exitCode: 2,
                    stdout: 'src/components/Newsletter.tsx(12,5): error TS2322: Type string is not assignable to number.\n'
                        + 'src/components/ui/badge.tsx:4:1 - error TS2304: Cannot find name foo.\n',
                    stderr: '',
                    timedOut: false,
                },
            }),
        });
        const result = await runner.runVerify(TASK);
        expect(result?.status).to.equal('preexisting');
        expect(fixTurns()).to.equal(0);
    });

    it('keeps a typecheck failure with no file named as a real failure that gets a fix turn', async () => {
        let scriptCalls = 0;
        const { runner, fixTurns } = makeRunner({
            listWorktreeChanges: () => heroOnly,
            runVerificationScripts: async (): Promise<ScriptRun> => {
                scriptCalls++;
                return scriptCalls === 1 ? {
                    command: 'npm run typecheck',
                    result: { exitCode: 2, stdout: 'Process exited with code 2', stderr: '', timedOut: false },
                } : undefined;
            },
        });
        const result = await runner.runVerify(TASK);
        expect(result).to.deep.include({ status: 'passed', attempts: 1 });
        expect(fixTurns()).to.equal(1);
    });

    it('reverts files a fix turn edited outside the task scope', async () => {
        let snapshots = 0;
        let restored: readonly string[] = [];
        let scriptCalls = 0;
        const { runner } = makeRunner({
            // 1: scope, 2: before the fix turn, 3: after it (the fixer wandered into button.tsx).
            listWorktreeChanges: () => (++snapshots >= 3
                ? [...heroOnly, { path: 'src/components/ui/button.tsx', untracked: false }]
                : heroOnly),
            restoreWorktreePathsFromHead: (_cwd: string, paths: readonly string[]) => {
                restored = paths;
                return true;
            },
            appendAndFireOutput: () => undefined,
            runVerificationScripts: async (): Promise<ScriptRun> => (++scriptCalls === 1 ? failure() : undefined),
        });
        await runner.runVerify(TASK);
        expect(restored).to.deep.equal(['src/components/ui/button.tsx']);
    });

    it('builds a fix prompt that repeats the user request and the scope, without the default PR workflow', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        Object.assign(runner, { truncateForPrompt: (text: string) => text });
        const prompt = runner.buildAgentVerificationFixPrompt(
            'npm run lint',
            { exitCode: 1, stdout: 'boom', stderr: '', timedOut: false },
            1,
            { ...TASK, userRequest: 'Cambia solo el subtítulo del hero. No hagas commit ni push.' },
            ['src/components/Hero.tsx'],
        );
        expect(prompt).to.contain('Cambia solo el subtítulo del hero. No hagas commit ni push.');
        expect(prompt).to.contain('src/components/Hero.tsx');
        expect(prompt).to.contain('eslint-disable');
        expect(prompt).to.contain('[QAAP default agent workflow]');
        expect(prompt).not.to.contain('push the branch');
    });
});

describe('QaapAgentTaskRunner worktree baseline', () => {

    const runGit = (cwd: string, ...args: string[]): void => {
        const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
        if (result.status !== 0) {
            throw new Error(result.stderr || `git ${args.join(' ')} failed`);
        }
    };

    const initRepo = (cwd: string): void => {
        runGit(cwd, 'init');
        runGit(cwd, 'config', 'user.email', 'qaap@example.test');
        runGit(cwd, 'config', 'user.name', 'Qaap Test');
    };

    /** Git reads go through the tenant spawn seam; outside isolation it is a plain local `git -C cwd`. */
    const createBaselineRunner = (): TestableQaapAgentTaskRunner => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        Object.assign(runner, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({
                    file: 'git',
                    args: ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
                }),
            },
        });
        return runner;
    };

    it('does not attribute unchanged pre-existing dirty files to the agent task', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-baseline-'));
        try {
            initRepo(cwd);
            const tracked = path.join(cwd, 'tracked.txt');
            fs.writeFileSync(tracked, 'committed\n', 'utf8');
            runGit(cwd, 'add', 'tracked.txt');
            runGit(cwd, 'commit', '-m', 'initial');
            fs.writeFileSync(tracked, 'dirty before task\n', 'utf8');

            const runner = createBaselineRunner();
            const baseline = runner.worktreeBaseline(cwd);
            if (!baseline.worktreeBaselineFingerprint || baseline.worktreeBaselineStatus === undefined) {
                throw new Error('Expected a worktree baseline.');
            }
              const task: QaapAgentTask = { ...TASK, cwd, ...baseline };
            expect(await runner.hasTaskEdits(task)).to.equal(false);
            const checked = { ...task, worktreeFinishedFingerprint: baseline.worktreeBaselineFingerprint };
            expect(runner.checkTaskWorkspaceSnapshot(checked)).to.equal('current');
            expect(runner.checkTaskWorkspaceSnapshot(task)).to.equal('unknown');

            fs.writeFileSync(tracked, 'changed by task\n', 'utf8');
            expect(await runner.hasTaskEdits(task)).to.equal(true);
            expect(runner.checkTaskWorkspaceSnapshot(checked)).to.equal('changed');
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('detects an untracked file created after the task starts', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-baseline-'));
        try {
            initRepo(cwd);
            fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'committed\n', 'utf8');
            runGit(cwd, 'add', 'tracked.txt');
            runGit(cwd, 'commit', '-m', 'initial');

            const runner = createBaselineRunner();
            const baseline = runner.worktreeBaseline(cwd);
            if (!baseline.worktreeBaselineFingerprint) {
                throw new Error('Expected a worktree fingerprint.');
            }
            const task: QaapAgentTask = { ...TASK, cwd, ...baseline };
            fs.writeFileSync(path.join(cwd, 'created.txt'), 'new\n', 'utf8');
            expect(await runner.hasTaskEdits(task)).to.equal(true);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('detects content changes to an untracked file that existed before the task', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-baseline-'));
        try {
            initRepo(cwd);
            fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'committed\n', 'utf8');
            runGit(cwd, 'add', 'tracked.txt');
            runGit(cwd, 'commit', '-m', 'initial');
            const untracked = path.join(cwd, 'untracked.txt');
            fs.writeFileSync(untracked, 'before\n', 'utf8');

            const runner = createBaselineRunner();
            const baseline = runner.worktreeBaseline(cwd);
            if (!baseline.worktreeBaselineFingerprint) {
                throw new Error('Expected a worktree fingerprint.');
            }
            const task: QaapAgentTask = { ...TASK, cwd, ...baseline };
            expect(await runner.hasTaskEdits(task)).to.equal(false);

            fs.writeFileSync(untracked, 'after!\n', 'utf8');
            expect(await runner.hasTaskEdits(task)).to.equal(true);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('fail-closed: when fingerprint cannot be re-read, porcelain baseline still ignores pre-existing dirty files', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-baseline-'));
        try {
            initRepo(cwd);
            const tracked = path.join(cwd, 'tracked.txt');
            fs.writeFileSync(tracked, 'committed\n', 'utf8');
            runGit(cwd, 'add', 'tracked.txt');
            runGit(cwd, 'commit', '-m', 'initial');
            fs.writeFileSync(tracked, 'dirty before task\n', 'utf8');

            const runner = createBaselineRunner();
            const baseline = runner.worktreeBaseline(cwd);
            if (baseline.worktreeBaselineStatus === undefined) {
                throw new Error('Expected a porcelain baseline.');
            }
            // Simulate budget/git failure on the content fingerprint after the task started.
            Object.assign(runner, {
                captureWorktreeFingerprint: () => undefined,
                captureWorktreeFingerprintAsync: async () => undefined,
            });

            const task: QaapAgentTask = { ...TASK, cwd, ...baseline };
            expect(await runner.hasTaskEdits(task)).to.equal(false);

            // Porcelain has no content hash: further edits to an already-dirty path stay invisible.
            // Path-level changes (new/deleted paths) are still detected — that is the degraded contract.
            fs.writeFileSync(tracked, 'changed by task\n', 'utf8');
            expect(await runner.hasTaskEdits(task)).to.equal(false);

            fs.writeFileSync(path.join(cwd, 'created-by-task.txt'), 'new\n', 'utf8');
            expect(await runner.hasTaskEdits(task)).to.equal(true);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('fail-closed: never falls back to bare dirty-check when a baseline status exists but git status dies', async () => {
        const runner = createBaselineRunner();
        let porcelainProbes = 0;
        Object.assign(runner, {
            captureWorktreeFingerprint: () => undefined,
            captureWorktreeStatus: () => undefined,
            runGenericCommand: async () => {
                porcelainProbes++;
                return { exitCode: 0, stdout: ' M tracked.txt\n', stderr: '', timedOut: false };
            },
        });
        const task: QaapAgentTask = {
            ...TASK,
            worktreeBaselineFingerprint: 'deadbeef',
            worktreeBaselineStatus: ' M tracked.txt',
        };
        // A bare porcelain probe would return true; with a baseline we must not guess.
        expect(await runner.hasTaskEdits(task)).to.equal(false);
        expect(porcelainProbes).to.equal(0);
    });

    it('keeps independent baselines for parallel tasks in the same cwd', async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-baseline-'));
        try {
            initRepo(cwd);
            fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'committed\n', 'utf8');
            runGit(cwd, 'add', 'tracked.txt');
            runGit(cwd, 'commit', '-m', 'initial');

            const runner = createBaselineRunner();
            const baselineA = runner.worktreeBaseline(cwd);
            const baselineB = runner.worktreeBaseline(cwd);
            expect(baselineA.worktreeBaselineFingerprint).to.equal(baselineB.worktreeBaselineFingerprint);
            expect(baselineA.worktreeBaselineStatus).to.equal(baselineB.worktreeBaselineStatus);

            const taskA: QaapAgentTask = { ...TASK, id: 'a', cwd, ...baselineA };
            const taskB: QaapAgentTask = { ...TASK, id: 'b', cwd, ...baselineB };
            expect(await runner.hasTaskEdits(taskA)).to.equal(false);
            expect(await runner.hasTaskEdits(taskB)).to.equal(false);

            // Sibling edits in a shared cwd are visible to both baselines — documented contract.
            fs.writeFileSync(path.join(cwd, 'from-a.txt'), 'a\n', 'utf8');
            expect(await runner.hasTaskEdits(taskA)).to.equal(true);
            expect(await runner.hasTaskEdits(taskB)).to.equal(true);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });
});

describe('QaapAgentTaskRunner process lifecycle', () => {

    /**
     * Stubs the collaborators of `runGenericCommand`. The cwd ownership check is async, so the child
     * is spawned (and its listeners attached) only after it resolves: tests must await `spawned`
     * before emitting child events, otherwise the events are lost.
     */
    function prepareRunner(
        runner: TestableQaapAgentTaskRunner,
        child: ChildProcess,
        options: { ownershipError?: string } = {},
    ): { spawned: Promise<void>; spawnCalls: () => number } {
        let spawnCalls = 0;
        let markSpawned: () => void = () => undefined;
        const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
        Object.assign(runner, {
            residualProcessGroupReaps: 0,
            processes: new Map(),
            // runGenericCommand looks up the persisted task to attribute the audit record.
            tasks: new Map(),
            enforceAgentIsolationPolicy: () => undefined,
            ensureAgentCwdOwnership: () => undefined,
            // Preferred over the sync variant when present (it is, on the real prototype).
            ensureAgentCwdOwnershipAsync: async () => {
                if (options.ownershipError) {
                    throw new Error(options.ownershipError);
                }
            },
            spawnAgentCommand: () => {
                spawnCalls++;
                markSpawned();
                return child;
            },
        });
        return { spawned, spawnCalls: () => spawnCalls };
    }

    it('reaps residual descendants after a bounded reviewer/helper command exits normally', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const child = new EventEmitter() as ChildProcess;
        Object.assign(child, {
            pid: 4242,
            stdout: new PassThrough(),
            stderr: new PassThrough(),
        });
        const { spawned } = prepareRunner(runner, child);

        const resultPromise = runner.runGenericCommand('review', '/repo', {}, TASK.id, 1_000);
        await spawned;
        child.emit('exit', 0);
        child.emit('close', 0);

        expect(await resultPromise).to.deep.include({ exitCode: 0, timedOut: false });
        expect(runner.residualProcessGroupReaps).to.equal(1);
    });

    it('retains only the latest bounded stdout/stderr for a noisy command', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const child = new EventEmitter() as ChildProcess;
        Object.assign(child, {
            pid: 4243,
            stdout,
            stderr,
        });
        const { spawned } = prepareRunner(runner, child);

        const maxCaptureChars = 80;
        const resultPromise = runner.runGenericCommand(
            'noisy-review',
            '/repo',
            {},
            TASK.id,
            1_000,
            { maxCaptureChars },
        );
        await spawned;
        stdout.write('a'.repeat(200));
        stdout.end('latest-output');
        stderr.write('b'.repeat(200));
        stderr.end('latest-error');
        child.emit('exit', 0);
        child.emit('close', 0);

        const result = await resultPromise;
        expect(result.stdout.length).to.be.at.most(maxCaptureChars);
        expect(result.stderr.length).to.be.at.most(maxCaptureChars);
        expect(result.stdout).to.match(/^\.\.\.\[truncated\]\.\.\.\n/);
        expect(result.stderr).to.match(/^\.\.\.\[truncated\]\.\.\.\n/);
        expect(result.stdout).to.match(/latest-output$/);
        expect(result.stderr).to.match(/latest-error$/);
    });

    it('never spawns when the cwd ownership check rejects', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const child = new EventEmitter() as ChildProcess;
        const { spawnCalls } = prepareRunner(runner, child, { ownershipError: 'cwd is outside the tenant workspace' });

        const result = await runner.runGenericCommand('review', '/other-tenant/repo', {}, TASK.id, 1_000);

        expect(spawnCalls()).to.equal(0);
        expect(result).to.deep.equal({ exitCode: 1, stdout: '', stderr: 'cwd is outside the tenant workspace', timedOut: false });
    });
});

/**
 * Drives `finishSuccessfulTaskAfterVerification` with a stubbed verification loop, capturing the
 * terminal state handed to `finishTask` — the blocking gate under test.
 */
function makeGateRunner(
    verify: () => Promise<QaapAgentTaskVerification | undefined>,
    overrides: Partial<Record<string, unknown>> = {},
): { runner: TestableQaapAgentTaskRunner; tasks: Map<string, QaapAgentTask>; finished: () => { state?: string; exitCode?: number } } {
    const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
    const tasks = new Map<string, QaapAgentTask>([[TASK.id, { ...TASK }]]);
    const finished: { state?: string; exitCode?: number } = {};
    Object.assign(runner, {
        tasks,
        activeVerificationPasses: 0,
        verificationPassWaiters: [],
        maxConcurrentVerificationPasses: () => 4,
        verifySuccessfulAgentTask: verify,
        reviewSuccessfulAgentTask: async () => undefined,
        finishTask: (id: string, state: string, exitCode: number | undefined) => {
            finished.state = state;
            finished.exitCode = exitCode;
            return tasks.get(id);
        },
        ...overrides,
    });
    return { runner, tasks, finished: () => finished };
}

describe('QaapAgentTaskRunner verification blocking gate', () => {

    it("finishes as 'completed_with_warnings' when verification failed", async () => {
        const { runner, tasks, finished } = makeGateRunner(async () =>
            ({ status: 'failed', command: 'npm run build', attempts: 2, summary: 'npm run build exited with code 1' }));
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed_with_warnings');
        expect(finished().exitCode).to.equal(0);
        expect(tasks.get(TASK.id)?.verification?.status).to.equal('failed');
    });

    it("finishes as 'completed' when verification passed", async () => {
        const { runner, tasks, finished } = makeGateRunner(async () =>
            ({ status: 'passed', command: 'npm run build', attempts: 0 }));
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed');
        expect(tasks.get(TASK.id)?.verification?.status).to.equal('passed');
    });

    it("finishes as 'completed' when verification was skipped (no edits / no scripts)", async () => {
        const { runner, tasks, finished } = makeGateRunner(async () => undefined);
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed');
        expect(tasks.get(TASK.id)?.verification).to.equal(undefined);
    });

    it("degrades to 'completed_with_warnings' when the verification pass itself crashes", async () => {
        const { runner, finished } = makeGateRunner(async () => {
            throw new Error('spawn ENOMEM');
        });
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed_with_warnings');
    });

    it('waits FIFO instead of completing without verification when the verification lane is full', async () => {
        const { runner, tasks, finished } = makeGateRunner(
            async () => ({ status: 'failed', command: 'npm run build', attempts: 2, summary: 'never called' }),
            { activeVerificationPasses: 4 },
        );
        const pending = runner.runGate(TASK, 0);
        await Promise.resolve();
        expect(finished().state).to.equal(undefined);
        expect(tasks.get(TASK.id)?.verification).to.equal(undefined);
        runner.releaseGateSlot();
        await pending;
        expect(finished().state).to.equal('completed_with_warnings');
        expect(tasks.get(TASK.id)?.verification?.status).to.equal('failed');
    });
});

describe('QaapAgentTaskRunner independent review gate', () => {

    it("closes as 'completed_with_warnings' when the reviewer rejects the change", async () => {
        const { runner, tasks, finished } = makeGateRunner(
            async () => ({ status: 'passed', command: 'npm run build', attempts: 0 }),
            { reviewSuccessfulAgentTask: async () => ({ status: 'failed', reason: 'scope creep', agentId: 'qaiq' }) },
        );
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed_with_warnings');
        expect(tasks.get(TASK.id)?.review).to.deep.equal({ status: 'failed', reason: 'scope creep', agentId: 'qaiq' });
    });

    it("stays 'completed' when the reviewer passes the change", async () => {
        const { runner, tasks, finished } = makeGateRunner(
            async () => undefined,
            { reviewSuccessfulAgentTask: async () => ({ status: 'passed', reason: 'matches the request', agentId: 'qaiq' }) },
        );
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed');
        expect(tasks.get(TASK.id)?.review?.status).to.equal('passed');
    });

    it("fails OPEN to 'completed' on an inconclusive review", async () => {
        const { runner, finished } = makeGateRunner(
            async () => undefined,
            { reviewSuccessfulAgentTask: async () => ({ status: 'inconclusive', reason: 'Reviewer timed out before emitting a verdict.' }) },
        );
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed');
    });

    it('skips the review entirely when verification already failed (no second agent spend)', async () => {
        let reviewCalls = 0;
        const { runner, finished } = makeGateRunner(
            async () => ({ status: 'failed', command: 'npm run build', attempts: 2, summary: 'red' }),
            { reviewSuccessfulAgentTask: async () => { reviewCalls++; return undefined; } },
        );
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed_with_warnings');
        expect(reviewCalls).to.equal(0);
    });

    it("degrades a crashing review pass to 'inconclusive' and still completes", async () => {
        const { runner, tasks, finished } = makeGateRunner(
            async () => undefined,
            { reviewSuccessfulAgentTask: async () => { throw new Error('spawn ENOMEM'); } },
        );
        await runner.runGate(TASK, 0);
        expect(finished().state).to.equal('completed');
        expect(tasks.get(TASK.id)?.review?.status).to.equal('inconclusive');
    });
});

describe('QaapAgentTaskRunner markTaskBlocked', () => {

    function makeBlockedRunner(state: QaapAgentTask['state']): { runner: TestableQaapAgentTaskRunner; tasks: Map<string, QaapAgentTask> } {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, QaapAgentTask>([[TASK.id, { ...TASK, state }]]);
        Object.assign(runner, { tasks, persist: async () => undefined });
        return { runner, tasks };
    }

    it("reclassifies a delivered 'completed' task as 'blocked'", () => {
        const { runner, tasks } = makeBlockedRunner('completed');
        const result = runner.markTaskBlocked(TASK.id);
        expect(result?.state).to.equal('blocked');
        expect(tasks.get(TASK.id)?.state).to.equal('blocked');
    });

    it("reclassifies 'completed_with_warnings' too — blocked wins over the warning", () => {
        const { runner, tasks } = makeBlockedRunner('completed_with_warnings');
        expect(runner.markTaskBlocked(TASK.id)?.state).to.equal('blocked');
        expect(tasks.get(TASK.id)?.state).to.equal('blocked');
    });

    it('refuses to touch running, failed, or cancelled tasks', () => {
        for (const state of ['running', 'failed', 'cancelled'] as const) {
            const { runner, tasks } = makeBlockedRunner(state);
            expect(runner.markTaskBlocked(TASK.id)).to.equal(undefined);
            expect(tasks.get(TASK.id)?.state).to.equal(state);
        }
    });

    it('returns undefined for an unknown task id', () => {
        const { runner } = makeBlockedRunner('completed');
        expect(runner.markTaskBlocked('nope')).to.equal(undefined);
    });
});

describe('QaapAgentTaskRunner closing report', () => {

    function makeClosingRunner(task: QaapAgentTask): { runner: TestableQaapAgentTaskRunner; tasks: Map<string, QaapAgentTask> } {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
        Object.assign(runner, {
            tasks,
            persist: async () => undefined,
            onDidChangeTaskEmitter: { fire: () => undefined },
            notifyCompletion: async () => undefined,
            drainQueuedTasks: () => undefined,
        });
        return { runner, tasks };
    }

    it('settles a report from the verification and review already on the task', () => {
        const { runner, tasks } = makeClosingRunner({
            ...TASK,
            verification: { status: 'failed', command: 'npm run build', attempts: 2, summary: 'red' },
        });
        runner.finishTask(TASK.id, 'completed_with_warnings', 0);
        const report = tasks.get(TASK.id)?.closingReport;
        expect(report?.state).to.equal('completed_with_warnings');
        expect(report?.verification).to.deep.equal({ status: 'failed', command: 'npm run build', attempts: 2, summary: 'red' });
        expect(report?.headline).to.equal('Completed with warnings — verification checks are failing.');
    });

    it('settles a failed report and none for a cancelled task', () => {
        const failed = makeClosingRunner({ ...TASK });
        failed.runner.finishTask(TASK.id, 'failed', 1);
        expect(failed.tasks.get(TASK.id)?.closingReport?.headline).to.equal('Failed — the agent exited with code 1.');
        const cancelled = makeClosingRunner({ ...TASK });
        cancelled.runner.finishTask(TASK.id, 'cancelled', undefined);
        expect(cancelled.tasks.get(TASK.id)?.closingReport).to.equal(undefined);
    });

    it('re-folds the report with the settle-time diff and then the blocked need', () => {
        const { runner, tasks } = makeClosingRunner({
            ...TASK,
            review: { status: 'passed', reason: 'ok', agentId: 'codex' },
        });
        runner.finishTask(TASK.id, 'completed', 0);
        runner.recordTaskClosingDiff(TASK.id, { files: 2, added: 7, removed: 1 });
        const blocked = runner.markTaskBlocked(TASK.id, 'Which branch?');
        expect(blocked?.state).to.equal('blocked');
        const report = tasks.get(TASK.id)?.closingReport;
        expect(report?.state).to.equal('blocked');
        expect(report?.blockedNeed).to.equal('Which branch?');
        expect(report?.diff).to.deep.equal({ files: 2, added: 7, removed: 1 });
        expect(report?.review?.status).to.equal('passed');
        expect(report?.headline).to.equal('Blocked — needs your input: Which branch?');
    });

    it('ignores a diff for a task that has no closing report', () => {
        const { runner, tasks } = makeClosingRunner({ ...TASK, state: 'cancelled' });
        expect(runner.recordTaskClosingDiff(TASK.id, { added: 1, removed: 0 })).to.equal(undefined);
        expect(tasks.get(TASK.id)?.closingReport).to.equal(undefined);
    });
});
