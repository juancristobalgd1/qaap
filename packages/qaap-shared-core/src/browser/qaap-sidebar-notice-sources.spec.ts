// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapDesktopSettingsService } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import { QaapCloudHandoffNoticeContribution, QAAP_CLOUD_HANDOFF_FAILURE_NOTICE_TTL_MS } from './qaap-cloud-handoff-notice-contribution';
import type { QaapCloudHandoffNoticeState, QaapCloudHandoffService } from './qaap-cloud-handoff-service';
import { QaapDesktopPowerNoticeContribution } from './qaap-desktop-power-notice-contribution';
import { QaapDesktopUpdateNoticeContribution } from './qaap-desktop-update-notice-contribution';
import { QaapDiskSpaceNoticeContribution } from './qaap-disk-space-notice-contribution';

const GB = 1_000_000_000;

describe('sidebar notice sources', () => {

    describe('disk space', () => {
        const source = new QaapDiskSpaceNoticeContribution();

        it('says nothing with 10 GB or more free', () => {
            expect(source.buildNotice({ freeBytes: 10 * GB, totalBytes: 500 * GB })).to.equal(undefined);
        });

        it('warns below 10 GB, naming the computer and the space left with two decimals', () => {
            const notice = source.buildNotice({ freeBytes: 7_456_000_000, totalBytes: 500 * GB, hostName: 'Juan MacBook' })!;
            expect(notice.id).to.equal('disk-space');
            expect(notice.severity).to.equal('warning');
            expect(notice.title).to.equal('Juan MacBook is almost out of disk space');
            expect(notice.description).to.contain('7.46 GB left where Qaap keeps its data and worktrees');
        });

        it('is an error below 3 GB and falls back to "This computer"', () => {
            const notice = source.buildNotice({ freeBytes: 2 * GB, totalBytes: 500 * GB })!;
            expect(notice.severity).to.equal('error');
            expect(notice.title).to.equal('This computer is almost out of disk space');
        });

        it('keeps the last answer when a read fails and fires only when the notices change', async () => {
            const polled = new QaapDiskSpaceNoticeContribution();
            let answer: unknown = { freeBytes: 2 * GB, totalBytes: 10 * GB };
            (polled as unknown as { read(): Promise<unknown> }).read = async () => {
                if (answer instanceof Error) {
                    throw answer;
                }
                const notice = polled.buildNotice(answer as { freeBytes: number; totalBytes: number });
                return notice ? [notice] : [];
            };
            let fired = 0;
            polled.onDidChange(() => { fired++; });
            await polled.poll();
            await polled.poll();
            expect(fired).to.equal(1);
            expect(polled.getNotices()).to.have.length(1);
            answer = new Error('offline');
            await polled.poll();
            expect(polled.getNotices()).to.have.length(1);
            answer = { freeBytes: 50 * GB, totalBytes: 100 * GB };
            await polled.poll();
            expect(polled.getNotices()).to.have.length(0);
            expect(fired).to.equal(2);
        });

        it('is not ready until its first successful read, and owns only its notice id', async () => {
            const polled = new QaapDiskSpaceNoticeContribution();
            (polled as unknown as { isRelevant(): boolean }).isRelevant = () => true;
            let failing = true;
            (polled as unknown as { read(): Promise<unknown[]> }).read = async () => {
                if (failing) {
                    throw new Error('offline');
                }
                return [];
            };
            expect(polled.isReady()).to.equal(false);
            await polled.poll();
            expect(polled.isReady()).to.equal(false);
            failing = false;
            await polled.poll();
            expect(polled.isReady()).to.equal(true);
            expect(polled.ownsNotice('disk-space')).to.equal(true);
            expect(polled.ownsNotice('desktop-update-ready')).to.equal(false);
        });
    });

    describe('desktop update', () => {
        const source = new QaapDesktopUpdateNoticeContribution();

        it('says nothing before an update is downloaded or on a build that cannot install it', () => {
            expect(source.buildNotice({ downloaded: false, waitingForAgents: false, canAutoInstall: true })).to.equal(undefined);
            expect(source.buildNotice({ downloaded: true, version: '0.2.0', waitingForAgents: false, canAutoInstall: false })).to.equal(undefined);
        });

        it('offers "Restart now" for a downloaded update', async () => {
            let installed = 0;
            Object.assign(source, { desktopSettings: { installUpdateNow: async () => { installed++; } } as unknown as QaapDesktopSettingsService });
            const notice = source.buildNotice({ downloaded: true, version: '0.2.0', waitingForAgents: false, canAutoInstall: true })!;
            expect(notice.id).to.equal('desktop-update-ready');
            expect(notice.severity).to.equal('warning');
            expect(notice.title).to.equal('Update ready to install');
            expect(notice.description).to.contain('Qaap 0.2.0 is downloaded');
            expect(notice.action?.label).to.equal('Restart now');
            await notice.action!.run();
            expect(installed).to.equal(1);
        });

        it('says it installs when the agents finish while the automatic restart waits for them', () => {
            const notice = source.buildNotice({ downloaded: true, version: '0.2.0', waitingForAgents: true, canAutoInstall: true })!;
            expect(notice.description).to.contain('installs when your running agents finish');
        });
    });

    describe('desktop power', () => {
        const source = new QaapDesktopPowerNoticeContribution();

        it('warns while the wake lock is paused for a low battery and agents run', () => {
            const notice = source.buildNotice({ caffeinateEnabled: true, agentTurns: 1, batteryPercent: 8, releasedForLowBattery: true })!;
            expect(notice.id).to.equal('caffeinate-low-battery');
            expect(notice.severity).to.equal('warning');
            expect(notice.title).to.equal('Caffeinate paused: battery below 10%');
        });

        it('says nothing otherwise', () => {
            expect(source.buildNotice({ caffeinateEnabled: true, agentTurns: 1, batteryPercent: 50, releasedForLowBattery: false })).to.equal(undefined);
            expect(source.buildNotice({ caffeinateEnabled: true, agentTurns: 0, releasedForLowBattery: true })).to.equal(undefined);
            expect(source.buildNotice({ caffeinateEnabled: false, agentTurns: 2, releasedForLowBattery: true })).to.equal(undefined);
        });
    });

    describe('cloud handoff', () => {
        const NOW = 10_000_000_000;
        let opened = 0;
        const source = new QaapCloudHandoffNoticeContribution();
        Object.assign(source, { handoff: { openLinkSettings: () => { opened++; } } as unknown as QaapCloudHandoffService });
        const idsOf = (state: QaapCloudHandoffNoticeState): string[] => source.buildNotices(state, NOW).map(notice => notice.id);

        it('says nothing when everything is fine', () => {
            expect(idsOf({ cloudUnreachable: false, linkRevoked: false })).to.deep.equal([]);
        });

        it('reports a failed move as an error with the reason', () => {
            const notices = source.buildNotices({ cloudUnreachable: false, linkRevoked: false, lastFailure: { message: 'Branch not pushed', at: NOW - 1000 } }, NOW);
            expect(notices).to.have.length(1);
            expect(notices[0].severity).to.equal('error');
            expect(notices[0].description).to.equal('Branch not pushed');
        });

        it('forgets an old failure', () => {
            expect(idsOf({ cloudUnreachable: false, linkRevoked: false, lastFailure: { message: 'x', at: NOW - QAAP_CLOUD_HANDOFF_FAILURE_NOTICE_TTL_MS - 1 } })).to.deep.equal([]);
        });

        it('warns when the linked computer cannot reach the cloud, with an action to open the link settings', () => {
            const notices = source.buildNotices({ cloudUnreachable: true, linkRevoked: false }, NOW);
            expect(notices.map(notice => [notice.id, notice.severity])).to.deep.equal([['cloud-unreachable', 'warning']]);
            void notices[0].action!.run();
            expect(opened).to.equal(1);
        });

        it('warns once about a revoked link instead of "not responding"', () => {
            expect(idsOf({ cloudUnreachable: true, linkRevoked: true })).to.deep.equal(['cloud-link-revoked']);
        });

        it('fires when the handoff service changes', () => {
            const emitter = new Emitter<string | undefined>();
            const wired = new QaapCloudHandoffNoticeContribution();
            Object.assign(wired, { handoff: { onDidChange: emitter.event } as unknown as QaapCloudHandoffService });
            (wired as unknown as { init(): void }).init();
            let fired = 0;
            wired.onDidChange(() => { fired++; });
            emitter.fire(undefined);
            expect(fired).to.equal(1);
        });
    });
});
