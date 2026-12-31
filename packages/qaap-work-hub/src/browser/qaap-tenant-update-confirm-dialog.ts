// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** Asks before "Update now" interrupts agent turns. Uses the product's own confirm dialog, never `window.confirm`. */
export class QaapTenantUpdateConfirmDialog {

    /**
     * @param runningTasks `undefined` when the backend did not say.
     * @returns `true` only when the user explicitly accepts the interruption.
     */
    async confirm(runningTasks: number | undefined): Promise<boolean> {
        // Loaded on first use: the dialog module touches the DOM while loading, and the service stays DOM-free until then.
        const dialogImport = await import('@theia/core/lib/browser/dialogs');
        const dialogModule = (dialogImport as unknown as {
            default?: typeof dialogImport;
        }).default ?? dialogImport;
        const { ConfirmDialog } = dialogModule;
        const dialog = new ConfirmDialog({
            title: nls.localize('qaap/tenantUpdate/confirmTitle', 'Update Qaap now?'),
            msg: runningTasks === undefined
                ? nls.localize('qaap/tenantUpdate/confirmUnknownMessage',
                    'Could not check whether agent turns are running. This will stop them and close open terminals and previews. Update anyway?')
                : nls.localize('qaap/tenantUpdate/confirmTurnsMessage',
                    'This will stop {0} running agent turn(s) and close open terminals and previews. Update anyway?', runningTasks),
            ok: nls.localize('qaap/tenantUpdate/confirmOk', 'Update anyway'),
            cancel: nls.localizeByDefault('Cancel'),
        });
        return await dialog.open() === true;
    }
}
