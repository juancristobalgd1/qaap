// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapOffsiteBackupMonitor } from './qaap-offsite-backup-monitor';

describe('QaapOffsiteBackupMonitor', () => {

    const HOUR = 60 * 60 * 1000;
    const COPY = '2026-12-23T03:50:00Z';
    const COPY_TIME = Date.parse(COPY);

    interface Status { lastSuccess?: string; drillStarted?: string; lastDrill?: string }

    const setup = (): { at(time: number, status: Status | undefined): Promise<void>; notices: string[]; fail(): void } => {
        const notices: string[] = [];
        const warned = new Map<string, string>();
        let failNext = false;
        let current: Status | undefined;
        const monitor = new class extends QaapOffsiteBackupMonitor {
            protected override async readStatus(): Promise<Status | undefined> {
                return current;
            }
            protected override readWarned(problem: 'copy' | 'drill'): string | undefined {
                return warned.get(problem);
            }
            protected override writeWarned(problem: 'copy' | 'drill', incident: string): void {
                warned.set(problem, incident);
            }
        }();
        Object.assign(monitor, {
            feedback: {
                submitServerNotice: (title: string, text: string) => {
                    if (failNext) {
                        failNext = false;
                        throw new Error('store locked');
                    }
                    notices.push(`${title}|${text}`);
                },
            },
        });
        return { at: async (time, status) => { current = status; await monitor.check(time); }, notices, fail: () => { failNext = true; } };
    };

    it('says nothing while copies are recent, or when no offsite copy is configured', async () => {
        const { at, notices } = setup();
        await at(COPY_TIME + 25 * HOUR, { lastSuccess: COPY, drillStarted: '', lastDrill: '' });
        await at(COPY_TIME + 500 * HOUR, undefined);
        await at(COPY_TIME, {});
        expect(notices).to.deep.equal([]);
    });

    it('warns once when the copies stop, and again if they stop after working', async () => {
        const { at, notices } = setup();
        await at(COPY_TIME + 37 * HOUR, { lastSuccess: COPY });
        await at(COPY_TIME + 90 * HOUR, { lastSuccess: COPY });
        expect(notices).to.have.length(1);
        expect(notices[0]).to.contain('Offsite backup stopped|').and.to.contain('2026-12-23 03:50 UTC');
        await at(COPY_TIME + 141 * HOUR, { lastSuccess: '2026-12-27T03:50:00Z' });
        expect(notices).to.have.length(2);
    });

    it('warns when a restore drill does not pass, not while it runs', async () => {
        const { at, notices } = setup();
        const drillStarted = '2026-12-23T05:17:00Z';
        await at(Date.parse(drillStarted) + HOUR, { lastSuccess: COPY, drillStarted, lastDrill: '2026-12-01T05:20:00Z' });
        expect(notices).to.deep.equal([]);
        await at(Date.parse(drillStarted) + 7 * HOUR, { lastSuccess: COPY, drillStarted, lastDrill: '2026-12-23T05:20:00Z' });
        expect(notices).to.deep.equal([]);
        await at(Date.parse(drillStarted) + 7 * HOUR, { lastSuccess: COPY, drillStarted, lastDrill: '2026-12-01T05:20:00Z' });
        await at(Date.parse(drillStarted) + 8 * HOUR, { lastSuccess: COPY, drillStarted });
        expect(notices.map(notice => notice.split('|')[0])).to.deep.equal(['Backup restore test failed']);
    });

    it('tries again when the notice could not be stored', async () => {
        const { at, notices, fail } = setup();
        fail();
        await at(COPY_TIME + 37 * HOUR, { lastSuccess: COPY }).catch(() => undefined);
        await at(COPY_TIME + 38 * HOUR, { lastSuccess: COPY });
        expect(notices).to.have.length(1);
    });
});
