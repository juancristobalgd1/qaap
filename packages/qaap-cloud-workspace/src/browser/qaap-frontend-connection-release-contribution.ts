// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { FrontendIdProvider } from '@theia/core/lib/browser/messaging/frontend-id-provider';
import { environment } from '@theia/core/lib/common';
import { QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH } from '../common/qaap-cloud-api-types';

/** The `window` surface {@link QaapFrontendConnectionReleaseContribution} uses (a stand-in in specs). */
export interface QaapFrontendConnectionReleaseWindow {
    addEventListener(type: 'pagehide', listener: (event: { readonly persisted?: boolean }) => void): void;
    removeEventListener(type: 'pagehide', listener: (event: { readonly persisted?: boolean }) => void): void;
    readonly navigator: { sendBeacon?(url: string, data?: BodyInit | null): boolean };
}

/**
 * Tells the backend, when this page is unloaded (reload, tab closed, navigated away), that its frontend id will never
 * reconnect, so the connection context (plugin host and its language servers) is freed at once instead of after the
 * 10-minute reconnect grace. Every page load gets a new frontend id, so without this each reload left a full plugin
 * host running for 10 minutes (QA, Dec 2026: five of them exhausted a tenant's PidsLimit).
 *
 * Only `pagehide` with `persisted === false`: a page kept in the back/forward cache may come back and reconnect with
 * the same id, and a phone sending the app to the background only fires `visibilitychange`, so a genuinely
 * disconnected client keeps the full grace. `sendBeacon` is the one request a browser delivers during unload; it is
 * same-origin, so the session cookie goes along. Electron already marks its window's connection on close.
 */
@injectable()
export class QaapFrontendConnectionReleaseContribution implements FrontendApplicationContribution {

    @inject(FrontendIdProvider)
    protected readonly frontendIdProvider: FrontendIdProvider;

    protected target: QaapFrontendConnectionReleaseWindow | undefined;

    onStart(): void {
        if (environment.electron.is() || typeof window === 'undefined') {
            return;
        }
        this.listen(window as unknown as QaapFrontendConnectionReleaseWindow);
    }

    onStop(): void {
        this.target?.removeEventListener('pagehide', this.onPageHide);
        this.target = undefined;
    }

    listen(target: QaapFrontendConnectionReleaseWindow): void {
        this.target = target;
        target.addEventListener('pagehide', this.onPageHide);
    }

    protected readonly onPageHide = (event: { readonly persisted?: boolean }): void => {
        if (event.persisted) {
            return;
        }
        this.release();
    };

    /** Best effort: a lost beacon only means the old context waits out its grace, as before. */
    protected release(): void {
        const navigator = this.target?.navigator;
        if (typeof navigator?.sendBeacon !== 'function') {
            return;
        }
        try {
            const body = new Blob([JSON.stringify({ frontendId: this.frontendIdProvider.getId() })], { type: 'application/json' });
            navigator.sendBeacon(QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH, body);
        } catch {
            // Unload is no time to report anything.
        }
    }
}
