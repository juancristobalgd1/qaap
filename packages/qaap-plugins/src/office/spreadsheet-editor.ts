// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { Cell, Worksheet } from 'exceljs';
import type { SpreadsheetEdit, SpreadsheetFormat, SpreadsheetValue } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { QAAP_WORKBOOK_REQUEST } from '../common/qaap-office-apps';
import { cellAddress, type GridCell, type GridRange, parseCellAddress, rangeAddress } from './spreadsheet-grid';
import { createSheetMenus, sheetIcon, type SheetIcon, type SheetMenuEntry } from './spreadsheet-menu';
import { formulaReferences, type HighlightCondition, noteText, type SheetAxis, type SpreadsheetUserEdit } from './spreadsheet-structure';
import { officeButton, officeLabels } from './viewer';

export function workbookRequest(action: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        const timer = window.setTimeout(() => {
            port1.close();
            reject(new Error('Workbook request timed out.'));
        }, 15000);
        port1.onmessage = event => {
            window.clearTimeout(timer);
            port1.close();
            if (event.data?.ok) {
                resolve(event.data.result);
            } else {
                reject(new Error('The workbook could not be saved or opened. Check the path and reopen if changed.'));
            }
        };
        window.parent.postMessage({ type: QAAP_WORKBOOK_REQUEST, action, ...fields }, '*', [port2]);
    });
}

export function installWorkbookPicker(): void {
    const create = document.querySelector<HTMLButtonElement>('#office-create-book');
    const name = document.querySelector<HTMLInputElement>('#office-book-name');
    const list = document.querySelector<HTMLSelectElement>('#office-books');
    if (!create || !name || !list) {
        return;
    }
    const error = document.getElementById('office-error')!;
    const open = async (action: string, path: string): Promise<void> => {
        error.textContent = '';
        try {
            await workbookRequest(action, { path });
        } catch {
            error.textContent = officeLabels().bookFailed ?? '';
        }
    };
    name.onkeydown = event => {
        if (event.key === 'Enter') {
            create.click();
        }
    };
    create.onclick = () => {
        const path = name.value.trim();
        if (path) {
            void open('create', /\.xlsx$/i.test(path) ? path : `${path}.xlsx`);
        }
    };
    list.onchange = () => {
        if (list.value) {
            void open('open', list.value);
            list.selectedIndex = 0;
        }
    };
    void workbookRequest('list').then(paths => {
        if (Array.isArray(paths) && paths.length) {
            for (const path of paths) {
                list.add(new Option(path, path));
            }
            list.hidden = false;
        }
    }).catch(() => undefined);
}

interface EditorHost {
    sheet(): Worksheet;
    active(): GridCell;
    range(): GridRange;
    select(cell: GridCell): void;
    element(): HTMLElement | undefined;
    edit(edit: SpreadsheetEdit | SpreadsheetUserEdit): Promise<void>;
    undo(redo: boolean): Promise<void>;
    /** Turns the "ask about the selection" menu on or off; returns the new state. */
    toggleAsk(): boolean;
    hideMenu(): void;
    /** Outlines the cells a formula being typed uses; `color` is an index into the reference colors. */
    mark(references: readonly { readonly range: GridRange; readonly color: number }[]): void;
    copy(): void;
    download(): void;
}

function inputValue(text: string): SpreadsheetValue {
    if (!text) {
        return null;
    }
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?%?$/.test(text)) {
        return text.endsWith('%') ? Number(text.slice(0, -1)) / 100 : Number(text);
    }
    return /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true' : text;
}

interface SpreadsheetEditor {
    sync(): void;
    renderTabs(): void;
    editing(): boolean;
    /** Puts the pointed cells in the formula being typed; false when the pointer should select as usual. */
    point(range: GridRange, start: boolean): boolean;
    dispose(): void;
    readonly status: HTMLElement;
}

const REFERENCE_COLORS = 6;

/** Whether a cell pointed at now belongs in the formula: right after `=`, an operator, a bracket or a separator. */
export function acceptsReference(before: string): boolean {
    return before.startsWith('=') && /[=(,;+\-*/^&<>:]\s*$/.test(before) && (before.match(/"/g)?.length ?? 0) % 2 === 0;
}

/** An input whose formula references are colored: the text is drawn by a layer behind the transparent input. */
function formulaField(input: HTMLInputElement): { readonly element: HTMLElement; paint(): Map<string, number> } {
    const element = document.createElement('div');
    element.className = 'office-formula-field';
    const layer = document.createElement('div');
    layer.setAttribute('aria-hidden', 'true');
    element.append(layer, input);
    const follow = (): void => { layer.scrollLeft = input.scrollLeft; };
    input.addEventListener('scroll', follow);
    const paint = (): Map<string, number> => {
        const value = input.value;
        const colors = new Map<string, number>();
        const parts: (string | HTMLElement)[] = [];
        let end = 0;
        for (const reference of formulaReferences(value)) {
            const key = `${reference.sheet ?? ''}!${rangeAddress(reference.range)}`;
            colors.set(key, colors.get(key) ?? colors.size % REFERENCE_COLORS);
            const mark = document.createElement('mark');
            mark.dataset.reference = String(colors.get(key));
            mark.textContent = value.slice(reference.start, reference.end);
            parts.push(value.slice(end, reference.start), mark);
            end = reference.end;
        }
        parts.push(value.slice(end));
        layer.replaceChildren(...parts);
        element.classList.toggle('office-formula-code', value.startsWith('='));
        follow();
        return colors;
    };
    return { element, paint };
}

const SWATCHES = ['#ffffff', '#d9d9d9', '#7f7f7f', '#262626', '#f8cbad', '#ffe699', '#c6e0b4', '#bdd7ee', '#d9c7f0', '#c00000', '#ed7d31', '#d99a2b', '#548235',
    '#2f6fde', '#7030a0', '#1f3864'];
const FONT_SIZES = [8, 9, 10, 11, 12, 14, 18, 24, 36];
const MAX_CLEARED_CELLS = 2000;
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const keys = (text: string): string => mac ? text : text.replace('⇧', 'Shift+').replace('⌘', 'Ctrl+').replace('Shift+Ctrl+', 'Ctrl+Shift+');

export function installSpreadsheetEditor(viewport: HTMLElement, scroller: HTMLElement, chooser: HTMLSelectElement, host: EditorHost, editable: boolean): SpreadsheetEditor {
    const labels = officeLabels();
    const text = JSON.parse(labels.book ?? '{}') as Record<string, string>;
    document.body.classList.add('office-sheet-mode');
    viewport.classList.add('office-edit-grid');
    const focusGrid = (): void => scroller.focus({ preventScroll: true });
    const menus = createSheetMenus(viewport, focusGrid);
    const iconButton = (icon: SheetIcon, title: string | undefined, chevron = false): HTMLButtonElement => {
        const button = document.createElement('button');
        button.type = 'button';
        button.title = title ?? '';
        button.setAttribute('aria-label', button.title);
        button.append(sheetIcon(icon));
        if (chevron) {
            button.append(sheetIcon('chevron', 12));
        }
        return button;
    };
    const menuButton = (button: HTMLButtonElement, entries: () => readonly SheetMenuEntry[]): HTMLButtonElement => {
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.onclick = () => menus.toggle(button, entries);
        return button;
    };
    const divider = (): HTMLElement => {
        const line = document.createElement('i');
        line.className = 'office-sheet-divider';
        return line;
    };
    const outer = (id: string): void => document.getElementById(id)?.click();

    const status = document.createElement('span');
    status.className = 'office-sheet-status';
    status.setAttribute('role', 'status');
    if (!editable) {
        status.textContent = labels.viewOnly ?? '';
    }
    const submit = (edit: SpreadsheetEdit | SpreadsheetUserEdit): void => {
        void host.edit(edit).catch(() => { status.textContent = labels.saveFailed ?? ''; });
    };
    const sheetName = (): string => host.sheet().name;
    const cellOf = (position = host.active()): Cell | undefined => host.sheet().findRow(position.row)?.findCell(position.column);
    const format = (style: SpreadsheetFormat): void => submit({ op: 'format_cells', sheet: sheetName(), range: rangeAddress(host.range()), format: style });

    // Top bar: files, cell address, formula, notes and file actions.
    const bar = document.createElement('div');
    bar.className = 'office-formula';
    const files = menuButton(iconButton('layers', text.files), () => [
        ...Array.from(document.querySelectorAll<HTMLButtonElement>('#office-recent button'), (button): SheetMenuEntry => ({
            label: button.textContent ?? '', checked: button.getAttribute('aria-current') === 'true', run: () => button.click(),
        })),
        'divider',
        { label: text.openFile, run: () => outer('office-replace') },
    ]);
    const address = document.createElement('input');
    address.className = 'office-sheet-address';
    address.setAttribute('aria-label', labels.cell ?? '');
    address.spellcheck = false;
    const places = document.createElement('button');
    places.type = 'button';
    places.title = text.goTo;
    places.setAttribute('aria-label', text.goTo);
    places.append(sheetIcon('chevron', 12));
    menuButton(places, () => {
        const sheet = host.sheet();
        return [
            { label: text.firstCell, detail: 'A1', run: () => host.select({ row: 1, column: 1 }) },
            {
                label: text.lastCell, detail: cellAddress({ row: Math.max(1, sheet.rowCount), column: Math.max(1, sheet.columnCount) }),
                run: () => host.select({ row: Math.max(1, sheet.rowCount), column: Math.max(1, sheet.columnCount) }),
            },
        ];
    });
    const fx = document.createElement('i');
    fx.className = 'office-sheet-fx';
    fx.textContent = 'fx';
    const formula = document.createElement('input');
    formula.className = 'office-sheet-formula';
    formula.setAttribute('aria-label', labels.formula ?? '');
    formula.placeholder = editable ? text.typeHere : '';
    formula.readOnly = !editable;
    formula.spellcheck = false;
    const formulaBox = formulaField(formula);
    formulaBox.element.classList.add('office-sheet-formula-box');
    const note = iconButton('comment', text.note);
    note.setAttribute('aria-haspopup', 'dialog');
    note.onclick = () => menus.togglePanel(note, panel => {
        const target = cellAddress(host.active());
        const sheet = sheetName();
        const title = document.createElement('strong');
        title.textContent = `${text.note} · ${target}`;
        const field = document.createElement('textarea');
        field.rows = 4;
        field.maxLength = 4000;
        field.value = noteText(cellOf());
        field.readOnly = !editable;
        field.placeholder = text.notePlaceholder;
        panel.append(title, field);
        if (editable) {
            const save = officeButton(text.save, () => {
                menus.close();
                focusGrid();
                submit({ op: 'note', sheet, cell: target, text: field.value });
            });
            save.className = 'office-sheet-primary';
            panel.append(save);
        }
    });
    const notes = document.createElement('button');
    notes.type = 'button';
    notes.title = text.notes;
    notes.setAttribute('aria-label', text.notes);
    notes.append(sheetIcon('chevron', 12));
    menuButton(notes, () => {
        const found: SheetMenuEntry[] = [];
        host.sheet().eachRow(row => row.eachCell({ includeEmpty: true }, (cell, column) => {
            const value = noteText(cell);
            if (value && found.length < 50) {
                found.push({ label: value.slice(0, 80), detail: cell.address, run: () => host.select({ row: row.number, column }) });
            }
        }));
        return found.length ? found : [{ label: text.noNotes, disabled: true }];
    });
    const share = menuButton(iconButton('export', text.fileActions), () => [
        { label: text.download, run: host.download },
        { label: text.find, shortcut: keys('⌘F'), run: () => outer('office-menu-find') },
        { label: text.reload, run: () => outer('office-reload') },
    ]);
    bar.append(files, address, places, fx, formulaBox.element, divider(), note, notes, share);

    const footer = document.createElement('div');
    footer.className = 'office-sheet-footer';
    const tabs = document.createElement('div');
    tabs.className = 'office-sheet-tabs';
    viewport.append(bar, footer, status);

    const sheetNames = (): string[] => Array.from(chooser.options, option => option.text);
    const freeName = (base: string): string => {
        const taken = sheetNames().map(item => item.toLowerCase());
        for (let index = 2; ; index++) {
            const suffix = ` (${index})`;
            const candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
            if (!taken.includes(candidate.toLowerCase())) {
                return candidate;
            }
        }
    };
    const addSheet = (): void => {
        const taken = sheetNames().map(item => item.toLowerCase());
        let index = 1;
        while (taken.includes(`sheet${index}`)) {
            index++;
        }
        submit({ op: 'manage_sheets', action: 'add', sheet: `Sheet${index}` });
    };
    const duplicateSheet = (): void => submit({ op: 'sheet', action: 'duplicate', sheet: sheetName(), newName: freeName(sheetName()) });
    const showTab = (index: number): void => {
        chooser.selectedIndex = index;
        chooser.dispatchEvent(new Event('change'));
    };
    const rename = (tab: HTMLElement): void => {
        const old = sheetName();
        const field = document.createElement('input');
        field.value = old;
        field.maxLength = 31;
        field.className = 'office-sheet-rename';
        field.setAttribute('aria-label', text.rename);
        let done = false;
        const finish = (apply: boolean): void => {
            if (done) {
                return;
            }
            done = true;
            const newName = field.value.trim();
            renderTabs();
            if (apply && newName && newName !== old) {
                submit({ op: 'manage_sheets', action: 'rename', sheet: old, newName });
            }
        };
        field.onkeydown = event => {
            event.stopPropagation();
            if (event.key === 'Enter' || event.key === 'Escape') {
                finish(event.key === 'Enter');
                focusGrid();
            }
        };
        field.onblur = () => finish(true);
        tab.replaceChildren(field);
        field.focus();
        field.select();
    };
    const renderTabs = (): void => {
        tabs.replaceChildren(...Array.from(chooser.options, (option, index) => {
            const current = index === chooser.selectedIndex;
            const tab = document.createElement('div');
            tab.className = 'office-sheet-tab';
            const select = officeButton(option.text, () => showTab(index));
            select.setAttribute('aria-pressed', String(current));
            tab.append(select);
            if (current && editable) {
                select.ondblclick = () => rename(tab);
                const more = document.createElement('button');
                more.type = 'button';
                more.title = text.sheetActions;
                more.setAttribute('aria-label', text.sheetActions);
                more.append(sheetIcon('chevron', 12));
                menuButton(more, () => [
                    { label: text.rename, run: () => rename(tab) },
                    { label: text.duplicate, run: duplicateSheet },
                    'divider',
                    { label: text.deleteSheet, disabled: chooser.options.length < 2, run: () => submit({ op: 'sheet', action: 'delete', sheet: sheetName() }) },
                ]);
                tab.append(more);
            }
            return tab;
        }));
        tabs.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const list = iconButton('list', text.allSheets, true);
    menuButton(list, () => [
        ...(editable ? [{ label: text.addSheet, items: [{ label: text.blankSheet, run: addSheet }, { label: text.duplicate, run: duplicateSheet }] }, 'divider' as const] : []),
        ...sheetNames().map((label, index) => ({ label, checked: index === chooser.selectedIndex, run: () => showTab(index) })),
    ]);
    if (editable) {
        const add = iconButton('add', text.addSheet);
        add.onclick = addSheet;
        footer.append(add);
    }
    footer.append(list, tabs);

    const sync = (): void => {
        const position = host.active();
        const cell = cellOf(position);
        if (document.activeElement !== address) {
            address.value = cellAddress(position);
        }
        if (document.activeElement !== formula) {
            formula.value = cell?.formula ? `=${cell.formula}` : cell?.text ?? '';
            formulaBox.paint();
        }
        note.setAttribute('aria-pressed', String(!!noteText(cell)));
        bold?.setAttribute('aria-pressed', String(!!cell?.font?.bold));
    };
    address.onkeydown = event => {
        if (event.key === 'Enter' || event.key === 'Escape') {
            const target = parseCellAddress(address.value);
            scroller.focus();
            if (target && event.key === 'Enter') {
                host.select(target);
            }
            sync();
        }
    };
    let editing = false;
    let typing: { readonly field: HTMLInputElement; readonly paint: () => void } | undefined;
    /** The reference the pointer wrote last: a drag or another click replaces it until something is typed. */
    let pointed: { start: number; end: number } | undefined;
    const point = (range: GridRange, start: boolean): boolean => {
        if (!typing) {
            return false;
        }
        const { field, paint } = typing;
        const caret = field.selectionStart ?? field.value.length;
        if (!pointed && (!start || !acceptsReference(field.value.slice(0, caret)))) {
            return false;
        }
        const place = pointed ?? { start: caret, end: field.selectionEnd ?? caret };
        field.setRangeText(rangeAddress(range), place.start, place.end, 'end');
        pointed = { start: place.start, end: field.selectionStart ?? place.end };
        paint();
        return true;
    };
    const begin = (field: HTMLInputElement, box: ReturnType<typeof formulaField>, initial?: string): void => {
        const sheet = sheetName();
        const position = host.active();
        const cell = cellAddress(position);
        const original = formula.value;
        host.hideMenu();
        editing = true;
        field.value = initial ?? original;
        let next: GridCell | undefined;
        const paint = (): void => {
            const colors = box.paint();
            if (field !== formula) {
                formula.value = field.value;
                formulaBox.paint();
            }
            const own = sheet.toLowerCase();
            host.mark(formulaReferences(field.value).filter(item => !item.sheet || item.sheet.toLowerCase() === own)
                .map(item => ({ range: item.range, color: colors.get(`${item.sheet ?? ''}!${rangeAddress(item.range)}`) ?? 0 })));
        };
        typing = { field, paint };
        pointed = undefined;
        field.oninput = () => {
            pointed = undefined;
            paint();
        };
        paint();
        field.onkeydown = event => {
            event.stopPropagation();
            if (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') {
                event.preventDefault();
                if (event.key === 'Escape') {
                    field.value = original;
                } else {
                    next = event.key === 'Enter' ? { row: position.row + 1, column: position.column } : { row: position.row, column: position.column + 1 };
                }
                focusGrid();
            }
        };
        field.onblur = () => {
            editing = false;
            typing = pointed = undefined;
            field.oninput = null;
            host.mark([]);
            if (field.value !== original) {
                submit({ op: 'write_cells', sheet, cell, values: [[inputValue(field.value)]] });
            }
            if (field !== formula) {
                box.element.remove();
            }
            if (next) {
                host.select(next);
            }
            sync();
        };
    };
    const inline = (initial?: string): void => {
        const element = host.element();
        if (!element || editing || !editable) {
            return;
        }
        const field = document.createElement('input');
        const box = formulaField(field);
        box.element.classList.add('office-cell-entry');
        const rect = element.getBoundingClientRect();
        box.element.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${Math.max(145, rect.width)}px;height:${Math.max(26, rect.height)}px`;
        viewport.append(box.element);
        begin(field, box, initial);
        field.focus();
        if (initial === undefined) {
            field.select();
        } else {
            field.setSelectionRange(field.value.length, field.value.length);
        }
    };

    const tools = document.createElement('div');
    tools.className = 'office-sheet-tools';
    tools.setAttribute('role', 'toolbar');
    let bold: HTMLButtonElement | undefined;
    if (editable) {
        const toggle = (key: 'bold' | 'italic' | 'underline' | 'strikethrough'): void => {
            const font = cellOf()?.font;
            format({ [key]: !(key === 'strikethrough' ? font?.strike : font?.[key]) });
        };
        const clear = (): void => {
            const { top, left, bottom, right } = host.range();
            const columns = right - left + 1;
            if ((bottom - top + 1) * columns > MAX_CLEARED_CELLS) {
                status.textContent = labels.saveFailed ?? '';
                return;
            }
            submit({ op: 'write_cells', sheet: sheetName(), cell: cellAddress({ row: top, column: left }), values: Array.from({ length: bottom - top + 1 }, () => Array(columns).fill(null)) });
        };
        const shift = (axis: SheetAxis, side: 'before' | 'after' | 'delete'): void => {
            const range = host.range();
            const [first, last] = axis === 'row' ? [range.top, range.bottom] : [range.left, range.right];
            const count = last - first + 1;
            submit({ op: 'shift', sheet: sheetName(), axis, at: side === 'after' ? last + 1 : first, count: side === 'delete' ? -count : count });
        };
        formula.onfocus = () => begin(formula, formulaBox);
        scroller.ondblclick = event => {
            if ((event.target as Element).closest('.office-grid-cell')) {
                inline();
            }
        };
        const shortcuts: Record<string, () => void> = {
            b: () => toggle('bold'), i: () => toggle('italic'), u: () => toggle('underline'),
            'shift+x': () => toggle('strikethrough'), 'shift+l': () => format({ alignment: 'left' }),
            'shift+e': () => format({ alignment: 'center' }), 'shift+r': () => format({ alignment: 'right' }),
            z: () => { void host.undo(false); }, 'shift+z': () => { void host.undo(true); }, y: () => { void host.undo(true); },
            x: () => { host.copy(); clear(); },
        };
        scroller.addEventListener('keydown', event => {
            if (event.isComposing || event.altKey) {
                return;
            }
            if (event.ctrlKey || event.metaKey) {
                const run = shortcuts[`${event.shiftKey ? 'shift+' : ''}${event.key.toLowerCase()}`];
                if (run) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    run();
                }
                return;
            }
            if (event.key === 'Enter' || event.key === 'F2' || event.key.length === 1 || event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (event.key === 'Delete' || event.key === 'Backspace') {
                    clear();
                } else {
                    inline(event.key.length === 1 ? event.key : undefined);
                }
            }
        }, true);
        scroller.addEventListener('paste', event => {
            const pasted = event.clipboardData?.getData('text/plain');
            if (!pasted) {
                return;
            }
            event.preventDefault();
            const rows = pasted.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(row => row.split('\t').map(inputValue));
            const width = Math.max(...rows.map(row => row.length));
            const { top, left } = host.range();
            if (rows.length * width > MAX_CLEARED_CELLS) {
                status.textContent = labels.saveFailed ?? '';
                return;
            }
            submit({ op: 'write_cells', sheet: sheetName(), cell: cellAddress({ row: top, column: left }), values: rows.map(row => [...row, ...Array(width - row.length).fill(null)]) });
        });

        bold = iconButton('bold', `${labels.bold} (${keys('⌘B')})`);
        bold.onclick = () => toggle('bold');
        const align = menuButton(iconButton('left', text.alignment, true), () => {
            const { alignment, font } = cellOf() ?? {};
            const horizontal = alignment?.horizontal;
            const vertical = alignment?.vertical ?? 'middle';
            const size = font?.size ?? 11;
            return [
                { label: text.left, icon: 'left', shortcut: keys('⇧⌘L'), checked: horizontal === 'left', run: () => format({ alignment: 'left' }) },
                { label: text.center, icon: 'center', shortcut: keys('⇧⌘E'), checked: horizontal === 'center', run: () => format({ alignment: 'center' }) },
                { label: text.right, icon: 'right', shortcut: keys('⇧⌘R'), checked: horizontal === 'right', run: () => format({ alignment: 'right' }) },
                { label: text.automatic, icon: 'auto', description: text.automaticHint, checked: !horizontal, run: () => format({ alignment: 'auto' }) },
                'divider',
                ...(['top', 'middle', 'bottom'] as const).map(value => ({
                    label: text[value], icon: value, checked: vertical === value, run: () => format({ verticalAlignment: value }),
                })),
                'divider',
                {
                    label: text.fontSize, icon: 'fontSize', detail: String(size),
                    items: FONT_SIZES.map(value => ({ label: String(value), checked: value === size, run: () => format({ fontSize: value }) })),
                },
                {
                    label: text.wrapping, icon: 'wrap', detail: alignment?.wrapText ? text.wrap : text.overflow,
                    items: [
                        { label: text.overflow, checked: !alignment?.wrapText, run: () => format({ wrap: false }) },
                        { label: text.wrap, checked: !!alignment?.wrapText, run: () => format({ wrap: true }) },
                    ],
                },
            ];
        });
        const palette = (panel: HTMLElement, none: string | undefined, pick: (value: string) => void): void => {
            const choose = (value: string): void => {
                menus.close();
                focusGrid();
                pick(value);
            };
            const grid = document.createElement('div');
            grid.className = 'office-sheet-swatches';
            for (const value of SWATCHES) {
                const swatch = officeButton('', () => choose(value));
                swatch.style.background = value;
                swatch.title = value;
                swatch.setAttribute('aria-label', value);
                grid.append(swatch);
            }
            const custom = document.createElement('label');
            custom.textContent = text.customColor;
            const field = document.createElement('input');
            field.type = 'color';
            field.onchange = () => choose(field.value);
            custom.append(field);
            if (none) {
                panel.append(officeButton(none, () => choose('none')));
            }
            panel.append(grid, custom);
        };
        const boxed = (icon: SheetIcon, title: string, none: string, key: 'color' | 'fill'): HTMLButtonElement => {
            const button = iconButton(icon, title);
            button.classList.add('office-sheet-boxed');
            button.setAttribute('aria-haspopup', 'dialog');
            button.onclick = () => menus.togglePanel(button, panel => palette(panel, none, value => format({ [key]: value })));
            return button;
        };
        const numbers = document.createElement('button');
        numbers.type = 'button';
        numbers.className = 'office-sheet-number';
        numbers.title = labels.number ?? '';
        numbers.setAttribute('aria-label', labels.number ?? '');
        numbers.append('123', sheetIcon('chevron', 12));
        menuButton(numbers, () => {
            const current = cellOf()?.numFmt ?? 'General';
            return ([[text.automatic, 'General', '1234.5'], [text.number, '#,##0.00', '1,234.50'], [text.integer, '#,##0', '1,235'], [text.currency, '$#,##0.00', '$1,234.50'],
                [text.percent, '0.0%', '12.3%'], [text.date, 'yyyy-mm-dd', '2026-12-28'], [text.plainText, '@', 'Abc']]).map(([label, pattern, detail]) => ({
                label, detail, checked: current === pattern, run: () => format({ numberFormat: pattern }),
            }));
        });
        const more = iconButton('more', text.more);
        const highlight = (): void => menus.togglePanel(more, panel => {
            const range = rangeAddress(host.range());
            const sheet = sheetName();
            const title = document.createElement('strong');
            title.textContent = `${text.conditional} · ${range}`;
            const condition = document.createElement('select');
            condition.setAttribute('aria-label', text.conditional);
            for (const value of ['greaterThan', 'lessThan', 'equal', 'containsText'] satisfies HighlightCondition[]) {
                condition.add(new Option(text[value], value));
            }
            const operand = document.createElement('input');
            operand.placeholder = text.value;
            operand.setAttribute('aria-label', text.value);
            operand.maxLength = 200;
            const apply = (value: string): void => {
                if (!operand.value.trim()) {
                    operand.focus();
                    return;
                }
                menus.close();
                focusGrid();
                submit({ op: 'highlight', sheet, range, condition: condition.value as HighlightCondition, value: operand.value, fill: value });
            };
            const colors = document.createElement('div');
            colors.className = 'office-sheet-swatches';
            for (const value of ['#f8cbad', '#ffe699', '#c6e0b4', '#bdd7ee', '#d9c7f0']) {
                const swatch = officeButton('', () => apply(value));
                swatch.style.background = value;
                swatch.title = value;
                swatch.setAttribute('aria-label', `${text.apply} ${value}`);
                colors.append(swatch);
            }
            operand.onkeydown = event => {
                if (event.key === 'Enter') {
                    apply('#ffe699');
                }
            };
            const remove = officeButton(text.removeRules, () => {
                menus.close();
                focusGrid();
                submit({ op: 'highlight', sheet, range });
            });
            panel.append(title, condition, operand, colors, remove);
        });
        menuButton(more, () => {
            const cell = cellOf();
            return [
                { label: text.insertRows, items: [{ label: text.above, run: () => shift('row', 'before') }, { label: text.below, run: () => shift('row', 'after') }] },
                { label: text.insertColumns, items: [{ label: text.leftSide, run: () => shift('column', 'before') }, { label: text.rightSide, run: () => shift('column', 'after') }] },
                'divider',
                { label: labels.italic ?? '', shortcut: keys('⌘I'), checked: cell?.font?.italic || undefined, run: () => toggle('italic') },
                { label: text.underline, shortcut: keys('⌘U'), checked: !!cell?.font?.underline || undefined, run: () => toggle('underline') },
                { label: text.strikethrough, shortcut: keys('⇧⌘X'), checked: cell?.font?.strike || undefined, run: () => toggle('strikethrough') },
                {
                    label: text.borders, items: [
                        { label: text.allBorders, run: () => format({ border: 'all' }) },
                        { label: text.outerBorder, run: () => format({ border: 'outer' }) },
                        { label: text.noBorder, run: () => format({ border: 'none' }) },
                    ],
                },
                { label: text.conditional, run: highlight },
                'divider',
                {
                    label: text.moreActions, items: [
                        { label: text.undo, shortcut: keys('⌘Z'), run: () => { void host.undo(false); } },
                        { label: text.redo, shortcut: keys('⇧⌘Z'), run: () => { void host.undo(true); } },
                        'divider',
                        { label: text.clear, run: clear },
                        { label: text.deleteRows, run: () => shift('row', 'delete') },
                        { label: text.deleteColumns, run: () => shift('column', 'delete') },
                    ],
                },
            ];
        });
        tools.append(bold, align, divider(), boxed('textColor', text.textColor, text.defaultColor, 'color'), boxed('noFill', labels.fill ?? '', text.noFill, 'fill'),
            divider(), numbers, more);
    }
    const ask = iconButton('ask', labels.question);
    ask.classList.add('office-sheet-ask');
    ask.setAttribute('aria-pressed', 'false');
    ask.onclick = () => {
        menus.close();
        ask.setAttribute('aria-pressed', String(host.toggleAsk()));
    };
    tools.append(ask);
    viewport.append(tools);
    return { sync, renderTabs, status, editing: () => editing, point, dispose: () => menus.dispose() };
}
