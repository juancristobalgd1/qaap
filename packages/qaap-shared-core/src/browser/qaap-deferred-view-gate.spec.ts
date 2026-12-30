// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapDeferredViewGate } from './qaap-deferred-view-gate';

describe('QaapDeferredViewGate', () => {

    it('normal open: the latest request is current when its load finishes', () => {
        const gate = new QaapDeferredViewGate();
        const ticket = gate.begin();
        expect(gate.isCurrent(ticket)).to.equal(true);
    });

    it('concurrent opens: only the most recent request stays current', () => {
        const gate = new QaapDeferredViewGate();
        const first = gate.begin();
        const second = gate.begin();
        expect(gate.isCurrent(first)).to.equal(false);
        expect(gate.isCurrent(second)).to.equal(true);
    });

    it('close before load: cancel() makes a pending request stale', () => {
        const gate = new QaapDeferredViewGate();
        const pending = gate.begin();
        gate.cancel();
        expect(gate.isCurrent(pending)).to.equal(false);
    });

    it('navigated away: a request started before another view opened is stale', () => {
        const gate = new QaapDeferredViewGate();
        const automations = gate.begin();
        gate.begin(); // the user opened another center page while Automations was loading
        expect(gate.isCurrent(automations)).to.equal(false);
    });

    it('failed load and retry: a new request after a failure is current again', () => {
        const gate = new QaapDeferredViewGate();
        gate.begin();
        const retry = gate.begin();
        expect(gate.isCurrent(retry)).to.equal(true);
    });
});
