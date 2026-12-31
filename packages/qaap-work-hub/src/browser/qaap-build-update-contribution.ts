// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { environment } from '@theia/core/lib/common';
import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QaapBuildFreshnessContribution } from '@theia/qaap-shared-core/lib/browser/qaap-build-freshness-contribution';
import type { QaapTenantBackendUpdate } from '@theia/qaap-shared-core/lib/browser/qaap-tenant-update-client';
import { QaapTenantUpdateService } from './qaap-tenant-update-service';

/**
 * Makes "Reload to get the latest version" true when the user's backend was kept on the previous build after a deploy
 * (`reloadKeepsBuild`): a plain reload would load that build again, so the button runs "Update now", which asks first
 * when agent turns run and reloads once the new backend answers. In every other case the page just reloads.
 */
@injectable()
export class QaapBuildUpdateContribution extends QaapBuildFreshnessContribution {

    protected readonly tenantUpdate = new QaapTenantUpdateService();

    protected override async reload(): Promise<void> {
        // The desktop app has no tenant backend and never keeps one: its Reload is a plain reload, at once. Asking for a
        // tenant status would wait for the 3 s timeout and request a route that does not exist there (point 2 of the review).
        if (environment.electron.is()) {
            this.reloadPage();
            return;
        }
        let update: QaapTenantBackendUpdate | undefined;
        try {
            update = await this.tenantUpdate.readBackendUpdateSoon();
        } catch {
            // Not known, or not in time: reload, as always.
        }
        if (!update?.updatePending || !update.reloadKeepsBuild) {
            this.reloadPage();
            return;
        }
        const started = this.tenantUpdate.onDidStartApplying(() =>
            MobileSnackbar.show(nls.localize('qaap/sessionsSidebar/backendUpdating', 'Updating…'), { kind: 'loading', duration: 0 }));
        try {
            const outcome = await this.tenantUpdate.updateNow(update);
            if (outcome === 'failed') {
                MobileSnackbar.show(nls.localize('qaap/sessionsSidebar/backendUpdateFailed',
                    'Could not update Qaap. Check your connection and try again.'));
            } else if (outcome === 'nothing') {
                // Somebody else applied it meanwhile: now a reload does bring the new build.
                this.reloadPage();
            }
        } finally {
            started.dispose();
        }
    }

    /** Protected so specs can observe the reload instead of performing it. */
    protected reloadPage(): void {
        window.location.reload();
    }
}
