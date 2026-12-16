// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChildProcess, SpawnSyncReturns } from 'child_process';
import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { warmForCwdExtracted } from './qaap-agent-task-runner-render2';
import { buildAgentCommandExtracted } from './qaap-agent-task-runner-streaming2';
import { spawnProcessExtracted, spawnProcessWhenReadyExtracted } from './qaap-agent-task-runner-timeline2';
import { applyTemplate, applyTemplateWithoutPrompt } from './qaap-agent-task-runner-utils';
import { readGitStatusSnapshot } from './qaap-agent-task-runner-utils2';
import { buildTurnGitPrefetchCalls, TURN_GIT_STATUS_ARGS } from './qaap-agent-turn-context-prefetch';

function makeFakeChild(): ChildProcess {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    Object.assign(child, {
        pid: 4242,
        stdout,
        stderr,
        stdin: { write: () => true, end: () => undefined },
        exitCode: null,
        signalCode: null,
    });
    return child;
}

function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Pre-spawn latency optimizations', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function createRepoDir(files: Record<string, string>): string {
        const dir = makeTempDir('qaap-prespawn-');
        tempDirs.push(dir);
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        for (const [rel, content] of Object.entries(files)) {
            const full = path.join(dir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content, 'utf8');
        }
        return dir;
    }

    it('overlaps sandbox startup with sign-in/plugin preparation and overlaps user MCP connect with sandbox', async () => {
        const cwd = createRepoDir({});
        const logDir = makeTempDir('qaap-prespawn-logs-');
        tempDirs.push(logDir);
        const events: string[] = [];
        const marks: QaapTurnLatencyMark[] = [];
        let releaseSignIn!: () => void;
        let releaseSandbox!: () => void;
        let releaseMcp!: () => void;
        const signInGate = new Promise<void>(resolve => { releaseSignIn = resolve; });
        const sandboxGate = new Promise<void>(resolve => { releaseSandbox = resolve; });
        const mcpGate = new Promise<void>(resolve => { releaseMcp = resolve; });

        const task: QaapAgentTask = {
            id: 'task-overlap-1',
            title: 'Overlap test',
            command: '',
            cwd,
            agentId: 'claude',
            state: 'running',
            createdAt: Date.now(),
            startedAt: Date.now(),
        };
        const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
        const request: QaapCreateAgentTaskRequest = {
            cwd,
            prompt: 'Fix the failing test',
            agent: 'claude',
        };
        const fakeChild = makeFakeChild();
        let spawnedCount = 0;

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
            clearQueuedApprovalTimers: () => undefined,
            detectedAgents: new Map(),
            logPath: (id: string) => path.join(logDir, `${id}.log`),
            persist: () => Promise.resolve(),
            recordTaskLatencyMark: (taskId: string, mark: QaapTurnLatencyMark, at = Date.now()) => {
                marks.push(mark);
                const current = tasks.get(taskId);
                if (current) {
                    tasks.set(taskId, {
                        ...current,
                        latencyMarks: { ...current.latencyMarks, [mark]: at },
                    });
                }
            },
            captureWorktreeBaseline: () => ({ worktreeBaselineStatus: '' }),
            stripLeadingAgentMention: (value: string) => value,
            normalizeAgentId: (value?: string) => value,
            resolveTaskAgentId: (t: QaapAgentTask) => t.agentId ?? 'claude',
            awaitAgentSessionSettled: async () => {
                events.push('sign-in:start');
                await signInGate;
                events.push('sign-in:end');
            },
            resolveAgentModelForRequest: () => undefined,
            buildAgentCommand: (_prompt: string, _agentId: string | undefined, _autoApprove: boolean, _model: unknown, _cwd: string | undefined, _preamble: string | undefined, _mode: string | undefined, _policy: string | undefined, _rules: unknown, _query: string | undefined, _ro: boolean | undefined, _owner: string | undefined, _effort: unknown, _iq: boolean | undefined, precomputedGitStatus?: string) => {
                expect(precomputedGitStatus).to.equal('');
                return { command: 'claude --print -p "hi"', agentId: 'claude' };
            },
            enforceAgentIsolationPolicy: () => undefined,
            ensureAgentCwdOwnershipAsync: async () => {
                events.push('isolation:done');
            },
            acquireTaskSandbox: async () => {
                events.push('sandbox:start');
                await sandboxGate;
                events.push('sandbox:end');
            },
            releaseTaskSandbox: () => undefined,
            prepareUserMcpTurn: async () => {
                events.push('mcp:start');
                await mcpGate;
                events.push('mcp:end');
            },
            buildChildEnv: () => ({ ...process.env }),
            applyToolGateEnv: () => undefined,
            toolGateWired: () => false,
            resolveAgentSpawnIdentity: () => ({}),
            spawnAgentCommand: () => {
                spawnedCount++;
                events.push('spawn:exec');
                return fakeChild;
            },
            killAgentProcessTree: () => undefined,
            reapAgentProcessGroupAfterExit: () => undefined,
            finishTask: () => undefined,
            finishSuccessfulTaskAfterVerification: () => Promise.resolve(),
            fireOutput: () => undefined,
            spawnProcess: (nextTask: QaapAgentTask) => spawnProcessExtracted(ctx as unknown as QaapAgentTaskRunnerContext, nextTask),
        };

        const runPromise = spawnProcessWhenReadyExtracted(ctx as unknown as QaapAgentTaskRunnerContext, task, request);
        // Wait a tick for both sign-in and sandbox to start in parallel.
        await new Promise<void>(resolve => setTimeout(resolve, 25));
        expect(events).to.include('sign-in:start');
        expect(events).to.include('sandbox:start');
        expect(events).to.not.include('sandbox:end');

        // Letting sign-in finish moves into spawnProcessExtracted while sandbox is STILL running,
        // which must start user MCP connection in parallel with the in-flight sandbox.
        releaseSignIn();
        await new Promise<void>(resolve => setTimeout(resolve, 25));
        expect(events).to.include('mcp:start');
        expect(events).to.not.include('spawn:exec');

        releaseSandbox();
        releaseMcp();
        await runPromise;
        // Close the fake child so spawnProcessExtracted clears its idle timer cleanly.
        fakeChild.emit('close', 0);

        expect(spawnedCount).to.equal(1);
        expect(marks).to.include.members([
            'spawn_gate_start',
            'spawn_gate_end',
            'turn_context_prefetch_start',
            'turn_context_prefetch_end',
            'worktree_baseline_end',
            'tenant_isolation_start',
            'tenant_isolation_end',
            'task_sandbox_start',
            'task_sandbox_end',
            'user_mcp_start',
            'user_mcp_end',
            'spawn_start',
            'spawn_end',
        ]);
        // Ensure worktree_baseline_end survived on the stored task (was not clobbered by baseline spread).
        expect(tasks.get(task.id)?.latencyMarks?.worktree_baseline_end).to.be.a('number');
    });

    it('aborts and releases the pre-started sandbox if the turn is stopped before spawnProcess', async () => {
        const cwd = createRepoDir({});
        const logDir = makeTempDir('qaap-prespawn-stop-logs-');
        tempDirs.push(logDir);
        let releaseSignIn!: () => void;
        let releaseSandbox!: () => void;
        const signInGate = new Promise<void>(resolve => { releaseSignIn = resolve; });
        const sandboxGate = new Promise<void>(resolve => { releaseSandbox = resolve; });
        const releasedTaskIds: string[] = [];
        let spawnProcessCalled = false;

        const task: QaapAgentTask = {
            id: 'task-stop-prestart',
            title: 'Stop test',
            command: '',
            cwd,
            agentId: 'claude',
            state: 'running',
            createdAt: Date.now(),
            startedAt: Date.now(),
        };
        const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
        const request: QaapCreateAgentTaskRequest = {
            cwd,
            prompt: 'Refactor module',
            agent: 'claude',
        };

        const ctx = {
            tasks,
            logPath: (id: string) => path.join(logDir, `${id}.log`),
            persist: () => Promise.resolve(),
            recordTaskLatencyMark: () => undefined,
            captureWorktreeBaseline: () => ({ worktreeBaselineStatus: '' }),
            stripLeadingAgentMention: (value: string) => value,
            normalizeAgentId: (value?: string) => value,
            awaitAgentSessionSettled: () => signInGate,
            enforceAgentIsolationPolicy: () => undefined,
            ensureAgentCwdOwnershipAsync: async () => undefined,
            acquireTaskSandbox: () => sandboxGate,
            releaseTaskSandbox: (id: string) => { releasedTaskIds.push(id); },
            spawnProcess: async () => { spawnProcessCalled = true; },
        };

        const runPromise = spawnProcessWhenReadyExtracted(ctx as unknown as QaapAgentTaskRunnerContext, task, request);
        await new Promise<void>(resolve => setTimeout(resolve, 20));
        // Simulate Stop cancelling the task while sign-in and sandbox startup are in flight.
        tasks.set(task.id, { ...task, state: 'cancelled' });
        releaseSignIn();
        await runPromise;

        expect(spawnProcessCalled).to.equal(false);
        expect(releasedTaskIds).to.include(task.id);
        // Settling the sandbox afterwards must not cause an unhandled rejection.
        releaseSandbox();
        await new Promise<void>(resolve => setTimeout(resolve, 20));
    });

    it('reuses precomputedStatus in readGitStatusSnapshot without calling git status and omits it from prefetch when requested', () => {
        const cwd = createRepoDir({});
        const gitCalls: string[][] = [];
        const fakeGitRead = (_dir: string, args: readonly string[]): SpawnSyncReturns<string> => {
            gitCalls.push([...args]);
            if (args[0] === 'rev-parse') {
                return { pid: 0, output: [null, 'main\n', ''], stdout: 'main\n', stderr: '', status: 0, signal: null } as unknown as SpawnSyncReturns<string>;
            }
            if (args[0] === 'log') {
                return { pid: 0, output: [null, 'abc1234 init\n', ''], stdout: 'abc1234 init\n', stderr: '', status: 0, signal: null } as unknown as SpawnSyncReturns<string>;
            }
            throw new Error(`unexpected git call: ${args.join(' ')}`);
        };

        const cleanSnapshot = readGitStatusSnapshot(cwd, fakeGitRead, '');
        expect(cleanSnapshot).to.contain('Branch: main');
        expect(cleanSnapshot).to.contain('Working tree: clean');
        expect(cleanSnapshot).to.contain('abc1234 init');
        expect(gitCalls.some(args => args[0] === 'status')).to.equal(false);

        const dirtySnapshot = readGitStatusSnapshot(cwd, fakeGitRead, ' M src/a.ts\n?? src/b.ts');
        expect(dirtySnapshot).to.contain('Working tree:\nM src/a.ts\n?? src/b.ts');

        const withoutStatus = buildTurnGitPrefetchCalls(cwd, { includeStatus: false });
        expect(withoutStatus.some(call => JSON.stringify(call.args) === JSON.stringify(TURN_GIT_STATUS_ARGS))).to.equal(false);
        const withStatus = buildTurnGitPrefetchCalls(cwd);
        expect(withStatus.some(call => JSON.stringify(call.args) === JSON.stringify(TURN_GIT_STATUS_ARGS))).to.equal(true);
    });

    it('omits duplicate CLAUDE.md injection only for Claude Code in trusted folders while keeping AGENTS.md and untrusted behavior', () => {
        const makeBuildCtx = (agentId: string, trusted: boolean, instructionsText: string | undefined): QaapAgentTaskRunnerContext => ({
            resolveAgentId: () => agentId,
            stripLeadingAgentMention: (value: string) => value,
            readAgentInstructions: () => instructionsText,
            readRepoMap: () => undefined,
            readRelevantFiles: () => undefined,
            readGitStatusSnapshot: () => undefined,
            readRepoMemory: () => undefined,
            readResearchLedger: () => undefined,
            readProjectInfo: () => undefined,
            assertQaiqConfigured: () => undefined,
            assertAgentModelAccess: () => undefined,
            isProjectFolderTrusted: () => trusted,
            applyTemplate,
            applyTemplateWithoutPrompt,
            resolveAgentSpawnIdentity: () => ({}),
            detectedAgents: new Map([[agentId, {
                id: agentId,
                label: agentId,
                bin: agentId,
                template: agentId === 'claude'
                    ? 'claude --print --output-format stream-json --verbose --include-partial-messages {trust_flags} {model_flags} -p {prompt}'
                    : 'codex exec {model_flags} {prompt}',
            }]]),
            buildTemplateVars: () => ({ model_flags: '', trust_flags: '' }),
        }) as unknown as QaapAgentTaskRunnerContext;

        const trustedWithClaudeMd = createRepoDir({ 'CLAUDE.md': '# Repo rules\nUse 4 spaces.\n' });
        const claudeTrusted = buildAgentCommandExtracted(
            makeBuildCtx('claude', true, '# Repo rules\nUse 4 spaces.'),
            'Update the sidebar component',
            'claude',
            true,
            undefined,
            trustedWithClaudeMd,
            undefined,
            undefined,
            'full-access',
        );
        expect(claudeTrusted.stdinPrompt ?? claudeTrusted.command).to.not.contain('# Repository agent instructions');

        const claudeUntrusted = buildAgentCommandExtracted(
            makeBuildCtx('claude', false, '# Repo rules\nUse 4 spaces.'),
            'Update the sidebar component',
            'claude',
            true,
            undefined,
            trustedWithClaudeMd,
            undefined,
            undefined,
            'full-access',
        );
        expect(claudeUntrusted.stdinPrompt ?? claudeUntrusted.command).to.contain('# Repository agent instructions');

        const codexTrusted = buildAgentCommandExtracted(
            makeBuildCtx('codex', true, '# Repo rules\nUse 4 spaces.'),
            'Update the sidebar component',
            'codex',
            true,
            undefined,
            trustedWithClaudeMd,
            undefined,
            undefined,
            'full-access',
        );
        expect(codexTrusted.stdinPrompt ?? codexTrusted.command).to.contain('# Repository agent instructions');

        const trustedAgentsMdOnly = createRepoDir({ 'CLAUDE.md': '   \n', 'AGENTS.md': '# Agent rules\n' });
        const claudeAgentsMd = buildAgentCommandExtracted(
            makeBuildCtx('claude', true, '# Agent rules'),
            'Update the sidebar component',
            'claude',
            true,
            undefined,
            trustedAgentsMdOnly,
            undefined,
            undefined,
            'full-access',
        );
        expect(claudeAgentsMd.stdinPrompt ?? claudeAgentsMd.command).to.contain('# Repository agent instructions');
    });

    it('triggers background tenant workspace access warm-up from warmForCwdExtracted', () => {
        const cwd = createRepoDir({});
        const warmed: string[] = [];
        const ctx = {
            readProjectInfo: () => undefined,
            readAgentInstructions: () => undefined,
            readRepoMap: () => undefined,
            resolveProjectName: () => 'demo',
            warmTenantWorkspaceAccess: (dir: string) => { warmed.push(dir); },
            probeAgentBinOnce: () => true,
            isAgentConfigured: () => true,
            projectInfoCache: new Map(),
            projectNameCache: new Map(),
        };
        const result = warmForCwdExtracted(ctx as unknown as QaapAgentTaskRunnerContext, cwd);
        expect(result.cwd).to.equal(path.resolve(cwd));
        expect(warmed).to.deep.equal([path.resolve(cwd)]);
    });
});
