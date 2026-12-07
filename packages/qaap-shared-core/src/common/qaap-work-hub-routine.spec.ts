// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { normalizeRoutineIntervalHours, routineIsDue, type QaapWorkHubRoutine } from './qaap-work-hub-routine';
import { isConversationAutoApproveEnabled } from './qaap-agent-conversation-client';

function sampleRoutine(overrides: Partial<QaapWorkHubRoutine> = {}): QaapWorkHubRoutine {
    return {
        id: 'r1',
        title: 'Nightly tests',
        prompt: 'npm test',
        cwd: '/workspace/repos/qaap',
        trigger: 'interval',
        intervalHours: 24,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

describe('qaap-work-hub-routine', () => {
    it('normalizeRoutineIntervalHours clamps to 1..168', () => {
        expect(normalizeRoutineIntervalHours(undefined)).to.equal(24);
        expect(normalizeRoutineIntervalHours(0)).to.equal(1);
        expect(normalizeRoutineIntervalHours(999)).to.equal(168);
    });

    it('routineIsDue respects enabled, trigger, and last run', () => {
        const now = 1_000_000;
        expect(routineIsDue(sampleRoutine({ enabled: false }), now)).to.equal(false);
        expect(routineIsDue(sampleRoutine({ trigger: 'manual' }), now)).to.equal(false);
        expect(routineIsDue(sampleRoutine({ lastRunState: 'running' }), now)).to.equal(false);
        expect(routineIsDue(sampleRoutine({ lastRunAt: now - 25 * 60 * 60 * 1000 }), now)).to.equal(true);
        expect(routineIsDue(sampleRoutine({ lastRunAt: now - 60 * 60 * 1000 }), now)).to.equal(false);
    });

    it('routineIsDue evaluates cron trigger', () => {
        const slot = Date.parse('2026-05-30T06:00:00.000Z');
        const routine = sampleRoutine({
            trigger: 'cron',
            cronExpression: '0 6 * * *',
            timezone: 'UTC',
            enabled: true,
        });
        expect(routineIsDue(routine, slot + 60_000)).to.equal(true);
        expect(routineIsDue({ ...routine, lastRunAt: slot }, slot + 60_000)).to.equal(false);
    });

    it('routineIsDue waits for the first slot after scheduledFrom', () => {
        const slot = Date.UTC(2026, 11, 7, 9, 0, 0); // a Monday, 09:00 UTC
        const routine = sampleRoutine({ trigger: 'cron', cronExpression: '0 9 * * 1-5', timezone: 'UTC' });
        // Created after Monday's slot: nothing is due until Tuesday 09:00.
        const createdAfterSlot = { ...routine, scheduledFrom: slot + 60 * 60 * 1000 };
        expect(routineIsDue(createdAfterSlot, slot + 2 * 60 * 60 * 1000)).to.equal(false);
        expect(routineIsDue(createdAfterSlot, slot + 24 * 60 * 60 * 1000 + 60_000)).to.equal(true);
        // Interval routines count from the anchor too.
        const interval = sampleRoutine({ trigger: 'interval', intervalHours: 24, scheduledFrom: slot });
        expect(routineIsDue(interval, slot + 23 * 60 * 60 * 1000)).to.equal(false);
        expect(routineIsDue(interval, slot + 24 * 60 * 60 * 1000)).to.equal(true);
    });

    it('isConversationAutoApproveEnabled defaults to true unless explicitly false', () => {
        expect(isConversationAutoApproveEnabled({})).to.equal(true);
        expect(isConversationAutoApproveEnabled({ autoApprove: undefined })).to.equal(true);
        expect(isConversationAutoApproveEnabled({ autoApprove: false })).to.equal(false);
    });
});
