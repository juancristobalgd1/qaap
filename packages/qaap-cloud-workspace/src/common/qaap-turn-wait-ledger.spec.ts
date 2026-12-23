// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTurnWaitLedger, turnWaitKey } from './qaap-turn-wait-ledger';

const MINUTE = 60 * 1000;

describe('QaapTurnWaitLedger', () => {
    const base = Date.parse('2026-07-02T12:00:00Z');
    const key = turnWaitKey('conv-1', 'task-1');

    it('reports no wait for a turn that never had a pending approval', () => {
        const ledger = new QaapTurnWaitLedger();
        expect(ledger.observe(key, base, undefined)).to.deep.equal({ waitedMs: 0 });
        expect(ledger.observe(key, base + MINUTE, undefined)).to.deep.equal({ waitedMs: 0 });
    });

    it('adds up several separate approval episodes of the same turn', () => {
        const ledger = new QaapTurnWaitLedger();
        ledger.observe(key, base + 10 * MINUTE, base + 10 * MINUTE);
        ledger.observe(key, base + 20 * MINUTE, base + 10 * MINUTE);
        expect(ledger.observe(key, base + 30 * MINUTE, undefined)).to.deep.equal({ waitedMs: 10 * MINUTE, lastWaitSeenMs: base + 20 * MINUTE });
        ledger.observe(key, base + 40 * MINUTE, base + 40 * MINUTE);
        ledger.observe(key, base + 50 * MINUTE, base + 40 * MINUTE);
        expect(ledger.observe(key, base + 55 * MINUTE, undefined)).to.deep.equal({ waitedMs: 20 * MINUTE, lastWaitSeenMs: base + 50 * MINUTE });
    });

    it('counts overlapping requests once: one episode stays open while any request is pending', () => {
        const ledger = new QaapTurnWaitLedger();
        ledger.observe(key, base + 10 * MINUTE, base + 10 * MINUTE);
        // The oldest request was answered and a newer one is now the oldest pending.
        expect(ledger.observe(key, base + 20 * MINUTE, base + 15 * MINUTE)).to.deep.equal({ waitedMs: 0 });
        expect(ledger.observe(key, base + 30 * MINUTE, undefined)).to.deep.equal({ waitedMs: 10 * MINUTE, lastWaitSeenMs: base + 20 * MINUTE });
    });

    it('keeps one total per turn key', () => {
        const ledger = new QaapTurnWaitLedger();
        const other = turnWaitKey('conv-1', 'task-2');
        ledger.observe(key, base, base);
        ledger.observe(key, base + 5 * MINUTE, undefined);
        expect(ledger.observe(other, base + 5 * MINUTE, undefined)).to.deep.equal({ waitedMs: 0 });
    });

    it('drops entries whose turn is no longer streaming, so a new turn starts from zero', () => {
        const ledger = new QaapTurnWaitLedger();
        const other = turnWaitKey('conv-2', 'task-9');
        ledger.observe(key, base, base);
        ledger.observe(key, base + 5 * MINUTE, undefined);
        ledger.observe(other, base, base);
        expect(ledger.size).to.equal(2);
        ledger.retainOnly(new Set([other]));
        expect(ledger.size).to.equal(1);
        expect(ledger.observe(key, base + 6 * MINUTE, undefined)).to.deep.equal({ waitedMs: 0 });
    });

    it('builds keys from the conversation id and the turn task id', () => {
        expect(turnWaitKey('a', 'b')).not.to.equal(turnWaitKey('a\nb', ''));
        expect(turnWaitKey('a', 'b')).not.to.equal(turnWaitKey('b', 'a'));
    });
});
