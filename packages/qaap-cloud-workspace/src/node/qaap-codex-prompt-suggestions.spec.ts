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
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapAgentTask, QaapAgentTaskPromptSuggestionEvent } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import {
    buildCodexPromptSuggestionEnv,
    parseQaapCodexThreadStartedLine,
    QaapCodexPromptSuggestionSupport,
    QaapCodexThreadIdWatcher,
    sampleCodexPromptSuggestion,
    shouldWatchCodexPromptSuggestion,
} from './qaap-codex-prompt-suggestions';
import { QaapCodexAppServerPool } from './qaap-codex-app-server-pool';
import { spawnProcessExtracted } from './qaap-agent-task-runner-timeline2';

interface FakeAppServerProcess {
    readonly child: ChildProcess;
    readonly sent: Array<Record<string, unknown>>;
}

function createFakeAppServer(
    handler: (msg: Record<string, unknown>, respond: (payload: Record<string, unknown>) => void) => void,
): FakeAppServerProcess {
    const stdout = new EventEmitter();
    const sent: Array<Record<string, unknown>> = [];
    let stdinBuf = '';
    const respond = (payload: Record<string, unknown>): void => {
        setImmediate(() => stdout.emit('data', `${JSON.stringify(payload)}\n`));
    };
    const child = Object.assign(new EventEmitter(), {
        pid: 7777,
        stdout,
        stderr: undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: {
            write: (chunk: string) => {
                stdinBuf += chunk;
                let nl = stdinBuf.indexOf('\n');
                while (nl >= 0) {
                    const line = stdinBuf.slice(0, nl).trim();
                    stdinBuf = stdinBuf.slice(nl + 1);
                    if (line) {
                        const msg = JSON.parse(line) as Record<string, unknown>;
                        sent.push(msg);
                        handler(msg, respond);
                    }
                    nl = stdinBuf.indexOf('\n');
                }
                return true;
            },
            end: () => undefined,
        },
    }) as unknown as ChildProcess;
    return { child, sent };
}

describe('qaap-codex-prompt-suggestions', () => {

    it('extracts thread_id from Codex thread.started lines across chunks', () => {
        expect(parseQaapCodexThreadStartedLine('{"type":"turn.started"}')).to.equal(undefined);
        expect(parseQaapCodexThreadStartedLine('{"type":"thread.started","thread_id":"thr-123"}')).to.equal('thr-123');
        expect(parseQaapCodexThreadStartedLine('{"type":"thread.started","threadId":"thr-456"}')).to.equal('thr-456');

        const watcher = new QaapCodexThreadIdWatcher();
        const line = '{"type":"thread.started","thread_id":"01a2-thread"}\n';
        expect(watcher.push('{"type":"other"}\n')).to.equal(undefined);
        expect(watcher.push(line.slice(0, 20))).to.equal(undefined);
        expect(watcher.push(line.slice(20))).to.equal('01a2-thread');
        expect(watcher.threadId).to.equal('01a2-thread');
        // Ignores any later thread.started line.
        expect(watcher.push('{"type":"thread.started","thread_id":"second"}\n')).to.equal(undefined);
        expect(watcher.threadId).to.equal('01a2-thread');
    });

    it('enables watching only for attended, writable, non-conversational Codex turns', () => {
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true }, 'codex', {})).to.equal(true);
        expect(shouldWatchCodexPromptSuggestion({ interactiveQuestions: true }, 'codex', {})).to.equal(true);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true }, 'claude', {})).to.equal(false);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: false }, 'codex', {})).to.equal(false);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true, delegationRole: 'child' }, 'codex', {})).to.equal(false);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true, readOnlyWorkspace: true }, 'codex', {})).to.equal(false);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true, conversationalTurn: true }, 'codex', {})).to.equal(false);
        expect(shouldWatchCodexPromptSuggestion({ startedByPerson: true }, 'codex', { QAAP_CODEX_PROMPT_SUGGESTIONS: '0' })).to.equal(false);
    });

    it('restores source CODEX_HOME and strips all privileged Qaap tokens from sample env', () => {
        const sanitized = buildCodexPromptSuggestionEnv({
            HOME: '/home/alice',
            PATH: '/usr/bin',
            CODEX_HOME: '/tmp/qaap-codex-gate-overlay/codex-home',
            QAAP_GATE_TOKEN: 'secret-gate',
            QAAP_GATE_URL: 'http://127.0.0.1:4873',
            QAAP_AGENT_DELEGATION_TOKEN: 'secret-del',
            QAAP_TASK_TOKEN: 'secret-task',
            QAAP_PREVIEW_TOKEN: 'secret-prev',
            QAAP_TERMINAL_TOKEN: 'secret-term',
            QAAP_GIT_TOKEN: 'secret-git',
            QAAP_BG_TOKEN: 'secret-bg',
        }, '/home/alice/.codex');
        expect(sanitized.HOME).to.equal('/home/alice');
        expect(sanitized.CODEX_HOME).to.equal('/home/alice/.codex');
        expect(sanitized.QAAP_GATE_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_GATE_URL).to.equal(undefined);
        expect(sanitized.QAAP_AGENT_DELEGATION_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_TASK_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_PREVIEW_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_TERMINAL_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_GIT_TOKEN).to.equal(undefined);
        expect(sanitized.QAAP_BG_TOKEN).to.equal(undefined);
    });

    it('runs initialize -> thread/resume -> thread/sample read-only with MCP disabled and kills the process afterwards', async () => {
        const support = new QaapCodexPromptSuggestionSupport();
        const spawnedCommands: string[] = [];
        let killedCount = 0;
        const fake = createFakeAppServer((msg, respond) => {
            if (msg.method === 'initialize') {
                respond({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } });
            } else if (msg.method === 'thread/resume') {
                respond({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1', turns: [{ id: 'turn-1' }] } } });
            } else if (msg.method === 'thread/sample') {
                respond({ jsonrpc: '2.0', id: msg.id, result: { text: '  Add unit tests for math.js  \n' } });
            }
        });

        const result = await sampleCodexPromptSuggestion({
            cwd: '/repo',
            threadId: 'thr-1',
            env: { HOME: '/home/alice' },
            support,
            spawnAppServer: cmd => {
                spawnedCommands.push(cmd);
                return fake.child;
            },
            killProcessTree: () => { killedCount++; },
        });

        expect(result).to.equal('Add unit tests for math.js');
        expect(spawnedCommands).to.deep.equal(['codex app-server']);
        expect(killedCount).to.equal(1);

        const resumeCall = fake.sent.find(m => m.method === 'thread/resume');
        expect(resumeCall?.params).to.include({ threadId: 'thr-1', cwd: '/repo', sandbox: 'read-only', approvalPolicy: 'never', persistExtendedHistory: false });
        const sampleCall = fake.sent.find(m => m.method === 'thread/sample');
        expect(sampleCall?.params).to.include({ threadId: 'thr-1', expectedTurnId: 'turn-1', disableMcp: true, stream: false });
    });

    it('caches unsupported CLIs on -32601 Method not found and skips later spawns unless forced', async () => {
        const support = new QaapCodexPromptSuggestionSupport();
        let spawnCount = 0;
        const makeUnsupported = (): ChildProcess => createFakeAppServer((msg, respond) => {
            if (msg.method === 'initialize') {
                respond({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else if (msg.method === 'thread/resume') {
                respond({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-old', turns: [{ id: 't1' }] } } });
            } else if (msg.method === 'thread/sample') {
                respond({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
            }
        }).child;

        const first = await sampleCodexPromptSuggestion({
            cwd: '/repo',
            threadId: 'thr-old',
            env: {},
            support,
            spawnAppServer: () => { spawnCount++; return makeUnsupported(); },
            killProcessTree: () => undefined,
        });
        expect(first).to.equal(undefined);
        expect(spawnCount).to.equal(1);

        // Second call does not spawn again.
        const second = await sampleCodexPromptSuggestion({
            cwd: '/repo',
            threadId: 'thr-old',
            env: {},
            support,
            spawnAppServer: () => { spawnCount++; return makeUnsupported(); },
            killProcessTree: () => undefined,
        });
        expect(second).to.equal(undefined);
        expect(spawnCount).to.equal(1);

        // Explicit env=1 bypasses the cache.
        await sampleCodexPromptSuggestion({
            cwd: '/repo',
            threadId: 'thr-old',
            env: { QAAP_CODEX_PROMPT_SUGGESTIONS: '1' },
            support,
            spawnAppServer: () => { spawnCount++; return makeUnsupported(); },
            killProcessTree: () => undefined,
        });
        expect(spawnCount).to.equal(2);
    });

    it('times out cleanly and kills a hanging app-server', async () => {
        const support = new QaapCodexPromptSuggestionSupport();
        let killed = 0;
        const hanging = createFakeAppServer(() => { /* never responds */ });
        const result = await sampleCodexPromptSuggestion({
            cwd: '/repo',
            threadId: 'thr-hang',
            env: {},
            support,
            timeoutMs: 60,
            spawnAppServer: () => hanging.child,
            killProcessTree: () => { killed++; },
        });
        expect(result).to.equal(undefined);
        expect(killed).to.be.greaterThan(0);
    });

    describe('spawnProcessExtracted integration', () => {
        let logDir: string;

        beforeEach(() => {
            QaapCodexPromptSuggestionSupport.shared.reset();
            logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-codex-ps-spawn-'));
        });

        afterEach(() => {
            QaapCodexPromptSuggestionSupport.shared.reset();
            QaapCodexAppServerPool.shared.disposeAll();
            fs.rmSync(logDir, { recursive: true, force: true });
        });

        it('settles the Codex turn on close and emits the sampled prompt suggestion afterwards', async () => {
            const execStdout = new EventEmitter();
            const execStderr = new EventEmitter();
            const execChild = Object.assign(new EventEmitter(), {
                pid: 8001,
                stdout: execStdout,
                stderr: execStderr,
                stdin: { write: () => true, end: () => undefined },
                exitCode: null as number | null,
                signalCode: null as NodeJS.Signals | null,
            });
            const appServer = createFakeAppServer((msg, respond) => {
                if (msg.method === 'initialize') {
                    respond({ jsonrpc: '2.0', id: msg.id, result: {} });
                } else if (msg.method === 'thread/resume') {
                    respond({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-codex-1', turns: [{ id: 'turn-codex-1' }] } } });
                } else if (msg.method === 'thread/sample') {
                    respond({ jsonrpc: '2.0', id: msg.id, result: { text: 'Run npm test to verify' } });
                } else if (msg.method === 'thread/unsubscribe') {
                    respond({ jsonrpc: '2.0', id: msg.id, result: { status: 'unsubscribed' } });
                }
            });
            const task: QaapAgentTask = {
                id: 'task-codex-ps-1',
                title: 'Codex turn',
                command: 'codex exec --json -',
                cwd: logDir,
                agentId: 'codex',
                state: 'running',
                startedByPerson: true,
                createdAt: Date.now(),
                startedAt: Date.now(),
            };
            const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
            const suggestions: QaapAgentTaskPromptSuggestionEvent[] = [];
            const suggestionEmitter = new Emitter<QaapAgentTaskPromptSuggestionEvent>();
            suggestionEmitter.event(event => suggestions.push(event));
            const spawnedCommands: Array<{ command: string; env: NodeJS.ProcessEnv }> = [];
            let settledState: string | undefined;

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
                onDidReceivePromptSuggestionEmitter: suggestionEmitter,
                logPath: (id: string) => path.join(logDir, `${id}.log`),
                persist: () => Promise.resolve(),
                recordTaskLatencyMark: () => undefined,
                resolveTaskAgentId: () => 'codex',
                enforceAgentIsolationPolicy: () => undefined,
                ensureAgentCwdOwnershipAsync: async () => undefined,
                buildChildEnv: () => ({ HOME: logDir, PATH: process.env.PATH, QAAP_TASK_TOKEN: 'secret-token' }),
                applyToolGateEnv: () => undefined,
                toolGateWired: () => false,
                resolveAgentSpawnIdentity: () => ({}),
                spawnAgentCommand: (command: string, opts: { env: NodeJS.ProcessEnv }) => {
                    spawnedCommands.push({ command, env: opts.env });
                    return command.includes('app-server') ? appServer.child : (execChild as unknown as ChildProcess);
                },
                clearQueuedApprovalTimers: () => undefined,
                killAgentProcessTree: () => undefined,
                reapAgentProcessGroupAfterExit: () => undefined,
                fireOutput: () => undefined,
                finishTask: (_id: string, state: string) => {
                    settledState = state;
                    return undefined;
                },
                finishSuccessfulTaskAfterVerification: async () => {
                    settledState = 'verified';
                },
            } as unknown as QaapAgentTaskRunnerContext;

            await spawnProcessExtracted(ctx, task);
            execStdout.emit('data', '{"type":"thread.started","thread_id":"thr-codex-1"}\n');
            execStdout.emit('data', '{"type":"turn.completed"}\n');
            execChild.exitCode = 0;
            execChild.emit('close', 0);

            // Turn settles synchronously on close, without waiting for the suggestion.
            expect(settledState).to.not.equal(undefined);

            // Wait for the async app-server sample to complete and fire the suggestion event.
            await new Promise<void>(resolve => setTimeout(resolve, 40));
            expect(spawnedCommands.map(entry => entry.command)).to.deep.equal(['codex exec --json -', 'codex app-server']);
            expect(spawnedCommands[1].env.QAAP_TASK_TOKEN).to.equal(undefined);
            expect(suggestions).to.deep.equal([{ taskId: 'task-codex-ps-1', text: 'Run npm test to verify' }]);
        });
        it('reuses a warm pooled app-server across consecutive prompt suggestions without re-initializing', async () => {
            const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 1, idleTtlMs: 60_000 });
            const support = new QaapCodexPromptSuggestionSupport();
            let spawns = 0;
            const seenMethods: string[] = [];
            const spawnAppServer = (): ChildProcess => {
                spawns++;
                const fakeServer = createFakeAppServer((msg, respond) => {
                    if (typeof msg.method === 'string') {
                        seenMethods.push(msg.method);
                    }
                    if (msg.method === 'initialize') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: {} });
                    } else if (msg.method === 'thread/resume') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1', turns: [{ id: 'turn-1' }] } } });
                    } else if (msg.method === 'thread/sample') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: { text: 'Add a regression test' } });
                    } else if (msg.method === 'thread/unsubscribe') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: { status: 'unsubscribed' } });
                    }
                });
                return fakeServer.child;
            };
            try {
                const first = await sampleCodexPromptSuggestion({
                    cwd: logDir,
                    threadId: 'thr-1',
                    env: { CODEX_HOME: '/home/u/.codex' },
                    pool,
                    poolKey: 'u:1000',
                    support,
                    spawnAppServer,
                    killProcessTree: () => undefined,
                });
                const second = await sampleCodexPromptSuggestion({
                    cwd: logDir,
                    threadId: 'thr-1',
                    env: { CODEX_HOME: '/home/u/.codex' },
                    pool,
                    poolKey: 'u:1000',
                    support,
                    spawnAppServer,
                    killProcessTree: () => undefined,
                });
                expect(first).to.equal('Add a regression test');
                expect(second).to.equal('Add a regression test');
                expect(spawns).to.equal(1);
                expect(seenMethods.filter(m => m === 'initialize')).to.have.lengthOf(1);
                expect(seenMethods.filter(m => m === 'thread/sample')).to.have.lengthOf(2);
                expect(seenMethods.filter(m => m === 'thread/unsubscribe')).to.have.lengthOf(2);
            } finally {
                pool.disposeAll();
            }
        });

        it('discards the pooled worker when thread/unsubscribe fails so thread memory cannot accumulate', async () => {
            const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 1, idleTtlMs: 60_000 });
            const support = new QaapCodexPromptSuggestionSupport();
            let killed = 0;
            const spawnAppServer = (): ChildProcess => {
                const fakeServer = createFakeAppServer((msg, respond) => {
                    if (msg.method === 'initialize') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: {} });
                    } else if (msg.method === 'thread/resume') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1', turns: [{ id: 'turn-1' }] } } });
                    } else if (msg.method === 'thread/sample') {
                        respond({ jsonrpc: '2.0', id: msg.id, result: { text: 'Add a regression test' } });
                    } else if (msg.method === 'thread/unsubscribe') {
                        respond({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'cleanup failed' } });
                    }
                });
                return fakeServer.child;
            };
            try {
                const text = await sampleCodexPromptSuggestion({
                    cwd: logDir,
                    threadId: 'thr-1',
                    env: { CODEX_HOME: '/home/u/.codex' },
                    pool,
                    poolKey: 'u:1000',
                    support,
                    spawnAppServer,
                    killProcessTree: () => { killed++; },
                });
                expect(text).to.equal('Add a regression test');
                expect(killed).to.equal(1);
                expect(pool.idleCount()).to.equal(0);
            } finally {
                pool.disposeAll();
            }
        });
    });
});
