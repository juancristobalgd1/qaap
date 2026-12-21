// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import {
    QaapSidebarNotices,
    type QaapSidebarNotice,
    type QaapSidebarNoticeDismissMode,
} from '@theia/qaap-shared-core/lib/common/qaap-sidebar-notice';
import type { QaapSidebarNoticeService } from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { QaapSidebarNoticePopoverModel } from './qaap-sidebar-notice-popover-model';

const BUTTON_CLASS = 'theia-mobile-work-hub-sessions-sidebar-notices-button';
const LAYER_CLASS = 'qaap-sidebar-notices';
/** Width of the popover on wide layouts (the CSS sets the same `width`). */
const POPOVER_WIDTH = 320;
/** Longest delay `setTimeout` accepts. */
const MAX_TIMER_DELAY_MS = 2_147_000_000;

const DISMISS_OPTIONS: ReadonlyArray<{ readonly mode: QaapSidebarNoticeDismissMode; readonly icon: string; readonly label: () => string }> = [
    { mode: 'until-cleared', icon: 'codicon-pass', label: () => nls.localize('qaap/sidebarNotice/dismiss/untilCleared', 'Until it clears') },
    { mode: 'one-hour', icon: 'codicon-clock', label: () => nls.localize('qaap/sidebarNotice/dismiss/oneHour', 'For 1 hour') },
    { mode: 'until-tomorrow', icon: 'codicon-calendar', label: () => nls.localize('qaap/sidebarNotice/dismiss/untilTomorrow', 'Until tomorrow') },
];

let layerCounter = 0;

/**
 * The warning icon of the Work Hub sidebar footer: hidden while there is no active notice, yellow or red by the most
 * serious one. Pressing it opens the notices in a popover above the button (a bottom sheet on narrow viewports), each
 * with its optional action and a "Dismiss notice" section.
 */
export class QaapSidebarNoticeButton implements Disposable {

    readonly button: HTMLButtonElement;

    protected notices: readonly QaapSidebarNotice[] = [];
    protected renderedFingerprint = '';
    protected root: HTMLElement | undefined;
    protected panel: HTMLElement | undefined;
    protected expiryTimer: number | undefined;
    /** Window size when the layer opened. */
    protected openedViewport: { width: number; height: number } | undefined;
    protected readonly subscription: Disposable;
    protected readonly layerId = `${LAYER_CLASS}-${++layerCounter}`;
    protected readonly titleId = `${this.layerId}-title`;

    constructor(protected readonly service: QaapSidebarNoticeService) {
        this.button = document.createElement('button');
        this.button.type = 'button';
        this.button.className = `${BUTTON_CLASS} codicon codicon-warning`;
        this.button.hidden = true;
        this.button.setAttribute('aria-haspopup', 'dialog');
        this.button.setAttribute('aria-expanded', 'false');
        this.button.addEventListener('click', event => {
            event.stopPropagation();
            if (this.root) {
                this.close(true);
            } else {
                this.open();
            }
        });
        this.subscription = service.onDidChange(() => this.render());
        this.render();
    }

    get isOpen(): boolean {
        return !!this.root;
    }

    /** Closes the popover or sheet without moving focus (the sidebar is going away). */
    closePopover(): void {
        this.close(false);
    }

    /** Reads the notices again (the sidebar calls it when it is shown). */
    refresh(): void {
        this.render();
    }

    dispose(): void {
        this.close(false);
        this.clearExpiryTimer();
        this.subscription.dispose();
    }

    protected render(): void {
        const notices = this.service.getNotices();
        this.notices = notices;
        const worst = QaapSidebarNotices.worstSeverity(notices);
        this.button.hidden = !worst;
        this.button.classList.toggle('theia-mod-warning', worst === 'warning');
        this.button.classList.toggle('theia-mod-error', worst === 'error');
        const label = notices.length === 1
            ? nls.localize('qaap/sidebarNotice/button/one', '1 notice')
            : nls.localize('qaap/sidebarNotice/button/many', '{0} notices', notices.length);
        this.button.setAttribute('aria-label', label);
        this.button.title = label;
        this.scheduleExpiryRefresh();
        if (!this.root) {
            return;
        }
        if (notices.length === 0) {
            this.close(false);
            return;
        }
        const fingerprint = this.fingerprint(notices);
        if (fingerprint !== this.renderedFingerprint) {
            this.renderContent();
        }
    }

    protected fingerprint(notices: readonly QaapSidebarNotice[]): string {
        return notices.map(notice => [notice.id, notice.severity, notice.title, notice.description, notice.action?.label ?? ''].join('\u0001')).join('\u0002');
    }

    /** A timed dismissal ends on its own: look again then, so the button comes back without a click. */
    protected scheduleExpiryRefresh(): void {
        this.clearExpiryTimer();
        const expiry = this.service.getNextDismissalExpiry();
        const view = this.button.ownerDocument.defaultView;
        if (expiry === undefined || !view) {
            return;
        }
        const delay = Math.min(Math.max(expiry - Date.now(), 0) + 500, MAX_TIMER_DELAY_MS);
        this.expiryTimer = view.setTimeout(() => {
            this.expiryTimer = undefined;
            this.render();
        }, delay);
    }

    protected clearExpiryTimer(): void {
        if (this.expiryTimer !== undefined) {
            this.button.ownerDocument.defaultView?.clearTimeout(this.expiryTimer);
            this.expiryTimer = undefined;
        }
    }

    protected open(): void {
        this.service.refresh();
        if (this.notices.length === 0) {
            return;
        }
        const doc = this.button.ownerDocument;
        const sheet = matchesMobileNarrowViewport();
        const panel = doc.createElement('div');
        panel.className = `${LAYER_CLASS}-panel`;
        panel.id = this.layerId;
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', sheet ? 'true' : 'false');
        panel.setAttribute('aria-labelledby', this.titleId);
        this.panel = panel;
        if (sheet) {
            const root = doc.createElement('div');
            root.className = `${LAYER_CLASS} theia-mod-sheet`;
            const backdrop = doc.createElement('div');
            backdrop.className = `${LAYER_CLASS}-backdrop`;
            backdrop.setAttribute('aria-hidden', 'true');
            backdrop.addEventListener('click', () => this.close(true));
            root.append(backdrop, panel);
            this.root = root;
        } else {
            panel.classList.add(LAYER_CLASS, 'theia-mod-popover');
            this.root = panel;
        }
        this.renderContent();
        doc.body.append(this.root);
        if (!sheet) {
            this.positionPopover();
        }
        this.button.setAttribute('aria-expanded', 'true');
        this.bindDocumentListeners();
        this.focusFirst();
    }

    protected positionPopover(): void {
        const panel = this.panel;
        const view = this.button.ownerDocument.defaultView;
        if (!panel || !view) {
            return;
        }
        const position = QaapSidebarNoticePopoverModel.computePosition(
            this.button.getBoundingClientRect(),
            POPOVER_WIDTH,
            { width: view.innerWidth, height: view.innerHeight },
        );
        // Computed placement goes through custom properties: the declarations live in the stylesheet.
        panel.style.setProperty('--qaap-sidebar-notices-left', `${position.left}px`);
        panel.style.setProperty('--qaap-sidebar-notices-bottom', `${position.bottom}px`);
        panel.style.setProperty('--qaap-sidebar-notices-max-height', `${position.maxHeight}px`);
    }

    protected close(restoreFocus: boolean): void {
        const root = this.root;
        if (!root) {
            return;
        }
        this.unbindDocumentListeners();
        root.remove();
        this.root = undefined;
        this.panel = undefined;
        this.renderedFingerprint = '';
        this.button.setAttribute('aria-expanded', 'false');
        if (restoreFocus && !this.button.hidden) {
            this.button.focus();
        }
    }

    protected renderContent(): void {
        const panel = this.panel;
        if (!panel) {
            return;
        }
        const doc = panel.ownerDocument;
        const focusedKey = (doc.activeElement as HTMLElement | null)?.dataset?.focusKey;
        this.renderedFingerprint = this.fingerprint(this.notices);

        const head = doc.createElement('div');
        head.className = `${LAYER_CLASS}-head`;
        const title = doc.createElement('div');
        title.id = this.titleId;
        title.className = `${LAYER_CLASS}-heading`;
        title.textContent = nls.localize('qaap/sidebarNotice/heading', 'Notices');
        head.append(title);

        const body = doc.createElement('div');
        body.className = `${LAYER_CLASS}-body`;
        for (const notice of this.notices) {
            body.append(this.renderNotice(doc, notice));
        }
        panel.replaceChildren(head, body);

        if (focusedKey) {
            const focusables = this.focusables();
            (focusables.find(element => element.dataset.focusKey === focusedKey) ?? focusables[0])?.focus();
        }
    }

    protected renderNotice(doc: Document, notice: QaapSidebarNotice): HTMLElement {
        const item = doc.createElement('section');
        item.className = `${LAYER_CLASS}-item theia-mod-${notice.severity}`;
        item.dataset.noticeId = notice.id;

        const row = doc.createElement('div');
        row.className = `${LAYER_CLASS}-item-row`;
        const icon = doc.createElement('span');
        icon.className = `${LAYER_CLASS}-item-icon codicon ${notice.severity === 'error' ? 'codicon-error' : 'codicon-warning'}`;
        icon.setAttribute('aria-hidden', 'true');
        const text = doc.createElement('div');
        text.className = `${LAYER_CLASS}-item-text`;
        const title = doc.createElement('div');
        title.className = `${LAYER_CLASS}-item-title`;
        title.textContent = notice.title;
        const description = doc.createElement('div');
        description.className = `${LAYER_CLASS}-item-description`;
        description.textContent = notice.description;
        text.append(title, description);
        row.append(icon, text);
        item.append(row);

        const action = notice.action;
        if (action) {
            const actionButton = doc.createElement('button');
            actionButton.type = 'button';
            actionButton.className = `${LAYER_CLASS}-action`;
            actionButton.textContent = action.label;
            actionButton.dataset.focusKey = `${notice.id}:action`;
            actionButton.addEventListener('click', () => {
                this.close(true);
                void Promise.resolve().then(() => action.run()).catch(error => console.warn('[qaap-sidebar-notice] action failed', error));
            });
            item.append(actionButton);
        }

        const dismiss = doc.createElement('div');
        dismiss.className = `${LAYER_CLASS}-dismiss`;
        dismiss.setAttribute('role', 'group');
        const dismissLabelId = `${this.layerId}-dismiss-${notice.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        dismiss.setAttribute('aria-labelledby', dismissLabelId);
        const dismissLabel = doc.createElement('div');
        dismissLabel.id = dismissLabelId;
        dismissLabel.className = `${LAYER_CLASS}-dismiss-label`;
        dismissLabel.textContent = nls.localize('qaap/sidebarNotice/dismiss/heading', 'Dismiss notice');
        dismiss.append(dismissLabel);
        for (const option of DISMISS_OPTIONS) {
            const optionButton = doc.createElement('button');
            optionButton.type = 'button';
            optionButton.className = `${LAYER_CLASS}-dismiss-option`;
            optionButton.dataset.focusKey = `${notice.id}:${option.mode}`;
            optionButton.dataset.dismissMode = option.mode;
            const optionIcon = doc.createElement('span');
            optionIcon.className = `codicon ${option.icon}`;
            optionIcon.setAttribute('aria-hidden', 'true');
            const optionLabel = doc.createElement('span');
            optionLabel.textContent = option.label();
            optionButton.append(optionIcon, optionLabel);
            optionButton.addEventListener('click', () => {
                this.service.dismiss(notice, option.mode);
                // The service fired: `render` already redrew the popover, or closed it when this was the last notice.
            });
            dismiss.append(optionButton);
        }
        item.append(dismiss);
        return item;
    }

    protected focusables(): HTMLElement[] {
        return this.panel ? Array.from(this.panel.querySelectorAll<HTMLElement>('button:not([disabled])')) : [];
    }

    protected focusFirst(): void {
        (this.focusables()[0] ?? this.panel)?.focus();
    }

    protected readonly onDocumentPointerDown = (event: Event): void => {
        const target = event.target;
        if (!(target instanceof Node) || this.root?.contains(target) || this.button.contains(target)) {
            return;
        }
        // The sheet's backdrop is inside `root` and closes on its own click.
        this.close(false);
    };

    protected readonly onDocumentKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            // Only this popover closes: the sidebar underneath keeps its place.
            event.stopPropagation();
            event.preventDefault();
            this.close(true);
            return;
        }
        if (event.key === 'Tab' && this.root?.classList.contains('theia-mod-sheet')) {
            const focusables = this.focusables();
            if (focusables.length === 0) {
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = this.button.ownerDocument.activeElement;
            if (event.shiftKey && (active === first || !this.panel?.contains(active))) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && (active === last || !this.panel?.contains(active))) {
                event.preventDefault();
                first.focus();
            }
        }
    };

    /** The Work Hub dispatches synthetic `resize` events to relayout panels: only a real size change closes. */
    protected readonly onWindowResize = (): void => {
        const view = this.button.ownerDocument.defaultView;
        const opened = this.openedViewport;
        if (!view || !opened || opened.width !== view.innerWidth || opened.height !== view.innerHeight) {
            this.close(false);
        }
    };

    protected bindDocumentListeners(): void {
        const doc = this.button.ownerDocument;
        const view = doc.defaultView;
        this.openedViewport = view ? { width: view.innerWidth, height: view.innerHeight } : undefined;
        doc.addEventListener('pointerdown', this.onDocumentPointerDown, true);
        doc.addEventListener('keydown', this.onDocumentKeyDown, true);
        doc.defaultView?.addEventListener('resize', this.onWindowResize);
    }

    protected unbindDocumentListeners(): void {
        const doc = this.button.ownerDocument;
        doc.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
        doc.removeEventListener('keydown', this.onDocumentKeyDown, true);
        doc.defaultView?.removeEventListener('resize', this.onWindowResize);
    }
}
