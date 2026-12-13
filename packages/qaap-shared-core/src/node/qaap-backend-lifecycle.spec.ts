// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';
import { QaapWriterLockTiming } from './qaap-writer-lock-timing';

describe('QaapBackendLifecycle', () => {

    interface FakeServer { closeCalls: number; closeIdleCalls: number }

    function fakeServer(withCloseIdle = true): { server: http.Server; counts: FakeServer } {
        const counts: FakeServer = { closeCalls: 0, closeIdleCalls: 0 };
        const fake: Record<string, unknown> = {
            close: (): void => { counts.closeCalls++; },
        };
        if (withCloseIdle) {
            fake.closeIdleConnections = (): void => { counts.closeIdleCalls++; };
        }
        return { server: fake as unknown as http.Server, counts };
    }

    let savedEnv: string | undefined;
    let savedInfo: typeof console.info;

    beforeEach(() => {
        savedEnv = process.env.QAAP_CLOSE_LISTENER_ON_STOP;
        delete process.env.QAAP_CLOSE_LISTENER_ON_STOP;
        savedInfo = console.info;
        console.info = (): void => undefined;
    });

    afterEach(() => {
        console.info = savedInfo;
        if (savedEnv === undefined) {
            delete process.env.QAAP_CLOSE_LISTENER_ON_STOP;
        } else {
            process.env.QAAP_CLOSE_LISTENER_ON_STOP = savedEnv;
        }
    });

    it('moves starting -> serving -> stopping', () => {
        const lifecycle = new QaapBackendLifecycle();
        expect(lifecycle.state).to.equal('starting');
        lifecycle.onStart(fakeServer().server);
        expect(lifecycle.state).to.equal('serving');
        lifecycle.onStop();
        expect(lifecycle.state).to.equal('stopping');
    });

    it('closes the listener and idle connections exactly once, and a second onStop is a no-op', () => {
        const lifecycle = new QaapBackendLifecycle();
        const { server, counts } = fakeServer();
        lifecycle.onStart(server);
        lifecycle.onStop();
        lifecycle.onStop();
        expect(counts.closeCalls).to.equal(1);
        expect(counts.closeIdleCalls).to.equal(1);
    });

    it('keeps the listener open when QAAP_CLOSE_LISTENER_ON_STOP=0 but still reports stopping', () => {
        process.env.QAAP_CLOSE_LISTENER_ON_STOP = '0';
        const lifecycle = new QaapBackendLifecycle();
        const { server, counts } = fakeServer();
        lifecycle.onStart(server);
        lifecycle.onStop();
        expect(lifecycle.state).to.equal('stopping');
        expect(counts.closeCalls).to.equal(0);
        expect(counts.closeIdleCalls).to.equal(0);
    });

    it('tolerates a server without closeIdleConnections', () => {
        const lifecycle = new QaapBackendLifecycle();
        const { server, counts } = fakeServer(false);
        lifecycle.onStart(server);
        expect(() => lifecycle.onStop()).to.not.throw();
        expect(counts.closeCalls).to.equal(1);
    });

    it('returns synchronously (not a promise)', () => {
        const lifecycle = new QaapBackendLifecycle();
        lifecycle.onStart(fakeServer().server);
        const result: unknown = lifecycle.onStop();
        expect(result).to.equal(undefined);
    });

    it('does not throw when stopped before it ever started', () => {
        const lifecycle = new QaapBackendLifecycle();
        expect(() => lifecycle.onStop()).to.not.throw();
        expect(lifecycle.state).to.equal('stopping');
    });

    it('reports the time from the writer lock to serving, once the lock was taken', () => {
        const lines: string[] = [];
        const originalInfo = console.info;
        console.info = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
        try {
            QaapWriterLockTiming.clear();
            new QaapBackendLifecycle().onStart(fakeServer().server);
            expect(lines.some(line => line.includes('after writer lock'))).to.equal(false);

            QaapWriterLockTiming.markAcquired();
            new QaapBackendLifecycle().onStart(fakeServer().server);
            const timed = lines.filter(line => /^\[qaap-lifecycle\] serving \d+ ms after writer lock$/.test(line));
            expect(timed).to.have.length(1);
            expect(lines.some(line => line.startsWith('[qaap-lifecycle] serving at '))).to.equal(true);
        } finally {
            QaapWriterLockTiming.clear();
            console.info = originalInfo;
        }
    });

    it('fires onDidServe once, after the state is serving', () => {
        const lifecycle = new QaapBackendLifecycle();
        const seen: string[] = [];
        lifecycle.onDidServe(() => seen.push(lifecycle.state));
        expect(seen).to.deep.equal([]);
        lifecycle.onStart(fakeServer().server);
        expect(seen).to.deep.equal(['serving']);
    });

    it('runWhenServing defers the task until onDidServe, then on a later tick', async () => {
        const lifecycle = new QaapBackendLifecycle();
        const ran: string[] = [];
        lifecycle.runWhenServing(() => ran.push('probe'));
        lifecycle.onStart(fakeServer().server);
        expect(ran).to.deep.equal([]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(ran).to.deep.equal(['probe']);
    });

    it('runWhenServing runs the task on a later tick when already serving', async () => {
        const lifecycle = new QaapBackendLifecycle();
        lifecycle.onStart(fakeServer().server);
        const ran: string[] = [];
        lifecycle.runWhenServing(() => ran.push('probe'));
        expect(ran).to.deep.equal([]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(ran).to.deep.equal(['probe']);
    });

    it('runWhenServing never runs the task when the backend stops before serving', async () => {
        const lifecycle = new QaapBackendLifecycle();
        const ran: string[] = [];
        lifecycle.runWhenServing(() => ran.push('probe'));
        lifecycle.onStop();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(ran).to.deep.equal([]);
    });

    it('swallows a throwing server.close', () => {
        const lifecycle = new QaapBackendLifecycle();
        const originalWarn = console.warn;
        console.warn = (): void => undefined;
        try {
            lifecycle.onStart({ close: () => { throw new Error('boom'); } } as unknown as http.Server);
            expect(() => lifecycle.onStop()).to.not.throw();
        } finally {
            console.warn = originalWarn;
        }
    });
});
