// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';

export interface UserMcpMenuPanelOptions {
    /** The "⋯" button of a card, looked up again whenever the list is rebuilt; `undefined` once the card is gone. */
    readonly anchorOf: (key: string) => HTMLElement | undefined;
    /** Called once the menu has closed, for any reason. */
    readonly onClosed: (key: string) => void;
}

const MARGIN = 8;
const GAP = 4;
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]';

/**
 * The "⋯" menu of an Installed MCP card. One panel serves the whole section: it is portalled to the body (so the
 * Settings panel cannot clip it), anchored under its button, and clamped to the viewport. It belongs to one server
 * at a time (`key`). A re-render calls `refresh`, which rebuilds the items in place and keeps the focused item and
 * the scroll position. It closes on Escape, Tab, an outside press, when its card disappears, and on `dispose`.
 */
export class UserMcpMenuPanel implements Disposable {

    readonly element: HTMLElement;
    protected openKey: string | undefined;
    protected detach: Disposable | undefined;

    constructor(protected readonly options: UserMcpMenuPanelOptions) {
        this.element = document.createElement('div');
        this.element.className = 'qaap-user-mcp-menu';
        this.element.setAttribute('role', 'menu');
        this.element.addEventListener('keydown', event => this.onItemKeyDown(event));
    }

    /** The server whose menu is open, if any. */
    get key(): string | undefined {
        return this.openKey;
    }

    /** Opens the menu of `key` under `anchor`, filled by `populate`. Any other open menu closes first. */
    show(key: string, anchor: HTMLElement, label: string, populate: (menu: HTMLElement, key: string) => void): void {
        this.hide(false);
        this.openKey = key;
        this.element.setAttribute('aria-label', label);
        document.body.append(this.element);
        this.fill(key, populate);
        this.position(anchor);
        this.attach(key);
        this.items()[0]?.focus();
    }

    /** Rebuilds the open menu after the list was re-rendered; closes it when its card is gone. */
    refresh(populate: (menu: HTMLElement, key: string) => void): void {
        const key = this.openKey;
        if (key === undefined) {
            return;
        }
        const anchor = this.options.anchorOf(key);
        if (!anchor) {
            this.hide(false);
            return;
        }
        const scroll = this.element.scrollTop;
        const active = document.activeElement;
        const focusedKey = active instanceof HTMLElement && this.element.contains(active) ? active.dataset.menuKey : undefined;
        this.fill(key, populate);
        this.element.scrollTop = scroll;
        this.position(anchor);
        if (focusedKey !== undefined) {
            (this.items().find(item => item.dataset.menuKey === focusedKey) ?? this.items()[0])?.focus();
        }
    }

    /** Closes the menu. `restoreFocus` gives the focus back to the card's "⋯" (Escape, Tab, or a second press on it). */
    hide(restoreFocus: boolean): void {
        const key = this.openKey;
        if (key === undefined) {
            return;
        }
        const anchor = restoreFocus ? this.options.anchorOf(key) : undefined;
        this.teardown();
        anchor?.focus();
        this.options.onClosed(key);
    }

    /** Removes the menu and its listeners without telling anyone (the section is going away). */
    dispose(): void {
        this.teardown();
    }

    protected teardown(): void {
        this.openKey = undefined;
        this.detach?.dispose();
        this.detach = undefined;
        this.element.remove();
        this.element.replaceChildren();
    }

    protected fill(key: string, populate: (menu: HTMLElement, key: string) => void): void {
        this.element.replaceChildren();
        populate(this.element, key);
    }

    protected attach(key: string): void {
        const outside = (event: Event): void => {
            const target = event.target;
            if (target instanceof Node && (this.element.contains(target) || this.options.anchorOf(key)?.contains(target))) {
                return;
            }
            // A press elsewhere closes the menu and leaves the focus where the press put it.
            this.hide(false);
        };
        const keys = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' || event.key === 'Tab') {
                // Only this menu closes: the Settings sheet listens on the document in capture phase, so this listener
                // is on the window (which captures first) and stops every later listener, not just the propagation.
                event.preventDefault();
                event.stopImmediatePropagation();
                this.hide(true);
            }
        };
        const moved = (event: Event): void => {
            if (event.target instanceof Node && this.element.contains(event.target)) {
                return;
            }
            const anchor = this.options.anchorOf(key);
            if (anchor) {
                this.position(anchor);
            } else {
                this.hide(false);
            }
        };
        document.addEventListener('pointerdown', outside, true);
        window.addEventListener('keydown', keys, true);
        window.addEventListener('scroll', moved, true);
        window.addEventListener('resize', moved);
        this.detach = Disposable.create(() => {
            document.removeEventListener('pointerdown', outside, true);
            window.removeEventListener('keydown', keys, true);
            window.removeEventListener('scroll', moved, true);
            window.removeEventListener('resize', moved);
        });
    }

    protected items(): HTMLElement[] {
        return Array.from(this.element.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
    }

    protected onItemKeyDown(event: KeyboardEvent): void {
        const items = this.items();
        if (items.length === 0) {
            return;
        }
        const index = items.indexOf(document.activeElement as HTMLElement);
        let next: number;
        switch (event.key) {
            case 'ArrowDown':
                next = index < 0 ? 0 : (index + 1) % items.length;
                break;
            case 'ArrowUp':
                next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
                break;
            case 'Home':
                next = 0;
                break;
            case 'End':
                next = items.length - 1;
                break;
            default:
                return;
        }
        event.preventDefault();
        items[next].focus();
    }

    /** Anchors the menu under its button (above it when there is no room below), clamped to the viewport. */
    protected position(anchor: HTMLElement): void {
        const rect = anchor.getBoundingClientRect();
        const maxHeight = Math.max(160, window.innerHeight - MARGIN * 2);
        this.element.style.maxHeight = `${maxHeight}px`;
        const width = this.element.offsetWidth;
        const height = Math.min(this.element.offsetHeight, maxHeight);
        let top = rect.bottom + GAP;
        if (top + height > window.innerHeight - MARGIN) {
            const above = rect.top - GAP - height;
            top = above >= MARGIN ? above : Math.max(MARGIN, window.innerHeight - MARGIN - height);
        }
        let left = rect.right - width;
        left = Math.max(MARGIN, Math.min(left, window.innerWidth - width - MARGIN));
        this.element.style.top = `${top}px`;
        this.element.style.left = `${left}px`;
    }
}
