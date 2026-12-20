// *****************************************************************************
// Copyright (C) 2026 theia-ide and others.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Lightweight global snackbar for the narrow-viewport workbench. Sits above the
 * bottom activity bar / keyboard accessory and acknowledges gestures that have
 * no other visible feedback (e.g. two-finger swipe between editor tabs, undo of
 * a PR decision, "Refresh" pull triggered).
 *
 * Design choices:
 *  - Renders directly under `document.body` so it is unaffected by Lumino layout.
 *  - Z-index sits just below the onboarding overlay but above side sheets so
 *    feedback for a sheet-internal gesture stays readable.
 *  - Single live region; rapidly chained calls replace the previous toast and
 *    reset the timer (matches Android Material `Snackbar` behavior).
 *  - Bottom inset honors `--theia-mobile-bottom-bar-height`,
 *    `--theia-mobile-status-chrome-height` and `--theia-mobile-keyboard-inset`,
 *    so the toast stays out of the way when the soft keyboard or code accessory
 *    is up.
 */
export namespace MobileSnackbar {

    export type Kind = 'default' | 'success' | 'warning' | 'loading';

    export interface ShowOptions {
        /** Visual variant. Defaults to `default`. */
        kind?: Kind;
        /**
         * Display duration in ms. Defaults to `1800` (short / Material `LENGTH_SHORT`).
         * Use `0` (or omit it) with `kind: 'loading'` to keep the toast until the next `show()` / `dismiss()`; a positive value hides it after that long.
         */
        duration?: number;
        /** Optional action text. When provided, an inline button is shown. */
        actionLabel?: string;
        /** Invoked when the user taps the action button. */
        onAction?: () => void;
        /**
         * Anchor edge on narrow viewports. `top` mirrors the agent-CLI update toast
         * (which drops from the top because the Work Hub composer owns the bottom
         * edge), so outcome feedback lands where the prompt was. Defaults to `bottom`;
         * wide viewports always keep the bottom placement.
         */
        position?: 'bottom' | 'top';
    }

    /**
     * The Work Hub sticky composer is a separate fixed layer owned by a higher package;
     * it is located by selector so this lowest layer does not import it.
     */
    export const STICKY_COMPOSER_SELECTOR = '.theia-mobile-projects-sticky-composer:not([hidden])';

    /**
     * The sticky composer the user actually sees. Several can be mounted at once (the Work Hub's, and the IDE chat
     * panel's while its side panel is collapsed): the first in document order may sit under a `display: none`
     * ancestor, so it is skipped unless it has a layout box.
     */
    export function findVisibleStickyComposer(doc: Document = document): HTMLElement | undefined {
        return Array.from(doc.querySelectorAll<HTMLElement>(STICKY_COMPOSER_SELECTOR))
            .find(composer => composer.getClientRects().length > 0);
    }
    /** CSS custom property holding how far the visible composer reaches up from the viewport bottom. */
    export const COMPOSER_LIFT_PROPERTY = '--theia-mobile-snackbar-composer-lift';

    let host: HTMLElement | undefined;
    /**
     * Pending auto-dismiss timer and the window that owns it. Timer handles are only meaningful
     * on their own window and once fired may be reused there, so a fired handle is forgotten and a
     * pending one is always cleared on its owner (never on whatever `window` is current later).
     */
    let timer: { handle: number; owner: Window; deadline: number } | undefined;
    const visibilityDocuments = new WeakSet<Document>();
    let composerObserver: ResizeObserver | undefined;
    let observedComposer: HTMLElement | undefined;
    let resizeListening = false;

    /**
     * Measure the visible sticky composer and lift the snackbar above it, so the action
     * button never overlaps the primary input surface (same technique as the agent-CLI
     * update toast).
     */
    export function updateComposerLift(): void {
        if (!host || typeof window === 'undefined') {
            return;
        }
        const composer = findVisibleStickyComposer();
        const composerTop = composer?.getBoundingClientRect().top;
        const lift = composerTop === undefined || composer!.getClientRects().length === 0
            ? 0
            : Math.max(0, window.innerHeight - composerTop);
        host.style.setProperty(COMPOSER_LIFT_PROPERTY, `${Math.round(lift)}px`);
        if (composer !== observedComposer) {
            composerObserver?.disconnect();
            observedComposer = composer;
            if (composer && typeof ResizeObserver !== 'undefined') {
                composerObserver ??= new ResizeObserver(() => updateComposerLift());
                composerObserver.observe(composer);
            }
        }
    }

    function trackComposer(): void {
        updateComposerLift();
        if (!resizeListening && typeof window.addEventListener === 'function') {
            window.addEventListener('resize', updateComposerLift, { passive: true });
            resizeListening = true;
        }
    }

    function untrackComposer(): void {
        composerObserver?.disconnect();
        observedComposer = undefined;
        if (resizeListening && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', updateComposerLift);
        }
        resizeListening = false;
    }

    function ensureHost(): HTMLElement {
        if (host && document.body.contains(host)) {
            return host;
        }
        const node = document.createElement('div');
        node.className = 'theia-mobile-snackbar';
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        node.setAttribute('aria-atomic', 'true');
        node.hidden = true;
        document.body.appendChild(node);
        host = node;
        return node;
    }

    export function show(message: string, options: ShowOptions = {}): void {
        if (typeof document === 'undefined') {
            return;
        }
        const node = ensureHost();
        const isLoading = options.kind === 'loading';
        // A loading toast stays until the next show() / dismiss() unless the caller gives it an explicit duration.
        const duration = isLoading && !(options.duration && options.duration > 0)
            ? 0
            : Math.max(800, Math.min(8000, options.duration ?? 1800));
        node.classList.remove('theia-mod-kind-success', 'theia-mod-kind-warning', 'theia-mod-kind-loading');
        node.classList.toggle('theia-mod-position-top', options.position === 'top');
        if (options.kind === 'success') {
            node.classList.add('theia-mod-kind-success');
        } else if (options.kind === 'warning') {
            node.classList.add('theia-mod-kind-warning');
        } else if (isLoading) {
            node.classList.add('theia-mod-kind-loading');
        }

        node.replaceChildren();
        if (isLoading) {
            const spinner = document.createElement('span');
            spinner.className = 'theia-mobile-snackbar-spinner codicon codicon-loading';
            spinner.setAttribute('aria-hidden', 'true');
            node.appendChild(spinner);
        }
        const label = document.createElement('span');
        label.className = 'theia-mobile-snackbar-message';
        label.textContent = message;
        node.appendChild(label);

        if (options.actionLabel && options.onAction) {
            const action = document.createElement('button');
            action.type = 'button';
            action.className = 'theia-mobile-snackbar-action';
            action.textContent = options.actionLabel;
            action.addEventListener('click', () => {
                try {
                    options.onAction?.();
                } finally {
                    dismiss();
                }
            });
            node.appendChild(action);
        }

        node.hidden = false;
        trackComposer();
        // Force reflow so the transition runs even when chaining show() rapidly.
        void node.offsetWidth;
        node.classList.add('theia-mod-visible');

        clearDismissTimer();
        if (duration > 0) {
            const owner = window;
            const handle = owner.setTimeout(() => {
                timer = undefined;
                dismiss();
            }, duration);
            timer = { handle, owner, deadline: Date.now() + duration };
            listenForVisibility(node.ownerDocument);
        }
    }

    /**
     * Browsers throttle (or freeze) timers of a background tab, so the auto-dismiss can fire many seconds after its
     * deadline. When the page comes back, a toast whose deadline already passed is hidden right away instead of waiting
     * for the late timer.
     */
    function listenForVisibility(doc: Document): void {
        if (visibilityDocuments.has(doc) || typeof doc.addEventListener !== 'function') {
            return;
        }
        visibilityDocuments.add(doc);
        doc.addEventListener('visibilitychange', () => {
            if (timer && doc.visibilityState !== 'hidden' && Date.now() >= timer.deadline) {
                dismiss();
            }
        });
    }

    function clearDismissTimer(): void {
        if (timer) {
            timer.owner.clearTimeout(timer.handle);
            timer = undefined;
        }
    }

    export function dismiss(): void {
        clearDismissTimer();
        if (!host) {
            return;
        }
        host.classList.remove('theia-mod-visible');
        // Schedule on the toast's own window: a late auto-dismiss may run after `window` changed.
        const owner = host.ownerDocument.defaultView;
        if (!owner) {
            return;
        }
        owner.setTimeout(() => {
            if (host && !host.classList.contains('theia-mod-visible')) {
                host.hidden = true;
                untrackComposer();
            }
        }, 220);
    }
}
