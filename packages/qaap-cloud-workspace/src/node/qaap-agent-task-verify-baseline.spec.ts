// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapWorktreeChange } from '../common/qaap-verification-scope';
import {
    classifyBaselineVerificationFailure,
    isVerificationDependencyInput,
    verifySuccessfulAgentTask,
    type VerifySuccessfulAgentTaskDeps,
} from './qaap-agent-task-runner-utils3';
import type { QaapGenericCommandResult } from './qaap-agent-task-runner';

const BASE = 'a'.repeat(40);

const TASK: QaapAgentTask = {
    id: 't-baseline',
    title: 'restyle the board',
    command: 'codex exec "restyle"',
    cwd: '/repo',
    state: 'running',
    createdAt: 0,
    agentId: 'codex',
    worktreeBaselineHead: BASE,
    worktreeBaselinePaths: [],
};

const RED: QaapGenericCommandResult = { exitCode: 1, stdout: 'tests/board.test.js: Test timed out in 5000ms.', stderr: '', timedOut: false };

describe('qaap agent task verification against the pre-turn commit', () => {

    /** The DOMINIQ shape: the turn edits web/ only; `failing` fails on every run of the task's checkout. */
    function harness(options: {
        scripts?: readonly string[];
        failing?: readonly string[];
        baseline?: 'failed' | 'passed' | 'setup' | 'other-test' | undefined;
        changed?: readonly string[];
        task?: Partial<QaapAgentTask>;
    } = {}): { runs: string[][]; fixTurns: string[]; baselineRuns: string[]; deps: VerifySuccessfulAgentTaskDeps; task: QaapAgentTask } {
        const scripts = options.scripts ?? ['typecheck', 'test'];
        const failing = new Set(options.failing ?? ['test']);
        const runs: string[][] = [];
        const fixTurns: string[] = [];
        const baselineRuns: string[] = [];
        const changes: QaapWorktreeChange[] = (options.changed ?? ['web/style.css', 'web/index.html'])
            .map(path => ({ path, status: 'M' } as unknown as QaapWorktreeChange));
        const deps: VerifySuccessfulAgentTaskDeps = {
            buildChildEnv: () => ({}),
            hasEditedFilesForVerification: async () => true,
            resolveVerificationScriptsForCwd: async () => [...scripts],
            isTaskStillRunning: () => true,
            runVerificationScripts: async (_task, _env, pending) => {
                runs.push([...pending]);
                const red = pending.find(script => failing.has(script));
                return red ? { command: `npm run ${red}`, result: RED } : undefined;
            },
            fingerprintWorktree: () => 'state-0',
            runAgentVerificationFixTurn: async (_task, _env, command) => {
                fixTurns.push(command);
                return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
            },
            summarizeVerificationFailure: command => `${command} failed`,
            listWorktreeChanges: () => changes,
            revertWorktreeChanges: () => [],
            runVerificationScriptOnBaseline: async (_task, _env, script) => {
                baselineRuns.push(script);
                switch (options.baseline) {
                    case 'failed': return RED;
                    case 'passed': return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
                    case 'setup': return { exitCode: 1, stdout: '', stderr: 'Error: Cannot find module \'./dist/helper\'', timedOut: false };
                    case 'other-test': return { exitCode: 1, stdout: 'tests/score.test.js: expected 3 to equal 4', stderr: '', timedOut: false };
                    default: return undefined;
                }
            },
        };
        return { runs, fixTurns, baselineRuns, deps, task: { ...TASK, ...options.task } };
    }

    it('reports a test that also fails before the turn as pre-existing, with no fix turn', async () => {
        const h = harness({ baseline: 'failed' });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        expect(result).to.deep.equal({ status: 'preexisting', command: 'npm run test', attempts: 0, summary: 'npm run test failed' });
        expect(h.fixTurns).to.deep.equal([]);
        expect(h.baselineRuns).to.deep.equal(['test']);
    });

    it('keeps checking the scripts after a pre-existing failure instead of stopping at it', async () => {
        const h = harness({ scripts: ['test', 'lint'], failing: ['test', 'lint'], baseline: 'failed' });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        // `test` was already red (after its one flaky rerun); `lint` still gets its run and its own baseline check.
        expect(h.baselineRuns).to.deep.equal(['test', 'lint']);
        expect(result?.status).to.equal('preexisting');
        const afterBaseline = h.runs.slice(h.runs.findIndex(run => run.length === 1 && run[0] === 'lint'));
        expect(afterBaseline.length).to.be.greaterThan(0);
        expect(afterBaseline.flat()).to.not.include('test');
        expect(h.fixTurns).to.deep.equal([]);
    });

    it('treats a test that passes before the turn as this turn\'s regression (fix loop unchanged)', async () => {
        const h = harness({ baseline: 'passed' });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        expect(result?.status).to.equal('failed');
        expect(h.fixTurns.length).to.be.greaterThan(0);
        expect(h.baselineRuns).to.deep.equal(['test']);
    });

    it('never calls a setup failure of the throwaway checkout pre-existing (ignored build output, fixtures)', async () => {
        const h = harness({ baseline: 'setup' });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        expect(result?.status).to.equal('failed');
        expect(h.fixTurns.length).to.be.greaterThan(0);
    });

    it('keeps the turn responsible when the baseline fails on a different test', async () => {
        const h = harness({ baseline: 'other-test' });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        expect(result?.status).to.equal('failed');
        expect(h.fixTurns.length).to.be.greaterThan(0);
    });

    it('classifies a baseline failure only as "same" when it names one of the task\'s failing tests', () => {
        const task = (stdout: string) => ({ exitCode: 1, stdout, stderr: '', timedOut: false });
        expect(classifyBaselineVerificationFailure(task('not ok 2 - renders the board'), task('not ok 2 - renders the board'))).to.equal('same');
        expect(classifyBaselineVerificationFailure(task('FAIL ./tests/board.test.js'), task('FAIL tests/board.test.js'))).to.equal('same');
        expect(classifyBaselineVerificationFailure(task('● Board › renders'), task('● Score › adds'))).to.equal('different');
        expect(classifyBaselineVerificationFailure(task('exit 1'), task('exit 1'))).to.equal('unknown');
        expect(classifyBaselineVerificationFailure(task('tests/a.test.js'), { ...task('tests/a.test.js'), timedOut: true })).to.equal('unknown');
        expect(classifyBaselineVerificationFailure(task('tests/a.test.js'), task('Error [ERR_MODULE_NOT_FOUND]: tests/a.test.js'))).to.equal('setup');
        expect(classifyBaselineVerificationFailure(task('tests/a.test.js'), { exitCode: 0, stdout: '', stderr: '', timedOut: false })).to.equal('different');
    });

    it('falls back to the fix loop when the baseline cannot tell', async () => {
        const h = harness({ baseline: undefined });
        const result = await verifySuccessfulAgentTask(h.task, h.deps);
        expect(result?.status).to.equal('failed');
        expect(h.fixTurns.length).to.be.greaterThan(0);
    });

    it('skips the baseline when the turn touched dependency inputs, or the user had uncommitted work', async () => {
        const deps = harness({ baseline: 'failed', changed: ['web/style.css', 'package.json'] });
        await verifySuccessfulAgentTask(deps.task, deps.deps);
        expect(deps.baselineRuns).to.deep.equal([]);

        const dirty = harness({ baseline: 'failed', task: { worktreeBaselinePaths: ['notes.md'] } });
        await verifySuccessfulAgentTask(dirty.task, dirty.deps);
        expect(dirty.baselineRuns).to.deep.equal([]);

        const noBase = harness({ baseline: 'failed', task: { worktreeBaselineHead: undefined } });
        await verifySuccessfulAgentTask(noBase.task, noBase.deps);
        expect(noBase.baselineRuns).to.deep.equal([]);
    });

    it('recognizes dependency and toolchain inputs at any depth', () => {
        expect(isVerificationDependencyInput('package.json')).to.equal(true);
        expect(isVerificationDependencyInput('packages/app/pnpm-lock.yaml')).to.equal(true);
        expect(isVerificationDependencyInput('.npmrc')).to.equal(true);
        expect(isVerificationDependencyInput('web/style.css')).to.equal(false);
        expect(isVerificationDependencyInput('src/package.json.ts')).to.equal(false);
    });
});
