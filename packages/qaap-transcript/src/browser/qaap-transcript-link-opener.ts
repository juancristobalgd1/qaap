// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';

/**
 * Opens a URL in the integrated browser (the transcript's Browser surface). Resolves to `false`
 * when there is no surface to show it in, so the caller can fall back to the system browser.
 */
export type TranscriptIntegratedBrowserOpener = (url: string) => Promise<boolean>;

let integratedBrowserOpener: TranscriptIntegratedBrowserOpener | undefined;

/** Registers the integrated-browser opener the whole transcript uses for link clicks (the Work Hub composition root owns it). */
export function registerTranscriptIntegratedBrowserOpener(opener: TranscriptIntegratedBrowserOpener): Disposable {
    integratedBrowserOpener = opener;
    return Disposable.create(() => {
        if (integratedBrowserOpener === opener) {
            integratedBrowserOpener = undefined;
        }
    });
}

/** Whether `href` is an absolute http(s) URL as written (relative paths and `#anchors` are not). */
export function isAbsoluteHttpHref(href: string | null | undefined): boolean {
    return !!href && /^https?:\/\//i.test(href.trim());
}

/** A plain primary-button click: no Cmd/Ctrl/Shift/Alt, which keep their browser meaning (new tab / window). */
export function isPlainPrimaryClick(event: MouseEvent): boolean {
    return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** Opens `url` in the integrated browser; any failure or missing surface falls back to `openExternally`. */
export async function openTranscriptLinkInIntegratedBrowser(url: string, openExternally: (url: string) => void): Promise<void> {
    try {
        if (integratedBrowserOpener && await integratedBrowserOpener(url)) {
            return;
        }
    } catch (error) {
        console.warn('[qaap-transcript] Integrated browser could not open the link; using the system browser.', error);
    }
    openExternally(url);
}

/** Opens a URL in the system browser (a new tab; the desktop app hands `_blank` to the OS browser). */
export function openTranscriptLinkExternally(url: string): void {
    window.open(url, '_blank', 'noopener,noreferrer');
}
