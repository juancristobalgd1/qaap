// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    conversationToSummary,
    createConversation,
    isFailedRunSummary,
    isMaxConcurrentRunsError,
    QaapConversationMessageError,
    isLastTurnCancelled,
    latestConversationTurnHasError,
    looksLikeSelfReportedAgentStopFailure,
    cancelConversation,
    optimisticStreamingSummary,
    preferQaapConversationSummary,
    postConversationMessage,
    registerConversationLiveCancel,
    type QaapAgentConversationSummaryDTO,
} from './qaap-agent-conversation-client';
import { createAgentTask } from './qaap-agent-task-client';

const summary = (partial: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
    id: 'conversation-1',
    cwd: '/workspace/project',
    agentId: 'qaiq',
    title: 'Fix preview',
    status: 'streaming',
    createdAt: 1,
    updatedAt: 10,
    messageCount: 1,
    ...partial,
});

describe('looksLikeSelfReportedAgentStopFailure', () => {
    it('matches a leading "Stopped:" or "Stopped." wording', () => {
        expect(looksLikeSelfReportedAgentStopFailure('Stopped: repeated tool failures detected')).to.be.true;
        expect(looksLikeSelfReportedAgentStopFailure('stopped. Could not complete the task.')).to.be.true;
    });

    it('does not match ordinary agent prose that happens to mention stopping', () => {
        expect(looksLikeSelfReportedAgentStopFailure('Stopped the dev server as requested.')).to.be.false;
        expect(looksLikeSelfReportedAgentStopFailure('I stopped here to ask a question.')).to.be.false;
        expect(looksLikeSelfReportedAgentStopFailure('Turn cancelled.')).to.be.false;
    });

    it('handles undefined/empty text', () => {
        expect(looksLikeSelfReportedAgentStopFailure(undefined)).to.be.false;
        expect(looksLikeSelfReportedAgentStopFailure('')).to.be.false;
        expect(looksLikeSelfReportedAgentStopFailure('   ')).to.be.false;
    });
});

describe('isLastTurnCancelled', () => {
    const cancelledAgent = { role: 'agent', traceEvents: [{ type: 'run_cancelled' }] };
    it('is true for an idle conversation whose last agent message recorded a user cancel', () => {
        expect(isLastTurnCancelled({ status: 'idle', messages: [{ role: 'user' }, cancelledAgent] })).to.equal(true);
    });
    it('is false for restart interruptions (failed), live runs and normal finishes', () => {
        expect(isLastTurnCancelled({ status: 'failed', messages: [cancelledAgent] })).to.equal(false);
        expect(isLastTurnCancelled({ status: 'streaming', messages: [cancelledAgent] })).to.equal(false);
        expect(isLastTurnCancelled({ status: 'idle', messages: [{ role: 'agent', traceEvents: [{ type: 'tool_call' }] }] })).to.equal(false);
        expect(isLastTurnCancelled({ status: 'idle', messages: [cancelledAgent, { role: 'user' }] })).to.equal(false);
    });
});

describe('isFailedRunSummary', () => {
    it('is true whenever the structured status is failed', () => {
        expect(isFailedRunSummary({ status: 'failed', lastMessageRole: 'agent', lastMessagePreview: 'anything' })).to.be.true;
        expect(isFailedRunSummary({ status: 'failed', lastMessageRole: 'user', lastMessagePreview: undefined })).to.be.true;
    });

    it('is true for an idle/settled conversation whose last agent message self-reports a stop/failure', () => {
        expect(isFailedRunSummary({
            status: 'idle',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Stopped: repeated tool failures detected',
        })).to.be.true;
        expect(isFailedRunSummary({
            status: 'settled',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Stopped: repeated tool failures detected',
        })).to.be.true;
    });

    it('is false for an ordinary idle conversation with unread agent activity', () => {
        expect(isFailedRunSummary({
            status: 'idle',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Here is the summary of the changes I made.',
        })).to.be.false;
    });

    it('is false for a user-cancelled turn (no self-reported-stop wording, no failed status)', () => {
        expect(isFailedRunSummary({
            status: 'idle',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Here is the partial output before you cancelled the run.',
        })).to.be.false;
    });

    it('ignores the self-reported-stop wording when the last message is from the user', () => {
        expect(isFailedRunSummary({
            status: 'idle',
            lastMessageRole: 'user',
            lastMessagePreview: 'Stopped: repeated tool failures detected',
        })).to.be.false;
    });
});

describe('preferQaapConversationSummary', () => {
    it('settles a streaming row when a failed server update has the same timestamp', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'streaming', updatedAt: 42 }),
            summary({ status: 'failed', updatedAt: 42, lastMessagePreview: 'Agent interrupted (exit 144).' }),
        );

        expect(result.status).to.equal('failed');
    });

    it('does not let an older failed update overwrite newer active stream state', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'streaming', updatedAt: 43 }),
            summary({ status: 'failed', updatedAt: 42 }),
        );

        expect(result.status).to.equal('streaming');
    });

    it('does not erase a same-tick failure with a stale idle summary', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'failed', updatedAt: 42 }),
            summary({ status: 'idle', updatedAt: 42 }),
        );

        expect(result.status).to.equal('failed');
    });

    it('does not revive a failed row from a same-tick streaming delta', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'failed', updatedAt: 42, messageCount: 4 }),
            summary({ status: 'streaming', updatedAt: 42, messageCount: 4 }),
        );

        expect(result.status).to.equal('failed');
    });

    it('allows a failed conversation to stream again only after a newer user turn', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'failed', updatedAt: 42, messageCount: 4 }),
            summary({ status: 'streaming', updatedAt: 43, messageCount: 5 }),
        );

        expect(result.status).to.equal('streaming');
    });

    it('accepts a same-millisecond idle-to-streaming transition when a drained follow-up increases messageCount', () => {
        const result = preferQaapConversationSummary(
            summary({ status: 'idle', updatedAt: 42, messageCount: 4 }),
            summary({ status: 'streaming', updatedAt: 42, messageCount: 5 }),
        );

        expect(result.status).to.equal('streaming');
        expect(result.messageCount).to.equal(5);
    });
});

describe('optimisticStreamingSummary', () => {
    it('is accepted over an idle summary with the same message count', () => {
        const idle = summary({ status: 'idle', updatedAt: 42, messageCount: 4 });

        const result = preferQaapConversationSummary(idle, optimisticStreamingSummary(idle));

        expect(result.status).to.equal('streaming');
        expect(result.updatedAt).to.equal(43);
    });

    it('lets a later server idle close the turn when the browser clock runs five minutes ahead', () => {
        const serverNow = 1_000_000;
        const clientClockLeadMs = 5 * 60 * 1000;
        const idle = summary({ status: 'idle', updatedAt: serverNow - 10_000, messageCount: 4 });
        const streaming = preferQaapConversationSummary(idle, optimisticStreamingSummary(idle));
        // The browser clock is ahead, but the optimistic row carries server time, never the client clock.
        expect(streaming.updatedAt).to.be.lessThan(serverNow + clientClockLeadMs);

        const serverIdle = summary({ status: 'idle', updatedAt: serverNow, messageCount: 5 });
        expect(preferQaapConversationSummary(streaming, serverIdle).status).to.equal('idle');
    });

    it('still leaves a failed row alone when a same-count optimistic stream is offered', () => {
        const failed = summary({ status: 'failed', updatedAt: 42, messageCount: 4 });

        expect(preferQaapConversationSummary(failed, optimisticStreamingSummary(failed)).status).to.equal('failed');
    });
});

describe('turn provenance in conversation summaries', () => {
    it('keeps the executed turn model separate from the next composer model', () => {
        const result = conversationToSummary({
            id: 'conversation-1',
            cwd: '/workspace/project',
            agentId: 'codex',
            title: 'Fix preview',
            status: 'failed',
            createdAt: 1,
            updatedAt: 10,
            agentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.6-sol' },
            messages: [
                {
                    id: 'user-1',
                    role: 'user',
                    content: 'Fix preview',
                    createdAt: 1,
                    turnAgentId: 'codex',
                    turnAgentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.6-luna' },
                },
                {
                    id: 'agent-1',
                    role: 'agent',
                    content: '',
                    createdAt: 2,
                    error: 'Not inside a trusted directory',
                },
            ],
        });

        expect(result.agentModel?.modelId).to.equal('gpt-5.6-sol');
        expect(result.lastTurnAgentId).to.equal('codex');
        expect(result.lastTurnAgentModel?.modelId).to.equal('gpt-5.6-luna');
        expect(result.turnAgentIds).to.deep.equal(['codex']);
    });
});

describe('latest-turn failure in client summaries', () => {
    const base = {
        id: 'conversation-2',
        cwd: '/workspace/project',
        agentId: 'opencode',
        title: 'Isolation check',
        createdAt: 1,
        updatedAt: 10,
    };

    it('does not keep a conversation failed after a clean follow-up', () => {
        const messages = [
            { id: 'u1', role: 'user' as const, content: 'first', createdAt: 1 },
            { id: 'a1', role: 'agent' as const, content: '', createdAt: 2, error: 'Permission denied' },
            { id: 'u2', role: 'user' as const, content: 'again', createdAt: 3 },
            { id: 'a2', role: 'agent' as const, content: 'fin', createdAt: 4 },
        ];
        expect(latestConversationTurnHasError(messages)).to.equal(false);
        const summary = conversationToSummary({ ...base, status: 'idle', messages });
        expect(summary.status).to.not.equal('failed');
        expect(isFailedRunSummary(summary)).to.equal(false);
    });

    it('stays failed when the latest turn errored', () => {
        const summary = conversationToSummary({
            ...base,
            status: 'idle',
            messages: [
                { id: 'u1', role: 'user', content: 'go', createdAt: 1 },
                { id: 'a1', role: 'agent', content: '', createdAt: 2, error: 'Agent failed (exit 1).' },
            ],
        });
        expect(summary.status).to.equal('failed');
    });
});

describe('create requests surface the server error text', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const failWith = (status: number, body: string): void => {
        globalThis.fetch = (async () => new Response(body, { status, statusText: 'Unprocessable Entity' })) as typeof fetch;
    };
    const readable = 'I cannot find the repository octo/app on the server and could not clone it again: no access.';

    it('createConversation throws the JSON error message, not the raw body', async () => {
        failWith(422, JSON.stringify({ error: readable, code: 'repository_clone_unavailable' }));
        const error = await createConversation({ cwd: 'github:octo/app' }).catch((e: Error) => e);
        expect((error as Error).message).to.equal(readable);
    });

    it('createAgentTask throws the JSON error message, not the raw body', async () => {
        failWith(422, JSON.stringify({ error: readable, code: 'repository_clone_unavailable' }));
        const error = await createAgentTask({ cwd: 'github:octo/app', prompt: 'fix it', agent: 'codex' }).catch((e: Error) => e);
        expect((error as Error).message).to.equal(readable);
    });

    it('keeps a non-JSON error body as is', async () => {
        failWith(500, 'Internal Server Error');
        const error = await createConversation({ cwd: 'github:octo/app' }).catch((e: Error) => e);
        expect((error as Error).message).to.equal('Internal Server Error');
    });

    it('maps the 429 body to a max-concurrent-runs error that keeps code, status and raw details', async () => {
        const body = JSON.stringify({ error: 'This session already runs 3 agents.', code: 'max-concurrent-runs' });
        failWith(429, body);
        const error = await createConversation({ cwd: 'github:octo/app' }).catch((e: Error) => e);
        expect(error).to.be.instanceOf(QaapConversationMessageError);
        expect(isMaxConcurrentRunsError(error)).to.equal(true);
        expect((error as QaapConversationMessageError).message).to.equal('This session already runs 3 agents.');
        expect((error as QaapConversationMessageError).details).to.equal(body);
    });
});

describe('composer plugin selection', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('sends the plugin IDs separately from the text on new tasks and follow-ups', async () => {
        const bodies: unknown[] = [];
        globalThis.fetch = async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({ id: 'conversation-1' });
        };
        const pluginIds = ['demo@mkt'];
        await createConversation({ cwd: '/repo', message: 'Hello', pluginIds });
        await postConversationMessage('conversation-1', 'Continue', { pluginIds });
        expect(bodies[0]).to.deep.include({ message: 'Hello', pluginIds });
        expect(bodies[1]).to.deep.include({ content: 'Continue', pluginIds });
    });
});

describe('cancelConversation always stops over HTTP', () => {
    const originalFetch = globalThis.fetch;
    let calls: Array<{ url: string; method: string | undefined }>;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    /** Replays one scripted outcome per fetch: a status, or a rejection for a network failure. */
    const script = (...outcomes: Array<number | 'network'>): void => {
        calls = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            // Other suites' timers may fetch during these tests; only the cancel calls are scripted.
            if (!url.endsWith('/conv-1/cancel')) {
                throw new TypeError('Unrelated request in cancel test');
            }
            calls.push({ url, method: init?.method });
            const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
            if (outcome === 'network') {
                throw new TypeError('Failed to fetch');
            }
            return new Response('', { status: outcome, statusText: outcome === 200 ? 'OK' : 'Error' });
        }) as typeof fetch;
    };

    it('posts the HTTP cancel even while a live WebSocket cancel handler is registered', async () => {
        script(200);
        let liveCalls = 0;
        const registration = registerConversationLiveCancel(async () => { liveCalls++; });
        try {
            await cancelConversation('conv-1');
        } finally {
            registration.dispose();
        }
        expect(liveCalls).to.equal(0);
        expect(calls).to.have.length(1);
        expect(calls[0].url.endsWith('/conv-1/cancel')).to.equal(true);
        expect(calls[0].method).to.equal('POST');
    });

    it('retries once after a network failure', async function (): Promise<void> {
        this.timeout(5_000);
        script('network', 200);
        await cancelConversation('conv-1');
        expect(calls).to.have.length(2);
    });

    it('retries once on a 5xx', async function (): Promise<void> {
        this.timeout(5_000);
        script(503, 200);
        await cancelConversation('conv-1');
        expect(calls).to.have.length(2);
    });

    it('does not retry a 4xx and surfaces the error', async () => {
        script(409);
        const error = await cancelConversation('conv-1').catch((e: Error) => e);
        expect(error).to.be.instanceOf(Error);
        expect(calls).to.have.length(1);
    });

    it('passes the abort signal to the POST and does not retry once it is aborted', async function (): Promise<void> {
        this.timeout(5_000);
        script('network', 200);
        const controller = new AbortController();
        const pending = cancelConversation('conv-1', controller.signal).catch((e: Error) => e);
        controller.abort();
        const error = await pending;
        expect(error).to.be.instanceOf(Error);
        expect(calls).to.have.length(1);
    });
});

describe('side chat fields in conversation summaries', () => {
    it('carries the side chat origin and its parent to the client summary', () => {
        const summary = conversationToSummary({
            id: 'side-1',
            cwd: '/workspace/project',
            agentId: 'opencode',
            title: 'why?',
            status: 'settled',
            createdAt: 1,
            updatedAt: 2,
            origin: 'side-chat',
            sideChatParentId: 'parent-1',
            messages: [],
        } as never);
        expect(summary.origin).to.equal('side-chat');
        expect(summary.sideChatParentId).to.equal('parent-1');
    });

    it('leaves the side chat fields out of a plain conversation', () => {
        const summary = conversationToSummary({
            id: 'plain-1',
            cwd: '/workspace/project',
            agentId: 'opencode',
            title: 'plain',
            status: 'settled',
            createdAt: 1,
            updatedAt: 2,
            messages: [],
        } as never);
        expect('origin' in summary).to.equal(false);
        expect('sideChatParentId' in summary).to.equal(false);
    });
});

describe('createConversation idempotent transient retry', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('retries transient 502 responses when clientRequestId is provided and succeeds on retry', async () => {
        let calls = 0;
        const created = { id: 'conv-retry-1', cwd: '/repo', agentId: 'pi', title: 'hi', status: 'streaming', createdAt: 1, updatedAt: 1, messages: [] };
        globalThis.fetch = (async () => {
            calls++;
            if (calls === 1) {
                return { ok: false, status: 502, statusText: 'Bad Gateway', text: async () => '', clone() { return this; } } as unknown as Response;
            }
            return { ok: true, status: 201, json: async () => created } as unknown as Response;
        }) as unknown as typeof fetch;
        const result = await createConversation({ cwd: '/repo', clientRequestId: 'req-502', message: 'hi' }, undefined, {
            wait: async () => undefined,
        });
        expect(calls).to.equal(2);
        expect(result.id).to.equal('conv-retry-1');
    });

    it('does not retry a 502 when clientRequestId is absent', async () => {
        let calls = 0;
        globalThis.fetch = (async () => {
            calls++;
            return { ok: false, status: 502, statusText: 'Bad Gateway', text: async () => '', clone() { return this; } } as unknown as Response;
        }) as unknown as typeof fetch;
        const error = await createConversation({ cwd: '/repo', message: 'hi' }, undefined, {
            wait: async () => undefined,
        }).catch((e: Error) => e);
        expect(error).to.be.instanceOf(Error);
        expect(calls).to.equal(1);
    });

    it('does not retry 409 dirty_workspace even with clientRequestId', async () => {
        let calls = 0;
        globalThis.fetch = (async () => {
            calls++;
            const resp = {
                ok: false,
                status: 409,
                statusText: 'Conflict',
                json: async () => ({ code: 'dirty_workspace', files: ['a.ts'], total: 1 }),
                clone: () => resp,
            };
            return resp as unknown as Response;
        }) as unknown as typeof fetch;
        const error = await createConversation({ cwd: '/repo', clientRequestId: 'req-409', message: 'hi' }, undefined, {
            wait: async () => undefined,
        }).catch((e: Error) => e);
        expect(error).to.be.instanceOf(Error);
        expect(calls).to.equal(1);
    });
});

describe('composer attachment ids in the conversation bodies', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const ID_A = '0123456789abcdef0123456789abcdef';
    const ID_B = 'fedcba9876543210fedcba9876543210';

    it('createConversation sends the attachment ids as [{id}] in the JSON body', async () => {
        const bodies: Array<Record<string, unknown>> = [];
        globalThis.fetch = async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({ id: 'conversation-1' });
        };
        await createConversation({ cwd: '/repo', message: 'Look', attachments: [{ id: ID_A }, { id: ID_B }] });
        expect(bodies[0]).to.deep.include({ attachments: [{ id: ID_A }, { id: ID_B }] });
        expect(bodies[0]?.message).to.equal('Look');
    });

    it('postConversationMessage sends [{id}] only when attachments are non-empty', async () => {
        const bodies: Array<Record<string, unknown>> = [];
        globalThis.fetch = async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({ id: 'conversation-1' });
        };
        await postConversationMessage('conversation-1', 'See attached', { attachments: [{ id: ID_A }] });
        await postConversationMessage('conversation-1', 'No files', { attachments: [] });
        await postConversationMessage('conversation-1', 'No files either');
        expect(bodies[0]).to.deep.include({ content: 'See attached', attachments: [{ id: ID_A }] });
        expect(bodies[1]).to.not.have.property('attachments');
        expect(bodies[2]).to.not.have.property('attachments');
    });

    it('postConversationMessage strips any extra keys from each attachment entry', async () => {
        let body: Record<string, unknown> = {};
        globalThis.fetch = async (_url, init) => {
            body = JSON.parse(String(init?.body));
            return Response.json({ id: 'conversation-1' });
        };
        await postConversationMessage('conversation-1', 'x', { attachments: [{ id: ID_A, name: 'secret.png' } as { id: string }] });
        expect(body.attachments).to.deep.equal([{ id: ID_A }]);
    });
});
