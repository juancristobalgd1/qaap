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

/** The parts of a preview surface the post-turn reload uses (see `QaapPreviewSurfaceHandle`). */
export interface PreviewReloadSurface {
    readonly frame: HTMLIFrameElement;
    readonly picker: { requestReloadAfterEdit(onSkipped?: () => void): boolean };
}

export interface PreviewReloadTargetInput<S extends PreviewReloadSurface> {
    /** File URI of the root the thread's preview belongs to. */
    readonly threadRootUri: string;
    readonly bootstrapRootUri?: string;
    readonly bootstrapPreviewUrl?: string;
    surfacesForPreviewUrl(url: string): readonly S[];
    activeSurface(): S | undefined;
}

/**
 * The previews to reload after a turn that edited files: those of the preview the bootstrap runs
 * for the thread's own root; otherwise — the agent started the app itself and the bootstrap never
 * adopted it — the preview the user is looking at, unless that is the bootstrap preview of another
 * project.
 */
export function resolvePreviewSurfacesToReloadAfterTurn<S extends PreviewReloadSurface>(input: PreviewReloadTargetInput<S>): readonly S[] {
    const active = input.activeSurface();
    if (input.bootstrapPreviewUrl && input.bootstrapRootUri) {
        const bootstrapSurfaces = input.surfacesForPreviewUrl(input.bootstrapPreviewUrl);
        if (input.bootstrapRootUri === input.threadRootUri) {
            return bootstrapSurfaces;
        }
        return active && !bootstrapSurfaces.includes(active) ? [active] : [];
    }
    return active ? [active] : [];
}

/**
 * What a post-turn reload request did: `reloading` (the page reloads, a `load` follows), `asked`
 * (the page was asked through the bridge; it reloads or answers that HMR already applied the edit)
 * or `current` (nothing to reload: HMR page, parked frame, proxy failure page, no bridge).
 */
export type PreviewReloadAfterTurnOutcome = 'reloading' | 'asked' | 'current';

/**
 * Reloads one preview after an editing turn. A same-origin page is checked and reloaded here; a
 * preview on an isolated (cross-origin) host — the default locally and on desktop — is asked
 * through the preview bridge, which skips the reload itself when the page has HMR and then calls
 * `onSkipped`.
 */
export function reloadPreviewSurfaceAfterTurn(surface: PreviewReloadSurface, parentHref: string, onSkipped?: () => void): PreviewReloadAfterTurnOutcome {
    const src = surface.frame.src;
    if (!src || src === 'about:blank') {
        return 'current';
    }
    let crossOrigin: boolean;
    try {
        crossOrigin = new URL(src, parentHref).origin !== new URL(parentHref).origin;
    } catch {
        return 'current';
    }
    if (crossOrigin) {
        return surface.picker.requestReloadAfterEdit(onSkipped) ? 'asked' : 'current';
    }
    let win: Window | undefined;
    let doc: Document | undefined;
    try {
        win = surface.frame.contentWindow ?? undefined;
        doc = surface.frame.contentDocument ?? undefined;
    } catch {
        return surface.picker.requestReloadAfterEdit(onSkipped) ? 'asked' : 'current';
    }
    if (!win || !doc || !shouldReloadPreviewAfterTurn(doc, win)) {
        return 'current';
    }
    win.location.reload();
    return 'reloading';
}

/** Reloads a preview because the user asked to, whatever the page is (HMR included). */
export function forceReloadPreviewSurface(surface: PreviewReloadSurface, parentHref: string): void {
    const src = surface.frame.src;
    if (!src || src === 'about:blank') {
        return;
    }
    try {
        if (new URL(src, parentHref).origin === new URL(parentHref).origin && surface.frame.contentWindow) {
            surface.frame.contentWindow.location.reload();
            return;
        }
    } catch {
        // Cross-origin or malformed: navigate the frame again instead.
    }
    surface.frame.src = src;
}
