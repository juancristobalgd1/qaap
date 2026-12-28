// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

/* Lucide icons (https://lucide.dev), ISC License; portions derived from Feather are MIT (Copyright (c) 2013-2023 Cole Bemis). */
const ICONS = {
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.900A2 2 0 0 0 7.900 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.700 3.600 3 8 3s8-1.300 8-3V5M4 12c0 1.700 3.600 3 8 3s8-1.300 8-3"/>',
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
    ask: '<path d="M4 15.5 3 19l3.7-1a7 7 0 1 0-2.7-2.500Z"/><path d="M12.5 18.500a5.5 5.5 0 0 0 5.7 1.700L21 21l-.8-2.800a5.5 5.5 0 0 0-2.2-7.7"/>',
    add: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    list: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    italic: '<path d="M19 4h-9M14 20H5M15 4 9 20"/>',
    underline: '<path d="M6 4v6a6 6 0 0 0 12 0V4"/><path d="M4 21h16"/>',
    strikethrough: '<path d="M16 5H9.5a3.5 3.5 0 0 0-2.8 5.6"/><path d="M14 12a4 4 0 0 1 0 8H6"/><path d="M4 12h16"/>',
    eraser: '<path d="m7 21-4.3-4.3a2 2 0 0 1 0-2.8l9.9-9.9a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L12 21"/><path d="M22 21H7"/><path d="m5.5 11 8.5 8.5"/>',
    borders: '<g opacity="1"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="1"><path d="M12 3.5v17M3.5 12h17"/></g>',
    conditional: '<g opacity="1"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="1"><path d="M12 3.5v17M3.5 12h17"/></g><path d="m13 20 7-7M16.5 20.5l4-4M12.5 16.5l4-4" stroke-width="1.3"/>',
    chart: '<rect x="3" y="12" width="5" height="9" rx="1"/><rect x="9.5" y="4" width="5" height="17" rx="1"/><rect x="16" y="9" width="5" height="12" rx="1"/>',
    dropdown: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m9 11 3 3 3-3"/>',
    person: '<circle cx="12" cy="8" r="4"/><path d="M5 20a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4 1 1 0 0 1-1 1H6a1 1 0 0 1-1-1Z"/>',
    date: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M8 2.5V7M16 2.5V7M3 12h18"/>',
    checkbox: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="m8 12 3 3 5.5-6"/>',
    sparkline: '<path d="M3 3v18h18"/><path d="m7 15 4-5 3 3 5-7"/>',
    progress: '<circle cx="12" cy="12" r="9.5"/><path d="M12 7v5h5a5 5 0 0 0-5-5Z"/>',
    numbers: '<path d="M3 8.5 5 7v10M8.5 8.5c.6-2 4-2 4 .5 0 2-4 4.5-4 8h4M16 7.5c3-1.5 5 .5 4 2.5-.5 1-1.5 1.5-2.5 1.5 2 0 3.5 1 3.5 2.8 0 2.7-3.5 3.5-5.5 1.7"/>',
    plain: '<path d="M4 7V4h16v3M12 4l-2.3 8M7 20h6M3 3l18 18"/>',
    percent: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/>',
    currency: '<path d="M12 2v20M17 6.5C16 5 14 4.5 12 4.5c-2.5 0-5 1-5 3.7 0 5 10 2.6 10 7.5 0 2.8-2.5 3.8-5 3.8s-4.5-.8-5.5-2.5"/>',
    settings: '<path d="M3 7h6M15 7h6M3 17h4M13 17h8"/><circle cx="12" cy="7" r="3"/><circle cx="10" cy="17" r="3"/>',
    rowAbove: '<rect x="3" y="12" width="18" height="8" rx="2"/><path d="M12 3v6M9 6h6M4 8V6M20 8V6"/>',
    rowBelow: '<rect x="3" y="4" width="18" height="8" rx="2"/><path d="M12 15v6M9 18h6M4 16v2M20 16v2"/>',
    columnLeft: '<rect x="12" y="3" width="8" height="18" rx="2"/><path d="M3 12h6M6 9v6M8 4H6M8 20H6"/>',
    columnRight: '<rect x="4" y="3" width="8" height="18" rx="2"/><path d="M15 12h6M18 9v6M16 4h2M16 20h2"/>',
    cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.5 8 20 16M8.5 16 20 8"/>',
    copy: '<rect x="3" y="3" width="12" height="12" rx="2"/><path d="M19 9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2"/>',
    paste: '<rect x="5" y="4" width="14" height="17" rx="2"/><rect x="9" y="2" width="6" height="4" rx="1"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    trash: '<path d="M3 6h18M19 6v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>',
    sort: '<path d="m3 8 4-4 4 4M7 4v16M21 16l-4 4-4-4M17 20V4"/>',
    filter: '<path d="M3 6h18M7 12h10M10 18h4"/>',
    pin: '<path d="M12 17v5M9 10.8V4h6v6.8a2 2 0 0 0 1.1 1.8l1.8.9A2 2 0 0 1 19 15.2V17H5v-1.8a2 2 0 0 1 1.1-1.7l1.8-.9A2 2 0 0 0 9 10.8Z"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 15v2"/>',
    bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>',
    highlighter: '<path d="M7 21v-7a5 5 0 0 1 2-4V6l6-3v7a5 5 0 0 1 2 4v7M7 15h10"/>',
    palette: '<rect x="3" y="3" width="7" height="18" rx="2"/><path d="m10 8 3-3 5 5-8 8M14 21h5a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2h-2"/>',
    bars: '<path d="M3 4h18"/><rect x="5" y="8" width="4" height="11" rx="1"/><rect x="14" y="8" width="4" height="6" rx="1"/>',
    file: '<path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z"/><path d="M14 2v5h5"/>',
    import: '<path d="M19 11V7l-5-5H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h4"/><circle cx="17" cy="18" r="4.5"/><path d="M17 20.5v-5M15 17l2-2 2 2"/>',
    borderAll: '<g opacity="1"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="1"><path d="M12 3.5v17M3.5 12h17"/></g>',
    borderOuter: '<g opacity="1"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g>',
    borderInner: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M12 3.5v17M3.5 12h17"/>',
    borderHorizontal: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M3.5 12h17"/>',
    borderVertical: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M12 3.5v17"/>',
    borderLeft: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M3.5 3v18"/>',
    borderTop: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M3 3.5h18"/>',
    borderRight: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M20.5 3v18"/>',
    borderBottom: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="M3 20.5h18"/>',
    borderNone: '<g opacity="0.35"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/></g><g opacity="0.35"><path d="M12 3.5v17M3.5 12h17"/></g><path d="m3.5 3.5 17 17"/>',
    weight1: '<path d="M3 12h18" stroke-width="1.2"/>',
    weight2: '<path d="M3 12h18" stroke-width="2.5"/>',
    weight3: '<path d="M3 12h18" stroke-width="4.5"/>',
    dashed: '<path d="M3 12h18" stroke-dasharray="4 3"/>',
    up: '<path d="M12 20V4M5 11l7-7 7 7"/>',
    down: '<path d="M12 4v16M5 13l7 7 7-7"/>',
    arrowLeft: '<path d="M20 12H4M11 5l-7 7 7 7"/>',
    arrowRight: '<path d="M4 12h16M13 5l7 7-7 7"/>',
    deleteRow: '<rect x="3" y="4" width="18" height="8" rx="2"/><path d="m9 16 6 6M15 16l-6 6M4 16v2M20 16v2"/>',
    deleteColumn: '<rect x="4" y="3" width="8" height="18" rx="2"/><path d="m16 9 6 6M22 9l-6 6M16 4h2M16 20h2"/>',
    resizeRow: '<rect x="3" y="9" width="18" height="6" rx="2"/><path d="m9 5 3-3 3 3M9 19l3 3 3-3"/>',
    resizeColumn: '<rect x="9" y="3" width="6" height="18" rx="2"/><path d="m5 9-3 3 3 3M19 9l3 3-3 3"/>',
    hide: '<path d="M10.7 5.1A10.7 10.7 0 0 1 21.9 11.700a1 1 0 0 1 0 .7 10.7 10.7 0 0 1-1.4 2.500M14.1 14.200a3 3 0 0 1-4.2-4.200M17.5 17.500a10.7 10.7 0 0 1-15.4-5.1 1 1 0 0 1 0-.7 10.7 10.7 0 0 1 4.4-5.200M2 2l20 20"/>',
    show: '<path d="M2.1 12.300a1 1 0 0 1 0-.7 10.7 10.7 0 0 1 19.8 0 1 1 0 0 1 0 .7 10.7 10.7 0 0 1-19.8 0"/><circle cx="12" cy="12" r="3"/>',
    group: '<path d="M5 3h7a2 2 0 0 1 2 2v5h5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-5H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/>',
    merge: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="m7 9 3 3-3 3M17 9l-3 3 3 3"/>',
    kindColumn: '<path d="M2 14h2v7H2zM8 9h2v12H8zM14 5h2v16h-2zM20 2h2v19h-2z" fill="#4a86e8" stroke="none"/><path d="M4 17h2v4H4zM10 15h2v6h-2zM16 11h2v10h-2z" fill="#d9703a" stroke="none"/>',
    kindLine: '<path d="m2 17 6-6 5 3 8-11" stroke="#4a86e8" stroke-width="2"/><path d="m2 21 6-4 5 1 8-9" stroke="#d9703a" stroke-width="2"/>',
    kindBar: '<path d="M2 3h20v4H2zM2 9h14v4H2zM2 15h9v3H2zM2 20h5v2H2z" fill="#4a86e8" stroke="none"/>',
    kindStacked: '<path d="M2 14h3v7H2zM8 12h3v9H8zM14 11h3v10h-3zM19 9h3v12h-3z" fill="#4a86e8" stroke="none"/><path d="M2 9h3v5H2zM8 7h3v5H8zM14 6h3v5h-3zM19 4h3v5h-3z" fill="#d9703a" stroke="none"/>',
    kindPercent: '<path d="M2 12h3v9H2zM8 10h3v11H8zM14 13h3v8h-3zM19 9h3v12h-3z" fill="#4a86e8" stroke="none"/><path d="M2 5h3v7H2zM8 5h3v5H8zM14 5h3v8h-3zM19 5h3v4h-3z" fill="#d9703a" stroke="none"/><path d="M2 2h3v3H2zM8 2h3v3H8zM14 2h3v3h-3zM19 2h3v3h-3z" fill="#3f9d7c" stroke="none"/>',
    kindArea: '<path d="M2 14 9 8l5 4 8-9v18H2z" fill="#4a86e8" stroke="none"/><path d="M2 19l7-4 5 2 8-5v9H2z" fill="#d9703a" stroke="none"/>',
    kindDoughnut: '<circle cx="12" cy="12" r="8" stroke="#4a86e8" stroke-width="4.5"/><path d="M12 20a8 8 0 0 1-8-8" stroke="#d9703a" stroke-width="4.5"/><path d="M4 12a8 8 0 0 1 4-7" stroke="#3f9d7c" stroke-width="4.5"/>',
    kindTimeline: '<path d="M2 3h9v4H2z" fill="#3f9d7c" stroke="none"/><path d="M6 10h11v4H6z" fill="#4a86e8" stroke="none"/><path d="M14 17h8v4h-8z" fill="#d9703a" stroke="none"/>',
    kindStatus: '<path d="M2 3h5v5H2zM2 10h5v5H2zM2 17h5v4H2z" fill="#4a86e8" stroke="none"/><path d="M9.5 3h5v5h-5z" fill="#d9703a" stroke="none"/><path d="M17 3h5v5h-5zM17 10h5v5h-5z" fill="#3f9d7c" stroke="none"/>',
    kindKpi: '<path d="M2 4h9v16H2zM13 4h9v16h-9z" fill="#4a86e855" stroke="none"/><path d="m4 16 2.5-4L9 16z" fill="#3f9d7c" stroke="none"/><path d="m15 12 2.5 4 2.5-4z" fill="#d9703a" stroke="none"/>',
    kindFunnel: '<path d="M2 3h20v5H2zM5 10h14v5H5zM8.5 17h7v4h-7z" fill="#4a86e8" stroke="none"/>',
    kindProgress: '<path d="M2 3h20v4H2zM2 10h20v4H2zM2 17h20v4H2z" fill="#4a86e855" stroke="none"/><path d="M2 3h15v4H2zM2 10h9v4H2zM2 17h12v4H2z" fill="#4a86e8" stroke="none"/>',
    kindWaterfall: '<path d="M2 11h5v10H2zM17 9h5v12h-5z" fill="#4a86e8" stroke="none"/><path d="M7 3h5v9H7z" fill="#3f9d7c" stroke="none"/><path d="M12 3h5v6h-5z" fill="#d9703a" stroke="none"/>',
    kindHeat: '<path d="M2 2h9v9H2z" fill="#4a86e855" stroke="none"/><path d="M13 2h9v9h-9zM2 13h9v9H2z" fill="#4a86e8aa" stroke="none"/><path d="M13 13h9v9h-9z" fill="#4a86e8" stroke="none"/>',
    kindSpark: '<path d="m2 9 6-4 6 3 8-5" stroke="#4a86e8"/><path d="m2 17 6 3 6-3 8 3" stroke="#d9703a"/>',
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
    /** Keeps the menu open and draws it again, for a setting other entries use. */
    readonly stay?: boolean;
    readonly danger?: boolean;
    readonly run?: () => void;
}
/** A row of icon buttons, such as the ten kinds of border. */
export interface SheetMenuGrid { readonly grid: readonly { readonly icon: SheetIcon; readonly label: string; readonly run: () => void }[] }
/** A group title. */
export interface SheetMenuTitle { readonly title: string }
export type SheetMenuEntry = SheetMenuItem | SheetMenuGrid | SheetMenuTitle | 'divider';

/** A text field on top of a menu: it filters the entries, or sends what is typed. */
export interface SheetMenuField {
    readonly placeholder: string;
    readonly filter?: boolean;
    /** Enter with no entry left (or no filter). Returns false to keep the menu open. */
    submit(text: string): boolean | void;
}

export interface SheetMenus {
    /** Opens (or, on the same button, closes) a menu above or below its button. */
    toggle(button: HTMLElement, entries: () => readonly SheetMenuEntry[], field?: SheetMenuField): void;
    /** Opens a menu at a point of the window, as a right click does. */
    openAt(x: number, y: number, entries: () => readonly SheetMenuEntry[]): void;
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
    let point: HTMLElement | undefined;
    let again: (() => void) | undefined;

    const trim = (depth: number): void => {
        while (open.length > depth) {
            open.pop()!.remove();
        }
    };
    const close = (): void => {
        trim(0);
        owner?.setAttribute('aria-expanded', 'false');
        owner = again = undefined;
        point?.remove();
        point = undefined;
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
    const show = (anchor: HTMLElement, entries: readonly SheetMenuEntry[], depth: number, focus: boolean, field?: SheetMenuField): void => {
        trim(depth);
        const panel = panelOf();
        panel.setAttribute('role', 'menu');
        const buttons: HTMLButtonElement[] = [];
        const hasIcons = entries.some(entry => entry !== 'divider' && 'icon' in entry && entry.icon);
        const flat = (items: readonly SheetMenuEntry[]): SheetMenuItem[] => items.flatMap(item => item === 'divider' || !('label' in item) ? [] : item.items ? flat(item.items) : [item]);
        const list = document.createElement('div');
        list.className = 'office-sheet-menu-list';
        const input = field && document.createElement('input');
        if (field && input) {
            input.className = 'office-sheet-menu-field';
            input.placeholder = field.placeholder;
            input.setAttribute('aria-label', field.placeholder);
            input.maxLength = 500;
            input.oninput = () => {
                if (field.filter) {
                    trim(depth + 1);
                    const wanted = input.value.trim().toLowerCase();
                    fill(wanted ? flat(entries).filter(entry => !entry.disabled && `${entry.label} ${entry.detail ?? ''}`.toLowerCase().includes(wanted)) : entries);
                }
            };
            panel.append(input);
        }
        panel.append(list);
        const fill = (shown: readonly SheetMenuEntry[]): void => {
            list.replaceChildren();
            buttons.length = 0;
            for (const entry of shown) {
                if (entry === 'divider') {
                    list.append(document.createElement('hr'));
                    continue;
                }
                if ('title' in entry) {
                    const heading = document.createElement('p');
                    heading.textContent = entry.title;
                    list.append(heading);
                    continue;
                }
                if ('grid' in entry) {
                    const grid = document.createElement('div');
                    grid.className = 'office-sheet-menu-grid';
                    for (const item of entry.grid) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.title = item.label;
                        button.setAttribute('aria-label', item.label);
                        button.append(sheetIcon(item.icon, 20));
                        button.onclick = () => {
                            close();
                            restoreFocus();
                            item.run();
                        };
                        buttons.push(button);
                        grid.append(button);
                    }
                    list.append(grid);
                    continue;
                }
                const button = document.createElement('button');
                button.type = 'button';
                button.disabled = !!entry.disabled;
                button.classList.toggle('office-sheet-danger', !!entry.danger);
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
                    if (entry.stay) {
                        entry.run?.();
                        again?.();
                        return;
                    }
                    close();
                    restoreFocus();
                    entry.run?.();
                };
                buttons.push(button);
                list.append(button);
            }
        };
        fill(entries);
        panel.onkeydown = event => {
            event.stopPropagation();
            const enabled = buttons.filter(button => !button.disabled);
            const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'Enter' && field && event.target === input) {
                const text = input!.value.trim();
                if (field.filter && text && enabled.length) {
                    enabled[0].click();
                } else if (text && field.submit(text) !== false) {
                    close();
                    restoreFocus();
                }
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                enabled[(index + (event.key === 'ArrowDown' ? 1 : index < 0 ? 0 : -1) + enabled.length) % enabled.length]?.focus();
            } else if (event.key === 'ArrowRight' && event.target !== input && enabled[index]?.getAttribute('aria-haspopup')) {
                enabled[index].click();
            } else if ((event.key === 'ArrowLeft' && event.target !== input || event.key === 'Escape') && depth) {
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
        if (focus && input) {
            input.focus({ preventScroll: true });
        } else if (focus) {
            buttons.find(button => !button.disabled)?.focus({ preventScroll: true });
        }
    };
    const start = (button: HTMLElement): boolean => {
        const same = owner === button;
        close();
        if (same) {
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
        toggle: (button, entries, field) => {
            if (start(button)) {
                again = () => show(button, entries(), 0, false, field);
                show(button, entries(), 0, true, field);
            }
        },
        openAt: (x, y, entries) => {
            close();
            point = document.createElement('div');
            point.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:0;height:0`;
            root.append(point);
            owner = point;
            again = () => show(point!, entries(), 0, false);
            show(point, entries(), 0, true);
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
