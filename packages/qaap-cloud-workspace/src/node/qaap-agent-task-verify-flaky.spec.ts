// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { isRerunnableVerificationScript } from '../common/qaap-verification-scope';
import { verifySuccessfulAgentTask, type VerifySuccessfulAgentTaskDeps } from './qaap-agent-task-runner-utils3';
import type { QaapGenericCommandResult } from './qaap-agent-task-runner';

const TASK: QaapAgentTask = {
    id: 't-flaky',
    title: 'edit files',
    command: 'claude -p "do work"',
    cwd: '/repo',
    state: 'running',
    createdAt: 0,
    agentId: 'claude',
};

const RED: QaapGenericCommandResult = { exitCode: 1, stdout: 'Test timed out in 5000ms.', stderr: '', timedOut: false };

describe('qaap agent task verification of flaky test scripts', () => {

    /**
     * `outcomes` lists, per run of the failing script, whether it fails; every other script passes.
     * Records the scripts each run executed, the fix turns started and the flaky reports.
     */
    function harness(scripts: readonly string[], failingScript: string, outcomes: readonly boolean[], options: { fingerprint?: boolean } = {}): {
        runs: string[][];
        fixTurns: string[];
        flaky: string[];
        deps: VerifySuccessfulAgentTaskDeps;
    } {
        const runs: string[][] = [];
        const fixTurns: string[] = [];
        const flaky: string[] = [];
        let failingRuns = 0;
        const deps: VerifySuccessfulAgentTaskDeps = {
            buildChildEnv: () => ({}),
            hasEditedFilesForVerification: async () => true,
            resolveVerificationScriptsForCwd: async () => [...scripts],
            isTaskStillRunning: () => true,
            runVerificationScripts: async (_task, _env, pending) => {
                runs.push([...pending]);
                for (const script of pending) {
                    if (script === failingScript && (outcomes[failingRuns++] ?? false)) {
                        return { command: `npm run ${script}`, result: RED };
                    }
                }
                return undefined;
            },
            runAgentVerificationFixTurn: async (_task, _env, command) => {
                fixTurns.push(command);
                return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
            },
            summarizeVerificationFailure: command => `${command} failed`,
            onFlakyVerification: (_task, command) => flaky.push(command),
            listWorktreeChanges: () => undefined,
            revertWorktreeChanges: () => [],
            ...(options.fingerprint === false ? {} : { fingerprintWorktree: () => 'state-0' }),
        };
        return { runs, fixTurns, flaky, deps };
    }

    it('passes without a fix turn when the test script fails once and then passes', async () => {
        const { runs, fixTurns, flaky, deps } = harness(['typecheck', 'test'], 'test', [true, false]);
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result).to.deep.equal({ status: 'passed', command: 'npm run test', attempts: 0 });
        expect(runs).to.deep.equal([['typecheck', 'test'], ['test']]);
        expect(fixTurns).to.deep.equal([]);
        expect(flaky).to.deep.equal(['npm run test']);
    });

    it('still runs the scripts after a flaky test, and only those', async () => {
        const { runs, fixTurns, deps } = harness(['typecheck', 'test', 'lint'], 'test', [true, false]);
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result?.status).to.equal('passed');
        expect(runs).to.deep.equal([['typecheck', 'test', 'lint'], ['test'], ['lint']]);
        expect(fixTurns).to.deep.equal([]);
    });

    it('hands a test failure that repeats on the rerun to a fix turn', async () => {
        const { runs, fixTurns, flaky, deps } = harness(['test'], 'test', [true, true, false]);
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result).to.deep.equal({ status: 'passed', command: 'npm run test', attempts: 1 });
        expect(runs).to.deep.equal([['test'], ['test'], ['test']]);
        expect(fixTurns).to.deep.equal(['npm run test']);
        expect(flaky).to.deep.equal([]);
    });

    it('reruns a test script at most once per verification', async () => {
        const { runs, fixTurns, deps } = harness(['test'], 'test', [true, true, true, true]);
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result?.status).to.equal('failed');
        // Initial run, its one rerun, then one run after each of the two fix turns.
        expect(runs).to.have.length(4);
        expect(fixTurns).to.have.length(2);
    });

    it('never reruns deterministic scripts such as typecheck', async () => {
        const { runs, fixTurns, flaky, deps } = harness(['typecheck', 'test'], 'typecheck', [true, false]);
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result?.status).to.equal('passed');
        expect(runs[1]).to.deep.equal(['typecheck', 'test']);
        expect(fixTurns).to.deep.equal(['npm run typecheck']);
        expect(flaky).to.deep.equal([]);
    });

    it('does not rerun a test script that hit the verification timeout', async () => {
        const { deps, runs, fixTurns } = harness(['test'], 'test', [false]);
        const timedOut = { exitCode: 1, stdout: '', stderr: 'Verification timed out.', timedOut: true };
        const original = deps.runVerificationScripts;
        let first = true;
        deps.runVerificationScripts = async (task, env, pending, startedAt) => {
            if (first) {
                first = false;
                runs.push([...pending]);
                return { command: 'npm run test', result: timedOut };
            }
            return original(task, env, pending, startedAt);
        };
        await verifySuccessfulAgentTask(TASK, deps);
        expect(fixTurns).to.deep.equal(['npm run test']);
    });

    it('works without a readable worktree fingerprint', async () => {
        const { runs, fixTurns, deps } = harness(['test'], 'test', [true, false], { fingerprint: false });
        const result = await verifySuccessfulAgentTask(TASK, deps);
        expect(result?.status).to.equal('passed');
        expect(runs).to.deep.equal([['test'], ['test']]);
        expect(fixTurns).to.deep.equal([]);
    });

    it('classifies only test-runner scripts as rerunnable', () => {
        for (const script of ['test', 'test:unit', 'unit-test', 'e2e', 'spec', 'npm run test']) {
            expect(isRerunnableVerificationScript(script), script).to.equal(true);
        }
        for (const script of ['typecheck', 'build', 'lint', 'tsc', 'attest', 'contest', 'latest']) {
            expect(isRerunnableVerificationScript(script), script).to.equal(false);
        }
    });
});
