// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { QaapDesktopSettingsService, type QaapDesktopPowerStatus } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import { QaapPolledNoticeSource } from './qaap-polled-notice-source';

/** How often the power state is read (the main process re-reads the battery every minute while agents run). */
export const QAAP_DESKTOP_POWER_NOTICE_POLL_MS = 30_000;

/**
 * The sidebar notice "Caffeinate paused: battery below 10%" (desktop app only): "Caffeinate while agents are running"
 * is on and agents run, but the main process let go of the wake lock because the battery is low.
 */
@injectable()
export class QaapDesktopPowerNoticeContribution extends QaapPolledNoticeSource {

    @inject(QaapDesktopSettingsService) @optional()
    protected readonly desktopSettings: QaapDesktopSettingsService | undefined;

    protected readonly intervalMs = QAAP_DESKTOP_POWER_NOTICE_POLL_MS;

    ownsNotice(id: string): boolean {
        return id === 'caffeinate-low-battery';
    }

    protected isRelevant(): boolean {
        return !!this.desktopSettings;
    }

    protected async read(): Promise<readonly QaapSidebarNotice[]> {
        const status = await this.desktopSettings!.getPowerStatus();
        const notice = this.buildNotice(status);
        return notice ? [notice] : [];
    }

    /** The notice for a power state, `undefined` while the wake lock is not paused for the battery. */
    buildNotice(status: QaapDesktopPowerStatus): QaapSidebarNotice | undefined {
        if (!status.caffeinateEnabled || status.agentTurns <= 0 || !status.releasedForLowBattery) {
            return undefined;
        }
        return {
            id: 'caffeinate-low-battery',
            severity: 'warning',
            title: nls.localize('qaap/sidebarNotice/power/title', 'Caffeinate paused: battery below 10%'),
            description: nls.localize('qaap/sidebarNotice/power/description',
                'Your computer can fall asleep while agents are running. Plug it in and Qaap keeps it awake again.'),
        };
    }
}
