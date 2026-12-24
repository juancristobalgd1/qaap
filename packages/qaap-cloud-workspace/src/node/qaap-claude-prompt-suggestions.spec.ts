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
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapAgentTask, QaapAgentTaskPromptSuggestionEvent } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import {
    commandRequestsQaapPromptSuggestions,
    compareQaapCliVersions,
    QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG,
    QAAP_PROMPT_SUGGESTION_WAIT_MS,
    QaapClaudePromptSuggestionSupport,
    QaapPromptSuggestionWatcher,
    readQaapClaudeCliVersion,
} from './qaap-claude-prompt-suggestions';
import { QaapAgentFinalResultWatcher } from './qaap-agent-final-result-watcher';
import { shouldRequestPromptSuggestions, withPromptSuggestionFlag } from './qaap-agent-task-runner-streaming2';
import { spawnProcessExtracted } from './qaap-agent-task-runner-timeline2';

describe('qaap-claude-prompt-suggestions', () => {

    it('reads the prompt_suggestion line Claude Code sends after its result, across chunks', () => {
        const resultWatcher = new QaapAgentFinalResultWatcher();
        const watcher = new QaapPromptSuggestionWatcher();
        const result = '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n';
        const suggestion = '{"type":"prompt_suggestion","suggestion":"write unit tests for both","uuid":"u","session_id":"s"}\n';
        expect(resultWatcher.push(result)?.isError).to.equal(false);
        expect(watcher.push(result)).to.equal(undefined);
        expect(watcher.push(suggestion.slice(0, 30))).to.equal(undefined);
        expect(watcher.push(suggestion.slice(30))).to.equal('write unit tests for both');
        expect(watcher.suggestion).to.equal('write unit tests for both');
        // Reported once.
        expect(watcher.push(suggestion)).to.equal(undefined);
    });

    it('drops a suggestion line whose text is not worth offering', () => {
        const watcher = new QaapPromptSuggestionWatcher();
        expect(watcher.push('{"type":"prompt_suggestion","suggestion":"  …  "}\n')).to.equal(undefined);
        expect(watcher.suggestion).to.equal(undefined);
    });

    it('recognises the flag in a built command', () => {
        expect(commandRequestsQaapPromptSuggestions(`claude --print ${QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG} -p`)).to.equal(true);
        expect(commandRequestsQaapPromptSuggestions('claude --print -p')).to.equal(false);
        expect(commandRequestsQaapPromptSuggestions(undefined)).to.equal(false);
    });

    it('compares versions numerically', () => {
        expect(compareQaapCliVersions('2.1.261', '2.1.154')).to.be.greaterThan(0);
        expect(compareQaapCliVersions('2.1.153', '2.1.154')).to.be.lessThan(0);
        expect(compareQaapCliVersions('2.1.154', '2.1.154')).to.equal(0);
        expect(compareQaapCliVersions('latest', '2.1.154')).to.equal(undefined);
    });

    it('reads the CLI version from the native installer path, a version directory or the npm manifest', () => {
        expect(readQaapClaudeCliVersion('/home/u/.local/share/claude/versions/2.1.346', () => undefined)).to.equal('2.1.346');
        expect(readQaapClaudeCliVersion('/opt/homebrew/Caskroom/claude-code/2.1.200/claude', () => undefined)).to.equal('2.1.200');
        const manifests: Record<string, string> = {
            [path.join('/usr/lib/node_modules/@anthropic-ai/claude-code', 'package.json')]: '{"name":"@anthropic-ai/claude-code","version":"2.1.261"}',
        };
        expect(readQaapClaudeCliVersion('/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe', file => manifests[file])).to.equal('2.1.261');
        expect(readQaapClaudeCliVersion('/usr/bin/claude', () => undefined)).to.equal(undefined);
    });

    describe('QaapClaudePromptSuggestionSupport', () => {
        let dir: string;
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-claude-ps-'));
        });
        afterEach(() => {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        });
        const install = (version: string): string => {
            const pkg = path.join(dir, version, 'node_modules', '@anthropic-ai', 'claude-code');
            fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version }));
            const bin = path.join(pkg, 'bin', 'claude.exe');
            fs.writeFileSync(bin, '');
            return bin;
        };

        it('supports 2.1.261 (the production pin) and not 2.1.153', () => {
            expect(new QaapClaudePromptSuggestionSupport(() => install('2.1.261')).supports({})).to.equal(true);
            expect(new QaapClaudePromptSuggestionSupport(() => install('2.1.153')).supports({})).to.equal(false);
        });

        it('says no when the version cannot be read or the env turns it off, and yes when the env forces it', () => {
            expect(new QaapClaudePromptSuggestionSupport(() => undefined).supports({})).to.equal(false);
            expect(new QaapClaudePromptSuggestionSupport(() => undefined).supports({ QAAP_CLAUDE_PROMPT_SUGGESTIONS: '1' })).to.equal(true);
            expect(new QaapClaudePromptSuggestionSupport(() => install('2.1.300')).supports({ QAAP_CLAUDE_PROMPT_SUGGESTIONS: '0' })).to.equal(false);
        });
    });

    describe('command flag', () => {
        const yes = { supports: (): boolean => true };
        const no = { supports: (): boolean => false };

        it('is requested only for Claude Code, on a turn a person started, outside read-only runs, when the CLI has it', () => {
            expect(shouldRequestPromptSuggestions('claude', true, false, yes)).to.equal(true);
            expect(shouldRequestPromptSuggestions('claude', true, false, no)).to.equal(false);
            expect(shouldRequestPromptSuggestions('claude', undefined, false, yes)).to.equal(false);
            expect(shouldRequestPromptSuggestions('claude', true, true, yes)).to.equal(false);
            for (const agent of ['codex', 'openclaude', 'opencode', 'pi', 'copilot']) {
                expect(shouldRequestPromptSuggestions(agent, true, false, yes), agent).to.equal(false);
            }
        });

        it('rides in the model flags placeholder', () => {
            expect(withPromptSuggestionFlag({ model_flags: '--model opus' }, true).model_flags).to.equal(`--model opus ${QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG}`);
            expect(withPromptSuggestionFlag({ model_flags: '' }, true).model_flags).to.equal(QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG);
            expect(withPromptSuggestionFlag({ model_flags: '--model opus' }, false).model_flags).to.equal('--model opus');
        });
    });

    describe('post-result settleBeforeExit lifecycle', () => {
        let logDir: string;
        let clock: sinon.SinonFakeTimers | undefined;

        beforeEach(() => {
            logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-claude-ps-settle-'));
        });

        afterEach(() => {
            clock?.restore();
            clock = undefined;
            fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        });

        function createPostResultHarness(): {
            readonly child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number | null; signalCode: NodeJS.Signals | null };
            readonly task: QaapAgentTask;
            readonly ctx: QaapAgentTaskRunnerContext;
            readonly settled: Array<{ id: string; state: string; code: number | undefined }>;
            readonly outputs: string[];
            readonly suggestions: QaapAgentTaskPromptSuggestionEvent[];
            readonly kills: ChildProcess[];
        } {
            const stdout = new EventEmitter();
            const stderr = new EventEmitter();
            const child = Object.assign(new EventEmitter(), {
                pid: 9001,
                stdout,
                stderr,
                stdin: { write: () => true, end: () => undefined },
                exitCode: null as number | null,
                signalCode: null as NodeJS.Signals | null,
            });
            const task: QaapAgentTask = {
                id: 'task-ps-1',
                title: 'Prompt suggestion settle test',
                command: `claude --print --output-format stream-json --verbose --include-partial-messages ${QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG} -p "hi"`,
                cwd: logDir,
                agentId: 'claude',
                state: 'running',
                conversationalTurn: true,
                createdAt: Date.now(),
                startedAt: Date.now(),
            };
            const tasks = new Map<string, QaapAgentTask>([[task.id, task]]);
            const settled: Array<{ id: string; state: string; code: number | undefined }> = [];
            const outputs: string[] = [];
            const suggestions: QaapAgentTaskPromptSuggestionEvent[] = [];
            const kills: ChildProcess[] = [];
            const suggestionEmitter = new Emitter<QaapAgentTaskPromptSuggestionEvent>();
            suggestionEmitter.event(event => suggestions.push(event));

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
                resolveTaskAgentId: () => 'claude',
                enforceAgentIsolationPolicy: () => undefined,
                ensureAgentCwdOwnershipAsync: async () => undefined,
                buildChildEnv: () => ({ ...process.env }),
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
                fireOutput: (_id: string, chunk: unknown) => {
                    outputs.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
                },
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

            return { child, task, ctx, settled, outputs, suggestions, kills };
        }

        it('settles at result immediately, reads prompt_suggestion without logging it, and does not double-settle on close', async () => {
            const harness = createPostResultHarness();
            await spawnProcessExtracted(harness.ctx, harness.task);

            harness.child.stdout.emit('data', '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n');
            expect(harness.settled).to.deep.equal([{ id: 'task-ps-1', state: 'completed', code: 0 }]);
            expect(harness.kills).to.have.lengthOf(0);
            const outputsAtResult = harness.outputs.length;

            harness.child.stdout.emit('data', '{"type":"prompt_suggestion","suggestion":"add an integration test"}\n');
            expect(harness.suggestions).to.deep.equal([{ taskId: 'task-ps-1', text: 'add an integration test' }]);
            expect(harness.outputs).to.have.lengthOf(outputsAtResult);

            harness.child.exitCode = 0;
            harness.child.emit('close', 0);
            expect(harness.settled).to.have.lengthOf(1);
        });

        it('kills the lingering CLI after QAAP_PROMPT_SUGGESTION_WAIT_MS when no suggestion arrives', async () => {
            clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
            const harness = createPostResultHarness();
            await spawnProcessExtracted(harness.ctx, harness.task);

            harness.child.stdout.emit('data', '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n');
            expect(harness.settled).to.have.lengthOf(1);
            expect(harness.kills).to.have.lengthOf(0);

            clock.tick(QAAP_PROMPT_SUGGESTION_WAIT_MS - 1);
            expect(harness.kills).to.have.lengthOf(0);

            clock.tick(1);
            expect(harness.kills).to.have.lengthOf(1);

            harness.child.exitCode = 143;
            harness.child.emit('close', 143);
            expect(harness.settled).to.have.lengthOf(1);
        });
    });
});
