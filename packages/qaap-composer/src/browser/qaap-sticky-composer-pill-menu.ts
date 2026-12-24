// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isTranscriptWorkOutputOpen, TRANSCRIPT_WORK_OUTPUT_FULL_CLASS } from '@theia/qaap-transcript/lib/browser/qaap-transcript-work-output';

/** One choice of the menu of a pill. */
export interface StickyComposerPillMenuItem {
    readonly label: string;
    /** What it does, when the label does not say it all. */
    readonly detail?: string;
    readonly iconClass?: string;
    /** A switch: on or off. */
    readonly checked?: boolean;
    readonly onSelect: () => void;
}

interface OpenMenu {
    readonly key: string;
    readonly menu: HTMLElement;
    readonly place: () => void;
    readonly close: () => void;
}

/**
 * The menu a pill of the composer opens above itself. It hangs from the page and not from the row of pills, which scrolls
 * sideways and would clip it. The pill again, Escape, a tap outside and a choice close it.
 */
export class StickyComposerPillMenu {

    protected open: OpenMenu | undefined;

    /** @param fill writes the content for `key` (a chat); called on opening and on every {@link refresh}. */
    constructor(protected readonly label: () => string, protected readonly fill: (menu: HTMLElement) => void) { }

    /** Closes the menu when it belongs to anything but `key`, else brings its content up to date. */
    refresh(key: string | undefined): void {
        if (!this.open) {
            return;
        }
        if (this.open.key !== key) {
            this.open.close();
            return;
        }
        this.fill(this.open.menu);
        this.open.place();
    }

    toggle(pill: HTMLButtonElement, key: string): void {
        const wasOpen = pill.getAttribute('aria-expanded') === 'true';
        this.open?.close();
        if (wasOpen) {
            return;
        }
        const menu = document.createElement('div');
        menu.className = 'qaap-composer-pill-menu';
        menu.setAttribute('role', 'group');
        menu.setAttribute('aria-label', this.label());
        const place = (): void => {
            const anchor = pill.getBoundingClientRect();
            const margin = 8;
            menu.style.maxHeight = `${Math.max(120, anchor.top - 2 * margin)}px`;
            menu.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - margin - menu.offsetWidth))}px`;
            menu.style.bottom = `${window.innerHeight - anchor.top + margin}px`;
        };
        const onPointerDown = (event: Event): void => {
            if (event.target instanceof Element && event.target.closest(`.${TRANSCRIPT_WORK_OUTPUT_FULL_CLASS}`)) {
                return;
            }
            if (!(event.target instanceof Node) || !menu.contains(event.target) && !pill.contains(event.target)) {
                close();
            }
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && !isTranscriptWorkOutputOpen()) {
                event.stopPropagation();
                close();
                pill.focus({ preventScroll: true });
            }
        };
        const close = (): void => {
            this.open = undefined;
            menu.remove();
            pill.setAttribute('aria-expanded', 'false');
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', place);
        };
        menu.addEventListener('click', event => {
            // The output of a row opens over the chat and comes back to it.
            if (event.target instanceof Element && event.target.closest('button') && !event.target.closest('button[aria-expanded]')) {
                close();
            }
        });
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', place);
        pill.setAttribute('aria-expanded', 'true');
        document.body.append(menu);
        this.open = { key, menu, close, place };
        this.fill(menu);
        place();
    }
}

/** A pill that opens a {@link StickyComposerPillMenu}. */
export function createStickyComposerPill(className: string, onToggle: (pill: HTMLButtonElement) => void): HTMLButtonElement {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `theia-mobile-sticky-composer-next-action ${className}`;
    pill.setAttribute('aria-haspopup', 'menu');
    pill.setAttribute('aria-expanded', 'false');
    pill.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onToggle(pill);
    });
    return pill;
}

export function createStickyComposerPillIcon(iconClass: string): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `codicon ${iconClass}`;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

export function createStickyComposerPillMenuItem(item: StickyComposerPillMenuItem): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'qaap-composer-pill-menu-item';
    if (item.checked !== undefined) {
        button.setAttribute('role', 'switch');
        button.setAttribute('aria-checked', String(item.checked));
    }
    button.append(createStickyComposerPillIcon(item.checked === undefined ? item.iconClass ?? 'codicon-blank' : item.checked ? 'codicon-check' : 'codicon-blank'));
    const text = document.createElement('span');
    text.className = 'qaap-composer-pill-menu-text';
    const label = document.createElement('span');
    label.textContent = item.label;
    text.append(label);
    if (item.detail) {
        const detail = document.createElement('span');
        detail.className = 'qaap-composer-pill-menu-detail';
        detail.textContent = item.detail;
        text.append(detail);
    }
    button.append(text);
    button.addEventListener('click', () => item.onSelect());
    return button;
}
