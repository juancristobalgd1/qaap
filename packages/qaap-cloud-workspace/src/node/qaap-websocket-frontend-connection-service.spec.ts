// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { QaapWebsocketFrontendConnectionService } from './qaap-websocket-frontend-connection-service';

/** Exposes the protected bookkeeping the upstream service keeps per frontend id. */
class ProbedConnectionService extends QaapWebsocketFrontendConnectionService {
    readonly closed: string[] = [];
    protected override readonly logger = new MockLogger();

    addConnection(id: string): void {
        const channel = {
            onCloseEmitter: { fire: () => undefined },
            drainBuffer: () => undefined,
            close: () => { this.closed.push(id); },
        };
        this.connectionsByFrontend.set(id, channel as never);
    }

    /** What the upstream `disconnect` handler does with a non-zero timeout: arm the reconnect grace. */
    disconnectWithGrace(id: string): void {
        this.closeTimeouts.set(id, setTimeout(() => this.closeConnection(id, 'grace over'), 600_000));
    }

    /** What the upstream `disconnect` handler does first: consume a mark and close at once. */
    disconnect(id: string): void {
        if (this.channelsMarkedForClose.delete(id)) {
            this.closeConnection(id, 'marked');
        } else {
            this.disconnectWithGrace(id);
        }
    }

    isMarked(id: string): boolean {
        return this.channelsMarkedForClose.has(id);
    }

    hasGrace(id: string): boolean {
        return this.closeTimeouts.has(id);
    }

    dispose(): void {
        for (const handle of this.closeTimeouts.values()) {
            clearTimeout(handle);
        }
    }
}

describe('QaapWebsocketFrontendConnectionService', () => {
    let service: ProbedConnectionService;

    beforeEach(() => {
        service = new ProbedConnectionService();
    });

    afterEach(() => service.dispose());

    it('closes a connection whose socket already dropped at once (the page-unload beacon lost the race)', () => {
        service.addConnection('old-page');
        service.disconnectWithGrace('old-page');
        service.markForClose('old-page');
        expect(service.closed).to.deep.equal(['old-page']);
        expect(service.hasConnection('old-page')).to.equal(false);
        expect(service.hasGrace('old-page'), 'the grace timer is cleared').to.equal(false);
        expect(service.isMarked('old-page')).to.equal(false);
    });

    it('closes a still-connected page as soon as its socket disconnects', () => {
        service.addConnection('reloading');
        service.markForClose('reloading');
        expect(service.closed).to.deep.equal([]);
        expect(service.isMarked('reloading')).to.equal(true);
        service.disconnect('reloading');
        expect(service.closed).to.deep.equal(['reloading']);
        expect(service.hasGrace('reloading')).to.equal(false);
    });

    it('keeps the full reconnect grace for a client that disconnected without unloading (phone in background)', () => {
        service.addConnection('phone');
        service.disconnect('phone');
        expect(service.closed).to.deep.equal([]);
        expect(service.hasGrace('phone')).to.equal(true);
        expect(service.hasConnection('phone')).to.equal(true);
    });

    it('ignores an unknown or already closed frontend id instead of keeping a stale mark', () => {
        service.markForClose('never-seen');
        expect(service.isMarked('never-seen')).to.equal(false);
        expect(service.closed).to.deep.equal([]);
    });
});
