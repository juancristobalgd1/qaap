// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { environment } from '@theia/core/lib/common';
import { QAAP_DISK_SPACE_API_PATH, QaapDiskSpace, type QaapDiskSpaceStatus } from '../common/qaap-disk-space';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import { QaapPolledNoticeSource } from './qaap-polled-notice-source';

/** How often the free space is read (and once at start). */
export const QAAP_DISK_SPACE_POLL_MS = 5 * 60_000;

/** The sidebar notice "<this computer> is almost out of disk space" (desktop app only). */
@injectable()
export class QaapDiskSpaceNoticeContribution extends QaapPolledNoticeSource {

    protected readonly intervalMs = QAAP_DISK_SPACE_POLL_MS;

    ownsNotice(id: string): boolean {
        return id === 'disk-space';
    }

    protected isRelevant(): boolean {
        return environment.electron.is();
    }

    protected async read(): Promise<readonly QaapSidebarNotice[]> {
        const response = await fetch(QAAP_DISK_SPACE_API_PATH, { credentials: 'include', cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`disk space answered ${response.status}`);
        }
        const status = QaapDiskSpace.parseStatus(await response.json());
        const notice = status ? this.buildNotice(status) : undefined;
        return notice ? [notice] : [];
    }

    /** The notice for a reading, `undefined` while there is enough space. */
    buildNotice(status: QaapDiskSpaceStatus): QaapSidebarNotice | undefined {
        const level = QaapDiskSpace.evaluate(status.freeBytes);
        if (level === 'ok') {
            return undefined;
        }
        const computer = status.hostName ?? nls.localize('qaap/sidebarNotice/disk/thisComputer', 'This computer');
        return {
            id: 'disk-space',
            severity: level,
            title: nls.localize('qaap/sidebarNotice/disk/title', '{0} is almost out of disk space', computer),
            description: nls.localize('qaap/sidebarNotice/disk/description',
                '{0} left where Qaap keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.',
                QaapDiskSpace.formatGigabytes(status.freeBytes)),
        };
    }
}
