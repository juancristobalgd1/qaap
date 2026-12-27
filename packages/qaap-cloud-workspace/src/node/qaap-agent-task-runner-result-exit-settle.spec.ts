// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS } from './qaap-agent-final-result-watcher';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { spawnProcessExtracted } from './qaap-agent-task-runner-timeline2';

const RESULT_LINE = '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n';
const ERROR_RESULT_LINE = '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}\n';

describe('qaap-agent-task-runner result-exit settle', () => {

    let logDir: string;
    let clock: sinon.SinonFakeTimers | undefined;

    beforeEach(() => {
        logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-result-exit-settle-'));
    });

    afterEach(() => {
        clock?.restore();
        clock = undefined;
        fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    });

    interface FakeChild extends EventEmitter {
        pid: number;
        stdout: EventEmitter;
        stderr: EventEmitter;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
    }

    /**
     * A Claude Code turn as the runner sees it: the child prints its final `result`, then keeps running. Qaap ends it
     * after the grace period with SIGTERM (`kills`); the test then plays the CLI exiting with `exitCodeAfterKill`.
     */
    function createHarness(command: string, agentId = 'claude'): {
        readonly child: FakeChild;
        readonly task: QaapAgentTask;
        readonly ctx: QaapAgentTaskRunnerContext;
        readonly settled: Array<{ id: string; state: string; code: number | undefined }>;
        readonly kills: ChildProcess[];
    } {
        const child: FakeChild = Object.assign(new EventEmitter(), {
            pid: 9101,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            stdin: { write: () => true, end: () => undefined },
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
        }) as unknown as FakeChild;
        const task: QaapAgentTask = {
            id: 'task-result-exit-1',
            title: 'Result then exit settle test',
            command,
            cwd: logDir,
            agentId,
            state: 'running',
            conversationalTurn: true,
            createdAt: Date.now(),
            startedAt: Date.now(),
        };
        const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
        const settled: Array<{ id: string; state: string; code: number | undefined }> = [];
        const kills: ChildProcess[] = [];
        const ctx = {
            tasks,
            processes: new Map<string, ChildProcess>(),
            deletedTaskIds: new Set<string>(),
            stdinPrompts: new Map(),
            stdinInteractiveTasks: new Set<string>(),
            qaiqStdioTasks: new Set<string>(),
            promptTempDirs: new Map(),
            stoppingTaskIds: new Set<string>(),
            pendingQaiqControlRequests: new Map(),
            queuedApprovalTimers: new Map(),
            detectedAgents: new Map(),
            logPath: (id: string) => path.join(logDir, `${id}.log`),
            persist: () => Promise.resolve(),
            recordTaskLatencyMark: () => undefined,
            resolveTaskAgentId: () => agentId,
            enforceAgentIsolationPolicy: () => undefined,
            ensureAgentCwdOwnershipAsync: async () => undefined,
            buildChildEnv: () => ({}),
            applyToolGateEnv: () => undefined,
            toolGateWired: () => false,
            resolveAgentSpawnIdentity: () => ({}),
            spawnAgentCommand: () => child as unknown as ChildProcess,
            clearQueuedApprovalTimers: () => undefined,
            killAgentProcessTree: (proc: ChildProcess) => {
                kills.push(proc);
                return undefined;
            },
            reapAgentProcessGroupAfterExit: () => undefined,
            fireOutput: () => undefined,
            finishTask: (id: string, state: string, code: number | undefined) => {
                settled.push({ id, state, code });
                const current = tasks.get(id);
                if (current) {
                    tasks.set(id, { ...current, state: state as QaapAgentTask['state'], exitCode: code });
                }
                return tasks.get(id);
            },
            finishSuccessfulTaskAfterVerification: async () => undefined,
        } as unknown as QaapAgentTaskRunnerContext;
        return { child, task, ctx, settled, kills };
    }

    const CLAUDE_COMMAND = 'claude --print --output-format stream-json --verbose -p "hi"';

    it('completes the turn when Qaap ended the CLI after its result and it then exited 143 on SIGTERM', async () => {
        clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
        const harness = createHarness(CLAUDE_COMMAND);
        await spawnProcessExtracted(harness.ctx, harness.task);

        harness.child.stdout.emit('data', RESULT_LINE);
        expect(harness.settled).to.have.lengthOf(0);

        clock.tick(QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS);
        expect(harness.kills).to.have.lengthOf(1);

        // The CLI handles SIGTERM and exits with 143: the kill is Qaap's doing, not a failure.
        harness.child.exitCode = 143;
        harness.child.emit('close', 143);
        expect(harness.settled).to.deep.equal([{ id: 'task-result-exit-1', state: 'completed', code: 0 }]);
    });

    it('fails the turn when Qaap ended the CLI after an error result, whatever the exit code', async () => {
        clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
        const harness = createHarness(CLAUDE_COMMAND);
        await spawnProcessExtracted(harness.ctx, harness.task);

        harness.child.stdout.emit('data', ERROR_RESULT_LINE);
        clock.tick(QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS);
        expect(harness.kills).to.have.lengthOf(1);

        harness.child.exitCode = 143;
        harness.child.emit('close', 143);
        expect(harness.settled).to.deep.equal([{ id: 'task-result-exit-1', state: 'failed', code: 1 }]);
    });

    it('still fails a CLI that exits 143 on its own, without a final result', async () => {
        const harness = createHarness(CLAUDE_COMMAND);
        await spawnProcessExtracted(harness.ctx, harness.task);

        harness.child.stdout.emit('data', '{"type":"assistant","message":{"content":[]}}\n');
        harness.child.exitCode = 143;
        harness.child.emit('close', 143);
        expect(harness.settled).to.have.lengthOf(1);
        expect(harness.settled[0].state).to.equal('failed');
        expect(harness.kills).to.have.lengthOf(0);
    });

    it('saves Codex usage on the task when the process closes', async () => {
        clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
        const harness = createHarness('codex exec --json hi', 'codex');
        await spawnProcessExtracted(harness.ctx, harness.task);

        harness.child.stdout.emit('data', '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":3,'
            + '"cache_write_input_tokens":0,"output_tokens":2,"reasoning_output_tokens":1}}\n');
        clock.tick(QAAP_AGENT_EXIT_AFTER_RESULT_GRACE_MS);
        expect(harness.kills).to.be.empty;
        expect(harness.settled).to.be.empty;

        harness.child.exitCode = 0;
        harness.child.emit('close', 0);
        expect(harness.settled).to.deep.equal([{ id: harness.task.id, state: 'completed', code: 0 }]);
        expect(harness.ctx.tasks.get(harness.task.id)?.usage).to.deep.equal({ inputTokens: 10, outputTokens: 2, source: 'none' });
    });
});
