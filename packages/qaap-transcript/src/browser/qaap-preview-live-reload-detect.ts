// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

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
