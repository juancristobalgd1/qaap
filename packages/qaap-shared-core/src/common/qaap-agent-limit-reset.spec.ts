// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isAgentOutOfQuota, parseAgentLimitResetAt } from './qaap-agent-limit-reset';

describe('parseAgentLimitResetAt', () => {
    // Wed 23 Dec 2026, 14:46 in Madrid.
    const NOW = Date.parse('2026-12-23T13:46:00Z');
    const iso = (message: string, now = NOW): string | undefined => {
        const at = parseAgentLimitResetAt(message, now);
        return at === undefined ? undefined : new Date(at).toISOString();
    };

    it('reads the day, the hour and the zone Claude Code names', () => {
        expect(iso('You\'ve hit your weekly limit · resets Dec 25 at 6am (Europe/Madrid) · out of usage credits')).to.equal('2026-12-25T05:00:00.000Z');
        expect(iso('You\'ve hit your limit · resets 5pm (UTC)')).to.equal('2026-12-23T17:00:00.000Z');
        // Already past today: tomorrow.
        expect(iso('You\'ve hit your weekly limit · resets 3am (UTC)')).to.equal('2026-12-24T03:00:00.000Z');
        expect(iso('You\'ve hit your weekly limit · resets Jan 2 at 12pm (UTC)')).to.equal('2027-01-02T12:00:00.000Z');
    });

    it('uses the offset of the reset day, not today\'s', () => {
        // Clocks go forward in Madrid on 28 March 2027.
        expect(iso('You\'ve hit your weekly limit · resets Mar 29 at 6am (Europe/Madrid)', Date.parse('2027-03-26T12:00:00Z'))).to.equal('2027-03-29T04:00:00.000Z');
    });

    it('reads a duration', () => {
        expect(iso('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 108h4m27s.')).to.equal('2026-12-28T01:50:27.000Z');
    });

    it('reads a full date', () => {
        const at = parseAgentLimitResetAt('You\'ve hit your usage limit. Upgrade to Plus to continue, or try again at Dec 24th, 2026 12:56 AM.', NOW);
        expect(at).to.equal(new Date(2026, 11, 24, 0, 56).getTime());
    });

    it('finds the notice inside a CLI log that names models and other times', () => {
        const log = '{"type":"system","model":"claude-opus-5-6"}\nthe lease resets 9am\n'
            + '{"type":"assistant","text":"You\'ve hit your weekly limit · resets Dec 25 at 6am (Europe/Madrid)","model":"claude-opus-5-6"}\n';
        expect(iso(log)).to.equal('2026-12-25T05:00:00.000Z');
    });

    it('stays silent when it cannot be sure', () => {
        for (const message of [
            undefined, 'You\'ve hit your usage limit.', 'exit code 1',
            // One model, or the free tier: the agent works with another model.
            'You\'ve hit your Opus limit · resets 5pm (UTC)', 'Free usage limit reached, resets 5pm (UTC)',
            'You\'ve hit your weekly limit · resets 6am (Nowhere/City)', 'You\'ve hit your weekly limit · resets soon',
            'You\'ve hit your weekly limit · resets Dec 20, 2026 at 6am (UTC)', 'You\'ve hit your weekly limit · resets 26am (UTC)',
        ]) {
            expect(parseAgentLimitResetAt(message, NOW), String(message)).to.equal(undefined);
        }
    });

    it('is over at the reset time', () => {
        expect([isAgentOutOfQuota(undefined, 5), isAgentOutOfQuota({}, 5), isAgentOutOfQuota({ limitResetAt: 6 }, 5), isAgentOutOfQuota({ limitResetAt: 5 }, 5)])
            .to.deep.equal([false, false, true, false]);
    });
});
