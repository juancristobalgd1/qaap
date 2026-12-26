// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Page } from '@playwright/test';

/**
 * Keeps the first-run mobile tutorial closed in this page. Call it before the first load.
 *
 * The tutorial opens on its own once the composer is on screen, at any moment of a test, so looking for its Skip
 * button once is a race. This sets what that button sets (`mobile-onboarding-tutorial-guard.ts` in `qaap-work-hub`).
 */
export async function skipMobileTutorial(page: Page): Promise<void> {
    await page.addInitScript(() => {
        try {
            window.sessionStorage.setItem('qaap.mobile.tutorial.skippedSession', '1');
            window.sessionStorage.setItem('qaap.mobile.tutorial.skippedSession.ide', '1');
        } catch {
            // Frames without storage (sandboxed previews) have no tutorial either.
        }
    });
}
