// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { WebSocket as WsClient } from '@theia/core/shared/ws';
import {
    QAAP_AGENT_TASK_API_PATH,
    type QaapAgentTask,
    type QaapAgentTaskCwdGroup,
    type QaapAgentTaskEvent,
} from '../common/qaap-agent-task';
import {
    QaapAgentTaskEndpoint,
    toWireTaskForWs,
    toWireTaskGroupForWs,
} from './qaap-agent-task-endpoint';

const WS_PATH = `${QAAP_AGENT_TASK_API_PATH}/ws`;

function makeHeavyTask(overrides: Partial<QaapAgentTask> = {}): QaapAgentTask {
    return {
        id: 'task-1',
        title: 'Add wire projection',
        command: `codex --dangerously-skip-permissions -p '${'x'.repeat(5000)}'`,
        cwd: '/repo/project-a',
        agentId: 'codex',
        state: 'completed',
        exitCode: 0,
        createdAt: 1000,
        startedAt: 1100,
        finishedAt: 2500,
        ownerLogin: 'alice',
        clientRequestId: 'req-1',
        autoApprove: true,
        startedByPerson: true,
        agentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.4' },
        usage: { inputTokens: 9000, outputTokens: 1200, costUsd: 0.03 } as QaapAgentTask['usage'],
        latencyMarks: { submitAt: 900, acceptedAt: 1000 } as QaapAgentTask['latencyMarks'],
        worktreeBaselineFingerprint: 'sha256:baseline',
        worktreeFinishedFingerprint: 'sha256:finished',
        worktreeBaselineHead: 'abcdef123456',
        worktreeBaselineStatus: ' M src/a.ts\n M src/b.ts',
        worktreeBaselinePaths: ['src/a.ts', 'src/b.ts'],
        scopeLimitExceededFiles: ['src/c.ts'],
        sensitiveBaselineHashes: { '.env': 'deadbeef' },
        sensitiveSnapshotDir: '/tmp/qaap-sensitive/task-1',
        userRequest: 'Please optimize the WebSocket snapshot payload.',
        agentToolPlan: { mode: 'on-demand', hotToolsets: ['files'], coldToolsets: ['browser'] } as unknown as QaapAgentTask['agentToolPlan'],
        attachmentPromptLines: ['/tmp/att/a.png (image/png, 4096 bytes)'],
        verification: { status: 'passed', command: 'npm test', attempts: 1 },
        review: { status: 'passed', reason: 'Looks good', agentId: 'claude' },
        closingReport: { state: 'completed', summary: 'All green' } as unknown as QaapAgentTask['closingReport'],
        ...overrides,
    };
}

describe('QaapAgentTaskEndpoint WebSocket wire projection & compression', function (): void {
    this.timeout(10_000);

    describe('toWireTaskForWs', () => {
        it('keeps every field read by MobileProjectsActiveTasks and strips internal server-only fields', () => {
            const full = makeHeavyTask({
                state: 'queued',
                queuePosition: 2,
                parentId: 'leader-1',
                fallbackFromTaskId: 'failed-0',
                agentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.4-mini' },
                modelFallbackTaskId: 'retry-2',
            });

            const wire = toWireTaskForWs(full);

            expect(wire).to.deep.equal({
                id: 'task-1',
                cwd: '/repo/project-a',
                state: 'queued',
                createdAt: 1000,
                title: 'Add wire projection',
                command: full.command.slice(0, 81),
                agentId: 'codex',
                startedAt: 1100,
                finishedAt: 2500,
                queuePosition: 2,
                parentId: 'leader-1',
                verification: { status: 'passed', command: 'npm test', attempts: 1 },
                fallbackFromTaskId: 'failed-0',
                agentModel: { modelId: 'gpt-5.4-mini' },
                modelFallbackTaskId: 'retry-2',
            });

            const raw = wire as unknown as Record<string, unknown>;
            for (const forbidden of [
                'closingReport', 'review', 'worktreeBaselineStatus', 'worktreeBaselinePaths',
                'worktreeBaselineFingerprint', 'worktreeFinishedFingerprint', 'worktreeBaselineHead',
                'sensitiveBaselineHashes', 'sensitiveSnapshotDir', 'userRequest', 'agentToolPlan',
                'attachmentPromptLines', 'usage', 'latencyMarks', 'scopeLimitExceededFiles',
                'ownerLogin', 'clientRequestId', 'exitCode', 'autoApprove', 'startedByPerson',
            ]) {
                expect(raw[forbidden], forbidden).to.equal(undefined);
            }
        });

        it('omits agentModel when the task is not a fallback retry', () => {
            const wire = toWireTaskForWs(makeHeavyTask({ fallbackFromTaskId: undefined }));
            expect(wire.agentModel).to.equal(undefined);
        });

        it('preserves trimmed command for shell, untitled, and legacy agent-less tasks', () => {
            const longCmd = `npm run build ${'a'.repeat(3000)}`;

            const shellWire = toWireTaskForWs(makeHeavyTask({ agentId: 'shell', title: 'Build', command: longCmd }));
            expect(shellWire.command).to.have.length(2048);

            const untitledWire = toWireTaskForWs(makeHeavyTask({ agentId: 'codex', title: '', command: 'codex run fix' }));
            expect(untitledWire.command).to.equal('codex run fix');

            const legacyWire = toWireTaskForWs(makeHeavyTask({ agentId: undefined, title: 'Legacy task', command: 'claude -p hi' }));
            expect(legacyWire.command).to.equal('claude -p hi');
        });

        it('keeps only the 81-char label prefix of an agent task that has a title, trimmed like the Team label', () => {
            const prompt = `  codex -p '${'p'.repeat(4000)}'  `;
            const wire = toWireTaskForWs(makeHeavyTask({ agentId: 'codex', title: 'Titled', command: prompt }));
            expect(wire.command).to.have.length(81);
            expect(wire.command).to.equal(prompt.trim().slice(0, 81));
        });

        it('gives the Team activity label the same text as the full command, whitespace at the window edge included', () => {
            // Mirrors resolveTaskMemberActivityLabel (packages/qaap-shared-core/src/common/qaap-work-hub-team.ts).
            const teamLabel = (command: string | undefined, title: string): string | undefined => {
                const text = command?.trim() || title.trim();
                if (!text) {
                    return undefined;
                }
                return text.length > 80 ? `${text.slice(0, 77)}…` : text;
            };
            const alphabet = ['a', 'b', 'c', ' ', '\t', '\n', '-'];
            let seed = 7;
            const nextInt = (bound: number): number => {
                seed = (seed * 1103515245 + 12345) & 0x7fffffff;
                return seed % bound;
            };
            for (let i = 0; i < 2000; i++) {
                const length = i % 10 === 0 ? 2100 + nextInt(500) : nextInt(200);
                let command = '';
                for (let j = 0; j < length; j++) {
                    command += alphabet[nextInt(alphabet.length)];
                }
                const wire = toWireTaskForWs(makeHeavyTask({ agentId: 'codex', title: 'Titled', command }));
                expect(teamLabel(wire.command, 'Titled'), `case ${i}`).to.equal(teamLabel(command, 'Titled'));
            }
        });

        it('keeps a whitespace-only title and the full command, as the client treats it', () => {
            const wire = toWireTaskForWs(makeHeavyTask({ agentId: 'codex', title: '   ', command: 'codex run fix' }));
            expect(wire.title).to.equal('   ');
            expect(wire.command).to.equal('codex run fix');
        });
    });

    describe('toWireTaskGroupForWs', () => {
        it('omits cancelled and model-fallback-replaced tasks and drops empty groups', () => {
            const group: QaapAgentTaskCwdGroup = {
                cwd: '/repo/a',
                projectName: 'a',
                activeCount: 1,
                tasks: [
                    makeHeavyTask({ id: 'running-1', state: 'running' }),
                    makeHeavyTask({ id: 'cancelled-1', state: 'cancelled' }),
                    makeHeavyTask({ id: 'replaced-1', state: 'failed', modelFallbackTaskId: 'retry-1' }),
                    makeHeavyTask({ id: 'retry-1', state: 'completed', fallbackFromTaskId: 'replaced-1' }),
                ],
            };
            const projected = toWireTaskGroupForWs(group);
            expect(projected?.tasks.map(t => t.id)).to.deep.equal(['running-1', 'retry-1']);
            expect(projected?.activeCount).to.equal(1);

            const onlyCancelled: QaapAgentTaskCwdGroup = {
                cwd: '/repo/empty',
                projectName: 'empty',
                activeCount: 0,
                tasks: [makeHeavyTask({ id: 'c1', state: 'cancelled' })],
            };
            expect(toWireTaskGroupForWs(onlyCancelled)).to.equal(undefined);
        });
    });

    describe('WebSocket transport & live frames', () => {
        const servers: http.Server[] = [];
        afterEach(async () => {
            await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
                server.closeAllConnections();
                server.close(() => resolve());
            })));
        });

        async function startEndpoint(groups: QaapAgentTaskCwdGroup[]): Promise<{
            port: number;
            emit: (event: QaapAgentTaskEvent) => void;
            listenerCount: () => number;
        }> {
            const listeners = new Set<(event: QaapAgentTaskEvent) => void>();
            const endpoint = Object.create(QaapAgentTaskEndpoint.prototype) as QaapAgentTaskEndpoint;
            Object.assign(endpoint, {
                upgradeGate: { admit: async () => true },
                auth: {
                    authenticate: () => ({ kind: 'skip', userLogin: 'local' }),
                    resolveUserLogin: () => 'local',
                    ownsWorkspacePath: () => true,
                },
                runner: {
                    bindHelperApiUrl: () => undefined,
                    listAllGroupedByCwd: () => groups,
                    isAgentConfigured: () => true,
                    isQaiqInstalled: () => false,
                    listAgents: () => [{ id: 'codex', label: 'Codex', available: true }],
                    defaultAgent: () => 'codex',
                    onDidChangeTask: (listener: (event: QaapAgentTaskEvent) => void) => {
                        listeners.add(listener);
                        return { dispose: () => { listeners.delete(listener); } };
                    },
                },
            });
            const server = http.createServer();
            servers.push(server);
            endpoint.onStart(server);
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            return {
                port: (server.address() as AddressInfo).port,
                emit: event => {
                    for (const listener of listeners) {
                        listener(event);
                    }
                },
                listenerCount: () => listeners.size,
            };
        }

        it('negotiates permessage-deflate when offered and still serves uncompressed clients', async () => {
            const groups: QaapAgentTaskCwdGroup[] = [{
                cwd: '/repo/a',
                projectName: 'a',
                activeCount: 1,
                tasks: Array.from({ length: 40 }, (_, i) => makeHeavyTask({
                    id: `t-${i}`,
                    state: i === 0 ? 'running' : 'completed',
                    createdAt: 1000 + i,
                })),
            }];
            const { port } = await startEndpoint(groups);

            const compressed = await new Promise<{ ext: string; snapshot: { type: string; groups: unknown[] } }>((resolve, reject) => {
                let ext = '';
                const ws = new WsClient(`ws://127.0.0.1:${port}${WS_PATH}`, { perMessageDeflate: true });
                ws.once('upgrade', res => { ext = String(res.headers['sec-websocket-extensions'] ?? ''); });
                ws.once('message', data => {
                    const snapshot = JSON.parse(String(data)) as { type: string; groups: unknown[] };
                    ws.close();
                    resolve({ ext, snapshot });
                });
                ws.once('error', reject);
            });
            expect(compressed.ext).to.include('permessage-deflate');
            expect(compressed.snapshot.type).to.equal('snapshot');
            expect(compressed.snapshot.groups).to.have.length(1);

            const plain = await new Promise<{ ext: string; snapshot: { type: string } }>((resolve, reject) => {
                let ext = '';
                const ws = new WsClient(`ws://127.0.0.1:${port}${WS_PATH}`, { perMessageDeflate: false });
                ws.once('upgrade', res => { ext = String(res.headers['sec-websocket-extensions'] ?? ''); });
                ws.once('message', data => {
                    const snapshot = JSON.parse(String(data)) as { type: string };
                    ws.close();
                    resolve({ ext, snapshot });
                });
                ws.once('error', reject);
            });
            expect(plain.ext).to.equal('');
            expect(plain.snapshot.type).to.equal('snapshot');
        });

        it('closes a client whose inflated frame exceeds the inbound cap (1009), even when the compressed frame is tiny', async () => {
            const { port } = await startEndpoint([]);
            for (const perMessageDeflate of [true, false]) {
                const closeCode = await new Promise<number>((resolve, reject) => {
                    const ws = new WsClient(`ws://127.0.0.1:${port}${WS_PATH}`, { perMessageDeflate });
                    ws.once('message', () => {
                        // 1 MiB of zeros deflates to about 1 KiB on the wire but inflates far past the cap.
                        ws.send(Buffer.alloc(1024 * 1024));
                    });
                    ws.once('close', code => resolve(code));
                    ws.once('error', () => undefined);
                });
                expect(closeCode, `perMessageDeflate=${perMessageDeflate}`).to.equal(1009);
            }
        });

        it('still accepts client frames within the inbound cap', async () => {
            const { port } = await startEndpoint([]);
            const outcome = await new Promise<'open-after-message' | 'closed'>((resolve, reject) => {
                const ws = new WsClient(`ws://127.0.0.1:${port}${WS_PATH}`, { perMessageDeflate: true });
                ws.once('message', () => {
                    ws.send('{"type":"ping"}');
                    // A tolerated frame keeps the socket open; give the server time to react before we decide.
                    setTimeout(() => {
                        resolve(ws.readyState === WsClient.OPEN ? 'open-after-message' : 'closed');
                        ws.close();
                    }, 50);
                });
                ws.once('error', reject);
            });
            expect(outcome).to.equal('open-after-message');
        });

        it('sends minimal { id } output frames, projects live events, and recovers cleanly across reconnects', async () => {
            const runningTask = makeHeavyTask({ id: 'live-1', state: 'running', createdAt: 5000 });
            const cancelledTask = makeHeavyTask({ id: 'drop-1', state: 'cancelled', createdAt: 4000 });
            const groups: QaapAgentTaskCwdGroup[] = [{
                cwd: '/repo/project-a',
                projectName: 'project-a',
                activeCount: 1,
                tasks: [runningTask, cancelledTask],
            }];
            const srv = await startEndpoint(groups);

            const received = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
                const frames: Array<Record<string, unknown>> = [];
                const ws = new WsClient(`ws://127.0.0.1:${srv.port}${WS_PATH}`, { perMessageDeflate: true });
                ws.on('message', data => {
                    const msg = JSON.parse(String(data)) as Record<string, unknown>;
                    frames.push(msg);
                    if (msg.type === 'snapshot') {
                        srv.emit({ type: 'output', task: runningTask, chunk: 'hello ' });
                        srv.emit({ type: 'output', task: runningTask, chunk: 'world\n' });
                        srv.emit({ type: 'completed', task: { ...runningTask, state: 'completed', finishedAt: 9000 } });
                    } else if (msg.type === 'completed') {
                        // Abrupt disconnect to verify cleanup + reconnect
                        ws.terminate();
                        ws.once('close', () => resolve(frames));
                    }
                });
                ws.once('error', reject);
            });

            const snapshotFrame = received.find(f => f.type === 'snapshot') as { groups: Array<{ tasks: Array<Record<string, unknown>> }> };
            expect(snapshotFrame.groups[0].tasks.map(t => t.id)).to.deep.equal(['live-1']);
            expect(snapshotFrame.groups[0].tasks[0].closingReport).to.equal(undefined);
            expect(snapshotFrame.groups[0].tasks[0].command).to.have.length(81);

            const outputFrames = received.filter(f => f.type === 'output');
            expect(outputFrames).to.deep.equal([
                { type: 'output', task: { id: 'live-1' }, chunk: 'hello ' },
                { type: 'output', task: { id: 'live-1' }, chunk: 'world\n' },
            ]);

            const completedFrame = received.find(f => f.type === 'completed') as { task: Record<string, unknown> };
            expect(completedFrame.task.id).to.equal('live-1');
            expect(completedFrame.task.state).to.equal('completed');
            expect(completedFrame.task.finishedAt).to.equal(9000);
            expect(completedFrame.task.closingReport).to.equal(undefined);
            expect(completedFrame.task.command).to.have.length(81);

            // Allow server close cleanup, then reconnect and verify clean snapshot
            await new Promise(resolve => setTimeout(resolve, 25));
            expect(srv.listenerCount()).to.equal(0);

            const reconnectSnapshot = await new Promise<{ type: string; groups: Array<{ tasks: Array<{ id: string }> }> }>((resolve, reject) => {
                const ws = new WsClient(`ws://127.0.0.1:${srv.port}${WS_PATH}`, { perMessageDeflate: true });
                ws.once('message', data => {
                    const msg = JSON.parse(String(data)) as { type: string; groups: Array<{ tasks: Array<{ id: string }> }> };
                    ws.close();
                    ws.once('close', () => resolve(msg));
                });
                ws.once('error', reject);
            });
            expect(reconnectSnapshot.type).to.equal('snapshot');
            expect(reconnectSnapshot.groups[0].tasks.map(t => t.id)).to.deep.equal(['live-1']);
        });
    });
});
