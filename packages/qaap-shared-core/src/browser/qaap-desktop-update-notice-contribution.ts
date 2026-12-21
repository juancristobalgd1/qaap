// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { QaapDesktopSettingsService, type QaapDesktopUpdateStatus } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import { QaapPolledNoticeSource } from './qaap-polled-notice-source';

/** How often the updater state is read (a download finishes at any time). */
export const QAAP_DESKTOP_UPDATE_NOTICE_POLL_MS = 60_000;

/**
 * The sidebar notice "Update ready to install" with "Restart now" (desktop app only). It shows once an update is
 * downloaded and waits for the user (or, with "Restart automatically on update", for the running agents to finish).
 */
@injectable()
export class QaapDesktopUpdateNoticeContribution extends QaapPolledNoticeSource {

    @inject(QaapDesktopSettingsService) @optional()
    protected readonly desktopSettings: QaapDesktopSettingsService | undefined;

    protected readonly intervalMs = QAAP_DESKTOP_UPDATE_NOTICE_POLL_MS;

    ownsNotice(id: string): boolean {
        return id === 'desktop-update-ready';
    }

    protected isRelevant(): boolean {
        return !!this.desktopSettings;
    }

    protected async read(): Promise<readonly QaapSidebarNotice[]> {
        const status = await this.desktopSettings!.getUpdateStatus();
        const notice = this.buildNotice(status);
        return notice ? [notice] : [];
    }

    /** The notice for an updater state, `undefined` while nothing waits to be installed. */
    buildNotice(status: QaapDesktopUpdateStatus): QaapSidebarNotice | undefined {
        if (!status.downloaded || !status.canAutoInstall) {
            return undefined;
        }
        const version = status.version?.trim();
        return {
            id: 'desktop-update-ready',
            severity: 'warning',
            title: nls.localize('qaap/sidebarNotice/update/title', 'Update ready to install'),
            description: status.waitingForAgents
                ? nls.localize('qaap/sidebarNotice/update/waiting',
                    'Qaap {0} is downloaded and installs when your running agents finish. Restarting now stops them.',
                    version ?? '')
                : nls.localize('qaap/sidebarNotice/update/ready',
                    'Qaap {0} is downloaded. Restart to finish updating.',
                    version ?? ''),
            action: {
                label: nls.localize('qaap/sidebarNotice/update/restart', 'Restart now'),
                run: async () => { await this.desktopSettings?.installUpdateNow(); },
            },
        };
    }
}
