// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { ConnectionStatus, ConnectionStatusService } from '@theia/core/lib/browser/connection-status-service';
import { QaapBackendReachability, QaapBackendReachabilityService } from './qaap-backend-reachability-service';

disableImportJSDOM();

/** Manual clock: nothing fires until the test advances it, so no real timer is ever scheduled. */
class FakeClock {
    protected now = 0;
    protected nextId = 1;
    protected readonly timers = new Map<number, { at: number; handler: () => void }>();

    set(handler: () => void, delayMs: number): number {
        const id = this.nextId++;
        this.timers.set(id, { at: this.now + delayMs, handler });
        return id;
    }

    clear(id: number): void {
        this.timers.delete(id);
    }

    get pending(): number {
        return this.timers.size;
    }

    /** Advances time, firing due timers in order and letting promise continuations settle between them. */
    async advance(ms: number): Promise<void> {
        const target = this.now + ms;
        for (;;) {
            let next: [number, { at: number; handler: () => void }] | undefined;
            for (const entry of this.timers) {
                if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) {
                    next = entry;
                }
            }
            if (!next) {
                break;
            }
            this.timers.delete(next[0]);
            this.now = next[1].at;
            next[1].handler();
            await this.settle();
        }
        this.now = target;
        await this.settle();
    }

    protected async settle(): Promise<void> {
        for (let i = 0; i < 10; i++) {
            await Promise.resolve();
        }
    }
}

class FakeConnectionStatusService implements ConnectionStatusService {
    currentStatus = ConnectionStatus.ONLINE;
    protected readonly emitter = new Emitter<ConnectionStatus>();
    readonly onStatusChange = this.emitter.event;

    set(status: ConnectionStatus): void {
        this.currentStatus = status;
        this.emitter.fire(status);
    }
}

type FetchBehaviour = { status: number } | 'hang' | 'network-error';

class TestableReachabilityService extends QaapBackendReachabilityService {
    electron = false;
    navigatorOffline = false;
    behaviour: FetchBehaviour = { status: 200 };
    fetchCount = 0;

    constructor(readonly clock: FakeClock, status: FakeConnectionStatusService) {
        super();
        (this as unknown as { connectionStatusService: ConnectionStatusService }).connectionStatusService = status;
        this.init();
    }

    protected override fetchReadiness(_url: string, init: RequestInit): Promise<Pick<Response, 'status'>> {
        this.fetchCount++;
        const behaviour = this.behaviour;
        if (behaviour === 'network-error') {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (behaviour === 'hang') {
            return new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
        }
        return Promise.resolve({ status: behaviour.status });
    }

    protected override isElectron(): boolean {
        return this.electron;
    }

    protected override isNavigatorOffline(): boolean {
        return this.navigatorOffline;
    }

    protected override setTimer(handler: () => void, delayMs: number): unknown {
        return this.clock.set(handler, delayMs);
    }

    protected override clearTimer(handle: unknown): void {
        if (handle !== undefined) {
            this.clock.clear(handle as number);
        }
    }
}

describe('QaapBackendReachabilityService', () => {

    let clock: FakeClock;
    let status: FakeConnectionStatusService;
    let service: TestableReachabilityService;
    let changes: QaapBackendReachability[];

    beforeEach(() => {
        clock = new FakeClock();
        status = new FakeConnectionStatusService();
        service = new TestableReachabilityService(clock, status);
        changes = [];
        service.onDidChange(state => changes.push(state));
    });

    afterEach(() => {
        // Going online cancels the polling cycle; nothing may stay scheduled after a test.
        status.set(ConnectionStatus.ONLINE);
        expect(clock.pending).to.equal(0);
    });

    it('stays online and does not probe while the connection is up', async () => {
        await clock.advance(60000);
        expect(service.state).to.equal('online');
        expect(service.fetchCount).to.equal(0);
    });

    it('waits for the settle delay before classifying', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1499);
        expect(service.fetchCount).to.equal(0);
        expect(service.state).to.equal('online');
        await clock.advance(1);
        expect(service.state).to.equal('restarting');
    });

    it('classifies a probe that times out as restarting (the proxy is holding requests)', async () => {
        service.behaviour = 'hang';
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('online');
        await clock.advance(QaapBackendReachabilityService.PROBE_TIMEOUT_MS);
        expect(service.state).to.equal('restarting');
    });

    it('classifies a 502 as restarting', async () => {
        service.behaviour = { status: 502 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('restarting');
    });

    it('classifies a fetch TypeError as network-offline', async () => {
        service.behaviour = 'network-error';
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('network-offline');
    });

    it('classifies navigator.onLine === false as network-offline without probing', async () => {
        service.navigatorOffline = true;
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('network-offline');
        expect(service.fetchCount).to.equal(0);
    });

    it('classifies Electron as network-offline without probing', async () => {
        service.electron = true;
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('network-offline');
        expect(service.fetchCount).to.equal(0);
    });

    it('keeps the first 200 while offline silent (the socket is just reconnecting)', async () => {
        service.behaviour = { status: 200 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('online');
        expect(changes).to.deep.equal([]);
    });

    it('never shows restarting when the connection returns after a single 200', async () => {
        service.behaviour = { status: 200 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        status.set(ConnectionStatus.ONLINE);
        await clock.advance(30000);
        expect(service.state).to.equal('online');
        expect(changes).to.deep.equal([]);
    });

    it('reports restarting when a 200 repeats while the connection is still offline (tenant backend down)', async () => {
        service.behaviour = { status: 200 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('online');
        await clock.advance(QaapBackendReachabilityService.POLL_INTERVAL_MS);
        expect(service.state).to.equal('restarting');
        // The loop keeps running and the state sticks until the real ONLINE event.
        await clock.advance(QaapBackendReachabilityService.POLL_INTERVAL_MS * 3);
        expect(service.state).to.equal('restarting');
        expect(changes).to.deep.equal(['restarting']);
        status.set(ConnectionStatus.ONLINE);
        expect(service.state).to.equal('online');
    });

    it('stays restarting when a 200 follows a 5xx while still offline', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        service.behaviour = { status: 200 };
        await clock.advance(QaapBackendReachabilityService.POLL_INTERVAL_MS);
        expect(service.state).to.equal('restarting');
        expect(changes).to.deep.equal(['restarting']);
    });

    it('keeps probing every 5 s while offline and follows the backend coming back', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        expect(service.state).to.equal('restarting');
        service.behaviour = 'network-error';
        await clock.advance(QaapBackendReachabilityService.POLL_INTERVAL_MS);
        expect(service.state).to.equal('network-offline');
        expect(changes).to.deep.equal(['restarting', 'network-offline']);
    });

    it('returns to online when the connection comes back and stops probing', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        status.set(ConnectionStatus.ONLINE);
        expect(service.state).to.equal('online');
        const probes = service.fetchCount;
        await clock.advance(30000);
        expect(service.fetchCount).to.equal(probes);
        expect(changes).to.deep.equal(['restarting', 'online']);
    });

    it('whenOnline resolves true immediately while online', async () => {
        expect(await service.whenOnline(1000)).to.equal(true);
    });

    it('whenOnline resolves true once the connection returns', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        const result = service.whenOnline(10000);
        await clock.advance(2000);
        status.set(ConnectionStatus.ONLINE);
        expect(await result).to.equal(true);
    });

    it('whenOnline resolves false after the timeout', async () => {
        service.behaviour = { status: 503 };
        status.set(ConnectionStatus.OFFLINE);
        await clock.advance(1500);
        const result = service.whenOnline(3000);
        await clock.advance(3000);
        expect(await result).to.equal(false);
    });
});
