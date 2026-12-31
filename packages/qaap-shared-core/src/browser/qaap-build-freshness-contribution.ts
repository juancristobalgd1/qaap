// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { nls } from '@theia/core/lib/common/nls';
import { fetchQaapAuthConfig } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { isQaapStaleChunkLoadError, shouldOfferQaapReloadAfterChunkFailure } from './qaap-stale-chunk-load';

/** Re-check cadence while the tab is visible; visibility changes also trigger a check. */
const CHECK_INTERVAL_MS = 5 * 60_000;
/** Never hit the config endpoint more often than this, however many triggers fire. */
const MIN_CHECK_SPACING_MS = 60_000;
/** Long-lived toast: the user should notice it, but the next check re-offers if dismissed. */
const TOAST_DURATION_MS = 15_000;

/**
 * Offers a one-tap reload when the SERVING build moves on from the build this tab loaded.
 *
 * Deploys replace the whole image (backend + bundle together), but open tabs keep running the
 * old JavaScript — during the July 11 debugging night every "the fix doesn't work" report
 * turned out to be a stale tab. The deployed build SHA is already public on
 * `/qaap/api/auth/config` (see the sessions-sidebar badge); this contribution stamps the SHA
 * the tab was loaded with and re-compares when the user returns to the tab (visibilitychange)
 * or every few minutes, showing a "Reload" snackbar when they differ.
 *
 * A lazy chunk that fails to load (the deploy removed the old build's chunks) checks at once, so the tab offers
 * the reload when a panel breaks instead of failing silently. It never reloads by itself: a turn may be running.
 *
 * Local dev (no `QAAP_BUILD_SHA`) never shows anything.
 */
@injectable()
export class QaapBuildFreshnessContribution implements FrontendApplicationContribution {

    protected loadedBuild: string | undefined;
    protected lastCheckAt = 0;
    protected disposed = false;
    protected checkInterval: number | undefined;
    /** The new build a chunk failure already offered (one prompt per build, however many chunks fail). */
    protected chunkFailureOfferedBuild: string | undefined;
    protected chunkFailureCheckInFlight = false;
    protected onChunkLoadFailure = (event: PromiseRejectionEvent | ErrorEvent): void => {
        const reason = 'reason' in event ? event.reason : (event.error ?? event.message);
        if (!this.disposed && isQaapStaleChunkLoadError(reason)) {
            void this.checkAfterChunkFailure();
        }
    };
    protected onVisibilityChange = (): void => {
        if (this.disposed || document.visibilityState !== 'visible') {
            return;
        }
        void this.checkForNewBuild();
    };

    onStart(): void {
        void fetchQaapAuthConfig().then(config => {
            // The bundle and backend ship in one image, so the build serving THIS page load is
            // the build this tab runs. No embedded constant needed.
            this.loadedBuild = config.build?.trim() || undefined;
        }).catch(() => undefined);
        document.addEventListener('visibilitychange', this.onVisibilityChange);
        window.addEventListener('unhandledrejection', this.onChunkLoadFailure);
        window.addEventListener('error', this.onChunkLoadFailure);
        this.checkInterval = window.setInterval(() => {
            if (!this.disposed && document.visibilityState === 'visible') {
                void this.checkForNewBuild();
            }
        }, CHECK_INTERVAL_MS);
    }

    onStop(): void {
        this.disposed = true;
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        window.removeEventListener('unhandledrejection', this.onChunkLoadFailure);
        window.removeEventListener('error', this.onChunkLoadFailure);
        if (this.checkInterval !== undefined) {
            window.clearInterval(this.checkInterval);
            this.checkInterval = undefined;
        }
    }

    protected async checkForNewBuild(): Promise<void> {
        const now = Date.now();
        if (this.disposed || !this.loadedBuild || now - this.lastCheckAt < MIN_CHECK_SPACING_MS) {
            return;
        }
        this.lastCheckAt = now;
        const current = (await fetchQaapAuthConfig({ fresh: true }).catch(() => undefined))?.build?.trim();
        if (!current || current === this.loadedBuild) {
            return;
        }
        this.offerReload(current);
    }

    /** A chunk failed to load: compare builds now (no spacing), and offer the reload once for a new build. */
    protected async checkAfterChunkFailure(): Promise<void> {
        if (this.chunkFailureCheckInFlight) {
            return;
        }
        this.chunkFailureCheckInFlight = true;
        try {
            const current = (await fetchQaapAuthConfig({ fresh: true }).catch(() => undefined))?.build?.trim();
            if (this.disposed || !shouldOfferQaapReloadAfterChunkFailure(this.loadedBuild, current, this.chunkFailureOfferedBuild)) {
                return;
            }
            this.chunkFailureOfferedBuild = current;
            this.offerReload(current!, true);
        } finally {
            this.chunkFailureCheckInFlight = false;
        }
    }

    /** What the "Reload" button does. */
    protected async reload(): Promise<void> {
        window.location.reload();
    }

    /** Non-blocking: the user reloads when ready (never automatically, a turn may be running). */
    protected offerReload(build: string, afterChunkFailure = false): void {
        MobileSnackbar.show(
            afterChunkFailure
                ? nls.localize(
                    'qaap/mobileProjects/newBuildChunkFailed',
                    'A new version of Qaap is available ({0}). Reload to finish loading this view.',
                    build,
                )
                : nls.localize(
                    'qaap/mobileProjects/newBuildAvailable',
                    'Qaap was updated ({0}). Reload to get the latest version.',
                    build,
                ),
            {
                duration: TOAST_DURATION_MS,
                actionLabel: nls.localize('qaap/mobileProjects/newBuildReload', 'Reload'),
                onAction: () => { void this.reload(); },
            },
        );
    }
}
