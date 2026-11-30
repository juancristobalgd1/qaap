// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapPreviewDocumentIsProxyFailure } from '@theia/qaap-shared-core/lib/browser/qaap-preview-visual-validation';

/** Script URLs of dev-server clients that already push edits into the page (HMR / live reload). */
const LIVE_RELOAD_SCRIPT_PATTERN = /\/@vite\/client|webpack-hmr|webpack-dev-server|react-refresh|\/_next\/static\/chunks\/webpack|livereload\.js|browser-sync|__parcel_hmr|\/@react-refresh/i;

/** Globals those clients install in the page. */
const LIVE_RELOAD_GLOBALS = ['__vite_plugin_react_preamble_installed__', '__NEXT_HMR_CB', '__webpack_dev_server_client__', 'LiveReload', '___browserSync___'];

/**
 * Whether the preview page already updates itself on file changes. Reloading such a page after
 * an agent turn would only throw away its state (forms, scroll, client routes) for nothing.
 */
export function qaapPreviewDocumentHasLiveReload(doc: Document, win: Window | undefined): boolean {
    for (const script of Array.from(doc.querySelectorAll('script[src]'))) {
        if (LIVE_RELOAD_SCRIPT_PATTERN.test(script.getAttribute('src') ?? '')) {
            return true;
        }
    }
    if (win) {
        const record = win as unknown as Record<string, unknown>;
        if (LIVE_RELOAD_GLOBALS.some(name => record[name] !== undefined)) {
            return true;
        }
    }
    return false;
}

/**
 * Whether reloading the preview frame after an agent turn is useful. Not for a frame still on
 * about:blank (suspended, reloads when shown again), a page that already live-reloads, or Qaap's
 * own proxy failure page, which a reload would only show again.
 */
export function shouldReloadPreviewAfterTurn(doc: Document, win: Window | undefined): boolean {
    if (!win || win.location.href === 'about:blank') {
        return false;
    }
    if (qaapPreviewDocumentHasLiveReload(doc, win)) {
        return false;
    }
    return !qaapPreviewDocumentIsProxyFailure(doc);
}
