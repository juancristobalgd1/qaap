// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';

describe('QaapTenantActivityTracker.hasOnlyOpenConnections', () => {

    it('is false while a request, a turn or a protection window holds the tenant, whatever its open sockets', () => {
        const records = new Map<string, object>();
        const tracker = new QaapTenantActivityTracker();
        (tracker as unknown as { store: unknown }).store = {
            get: (login: string) => records.get(login),
            touch: () => undefined,
            setState: (login: string, _state: string, patch: object) => { records.set(login, patch); },
        };
        tracker.beginOperation('Alice', 'socket', 'websocket');
        tracker.beginOperation('bob', 'turn', 'agent');
        expect(tracker.isProtected('alice')).to.equal(true);
        expect(tracker.hasOnlyOpenConnections('alice')).to.equal(true);
        const release = tracker.beginOperation('alice', 'request', 'user');
        expect(tracker.hasOnlyOpenConnections('alice')).to.equal(false);
        release();
        expect(tracker.hasOnlyOpenConnections('alice')).to.equal(true);
        tracker.protect('alice', 60_000);
        expect(tracker.hasOnlyOpenConnections('alice')).to.equal(false);
    });
});
