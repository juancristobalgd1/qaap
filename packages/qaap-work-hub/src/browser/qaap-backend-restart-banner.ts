// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';

/**
 * "Updating Qaaq…" banner shown while the backend restarts (deploy, OOM). DOM only: a polite live
 * region that never takes focus or pointer events, so the user keeps working while it reconnects.
 */
@injectable()
export class QaapBackendRestartBanner {

    static readonly CLASS_NAME = 'qaap-backend-restart-banner';

    /** Appends the banner to `ownerDocument.body`; disposing the result removes it. Showing twice keeps one banner. */
    show(ownerDocument: Document = document): Disposable {
        const existing = ownerDocument.body.querySelector(`.${QaapBackendRestartBanner.CLASS_NAME}`);
        existing?.remove();
        const banner = this.createBanner(ownerDocument);
        ownerDocument.body.appendChild(banner);
        return Disposable.create(() => banner.remove());
    }

    protected createBanner(ownerDocument: Document): HTMLElement {
        const banner = ownerDocument.createElement('div');
        banner.className = QaapBackendRestartBanner.CLASS_NAME;
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');

        const spinner = ownerDocument.createElement('span');
        spinner.className = `${QaapBackendRestartBanner.CLASS_NAME}__spinner`;
        spinner.setAttribute('aria-hidden', 'true');

        const text = ownerDocument.createElement('div');
        text.className = `${QaapBackendRestartBanner.CLASS_NAME}__text`;

        const title = ownerDocument.createElement('div');
        title.className = `${QaapBackendRestartBanner.CLASS_NAME}__title`;
        title.textContent = nls.localize('qaap/connection/updating', 'Updating {0}…', this.applicationName());

        const detail = ownerDocument.createElement('div');
        detail.className = `${QaapBackendRestartBanner.CLASS_NAME}__detail`;
        detail.textContent = nls.localize('qaap/connection/updatingDetail', 'Your work is saved. Reconnecting automatically.');

        text.append(title, detail);
        banner.append(spinner, text);
        return banner;
    }

    protected applicationName(): string {
        try {
            return FrontendApplicationConfigProvider.get().applicationName?.trim() || 'Qaaq';
        } catch {
            return 'Qaaq';
        }
    }
}
