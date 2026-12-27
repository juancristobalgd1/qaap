// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

/* Lucide icons (https://lucide.dev), ISC License; portions derived from Feather are MIT (Copyright (c) 2013-2023 Cole Bemis). */
const ICONS = {
    layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    comment: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    export: '<path d="M12 3v13"/><path d="m7 8 5-5 5 5"/><path d="M4 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/>',
    bold: '<path d="M7 12h7.5a4 4 0 0 1 0 8H7V4h6.5a4 4 0 0 1 0 8"/>',
    left: '<path d="M21 6H3"/><path d="M15 12H3"/><path d="M18 18H3"/>',
    center: '<path d="M21 6H3"/><path d="M17 12H7"/><path d="M19 18H5"/>',
    right: '<path d="M21 6H3"/><path d="M21 12H9"/><path d="M21 18H6"/>',
    auto: '<circle cx="12" cy="12" r="10"/><path d="m8.5 16 3.5-9 3.5 9"/><path d="M9.8 13h4.4"/>',
    top: '<path d="M3 4h18"/><rect x="5" y="8" width="4" height="11" rx="1"/><rect x="14" y="8" width="4" height="7" rx="1"/>',
    middle: '<path d="M2 12h3M10 12h4M19 12h3"/><rect x="5" y="5" width="5" height="14" rx="1"/><rect x="14" y="8" width="5" height="8" rx="1"/>',
    bottom: '<path d="M3 20h18"/><rect x="5" y="5" width="4" height="11" rx="1"/><rect x="14" y="9" width="4" height="7" rx="1"/>',
    fontSize: '<path d="M10 6h11"/><path d="M15.5 6v13"/><path d="M2 11h7"/><path d="M5.5 11v8"/>',
    wrap: '<path d="M3 6h18"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><path d="m16 16-2 2 2 2"/><path d="M3 18h7"/>',
    textColor: '<path d="m7 18 5-12 5 12"/><path d="M8.8 14h6.4"/>',
    noFill: '<path d="M5 19 19 5"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    ask: '<path d="M4 15.5 3 19l3.7-1a7 7 0 1 0-2.7-2.500Z"/><path d="M12.500 18.500a5.500 5.500 0 0 0 5.700 1.700L21 21l-.8-2.800a5.500 5.500 0 0 0-2.200-7.700"/>',
    add: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    list: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
} as const;
export type SheetIcon = keyof typeof ICONS;

export function sheetIcon(name: SheetIcon, size = 18): SVGSVGElement {
    const holder = document.createElement('div');
    holder.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"`
        + ` stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
    return holder.firstElementChild as SVGSVGElement;
}

export interface SheetMenuItem {
    readonly label: string;
    readonly icon?: SheetIcon;
    readonly shortcut?: string;
    readonly description?: string;
    /** Current value, next to the submenu arrow. */
    readonly detail?: string;
    readonly checked?: boolean;
    readonly disabled?: boolean;
    readonly items?: readonly SheetMenuEntry[];
    readonly run?: () => void;
}
export type SheetMenuEntry = SheetMenuItem | 'divider';

export interface SheetMenus {
    /** Opens (or, on the same button, closes) a menu above or below its button. */
    toggle(button: HTMLElement, entries: () => readonly SheetMenuEntry[]): void;
    /** The same for a panel with its own fields. */
    togglePanel(button: HTMLElement, fill: (panel: HTMLElement) => void): void;
    close(): void;
    dispose(): void;
}

const GAP = 6;

/** The popup menus of the sheet editor: one open at a time, with side menus, arrow keys and Escape. */
export function createSheetMenus(root: HTMLElement, restoreFocus: () => void): SheetMenus {
    const open: HTMLElement[] = [];
    let owner: HTMLElement | undefined;

    const trim = (depth: number): void => {
        while (open.length > depth) {
            open.pop()!.remove();
        }
    };
    const close = (): void => {
        trim(0);
        owner?.setAttribute('aria-expanded', 'false');
        owner = undefined;
    };
    const clamp = (value: number, size: number, limit: number): number => Math.max(GAP, Math.min(value, limit - size - GAP));
    const place = (panel: HTMLElement, anchor: HTMLElement, side: boolean): void => {
        root.append(panel);
        const target = anchor.getBoundingClientRect();
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        let left = target.left;
        let top: number;
        if (side) {
            const right = target.right + GAP;
            const before = target.left - width - GAP;
            top = target.top - GAP;
            if (right + width + GAP <= window.innerWidth) {
                left = right;
            } else if (before >= GAP) {
                left = before;
            } else {
                // No room beside it in a narrow panel: open under (or over) the row, never on it, so a click still lands on the row.
                left = target.left + 28;
                top = target.bottom + height + GAP <= window.innerHeight ? target.bottom : target.top - height;
            }
        } else {
            const below = target.bottom + GAP;
            top = below + height + GAP <= window.innerHeight ? below : target.top - height - GAP;
        }
        panel.style.left = `${clamp(left, width, window.innerWidth)}px`;
        panel.style.top = `${clamp(top, height, window.innerHeight)}px`;
    };
    const panelOf = (): HTMLElement => {
        const panel = document.createElement('div');
        panel.className = 'office-sheet-menu';
        return panel;
    };
    const show = (anchor: HTMLElement, entries: readonly SheetMenuEntry[], depth: number, focus: boolean): void => {
        trim(depth);
        const panel = panelOf();
        panel.setAttribute('role', 'menu');
        const buttons: HTMLButtonElement[] = [];
        const hasIcons = entries.some(entry => entry !== 'divider' && entry.icon);
        for (const entry of entries) {
            if (entry === 'divider') {
                panel.append(document.createElement('hr'));
                continue;
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.disabled = !!entry.disabled;
            button.setAttribute('role', entry.checked === undefined ? 'menuitem' : 'menuitemradio');
            if (entry.checked !== undefined) {
                button.setAttribute('aria-checked', String(entry.checked));
            }
            if (hasIcons) {
                const icon = document.createElement('i');
                if (entry.icon) {
                    icon.append(sheetIcon(entry.icon));
                }
                button.append(icon);
            }
            const label = document.createElement('span');
            label.textContent = entry.label;
            if (entry.description) {
                const description = document.createElement('small');
                description.textContent = entry.description;
                label.append(description);
            }
            button.append(label);
            const end = entry.detail ?? entry.shortcut;
            if (end) {
                const detail = document.createElement(entry.shortcut ? 'kbd' : 'em');
                detail.textContent = end;
                button.append(detail);
            }
            if (entry.items) {
                button.setAttribute('aria-haspopup', 'menu');
                button.append(sheetIcon('chevronRight', 16));
            } else if (entry.checked) {
                button.append(sheetIcon('check', 18));
            }
            const enter = (focusItem: boolean): void => {
                if (entry.items) {
                    show(button, entry.items, depth + 1, focusItem);
                } else {
                    trim(depth + 1);
                }
            };
            button.onpointerenter = event => {
                if (event.pointerType === 'mouse' && !button.disabled) {
                    enter(false);
                }
            };
            button.onclick = event => {
                if (entry.items) {
                    enter(event.detail === 0);
                    return;
                }
                close();
                restoreFocus();
                entry.run?.();
            };
            buttons.push(button);
            panel.append(button);
        }
        panel.onkeydown = event => {
            event.stopPropagation();
            const enabled = buttons.filter(button => !button.disabled);
            const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                enabled[(index + (event.key === 'ArrowDown' ? 1 : index < 0 ? 0 : -1) + enabled.length) % enabled.length]?.focus();
            } else if (event.key === 'ArrowRight' && enabled[index]?.getAttribute('aria-haspopup')) {
                enabled[index].click();
            } else if ((event.key === 'ArrowLeft' || event.key === 'Escape') && depth) {
                trim(depth);
                anchor.focus();
            } else if (event.key === 'Escape') {
                close();
                restoreFocus();
            } else {
                return;
            }
            event.preventDefault();
        };
        open.push(panel);
        place(panel, anchor, depth > 0);
        if (focus) {
            buttons.find(button => !button.disabled)?.focus({ preventScroll: true });
        }
    };
    const start = (button: HTMLElement): boolean => {
        const again = owner === button;
        close();
        if (again) {
            return false;
        }
        owner = button;
        button.setAttribute('aria-expanded', 'true');
        return true;
    };
    const outside = (event: Event): void => {
        const target = event.target as Node;
        if (open.length && !open.some(panel => panel.contains(target)) && !owner?.contains(target)) {
            close();
        }
    };
    const leave = (): void => close();
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', leave);
    window.addEventListener('resize', leave);
    return {
        toggle: (button, entries) => {
            if (start(button)) {
                show(button, entries(), 0, true);
            }
        },
        togglePanel: (button, fill) => {
            if (start(button)) {
                const panel = panelOf();
                panel.classList.add('office-sheet-panel');
                panel.setAttribute('role', 'dialog');
                fill(panel);
                panel.onkeydown = event => {
                    event.stopPropagation();
                    if (event.key === 'Escape') {
                        close();
                        restoreFocus();
                    }
                };
                open.push(panel);
                place(panel, button, false);
                panel.querySelector<HTMLElement>('textarea, input:not([type="color"]), button')?.focus({ preventScroll: true });
            }
        },
        close,
        dispose: () => {
            close();
            document.removeEventListener('pointerdown', outside, true);
            window.removeEventListener('blur', leave);
            window.removeEventListener('resize', leave);
        },
    };
}
