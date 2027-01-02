// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import { QaapBackendForkObserver, type QaapForkableModule } from './qaap-backend-fork-observer';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';

const BACKEND_MAIN = '/app/lib/backend/main.js';

interface FakeChild extends EventEmitter {
    readonly entry: string;
    connected: boolean;
    readonly sent: unknown[];
    send(message: unknown): boolean;
}

function fakeChild(entry: string): FakeChild {
    const child = new EventEmitter() as FakeChild & EventEmitter;
    Object.assign(child, {
        entry,
        connected: true,
        sent: [] as unknown[],
        send(message: unknown): boolean {
            this.sent.push(message);
            return true;
        }
    });
    return child;
}

interface EsModuleFixture {
    readonly forkable: QaapForkableModule;
    /** The `fork` an ES module that imported it from `child_process` calls right now. */
    esmFork(): QaapForkableModule['fork'];
    /** Calls the ES binding, as the upstream start-up does. */
    fork(entry: string): FakeChild;
    /** The sync the observer gets: copies the module object's `fork` to the ES binding, as `syncBuiltinESMExports()` does. */
    sync(): void;
    readonly originalFork: QaapForkableModule['fork'];
}

/**
 * A `child_process` module object and the binding of an ES module that imported `fork` from it. The binding only
 * changes when the sync runs, which is how an ES bundle behaves for a builtin module.
 */
function esModuleFixture(): EsModuleFixture {
    const originalFork = ((entry: string) => fakeChild(entry)) as unknown as QaapForkableModule['fork'];
    const forkable: QaapForkableModule = { fork: originalFork };
    let binding = originalFork;
    return {
        forkable,
        originalFork,
        esmFork: () => binding,
        fork: (entry: string) => binding(entry, []) as unknown as FakeChild,
        sync: () => {
            binding = forkable.fork;
        }
    };
}

function isPortMessage(message: unknown): message is { port: number } {
    return !!message && typeof message === 'object' && typeof (message as { port?: unknown }).port === 'number';
}

describe('QaapBackendForkObserver', () => {

    it('observes the backend fork that upstream makes through its ES binding', async () => {
        const fixture = esModuleFixture();
        const observed: FakeChild[] = [];
        const observer = new QaapBackendForkObserver(fixture.forkable, fixture.sync);
        await observer.observe(BACKEND_MAIN, child => observed.push(child as unknown as FakeChild), async () => {
            fixture.fork(BACKEND_MAIN);
        });
        expect(observed).to.have.length(1);
        expect(observed[0].entry).to.equal(BACKEND_MAIN);
    });

    it('restores fork and the ES binding as soon as the backend is forked, and passes other forks through', async () => {
        const fixture = esModuleFixture();
        const observed: unknown[] = [];
        const observer = new QaapBackendForkObserver(fixture.forkable, fixture.sync);
        await observer.observe(BACKEND_MAIN, child => observed.push(child), async () => {
            const other = fixture.fork('/app/other.js');
            expect(other.entry).to.equal('/app/other.js');
            expect(observed).to.have.length(0);
            fixture.fork(BACKEND_MAIN);
            expect(fixture.forkable.fork).to.equal(fixture.originalFork);
            expect(fixture.esmFork()).to.equal(fixture.originalFork);
        });
        expect(observed).to.have.length(1);
        expect(fixture.forkable.fork).to.equal(fixture.originalFork);
        expect(fixture.esmFork()).to.equal(fixture.originalFork);
    });

    it('restores fork when the backend is never forked, and when the start-up fails', async () => {
        const fixture = esModuleFixture();
        const observer = new QaapBackendForkObserver(fixture.forkable, fixture.sync);
        await observer.observe(BACKEND_MAIN, () => { throw new Error('not expected'); }, async () => undefined);
        expect(fixture.forkable.fork).to.equal(fixture.originalFork);
        expect(fixture.esmFork()).to.equal(fixture.originalFork);
        let failure: unknown;
        try {
            await observer.observe(BACKEND_MAIN, () => undefined, async () => {
                throw new Error('start-up failed');
            });
        } catch (error) {
            failure = error;
        }
        expect((failure as Error | undefined)?.message).to.equal('start-up failed');
        expect(fixture.forkable.fork).to.equal(fixture.originalFork);
        expect(fixture.esmFork()).to.equal(fixture.originalFork);
    });

    it('answers the backend\'s bridge messages before upstream resolves the port, and keeps them from upstream', async () => {
        const fixture = esModuleFixture();
        const bridge = new QaapCloudHandoffMainBridge();
        (bridge as unknown as { link: unknown }).link = {
            linkStatus: () => ({ linked: true }),
            sendTransfer: async () => ({ status: 200 })
        };
        const seenByUpstream: unknown[] = [];
        const observer = new QaapBackendForkObserver(fixture.forkable, fixture.sync);
        const port = await observer.observe(BACKEND_MAIN, child => bridge.attachToBackendProcess(child), () => new Promise<number>(resolve => {
            // Upstream: `fork(...)` from its ES import, then its 'message' listener on the returned child.
            const child = fixture.fork(BACKEND_MAIN);
            child.on('message', (message: unknown) => {
                seenByUpstream.push(message);
                if (isPortMessage(message)) {
                    resolve(message.port);
                }
            });
            child.emit('message', { qaapCloudHandoff: 'status', id: 's1' });
            child.emit('message', { qaapCloudHandoff: 'agent-turns', id: 't1', running: 2 });
            child.emit('message', { port: 43123 });
            expect(child.sent).to.deep.equal([{ qaapCloudHandoff: 'status-response', id: 's1', status: { linked: true } }]);
        }));
        expect(port).to.equal(43123);
        expect(seenByUpstream).to.deep.equal([{ port: 43123 }]);
        expect(bridge.getAgentTurns()).to.equal(2);
    });

    it('passes resolve-proxy requests to upstream unchanged, around several envelopes', async () => {
        const fixture = esModuleFixture();
        const bridge = new QaapCloudHandoffMainBridge();
        (bridge as unknown as { link: unknown }).link = { linkStatus: () => ({ linked: false }), sendTransfer: async () => ({ status: 0 }) };
        const seenByUpstream: unknown[] = [];
        const observer = new QaapBackendForkObserver(fixture.forkable, fixture.sync);
        const child = await observer.observe(BACKEND_MAIN, attached => bridge.attachToBackendProcess(attached), async () => {
            const forked = fixture.fork(BACKEND_MAIN);
            forked.on('message', (message: unknown) => seenByUpstream.push(message));
            return forked;
        });
        const proxy = { type: 'resolve-proxy', id: 'p1', url: 'https://example.test' };
        child.emit('message', proxy);
        child.emit('message', { qaapCloudHandoff: 'status', id: 's1' });
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b1', busy: true });
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b2', busy: false });
        child.emit('message', proxy);
        expect(seenByUpstream).to.deep.equal([proxy, proxy]);
        expect(child.sent.filter(message => (message as { qaapCloudHandoff?: string }).qaapCloudHandoff === 'status-response')).to.have.length(1);
    });
});
