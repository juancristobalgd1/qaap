// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

/** Set on the body while the Work Hub covers the IDE, whose message toasts are hidden then. */
const WORK_HUB_VISIBLE_CLASS = 'theia-mobile-mod-has-work-hub-visible';

/** Shows a problem over the Work Hub, where a `MessageService` toast is not seen. Does nothing in the IDE, which shows the toast. */
export function showQaapWorkHubProblem(message: string): void {
    if (document.body.classList.contains(WORK_HUB_VISIBLE_CLASS)) {
        MobileSnackbar.show(message, { kind: 'warning', duration: 9000 });
    }
}
