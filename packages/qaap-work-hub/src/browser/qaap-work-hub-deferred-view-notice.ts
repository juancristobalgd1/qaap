// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

/**
 * Visible failure for a Work Hub view whose chunk could not be loaded (offline, or a tab from before a deploy).
 * Browsers remember a failed module import for the life of the page, so a retry in the same page would fail again
 * without a new request. The action therefore reloads the page, which fetches the chunk again.
 */
export class QaapWorkHubDeferredViewNotice {

    static showLoadFailure(): void {
        MobileSnackbar.show(
            nls.localize('qaap/workHub/deferredViewLoadFailed', 'This view could not be loaded. Check your connection, then reload the page.'),
            {
                kind: 'warning',
                duration: 8000,
                actionLabel: nls.localize('qaap/workHub/deferredViewReload', 'Reload'),
                onAction: () => window.location.reload(),
            },
        );
    }
}
