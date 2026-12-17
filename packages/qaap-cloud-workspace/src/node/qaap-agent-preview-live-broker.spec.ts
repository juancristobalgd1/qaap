// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { EventEmitter } from 'events';
import type { Request, Response } from '@theia/core/shared/express';
import { QaapAgentPreviewLiveBroker } from './qaap-agent-preview-live-broker';

interface FakeSseClient {
    readonly req: EventEmitter;
    readonly res: EventEmitter & {
        chunks: string[];
        headers: Record<string, string>;
        statusCode?: number;
        writableEnded: boolean;
        status(code: number): FakeSseClient['res'];
        setHeader(name: string, value: string): void;
        flushHeaders(): void;
        write(chunk: string): boolean;
        end(): void;
    };
    close(): void;
}

function createFakeSseClient(): FakeSseClient {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), {
        chunks: [] as string[],
        headers: {} as Record<string, string>,
        statusCode: undefined as number | undefined,
        writableEnded: false,
        status(code: number) {
            res.statusCode = code;
            return res;
        },
        setHeader(name: string, value: string) {
            res.headers[name.toLowerCase()] = value;
        },
        flushHeaders() { /* noop */ },
        write(chunk: string) {
            res.chunks.push(chunk);
            return true;
        },
        end() {
            res.writableEnded = true;
            res.emit('close');
        },
    });
    return {
        req,
        res,
        close: () => {
            req.emit('close');
            res.end();
        },
    };
}

function extractLiveEvents(chunks: readonly string[]): Array<Record<string, unknown>> {
    const events: Array<Record<string, unknown>> = [];
    for (const chunk of chunks) {
        if (!chunk.startsWith('event: preview-live\n')) {
            continue;
        }
        const match = chunk.match(/^event: preview-live\ndata: (.+)\n\n$/);
        if (match) {
            events.push(JSON.parse(match[1]) as Record<string, unknown>);
        }
    }
    return events;
}

describe('QaapAgentPreviewLiveBroker', () => {
    let broker: QaapAgentPreviewLiveBroker;

    beforeEach(() => {
        broker = new QaapAgentPreviewLiveBroker();
    });

    afterEach(() => {
        broker.dispose();
    });

    it('returns undefined immediately when no live browser client is connected', async () => {
        const outcome = await broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'snapshot',
            request: {},
        });
        expect(outcome).to.equal(undefined);
    });

    it('revokes live and queued browser work for one task only, with no replay or stale completion', async () => {
        const tokens = new QaapToolGateTokenService();
        const tab = createFakeSseClient();
        broker.attachStream('alice', tab.req as unknown as Request, tab.res as unknown as Response);
        tokens.issueAgentMcp('stopped', 'alice', '/work', ['preview']);
        tokens.issueAgentMcp('other', 'alice', '/work', ['preview']);
        const stopped = tokens.previewSignal('stopped')!;
        const flow = (signal: AbortSignal) => broker.dispatchCommand('alice', {
            conversationId: 'conv-1', previewId: 'p', previewPath: '/qaap-preview/p/',
            operation: 'flow', request: { steps: [{ op: 'click', target: 'Save' }] },
        }, 5000, signal);
        const first = flow(stopped);
        const second = broker.dispatchCommand('alice', {
            conversationId: 'conv-1', previewId: 'p', previewPath: '/qaap-preview/p/',
            operation: 'interact', request: { action: 'click', text: 'Start' },
        }, 5000, stopped);
        const other = flow(tokens.previewSignal('other')!);
        const ids = extractLiveEvents(tab.res.chunks).map(event => String(event.requestId));
        tokens.revoke('stopped');
        expect(stopped.aborted).to.equal(true);
        expect((await first)?.ok).to.equal(false);
        expect((await second)?.ok).to.equal(false);
        expect((await flow(stopped))?.ok).to.equal(false);
        const events = extractLiveEvents(tab.res.chunks);
        expect(events).to.have.length(5);
        expect(events.filter(event => event.kind === 'cancel').map(event => event.requestId)).to.deep.equal(ids.slice(0, 2));
        expect(broker.submitResult('alice', { requestId: ids[0], handled: false })).to.equal(false);
        expect(broker.submitResult('alice', { requestId: ids[2], handled: true, ok: true, result: {} })).to.equal(true);
        expect((await other)?.ok).to.equal(true);
        tokens.issueAgentMcp('stopped', 'alice', '/work', ['preview']);
        expect(tokens.previewSignal('stopped')?.aborted).to.equal(false);
        expect(stopped.aborted).to.equal(true);
    });

    for (const reason of ['disconnect', 'timeout']) {
        it(`does not replay an in-flight flow after ${reason}`, async () => {
            const other = createFakeSseClient();
            const active = createFakeSseClient();
            for (const client of [other, active]) {
                broker.attachStream('alice', client.req as unknown as Request, client.res as unknown as Response);
            }
            const result = broker.dispatchCommand('alice', {
                conversationId: 'conv-1', previewId: 'prev-1', previewPath: '/qaap-preview/prev-1/',
                operation: 'flow', request: { steps: [{ op: 'click', target: 'Save' }] },
            }, 1000);
            if (reason === 'disconnect') {
                active.close();
            }
            expect((await result)?.ok).to.equal(false);
            expect(extractLiveEvents(other.res.chunks).filter(event => event.kind === 'command')).to.have.length(0);
        });
    }

    it('streams ensure-open events only to the matching owner', () => {
        const alice = createFakeSseClient();
        const bob = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);
        broker.attachStream('bob', bob.req as unknown as Request, bob.res as unknown as Response);

        const delivered = broker.notifyEnsureOpen('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'start',
            actionLabel: 'Opening preview',
        });

        expect(delivered).to.equal(1);
        const aliceEvents = extractLiveEvents(alice.res.chunks);
        const bobEvents = extractLiveEvents(bob.res.chunks);
        expect(aliceEvents).to.have.lengthOf(1);
        expect(aliceEvents[0].kind).to.equal('ensure-open');
        expect(aliceEvents[0].previewId).to.equal('prev-1');
        expect(bobEvents).to.have.lengthOf(0);
    });

    it('relays live commands and settles when the owning client submits a handled result', async () => {
        const alice = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);

        const promise = broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'interact',
            request: { action: 'click', text: 'Start' },
            actionLabel: 'Clicking Start',
        });

        const events = extractLiveEvents(alice.res.chunks);
        expect(events).to.have.lengthOf(1);
        const requestId = String(events[0].requestId);

        // Another owner cannot settle alice's pending command.
        expect(broker.submitResult('bob', { requestId, handled: true, ok: true, result: { spoofed: true } })).to.equal(false);

        expect(broker.submitResult('alice', {
            requestId,
            handled: true,
            ok: true,
            result: { url: 'http://127.0.0.1/qaap-preview/prev-1/', readiness: 'render_ready' },
        })).to.equal(true);

        const outcome = await promise;
        expect(outcome).to.deep.equal({
            ok: true,
            result: { url: 'http://127.0.0.1/qaap-preview/prev-1/', readiness: 'render_ready' },
        });
    });

    it('dispatches each command to only one client at a time and advances to the next only on decline', async () => {
        const tab1 = createFakeSseClient();
        const tab2 = createFakeSseClient();
        broker.attachStream('alice', tab1.req as unknown as Request, tab1.res as unknown as Response);
        broker.attachStream('alice', tab2.req as unknown as Request, tab2.res as unknown as Response);

        const promise = broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'interact',
            request: { action: 'click', selector: '#delete' },
        }, 10_000);

        // Newest client (tab2) receives the command first; tab1 must NOT receive it yet.
        expect(extractLiveEvents(tab2.res.chunks)).to.have.lengthOf(1);
        expect(extractLiveEvents(tab1.res.chunks)).to.have.lengthOf(0);
        const requestId = String(extractLiveEvents(tab2.res.chunks)[0].requestId);

        // Once tab2 declines, tab1 receives the command.
        broker.submitResult('alice', { requestId, handled: false });
        expect(extractLiveEvents(tab1.res.chunks)).to.have.lengthOf(1);

        // Once tab1 also declines, the broker falls back immediately to undefined.
        broker.submitResult('alice', { requestId, handled: false });
        const outcome = await promise;
        expect(outcome).to.equal(undefined);
    });

    it('never delivers a command to a second tab when the first tab handles it', async () => {
        const tab1 = createFakeSseClient();
        const tab2 = createFakeSseClient();
        broker.attachStream('alice', tab1.req as unknown as Request, tab1.res as unknown as Response);
        broker.attachStream('alice', tab2.req as unknown as Request, tab2.res as unknown as Response);

        const promise = broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'interact',
            request: { action: 'click', selector: '#submit' },
        }, 10_000);

        const requestId = String(extractLiveEvents(tab2.res.chunks)[0].requestId);
        broker.submitResult('alice', { requestId, handled: true, ok: true, result: { clicked: true } });

        const outcome = await promise;
        expect(outcome).to.deep.equal({ ok: true, result: { clicked: true } });
        expect(extractLiveEvents(tab1.res.chunks)).to.have.lengthOf(0);
    });

    it('resolves pending commands to undefined if the last connected client disconnects', async () => {
        const alice = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);

        const promise = broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'evaluate',
            request: { expression: '1 + 1' },
        }, 10_000);

        alice.close();
        const outcome = await promise;
        expect(outcome).to.equal(undefined);
        expect(broker.hasClients('alice')).to.equal(false);
    });

    it('broadcasts terminal-open events only to the owning user', () => {
        const alice = createFakeSseClient();
        const bob = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);
        broker.attachStream('bob', bob.req as unknown as Request, bob.res as unknown as Response);

        const delivered = broker.notifyTerminalOpen('alice', {
            conversationId: 'conv-1',
            terminalId: 800272424,
            title: 'dev-shell',
            cwd: '/workspace/app',
            operation: 'create',
        });

        expect(delivered).to.equal(1);
        const aliceEvents = extractLiveEvents(alice.res.chunks);
        expect(aliceEvents).to.have.lengthOf(1);
        expect(aliceEvents[0].kind).to.equal('terminal-open');
        expect(aliceEvents[0].terminalId).to.equal(800272424);
        expect(aliceEvents[0].title).to.equal('dev-shell');
        expect(extractLiveEvents(bob.res.chunks)).to.have.lengthOf(0);
    });

    it('relays office commands with the office-command kind and settles on the owner\'s result', async () => {
        const alice = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);

        const promise = broker.dispatchOfficeCommand('alice', {
            conversationId: 'conv-1',
            operation: 'state',
            request: {},
            action: { kind: 'inspect', args: [] },
        });

        const events = extractLiveEvents(alice.res.chunks);
        expect(events).to.have.lengthOf(1);
        expect(events[0].kind).to.equal('office-command');
        expect(events[0].operation).to.equal('state');
        const requestId = String(events[0].requestId);
        expect(broker.submitResult('alice', { requestId, handled: true, ok: true, result: { app: 'pdf' } })).to.equal(true);
        expect(await promise).to.deep.equal({ ok: true, result: { app: 'pdf' } });
    });

    it('sends a cancel frame to the running client when an office command times out, and no cancel for preview commands', async function (): Promise<void> {
        // Two 1 s timeouts (the broker's minimum) run back to back.
        this.timeout(10_000);
        const alice = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);

        const office = broker.dispatchOfficeCommand('alice', { conversationId: 'conv-1', operation: 'read', request: {} }, 1000);
        const requestId = String(extractLiveEvents(alice.res.chunks)[0].requestId);
        expect(await office).to.equal(undefined);
        const cancels = extractLiveEvents(alice.res.chunks).filter(event => event.kind === 'cancel');
        expect(cancels).to.have.lengthOf(1);
        expect(cancels[0].requestId).to.equal(requestId);

        const preview = broker.dispatchCommand('alice', {
            conversationId: 'conv-1',
            previewId: 'prev-1',
            previewPath: '/qaap-preview/prev-1/',
            operation: 'snapshot',
            request: {},
        }, 1000);
        expect(await preview).to.equal(undefined);
        expect(extractLiveEvents(alice.res.chunks).filter(event => event.kind === 'cancel')).to.have.lengthOf(1);
    });

    it('sends no cancel frame when the office command was handled before the timeout', async () => {
        const alice = createFakeSseClient();
        broker.attachStream('alice', alice.req as unknown as Request, alice.res as unknown as Response);

        const promise = broker.dispatchOfficeCommand('alice', { conversationId: 'conv-1', operation: 'goto', request: { page: 2 } }, 1000);
        const requestId = String(extractLiveEvents(alice.res.chunks)[0].requestId);
        broker.submitResult('alice', { requestId, handled: true, ok: true, result: { location: { page: 2, label: 'page 2 of 9' } } });
        expect(await promise).to.have.property('ok', true);
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(extractLiveEvents(alice.res.chunks).filter(event => event.kind === 'cancel')).to.have.lengthOf(0);
    });
});
