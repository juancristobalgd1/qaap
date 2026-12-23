// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapServerDiskMonitor, type QaapDiskUsage } from './qaap-server-disk-monitor';

describe('QaapServerDiskMonitor', () => {

    class TestMonitor extends QaapServerDiskMonitor {
        percent = 0;
        warned = 0;
        protected override async readUsage(): Promise<QaapDiskUsage> {
            return { percent: this.percent, freeBytes: 100 * 1024 ** 3, totalBytes: 581 * 1024 ** 3 };
        }
        protected override readWarnedLevel(): number {
            return this.warned;
        }
        protected override writeWarnedLevel(level: number): void {
            this.warned = level;
        }
        async at(percent: number): Promise<void> {
            this.percent = percent;
            await this.check();
        }
    }

    const setup = (): { monitor: TestMonitor; notices: string[]; fail: { next: boolean } } => {
        const notices: string[] = [];
        const fail = { next: false };
        const monitor = new TestMonitor();
        Object.assign(monitor, {
            feedback: {
                submitServerNotice: (title: string, text: string) => {
                    if (fail.next) {
                        fail.next = false;
                        throw new Error('store locked');
                    }
                    notices.push(`${title}|${text}`);
                },
            },
        });
        return { monitor, notices, fail };
    };

    it('warns once at 80, 90 and 95 % and says how much is left', async () => {
        const { monitor, notices } = setup();
        for (const percent of [40, 79.9, 80, 84, 90.4, 91, 96, 99]) {
            await monitor.at(percent);
        }
        expect(notices.map(notice => notice.split('|')[0])).to.deep.equal(['Server disk 80 % full', 'Server disk 90 % full', 'Server disk 96 % full']);
        expect(notices[0]).to.contain('100 GB free of 581 GB');
    });

    it('stays quiet around a level and warns again after the disk was really freed', async () => {
        const { monitor, notices } = setup();
        for (const percent of [81, 79, 81, 76, 80]) {
            await monitor.at(percent);
        }
        expect(notices).to.have.length(1);
        await monitor.at(60);
        await monitor.at(82);
        expect(notices).to.have.length(2);
    });

    it('forgets each level on its own', async () => {
        const { monitor, notices } = setup();
        for (const percent of [90, 95, 89, 90, 91]) {
            await monitor.at(percent);
        }
        expect(notices).to.have.length(2);
        // 95 was cleared by the drop to 89, so it warns again; 90 was not.
        await monitor.at(95);
        expect(notices).to.have.length(3);
    });

    it('tries again when the notice could not be stored', async () => {
        const { monitor, notices, fail } = setup();
        fail.next = true;
        await monitor.at(85).catch(() => undefined);
        expect(notices).to.have.length(0);
        await monitor.at(85);
        expect(notices).to.have.length(1);
    });
});
