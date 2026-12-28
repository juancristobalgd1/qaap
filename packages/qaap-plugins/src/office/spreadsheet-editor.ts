// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { Cell, Workbook, Worksheet } from 'exceljs';
import { qaapWorkbookLink } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import type { SpreadsheetFormat } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { QAAP_WORKBOOK_REQUEST, type QaapWorkbookRefusal } from '../common/qaap-office-apps';
import { copyText } from './office-selection';
import { type ChartKind, type DrawingAnchor } from './spreadsheet-chart';
import { type BorderSide, chartSeries, choicesOf, connectedSource, filterRange, hasHeader, hasPassword, isProtected, namedRanges, parseCsv, plainValue, type SummaryMeasure } from './spreadsheet-data';
import { cellAddress, columnLabel, type GridCell, type GridRange, parseCellAddress, parseRange, rangeAddress, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';
import { createSheetMenus, sheetIcon, type SheetIcon, type SheetMenuEntry, type SheetMenuField } from './spreadsheet-menu';
import { formulaReferences, type HighlightCondition, highlightRules, noteText, type SheetAxis } from './spreadsheet-structure';
import { localNumber, NUMBER_STYLES, type NumberStyle, numberStyle, plainInput, setNumberStyle, typedValue } from './spreadsheet-typing';
import type { SheetEdit } from './spreadsheet-workbook';
import { officeButton, officeLabels } from './viewer';

/** The host refused a request; `reason` says why when the person can do something about it. */
export class WorkbookRequestError extends Error {
    constructor(readonly reason?: QaapWorkbookRefusal) {
        super('The workbook could not be saved or opened. Check the path and reopen if changed.');
    }
}

let styleLoaded: Promise<void> | undefined;
/** The person's choice of number separators, kept by the host. A slow host never holds the workbook back. */
export function loadNumberStyle(): Promise<void> {
    return styleLoaded ??= Promise.race([
        workbookRequest('number-style').then(value => {
            if (NUMBER_STYLES.includes(value as NumberStyle)) {
                setNumberStyle(value as NumberStyle);
            }
        }, () => undefined),
        new Promise<void>(resolve => { setTimeout(resolve, 500); }),
    ]);
}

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
                reject(new WorkbookRequestError(event.data?.reason));
            }
        };
        window.parent.postMessage({ type: QAAP_WORKBOOK_REQUEST, action, ...fields }, '*', [port2]);
    });
}

/** The workbooks of the project, on the start screen. */
export function installWorkbookPicker(): void {
    const list = document.querySelector<HTMLSelectElement>('#office-books');
    if (!list) {
        return;
    }
    const error = document.getElementById('office-error')!;
    list.onchange = () => {
        if (list.value) {
            error.textContent = '';
            void workbookRequest('open', { path: list.value }).catch(() => { error.textContent = officeLabels().bookFailed ?? ''; });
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

export interface EditorHost {
    sheet(): Worksheet;
    active(): GridCell;
    /** The selection, cut to where the sheet has content when it takes whole rows or columns. */
    range(): GridRange;
    /** The selection as it is: a whole row ends at the last column of the sheet. */
    selection(): GridRange;
    /** The table around the selection. */
    region(): GridRange;
    selectRange(range: GridRange): void;
    /** Shows a sheet by name. */
    show(name: string): void;
    book(): Workbook;
    text(cell: Cell): string;
    /** A free place for a chart, under a table. */
    place(range: GridRange): DrawingAnchor;
    showDrawing(anchor: DrawingAnchor): void;
    removeDrawing(): boolean;
    selectLines(axis: SheetAxis, first: number, last: number): void;
    /** Height of a row or width of a column, in pixels. */
    lineSize(axis: SheetAxis, index: number): number;
    /** Sizes rows or columns to their content. */
    fit(axis: SheetAxis, first: number, last: number): void;
    /** Versions saved since the workbook was opened, newest first; `steps` back from now, 0 for the current one. */
    history(): readonly { readonly time: number; readonly change: string; readonly steps: number }[];
    restore(steps: number): Promise<void>;
    /** Sends a question about the selection to the conversation. */
    ask(question: string): void;
    openLink(url: string): void;
    /** Asks the host about the project this workbook belongs to, whatever conversation is open now. */
    projectRequest(action: string, fields?: Record<string, unknown>): Promise<unknown>;
    path(): Promise<string>;
    select(cell: GridCell): void;
    element(): HTMLElement | undefined;
    edit(edit: SheetEdit): Promise<void>;
    undo(redo: boolean): Promise<void>;
    /** Turns the "ask about the selection" menu on or off; returns the new state. */
    toggleAsk(): boolean;
    hideMenu(): void;
    /** Outlines the cells a formula being typed uses; `color` is an index into the reference colors. */
    mark(references: readonly { readonly range: GridRange; readonly color: number }[]): void;
    /** Copies the selection, or marks it to be moved when it is pasted. */
    copy(cut?: boolean): void;
    /** Pastes a text at the selection, or what a slower reading gives; when it gives nothing, the cells copied in this viewer. */
    paste(text: string | ((copiedHere: boolean) => Promise<string | undefined>)): Promise<void>;
    /** Whether the workbook has no project file yet. */
    draft(): boolean;
    /** Saves the workbook to a new project file, where it keeps saving. */
    saveAs(path: string): Promise<void>;
    /** Draws the sheet again after a change of settings. */
    repaint(): void;
    download(): void;
}

interface SpreadsheetEditor {
    sync(): void;
    renderTabs(): void;
    /** Puts the pointed cells in the formula being typed; false when the pointer should select as usual. */
    point(range: GridRange, start: boolean): boolean;
    dispose(): void;
    readonly status: HTMLElement;
    readonly texts: Readonly<Record<string, string>>;
    /** Shows a message, or why an edit failed, for a moment. */
    report(message: unknown): void;
    /** The selection or the sheet changed: shows the tools that apply to it. */
    refresh(): void;
    contextMenu(x: number, y: number): void;
    filterMenu(button: HTMLElement, column: number): void;
    choiceMenu(button: HTMLElement): void;
    toggleCheck(): void;
    save(): void;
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
const STATUS_MS = 6000;

/** The text to edit a cell with: its formula, or its value without the format. */
function editText(cell: Cell | undefined): string {
    if (cell?.formula) {
        return `=${cell.formula}`;
    }
    if (typeof cell?.value === 'number') {
        return localNumber(String(cell.value));
    }
    return cell?.value instanceof Date ? cell.value.toISOString().replace(/T00:00:00\.000Z$/, '').replace('T', ' ').replace(/(?::00)?\.000Z$/, '') : cell?.text ?? '';
}

const FONT_SIZES = [8, 9, 10, 11, 12, 14, 18, 24, 36];
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const keys = (text: string): string => mac ? text : text.replace('⇧', 'Shift+').replace('⌥', 'Alt+').replace('⌘', 'Ctrl+').replace(/(Shift|Alt)\+Ctrl\+/, 'Ctrl+$1+');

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
    const menuButton = (button: HTMLButtonElement, entries: () => readonly SheetMenuEntry[], field?: SheetMenuField): HTMLButtonElement => {
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.onclick = () => menus.toggle(button, entries, field);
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
    const submit = (edit: SheetEdit): void => {
        void host.edit(edit).catch(() => undefined);
    };
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    const problems = JSON.parse(labels.problems ?? '{}') as Record<string, string>;
    const report = (message: unknown): void => {
        // Errors carry the English text the agent reads; people get its translation, or a general message for internal ones.
        status.textContent = (message instanceof Error ? problems[message.message] : typeof message === 'string' ? message : '') || labels.saveFailed || '';
        clearTimeout(statusTimer);
        statusTimer = setTimeout(() => { status.textContent = editable ? '' : labels.viewOnly ?? ''; }, STATUS_MS);
    };
    let refresh = (): void => undefined;
    let stop = (): void => undefined;
    let contextMenu: (x: number, y: number) => void = () => undefined;
    let filterMenu: (button: HTMLElement, column: number) => void = () => undefined;
    let addEntries: () => SheetMenuEntry[] = () => [];
    let refreshData = (): void => undefined;
    /** Writes what the person typed. Dates, percentages and money also set their format, as in Excel. */
    const enter = (sheet: string, cell: string, value: string): void => {
        const position = parseCellAddress(cell)!;
        const pattern = host.book().getWorksheet(sheet)?.findRow(position.row)?.findCell(position.column)?.numFmt;
        const { value: typed, numberFormat } = typedValue(value);
        // A cell with the text format keeps what is typed, as in Excel.
        submit({ op: 'write_cells', sheet, cell, values: [[pattern === '@' && value && !value.startsWith('=') ? value : typed]] });
        if (numberFormat && (!pattern || pattern === 'General')) {
            submit({ op: 'format_cells', sheet, range: cell, format: { numberFormat } });
        }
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
        { label: text.newDocument, icon: 'file', run: () => outer('office-create-book') },
        { label: text.openFile, icon: 'folder', run: () => outer('office-replace') },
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
            ...namedRanges(host.book()).slice(0, 40).map((item, index): SheetMenuEntry[] => [...(index ? [] : ['divider' as const]),
                { label: item.name, detail: rangeAddress(item.range), run: () => { host.show(item.sheet); host.selectRange(item.range); } }]).flat(),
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
        ...(editable ? [{ label: text.saveAs, shortcut: host.draft() ? keys('⌘S') : undefined, run: () => saveAs() }] : []),
        { label: text.download, run: host.download },
        { label: text.find, shortcut: keys('⌘F'), run: () => outer('office-menu-find') },
        ...(host.draft() ? [] : [{ label: text.reload, run: () => outer('office-reload') }]),
    ]);
    const shareLabel = document.createElement('span');
    shareLabel.textContent = text.export;
    share.append(shareLabel);
    share.classList.add('office-sheet-export');
    const lockMark = document.createElement('i');
    lockMark.className = 'office-sheet-lock';
    lockMark.title = text.protectedSheet;
    lockMark.hidden = true;
    lockMark.append(sheetIcon('lock', 14));
    /** Asks for the name of the project file. The panel stays open when the project refuses it. */
    const saveAs = (): void => {
        const anchor = saveButton.hidden ? share : saveButton;
        menus.close();
        menus.togglePanel(anchor, panel => {
            const title = document.createElement('strong');
            title.textContent = host.draft() ? text.saveDocument : text.saveAs;
            const name = document.createElement('input');
            name.value = document.getElementById('office-filename')?.textContent ?? '';
            name.maxLength = 200;
            name.spellcheck = false;
            name.setAttribute('aria-label', text.fileName);
            const hint = document.createElement('small');
            hint.textContent = text.savePlace;
            const problem = document.createElement('p');
            problem.setAttribute('role', 'alert');
            const save = officeButton(text.save, () => {
                const wanted = name.value.trim().replace(/^\/+/, '');
                if (!wanted.replace(/\.xlsx$/i, '')) {
                    name.focus();
                    return;
                }
                save.disabled = true;
                problem.textContent = '';
                host.saveAs(/\.xlsx$/i.test(wanted) ? wanted : `${wanted}.xlsx`).then(() => {
                    menus.close();
                    focusGrid();
                    report(text.saved);
                }, error => {
                    const reason = error instanceof WorkbookRequestError ? error.reason : undefined;
                    problem.textContent = reason === 'exists' ? text.nameTaken : reason === 'no-conversation' ? text.saveNeedsConversation : labels.bookFailed ?? '';
                    save.disabled = false;
                    name.focus();
                });
            });
            save.className = 'office-sheet-primary';
            name.onkeydown = event => {
                if (event.key === 'Enter' && !save.disabled) {
                    event.preventDefault();
                    save.click();
                }
            };
            // The name without its extension, ready to be typed over. Set as it gets the focus, so nothing typed is lost.
            name.addEventListener('focus', () => name.setSelectionRange(0, name.value.replace(/\.xlsx$/i, '').length), { once: true });
            panel.append(title, name, hint, problem, save);
        });
    };
    const saveButton = officeButton(text.save, saveAs);
    saveButton.className = 'office-sheet-save';
    saveButton.title = `${text.saveDocument} (${keys('⌘S')})`;
    const showSave = (): void => { saveButton.hidden = !host.draft(); };
    showSave();
    bar.append(files, address, places, fx, formulaBox.element, lockMark, divider(), note, notes, share, saveButton);

    const footer = document.createElement('div');
    footer.className = 'office-sheet-footer';
    const tabs = document.createElement('div');
    tabs.className = 'office-sheet-tabs';
    viewport.append(bar, footer, status);

    const sheetNames = (): string[] => Array.from(chooser.options, option => option.text);
    const freeName = (base: string): string => {
        const taken = host.book().worksheets.map(item => item.name.toLowerCase());
        for (let index = 2; ; index++) {
            const suffix = ` (${index})`;
            const candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
            if (!taken.includes(candidate.toLowerCase())) {
                return candidate;
            }
        }
    };
    const addSheet = (): void => {
        const taken = host.book().worksheets.map(item => item.name.toLowerCase());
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
                tab.oncontextmenu = event => {
                    event.preventDefault();
                    more.click();
                };
                menuButton(more, () => [
                    ...(connectedSource(host.sheet()) ? [{ label: text.refreshData, run: () => refreshData() }, 'divider' as const] : []),
                    { label: text.rename, run: () => rename(tab) },
                    { label: text.duplicate, run: duplicateSheet },
                    { label: text.copyLink, shortcut: keys('⌥⌘L'), run: () => copyLink('A1') },
                    'divider',
                    isProtected(host.sheet()) ? { label: text.unprotect, disabled: hasPassword(host.sheet()), run: () => submit({ op: 'protect', sheet: sheetName(), on: false }) }
                        : { label: text.protectSheet, run: () => submit({ op: 'protect', sheet: sheetName(), on: true }) },
                    { label: text.hideSheet, disabled: chooser.options.length < 2, run: () => submit({ op: 'state', sheet: sheetName(), visible: false }) },
                    'divider',
                    { label: text.deleteSheet, danger: true, disabled: chooser.options.length < 2, run: () => submit({ op: 'sheet', action: 'delete', sheet: sheetName() }) },
                ]);
                tab.append(more);
            } else if (editable) {
                tab.oncontextmenu = event => {
                    event.preventDefault();
                    showTab(index);
                    tabs.querySelector<HTMLElement>('[aria-pressed="true"] + button')?.click();
                };
            }
            return tab;
        }));
        tabs.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const add = iconButton('add', text.addSheet);
    const list = iconButton('list', text.allSheets, true);
    menuButton(list, () => [
        ...(editable ? [{ label: text.addSheet, items: addEntries() }, 'divider' as const] : []),
        ...sheetNames().map((label, index) => ({ label, checked: index === chooser.selectedIndex, run: () => showTab(index) })),
        ...(editable && host.book().worksheets.some(item => item.state === 'hidden') ? ['divider' as const, {
            label: text.hiddenSheets, items: host.book().worksheets.filter(item => item.state === 'hidden').map(item => ({ label: item.name, run: () => submit({ op: 'state', sheet: item.name, visible: true }) })),
        }] : []),
    ]);
    if (editable) {
        menuButton(add, () => addEntries());
        footer.append(add);
    }
    footer.append(list, tabs);

    let editing = false;
    const sync = (): void => {
        const position = host.active();
        const cell = cellOf(position);
        if (document.activeElement !== address) {
            const range = host.selection();
            const whole = [range.right === SPREADSHEET_MAX_COLUMNS, range.bottom === SPREADSHEET_MAX_ROWS];
            address.value = whole[0] && !whole[1] ? `${range.top}:${range.bottom}` : whole[1] && !whole[0] ? `${columnLabel(range.left)}:${columnLabel(range.right)}` : rangeAddress(range);
        }
        if (!editing && document.activeElement !== formula) {
            formula.value = editText(cell);
            formulaBox.paint();
        }
        note.setAttribute('aria-pressed', String(!!noteText(cell)));
        bold?.setAttribute('aria-pressed', String(!!cell?.font?.bold));
        italic?.setAttribute('aria-pressed', String(!!cell?.font?.italic));
        underline?.setAttribute('aria-pressed', String(!!cell?.font?.underline));
    };
    address.onkeydown = event => {
        if (event.key === 'Enter' || event.key === 'Escape') {
            const wanted = address.value.trim();
            const target = parseRange(wanted);
            const named = namedRanges(host.book()).find(item => item.name.toLowerCase() === wanted.toLowerCase());
            scroller.focus();
            if (event.key === 'Enter' && named) {
                host.show(named.sheet);
                host.selectRange(named.range);
            } else if (event.key === 'Enter' && target) {
                host.selectRange(target);
            }
            sync();
        }
    };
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
            // Typing over a cell ends with an arrow too; when its text is being edited, arrows move the caret.
            const arrow = initial !== undefined && !pointed && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !field.value.startsWith('=')
                ? { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key] : undefined;
            if (arrow) {
                event.preventDefault();
                next = { row: Math.max(1, position.row + arrow[0]), column: Math.max(1, position.column + arrow[1]) };
                focusGrid();
            } else if (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') {
                event.preventDefault();
                if (event.key === 'Escape') {
                    field.value = original;
                } else {
                    const by = event.shiftKey ? -1 : 1;
                    next = event.key === 'Enter' ? { row: Math.max(1, position.row + by), column: position.column } : { row: position.row, column: Math.max(1, position.column + by) };
                }
                focusGrid();
            }
        };
        field.onblur = () => {
            editing = false;
            typing = pointed = undefined;
            field.oninput = null;
            host.mark([]);
            const question = field === formula && /^@\s*(\S.*)$/s.exec(field.value)?.[1];
            if (question && next) {
                host.ask(question);
                next = undefined;
            } else if (field.value !== original && !question) {
                enter(sheet, cell, field.value);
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
    let italic: HTMLButtonElement | undefined;
    let underline: HTMLButtonElement | undefined;
    const isRow = (range = host.selection()): boolean => range.right === SPREADSHEET_MAX_COLUMNS;
    const isColumn = (range = host.selection()): boolean => range.bottom === SPREADSHEET_MAX_ROWS;
    const rangeName = (): string => rangeAddress(host.range());
    /** The selection, or the table around it when a single cell is selected. */
    const table = (): GridRange => {
        const range = host.selection();
        return range.top === range.bottom && range.left === range.right || isRow(range) || isColumn(range) ? host.region() : range;
    };
    const setCheck = (): void => {
        const position = host.active();
        submit({ op: 'write_cells', sheet: sheetName(), cell: cellAddress(position), values: [[!(cellOf(position)?.value === true)]] });
    };
    const choiceEntries = (): SheetMenuEntry[] => {
        const position = host.active();
        const current = cellOf(position)?.text ?? '';
        const options = choicesOf(host.sheet(), cellAddress(position))?.options ?? [];
        const write = (value: string): void => submit({ op: 'write_cells', sheet: sheetName(), cell: cellAddress(position), values: [[plainInput(value)]] });
        return [
            ...options.slice(0, 200).map(option => ({ label: option, checked: option === current, run: () => write(option) })),
            ...(current ? ['divider' as const, { label: text.clear, run: () => write('') }] : []),
        ];
    };
    const primary = (label: string, run: () => void): HTMLButtonElement => {
        const button = officeButton(label, run);
        button.className = 'office-sheet-primary';
        return button;
    };
    const heading = (label: string): HTMLElement => {
        const title = document.createElement('strong');
        title.textContent = label;
        return title;
    };
    const input = (placeholder: string, value = ''): HTMLInputElement => {
        const field = document.createElement('input');
        field.placeholder = placeholder;
        field.setAttribute('aria-label', placeholder);
        field.value = value;
        field.maxLength = 2000;
        return field;
    };
    const chooserOf = (label: string, options: readonly (readonly [string, string])[], value?: string): HTMLSelectElement => {
        const field = document.createElement('select');
        field.setAttribute('aria-label', label);
        for (const [name, key] of options) {
            field.add(new Option(name, key));
        }
        if (value !== undefined) {
            field.value = value;
        }
        return field;
    };
    /** A small form next to a button (or the active cell, when its button is not on screen). */
    const form = (anchor: HTMLElement | undefined, title: string, fields: readonly HTMLElement[], action: string, run: () => boolean | void): void => {
        const shown = anchor?.getClientRects().length ? anchor : host.element() ?? tools;
        menus.close();
        menus.togglePanel(shown, panel => {
            const finish = (): void => {
                if (run() !== false) {
                    menus.close();
                    focusGrid();
                }
            };
            for (const field of fields) {
                field.addEventListener('keydown', event => {
                    if (event.key === 'Enter' && !(field instanceof HTMLTextAreaElement)) {
                        event.preventDefault();
                        finish();
                    }
                });
            }
            panel.append(heading(title), ...fields, primary(action, finish));
        });
    };
    const clear = (what: 'values' | 'format' | 'notes' | 'all'): void => submit({ op: 'erase', sheet: sheetName(), range: rangeName(), what });
    const toggle = (key: 'bold' | 'italic' | 'underline' | 'strikethrough'): void => {
        const font = cellOf()?.font;
        format({ [key]: !(key === 'strikethrough' ? font?.strike : font?.[key]) });
    };
    const shift = (axis: SheetAxis, side: 'before' | 'after' | 'delete'): void => {
        const range = host.selection();
        const [first, last] = axis === 'row' ? [range.top, range.bottom] : [range.left, range.right];
        const count = last - first + 1;
        submit({ op: 'shift', sheet: sheetName(), axis, at: side === 'after' ? last + 1 : first, count: side === 'delete' ? -count : count });
    };
    const copyLink = (cell: string): void => {
        void host.path().then(path => copyText(new URL(qaapWorkbookLink(path, sheetName(), cell), 'file:///').href.replace('file:///', '')))
            .then(done => { report(done ? text.linkCopied : text.copyFailed); }, () => report(text.copyFailed));
    };

    if (editable) {
        // Borders: the pen (color and width) is remembered between uses.
        const pen: { color: string; style: 'thin' | 'medium' | 'thick' | 'dashed' } = { color: '#7f7f7f', style: 'thin' };
        const drawBorder = (side: BorderSide): void => submit({ op: 'border', sheet: sheetName(), range: rangeName(), side, color: pen.color, style: pen.style });
        const borderEntries = (): SheetMenuEntry[] => {
            const lines = host.sheet().views?.[0]?.showGridLines !== false;
            const colors: [string, string][] = [[text.black, '#000000'], [text.gray, '#7f7f7f'], [text.white, '#ffffff'], [text.red, '#c00000'], [text.orange, '#ed7d31'], [text.green, '#548235'], [text.blue, '#2f6fde'], [text.purple, '#7030a0']];
            const widths: [string, typeof pen.style, SheetIcon][] = [[text.thin, 'thin', 'weight1'], [text.medium, 'medium', 'weight2'], [text.thick, 'thick', 'weight3'], [text.dashed, 'dashed', 'dashed']];
            return [
                { label: text.gridlines, checked: lines, run: () => submit({ op: 'gridlines', sheet: sheetName(), show: !lines }) },
                'divider',
                {
                    label: text.color, icon: 'palette', detail: colors.find(([, value]) => value === pen.color)?.[0],
                    items: colors.map(([label, value]) => ({ label, checked: value === pen.color, stay: true, run: () => { pen.color = value; } })),
                },
                {
                    label: text.thickness, icon: widths.find(([, value]) => value === pen.style)![2], detail: widths.find(([, value]) => value === pen.style)![0],
                    items: widths.map(([label, value, icon]) => ({ label, icon, checked: value === pen.style, stay: true, run: () => { pen.style = value; } })),
                },
                'divider',
                {
                    grid: ([['borderAll', 'all', text.allBorders], ['borderInner', 'inner', text.innerBorders], ['borderHorizontal', 'horizontal', text.horizontalBorders], ['borderVertical', 'vertical', text.verticalBorders],
                        ['borderOuter', 'outer', text.outerBorder], ['borderLeft', 'left', text.leftBorder], ['borderTop', 'top', text.topBorder], ['borderRight', 'right', text.rightBorder],
                        ['borderBottom', 'bottom', text.bottomBorder], ['borderNone', 'none', text.noBorder]] as const).map(([icon, side, label]) => ({ icon, label, run: () => drawBorder(side) })),
                },
            ];
        };

        // Conditional formatting.
        const highlight = (): void => {
            const range = rangeName();
            const sheet = sheetName();
            const condition = chooserOf(text.conditional, (['greaterThan', 'lessThan', 'equal', 'containsText'] satisfies HighlightCondition[]).map(value => [text[value], value]));
            const operand = input(text.value);
            let fill = '#ffe699';
            const colors = document.createElement('div');
            colors.className = 'office-sheet-swatches';
            for (const value of ['#f8cbad', '#ffe699', '#c6e0b4', '#bdd7ee', '#d9c7f0']) {
                const swatch = officeButton('', () => {
                    fill = value;
                    for (const other of colors.children) {
                        other.setAttribute('aria-pressed', String(other === swatch));
                    }
                });
                swatch.style.background = value;
                swatch.title = value;
                swatch.setAttribute('aria-label', value);
                swatch.setAttribute('aria-pressed', String(value === fill));
                colors.append(swatch);
            }
            form(conditional, `${text.highlightRule} · ${range}`, [condition, operand, colors], text.addRule, () => {
                if (!operand.value.trim()) {
                    operand.focus();
                    return false;
                }
                submit({ op: 'highlight', sheet, range, condition: condition.value as HighlightCondition, value: operand.value, fill });
            });
        };
        const describe = (rule: { type: string; operator?: string; formulae?: unknown[]; text?: string }): string => {
            switch (rule.type) {
                case 'colorScale': return text.colorScale;
                case 'dataBar': return text.dataBars;
                case 'containsText': return `${text.containsText} “${/SEARCH\("((?:[^"]|"")*)"/i.exec(String(rule.formulae?.[0] ?? ''))?.[1] ?? rule.text ?? ''}”`;
                case 'cellIs': return `${text[rule.operator ?? ''] ?? rule.operator} ${String(rule.formulae?.[0] ?? '')}`;
                default: return rule.type;
            }
        };
        const showRules = (): void => {
            menus.close();
            menus.togglePanel(conditional.getClientRects().length ? conditional : more, panel => {
                panel.append(heading(text.rules));
                const rules = highlightRules(host.sheet());
                if (!rules.length) {
                    const empty = document.createElement('small');
                    empty.textContent = text.noRules;
                    panel.append(empty);
                }
                rules.slice(0, 40).forEach(({ ref, rule }, index) => {
                    const row = document.createElement('div');
                    row.className = 'office-sheet-row';
                    const label = document.createElement('span');
                    label.textContent = describe(rule as unknown as Parameters<typeof describe>[0]);
                    const place = document.createElement('small');
                    place.textContent = ref;
                    const remove = iconButton('trash', text.deleteRule);
                    remove.onclick = () => {
                        menus.close();
                        focusGrid();
                        submit({ op: 'unrule', sheet: sheetName(), index });
                    };
                    row.append(label, place, remove);
                    panel.append(row);
                });
            });
        };
        const scale = (kind: 'colors' | 'bars', colors: readonly string[]): void => submit({ op: 'scale', sheet: sheetName(), range: rangeName(), kind, colors });
        const conditionalEntries = (): SheetMenuEntry[] => [
            { label: text.addHighlight, icon: 'highlighter', run: highlight },
            {
                label: text.addScale, icon: 'palette', items: ([[text.scaleBlue, ['#ffffff', '#4a86e8']], [text.scaleTraffic, ['#f8696b', '#ffeb84', '#63be7b']], [text.scaleTrafficReverse, ['#63be7b', '#ffeb84', '#f8696b']],
                    [text.scaleHeat, ['#fff3e0', '#e07b39']]] as [string, string[]][]).map(([label, colors]) => ({ label, run: () => scale('colors', colors) })),
            },
            { label: text.addBars, icon: 'bars', items: ([[text.blue, '#4a86e8'], [text.green, '#63be7b'], [text.orange, '#ed9b5f'], [text.purple, '#9a7fd6']]).map(([label, color]) => ({ label, run: () => scale('bars', [color]) })) },
            'divider',
            { label: text.showRules, icon: 'conditional', run: showRules },
        ];

        // Charts.
        const addChart = (kind: ChartKind): void => {
            const range = table();
            const sheet = host.sheet();
            let title: string | undefined;
            try {
                const series = chartSeries(sheet, range, kind);
                const name = series[0].name;
                title = series.length === 1 && name && typeof name !== 'string' ? sheet.findRow(name.range.top)?.findCell(name.range.left)?.text : undefined;
            } catch (error) {
                report(error);
                return;
            }
            const position = host.place(range);
            void host.edit({ op: 'chart', sheet: sheet.name, range: rangeAddress(range), kind, title, anchor: position }).then(() => host.showDrawing(position), report);
        };
        const quickChart = (): void => {
            const range = table();
            const first = plainValue(host.sheet().findRow(range.bottom)?.findCell(range.left));
            try {
                const series = chartSeries(host.sheet(), range, 'column');
                const points = series[0].values!.range.bottom - series[0].values!.range.top + 1;
                addChart(first instanceof Date || points > 12 ? 'line' : series.length === 1 && points > 1 && points <= 5 ? 'doughnut' : 'column');
            } catch (error) {
                report(error);
            }
        };
        const sparkline = (): void => {
            const active = host.active();
            const cell = cellAddress(active);
            const sheet = host.sheet();
            let left = active.column;
            while (left > 1 && typeof plainValue(sheet.findRow(active.row)?.findCell(left - 1)) === 'number') {
                left--;
            }
            const source = input(text.dataRange, left < active.column ? rangeAddress({ top: active.row, bottom: active.row, left, right: active.column - 1 }) : '');
            const kind = chooserOf(text.sparkline, [[text.line, 'line'], [text.columns, 'column']]);
            form(chart, `${text.sparkline} · ${cell}`, [source, kind], text.apply, () => {
                if (!parseRange(source.value.trim())) {
                    source.focus();
                    return false;
                }
                submit({ op: 'sparkline', sheet: sheet.name, cell, range: source.value.trim().toUpperCase(), column: kind.value === 'column' });
            });
        };
        const chartEntries = (): SheetMenuEntry[] => [
            { label: text.columnChart, icon: 'kindColumn', run: () => addChart('column') },
            { label: text.lineChart, icon: 'kindLine', run: () => addChart('line') },
            {
                label: text.moreTypes, icon: 'more', items: [
                    ...([['bar', 'kindBar', text.barChart], ['stacked', 'kindStacked', text.stackedChart], ['percent', 'kindPercent', text.percentChart], ['area', 'kindArea', text.areaChart],
                        ['doughnut', 'kindDoughnut', text.doughnutChart], ['timeline', 'kindTimeline', text.timeline], ['status', 'kindStatus', text.statusBoard], ['kpi', 'kindKpi', text.kpiCards],
                        ['funnel', 'kindFunnel', text.funnel], ['progress', 'kindProgress', text.progressBars], ['waterfall', 'kindWaterfall', text.waterfall]] as const).map(([kind, icon, label]) => ({ label, icon, run: () => addChart(kind) })),
                    { label: text.heatmap, icon: 'kindHeat', run: () => scale('colors', ['#ffffff', '#4a86e8']) },
                    { label: text.sparklines, icon: 'kindSpark', run: sparkline },
                ],
            },
            'divider',
            { label: text.quickChart, icon: 'chart', run: quickChart },
        ];

        // Cell types and number formats.
        const setChoice = (): void => {
            const range = rangeName();
            const sheet = sheetName();
            const known = choicesOf(host.sheet(), cellAddress(host.active()));
            const options = document.createElement('textarea');
            options.rows = 5;
            options.placeholder = text.optionsHint;
            options.setAttribute('aria-label', text.options);
            options.value = known?.options.join('\n') ?? '';
            form(dropdown, `${text.dropdown} · ${range}`, [options], text.apply, () => {
                const values = options.value.split('\n').map(value => value.trim()).filter(Boolean);
                submit({ op: 'choice', sheet, range, kind: values.length ? 'list' : 'none', options: values });
            });
        };
        const setPerson = (): void => {
            const cell = cellOf();
            const name = input(text.personName, typeof cell?.value === 'string' ? cell.value : '');
            const target = cellAddress(host.active());
            const sheet = sheetName();
            form(person, text.person, [name], text.apply, () => {
                if (name.value.trim()) {
                    submit({ op: 'write_cells', sheet, cell: target, values: [[name.value.trim()]] });
                }
                format({ numberFormat: '"👤 "@' });
            });
        };
        const setDate = (): void => {
            const target = cellAddress(host.active());
            const sheet = sheetName();
            const day = input(text.date, editText(cellOf()).slice(0, 10));
            day.type = 'date';
            form(date, text.date, [day], text.apply, () => {
                if (!day.value) {
                    return false;
                }
                enter(sheet, target, day.value);
            });
        };
        const setChecks = (): void => submit({ op: 'choice', sheet: sheetName(), range: rangeName(), kind: 'checkbox' });
        const customFormat = (): void => {
            const pattern = input('#,##0.00', cellOf()?.numFmt ?? '');
            form(numbers, text.customFormat, [pattern], text.apply, () => {
                if (!pattern.value.trim() || pattern.value.length > 128) {
                    return false;
                }
                format({ numberFormat: pattern.value.trim() });
            });
        };
        const showSettings = (): void => {
            const styles: Record<NumberStyle, string> = { auto: text.languageNumbers, point: '1,234.50', comma: '1.234,50', space: '1 234,50' };
            const field = chooserOf(text.separators, NUMBER_STYLES.map(value => [styles[value], value]), numberStyle());
            const label = document.createElement('label');
            label.append(text.separators, field);
            form(numbers, text.settings, [label], text.apply, () => {
                setNumberStyle(field.value as NumberStyle);
                host.repaint();
                sync();
                void workbookRequest('number-style', { value: field.value }).catch(() => undefined);
            });
        };
        const numberEntries = (): SheetMenuEntry[] => {
            const current = cellOf()?.numFmt ?? 'General';
            const choice = (label: string, pattern: string, detail?: string, icon?: SheetIcon): SheetMenuEntry => ({ label, detail, icon, checked: current === pattern, run: () => format({ numberFormat: pattern }) });
            const plain = (label: string, pattern: string): SheetMenuEntry => choice(localNumber(label), pattern);
            const checks = choicesOf(host.sheet(), cellAddress(host.active()));
            return [
                { label: text.checkbox, icon: 'checkbox', checked: checks?.checkbox || undefined, run: setChecks },
                { label: text.dropdown, icon: 'dropdown', checked: checks && !checks.checkbox || undefined, run: setChoice },
                { label: text.person, icon: 'person', run: setPerson },
                { label: text.sparkline, icon: 'sparkline', run: sparkline },
                { label: text.progressBar, icon: 'progress', run: () => submit({ op: 'scale', sheet: sheetName(), range: rangeName(), kind: 'bars', colors: ['#4a86e8'], progress: true }) },
                ...(checks ? [{ label: text.removeType, icon: 'eraser' as const, run: () => submit({ op: 'choice', sheet: sheetName(), range: rangeName(), kind: 'none' }) }] : []),
                'divider',
                choice(text.automatic, 'General', localNumber('1234.5'), 'numbers'),
                choice(text.plainText, '@', '007', 'plain'),
                'divider',
                { label: text.number, icon: 'numbers', items: [plain('1,235', '#,##0'), plain('1,234.50', '#,##0.00'), plain('1234.50', '0.00'), plain('(1,234.50)', '#,##0.00;(#,##0.00)'), plain('1.23E+03', '0.00E+00')] },
                { label: text.percent, icon: 'percent', items: [plain('12%', '0%'), plain('12.3%', '0.0%'), plain('12.34%', '0.00%')] },
                { label: text.currency, icon: 'currency', items: [plain('$1,234.50', '$#,##0.00'), plain('$1,235', '$#,##0'), plain('€1,234.50', '[$€]#,##0.00'), plain('£1,234.50', '[$£]#,##0.00'), plain('1,234.50 €', '#,##0.00 [$€]')] },
                { label: text.dateTime, icon: 'date', items: [plain('2026-12-28', 'yyyy-mm-dd'), plain('28/12/2026', 'dd/mm/yyyy'), plain('12/28/2026', 'mm/dd/yyyy'), plain('28 Dec 2026', 'd mmm yyyy'), plain('2026-12-28 14:30', 'yyyy-mm-dd hh:mm'), plain('14:30', 'hh:mm')] },
                'divider',
                { label: text.customFormat, icon: 'settings', run: customFormat },
                'divider',
                { label: text.settings, run: showSettings },
            ];
        };
        const numberField: SheetMenuField = {
            placeholder: text.searchFormat, filter: true,
            submit: value => {
                // A pattern is applied; anything else describes a format, so the agent makes it.
                if (/^[^a-z]*$/i.test(value) && /[0#@]/.test(value) || /^[\s:/.,-]*(?:(?:y{2,4}|m{1,4}|d{1,4}|h{1,2}|s{1,2})[\s:/.,-]*)+$/i.test(value)) {
                    format({ numberFormat: value });
                } else {
                    host.ask(`${text.askFormatPrefix} ${value}`);
                }
            },
        };

        // Table tools.
        const sort = (descending: boolean, column = host.active().column): void => {
            const range = filterRange(host.sheet()) ?? table();
            submit({ op: 'sort', sheet: sheetName(), range: rangeAddress(range), column, descending });
        };
        const toggleFilter = (): void => submit({ op: 'filter', sheet: sheetName(), ...(filterRange(host.sheet()) ? {} : { range: rangeAddress(table()) }) });
        const freeze = (rows: number, columns: number): void => submit({ op: 'freeze', sheet: sheetName(), rows, columns });
        const editLink = (): void => {
            const cell = cellOf();
            const target = cellAddress(host.active());
            const sheet = sheetName();
            const address = input('https://', cell?.hyperlink ?? '');
            const label = input(text.linkText, cell?.text ?? '');
            form(undefined, `${text.link} · ${target}`, [address, label], text.apply, () => {
                const url = address.value.trim();
                submit({ op: 'link', sheet, cell: target, text: label.value.trim(), url: url && !/^[a-z]+:/i.test(url) ? `https://${url}` : url });
            });
        };
        const nameRange = (): void => {
            const range = rangeAddress(host.range());
            const sheet = sheetName();
            const name = input(text.rangeName);
            form(undefined, `${text.nameRange} · ${range}`, [name], text.apply, () => {
                submit({ op: 'name', sheet, range, name: name.value.trim() });
            });
        };
        const summarize = (): void => {
            const range = table();
            const sheet = host.sheet();
            const columns = Array.from({ length: range.right - range.left + 1 }, (_, index): [string, string] => [sheet.findRow(range.top)?.findCell(range.left + index)?.text || columnLabel(range.left + index), String(range.left + index)]);
            if (!hasHeader(sheet, range) || columns.length < 2) {
                report(text.summaryNeedsTable);
                return;
            }
            const numeric = columns.find(([, index]) => typeof plainValue(sheet.findRow(range.top + 1)?.findCell(Number(index))) === 'number');
            const group = chooserOf(text.groupBy, columns, columns.find(([, index]) => typeof plainValue(sheet.findRow(range.top + 1)?.findCell(Number(index))) === 'string')?.[1]);
            const value = chooserOf(text.value, columns, numeric?.[1] ?? columns[1][1]);
            const measure = chooserOf(text.summarize, [[text.sum, 'sum'], [text.count, 'count'], [text.average, 'average']]);
            const labelled = (label: string, field: HTMLElement): HTMLElement => {
                const wrap = document.createElement('label');
                wrap.append(label, field);
                return wrap;
            };
            form(add, `${text.summarySheet} · ${rangeAddress(range)}`, [labelled(text.groupBy, group), labelled(text.value, value), labelled(text.summarize, measure)], text.create, () => {
                submit({ op: 'summary', sheet: sheet.name, range: rangeAddress(range), group: Number(group.value), value: Number(value.value), measure: measure.value as SummaryMeasure, newName: freeName(text.summaryName), total: text.total });
            });
        };
        const importCsv = (): void => {
            const picker = document.createElement('input');
            picker.type = 'file';
            picker.accept = '.csv,.tsv,.txt,text/csv';
            picker.onchange = () => {
                const file = picker.files?.[0];
                if (!file) {
                    return;
                }
                if (file.size > 10 * 1024 * 1024) {
                    report(text.csvTooLarge);
                    return;
                }
                void file.text().then(content => {
                    const values = parseCsv(content);
                    return host.edit({ op: 'import', sheet: sheetNameFor(file.name), values });
                }).catch(report);
            };
            picker.click();
        };
        const sheetNameFor = (file: string): string => {
            const name = file.split('/').pop()!.replace(/\.[^.]+$/, '').replace(/[:\\/?*[\]]/g, ' ').trim().slice(0, 31).replace(/^'+|'+$/g, '') || 'CSV';
            return host.book().getWorksheet(name) ? freeName(name) : name;
        };
        /** Loads a CSV file of the project into a sheet that can take its changes later. */
        const connect = async (file: string, sheet = sheetNameFor(file)): Promise<void> => {
            try {
                const content = await host.projectRequest('read-table', { path: file });
                await host.edit({ op: 'import', sheet, values: parseCsv(String(content)), source: file }).catch(() => undefined);
            } catch {
                report(text.connectFailed);
            }
        };
        const connectSheet = (): void => {
            void host.projectRequest('list-tables').then(found => {
                const tables = Array.isArray(found) ? found.map(String) : [];
                if (!tables.length) {
                    report(text.noTables);
                    return;
                }
                const choice = chooserOf(text.projectFile, tables.map(path => [path, path]));
                const hint = document.createElement('small');
                hint.textContent = text.connectHint;
                form(add, text.connectedSheet, [choice, hint], text.connect, () => { void connect(choice.value); });
            }, error => report(error instanceof WorkbookRequestError && error.reason === 'no-conversation' ? text.saveNeedsConversation : text.connectFailed));
        };
        refreshData = () => {
            const source = connectedSource(host.sheet());
            if (source) {
                void connect(source.file, sheetName());
            }
        };
        addEntries = () => [
            { label: text.importCsv, icon: 'import', run: importCsv },
            { label: text.connectedSheet, icon: 'database', run: connectSheet },
            { label: text.summarySheet, icon: 'settings', run: summarize },
            { label: text.blankSheet, icon: 'file', shortcut: keys('⇧F11'), run: addSheet },
        ];
        const showHistory = (): void => {
            menus.close();
            menus.togglePanel(more, panel => {
                panel.append(heading(text.history));
                const names: Record<string, string> = JSON.parse(labels.changes ?? '{}');
                for (const { time, change, steps } of host.history().slice(0, 20)) {
                    const row = document.createElement('div');
                    row.className = 'office-sheet-row';
                    const label = document.createElement('span');
                    label.textContent = names[change] ?? names.other;
                    const when = document.createElement('small');
                    when.textContent = new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                    row.append(label, when);
                    if (steps) {
                        const restore = officeButton(text.restore, () => {
                            menus.close();
                            focusGrid();
                            void host.restore(steps);
                        });
                        row.append(restore);
                    } else {
                        const now = document.createElement('small');
                        now.textContent = text.current;
                        row.append(now);
                    }
                    panel.append(row);
                }
            });
        };
        const rowEntries = (): SheetMenuEntry[] => [
            { label: text.rowAbove, icon: 'rowAbove', run: () => shift('row', 'before') }, { label: text.rowBelow, icon: 'rowBelow', run: () => shift('row', 'after') },
        ];
        const columnEntries = (): SheetMenuEntry[] => [
            { label: text.columnLeft, icon: 'columnLeft', run: () => shift('column', 'before') }, { label: text.columnRight, icon: 'columnRight', run: () => shift('column', 'after') },
        ];
        const styleEntries = (): SheetMenuEntry[] => {
            const font = cellOf()?.font;
            return [
                { label: labels.bold ?? '', icon: 'bold', shortcut: keys('⌘B'), checked: font?.bold || undefined, run: () => toggle('bold') },
                { label: labels.italic ?? '', icon: 'italic', shortcut: keys('⌘I'), checked: font?.italic || undefined, run: () => toggle('italic') },
                ...underlineEntries(),
            ];
        };
        const underlineEntries = (): SheetMenuEntry[] => {
            const font = cellOf()?.font;
            return [
                { label: text.underline, icon: 'underline', shortcut: keys('⌘U'), checked: !!font?.underline || undefined, run: () => toggle('underline') },
                { label: text.strikethrough, icon: 'strikethrough', shortcut: keys('⇧⌘X'), checked: font?.strike || undefined, run: () => toggle('strikethrough') },
                { label: text.clearFormat, icon: 'eraser', shortcut: keys('⌘\\'), run: () => clear('format') },
            ];
        };
        const frozenAt = (): [number, number] => {
            const view = host.sheet().views?.[0] as { state?: string; xSplit?: number; ySplit?: number } | undefined;
            return view?.state === 'frozen' ? [view.ySplit ?? 0, view.xSplit ?? 0] : [0, 0];
        };
        const freezeEntries = (): SheetMenuEntry[] => {
            const { row, column } = host.active();
            const view = host.sheet().views?.[0] as { state?: string; xSplit?: number; ySplit?: number } | undefined;
            const frozen = view?.state === 'frozen' && !!(view.xSplit || view.ySplit);
            return [
                { label: text.freezeRow, run: () => freeze(1, 0) }, { label: text.freezeColumn, run: () => freeze(0, 1) },
                { label: `${text.freezeUpTo} ${cellAddress({ row, column })}`, run: () => freeze(row, column) },
                { label: text.unfreeze, disabled: !frozen, run: () => freeze(0, 0) },
            ];
        };
        const nameEntries = (): SheetMenuEntry[] => {
            const names = namedRanges(host.book());
            return [
                { label: text.nameRange, run: nameRange },
                ...(names.length ? ['divider' as const] : []),
                ...names.slice(0, 40).map(item => ({ label: item.name, detail: rangeAddress(item.range), run: () => { host.show(item.sheet); host.selectRange(item.range); } })),
                ...(names.length ? [{ label: text.deleteName, items: names.slice(0, 40).map(item => ({ label: item.name, danger: true, run: () => submit({ op: 'name', sheet: item.sheet, range: rangeAddress(item.range), name: item.name, remove: true }) })) }] : []),
            ];
        };
        const typeName = (): string => {
            const choice = choicesOf(host.sheet(), cellAddress(host.active()));
            const pattern = cellOf()?.numFmt ?? 'General';
            return choice ? choice.checkbox ? text.checkbox : text.dropdown : pattern === 'General' ? text.automatic : pattern === '@' ? text.plainText : pattern.includes('%') ? text.percent
                : /[$€£]/.test(pattern) ? text.currency : /[yd]|h:/i.test(pattern) ? text.date : text.number;
        };
        const protectedSheet = (): boolean => isProtected(host.sheet());
        const cellEntries = (): SheetMenuEntry[] => {
            const link = cellOf()?.hyperlink;
            const range = host.selection();
            const lines = Math.min(range.bottom - range.top, SPREADSHEET_MAX_ROWS) + 1;
            const across = range.right - range.left + 1;
            return [
                { label: text.comment, icon: 'comment', shortcut: keys('⌥⌘M'), run: () => note.click() },
                { label: text.askAgent, icon: 'ask', run: askSelection },
                'divider',
                { label: text.cut, icon: 'cut', shortcut: keys('⌘X'), run: () => host.copy(true) },
                { label: text.copy, icon: 'copy', shortcut: keys('⌘C'), run: () => host.copy() },
                { label: text.paste, icon: 'paste', shortcut: keys('⌘V'), run: pasteHere },
                'divider',
                { label: text.insertLines, icon: 'add', items: [...rowEntries(), ...columnEntries()] },
                { label: link ? text.editLink : text.addLink, icon: 'link', shortcut: keys('⌘K'), run: editLink },
                ...(link ? [{ label: text.openLink, icon: 'export' as const, run: () => host.openLink(link) }] : []),
                'divider',
                { label: text.erase, icon: 'eraser', items: [{ label: text.contents, run: () => clear('values') }, { label: text.formatOnly, run: () => clear('format') }, { label: text.notesOnly, run: () => clear('notes') }, { label: text.everything, run: () => clear('all') }] },
                { label: text.deleteLines, icon: 'trash', items: [{ label: isColumn(range) ? text.deleteRows : lines > 1 ? `${text.deleteRows} ${range.top}–${range.bottom}` : `${text.deleteRow} ${range.top}`, disabled: isColumn(range), run: () => shift('row', 'delete') },
                    { label: isRow(range) ? text.deleteColumns : across > 1 ? `${text.deleteColumns} ${columnLabel(range.left)}–${columnLabel(range.right)}` : `${text.deleteColumn} ${columnLabel(range.left)}`, disabled: isRow(range), run: () => shift('column', 'delete') }] },
                'divider',
                { label: text.sort, icon: 'sort', items: [{ label: text.ascending, run: () => sort(false) }, { label: text.descending, run: () => sort(true) }] },
                { label: filterRange(host.sheet()) ? text.removeFilter : text.filter, icon: 'filter', run: toggleFilter },
                { label: text.freeze, icon: 'pin', items: freezeEntries() },
                'divider',
                mergeEntry(),
                protectedSheet() ? { label: text.unprotect, icon: 'lock', disabled: hasPassword(host.sheet()), run: () => submit({ op: 'protect', sheet: sheetName(), on: false }) }
                    : { label: text.protectCells, icon: 'lock', run: () => submit({ op: 'protect', sheet: sheetName(), on: true, range: rangeName() }) },
                'divider',
                { label: text.cellType, icon: 'dropdown', detail: typeName(), items: numberEntries() },
                { label: text.format, icon: 'fontSize', items: styleEntries() },
                { label: text.conditional, icon: 'conditional', items: conditionalEntries() },
                { label: text.namedRanges, icon: 'bookmark', items: nameEntries() },
                'divider',
                { label: text.history, icon: 'history', run: showHistory },
            ];
        };
        const lineCount = (axis: SheetAxis, first: number, last: number): string => axis === 'row' ? `${first}${last > first ? `–${last}` : ''}` : `${columnLabel(first)}${last > first ? `–${columnLabel(last)}` : ''}`;
        const lineEdit = (axis: SheetAxis): { axis: SheetAxis; first: number; last: number; sheet: string } => {
            const range = host.selection();
            return { sheet: sheetName(), axis, first: axis === 'row' ? range.top : range.left, last: axis === 'row' ? range.bottom : range.right };
        };
        const move = (axis: SheetAxis, by: -1 | 1): void => {
            const edit = lineEdit(axis);
            void host.edit({ op: 'move', ...edit, by }).then(() => host.selectLines(axis, edit.first + by, edit.last + by), () => undefined);
        };
        const hide = (axis: SheetAxis, hidden: boolean): void => {
            const edit = lineEdit(axis);
            // Showing also reaches the hidden neighbours of the selection, which cannot be selected themselves.
            submit({ op: 'hide', ...edit, first: hidden ? edit.first : Math.max(1, edit.first - 1), last: hidden ? edit.last : edit.last + 1, hidden });
        };
        const group = (axis: SheetAxis, on: boolean): void => submit({ op: 'group', ...lineEdit(axis), on });
        const resize = (axis: SheetAxis): void => {
            const edit = lineEdit(axis);
            const size = input(text.pixels, String(Math.round(host.lineSize(axis, edit.first))));
            size.type = 'number';
            size.min = '8';
            size.max = '1000';
            form(undefined, `${axis === 'row' ? text.resizeRow : text.resizeColumn} · ${lineCount(axis, edit.first, edit.last)}`, [size, officeButton(text.fitContent, () => {
                menus.close();
                focusGrid();
                host.fit(axis, edit.first, edit.last);
            })], text.apply, () => {
                const pixels = Number(size.value);
                if (!(pixels >= 8 && pixels <= 1000)) {
                    return false;
                }
                submit({ op: 'size', ...edit, pixels });
            });
        };
        const isMerged = (): boolean => !!cellOf()?.isMerged;
        const mergeEntry = (): SheetMenuEntry => isMerged() ? { label: text.unmerge, icon: 'merge', run: () => submit({ op: 'merge', sheet: sheetName(), range: rangeName(), on: false }) }
            : { label: text.merge, icon: 'merge', disabled: rangeAddress(host.selection()).indexOf(':') < 0, run: () => submit({ op: 'merge', sheet: sheetName(), range: rangeName(), on: true }) };
        /** The menu of whole rows or columns. */
        const lineEntries = (axis: SheetAxis): SheetMenuEntry[] => {
            const { first, last } = lineEdit(axis);
            const row = axis === 'row';
            const lines = Array.from({ length: Math.min(last - first + 3, 2000) }, (_, index) => first - 1 + index).filter(line => line > 0);
            const property = (line: number): { hidden?: boolean; outlineLevel?: number } | undefined => row ? host.sheet().findRow(line) : host.sheet().columns?.[line - 1];
            const grouped = !!property(first)?.outlineLevel;
            const common = cellEntries();
            const from = (icon: SheetIcon): SheetMenuEntry[] => common.filter(entry => entry !== 'divider' && 'icon' in entry && entry.icon === icon);
            const [several, name] = [last > first, lineCount(axis, first, last)];
            return [
                ...from('comment'), ...from('ask'), 'divider', ...from('cut'), ...from('copy'), ...from('paste'), 'divider',
                { label: row ? `${text.freezeRows} 1–${last}` : `${text.freezeColumns} A–${columnLabel(last)}`, icon: 'pin', run: () => { const [y, x] = frozenAt(); freeze(row ? last : y, row ? x : last); } },
                ...(frozenAt().some(Boolean) ? [{ label: text.unfreeze, icon: 'pin' as const, run: () => freeze(0, 0) }] : []),
                'divider',
                { label: row ? text.insertRowAbove : text.insertColumnLeft, icon: row ? 'rowAbove' : 'columnLeft', shortcut: keys('⌥⌘='), run: () => shift(axis, 'before') },
                { label: row ? text.insertRowBelow : text.insertColumnRight, icon: row ? 'rowBelow' : 'columnRight', run: () => shift(axis, 'after') },
                'divider',
                { label: row ? text.moveUp : text.moveLeft, icon: row ? 'up' : 'arrowLeft', disabled: first < 2, run: () => move(axis, -1) },
                { label: row ? text.moveDown : text.moveRight, icon: row ? 'down' : 'arrowRight', run: () => move(axis, 1) },
                'divider',
                ...from('eraser'),
                { label: `${row ? several ? text.deleteRows : text.deleteRow : several ? text.deleteColumns : text.deleteColumn} ${name}`, icon: row ? 'deleteRow' : 'deleteColumn', shortcut: keys('⌥⌘-'), run: () => shift(axis, 'delete') },
                'divider',
                { label: row ? text.resizeRow : text.resizeColumn, icon: row ? 'resizeRow' : 'resizeColumn', run: () => resize(axis) },
                { label: row ? text.hideRow : text.hideColumn, icon: 'hide', shortcut: keys(row ? '⌥⌘9' : '⌥⌘0'), run: () => hide(axis, true) },
                ...(lines.some(line => property(line)?.hidden) ? [{ label: row ? text.showRows : text.showColumns, icon: 'show' as const, run: () => hide(axis, false) }] : []),
                grouped ? { label: text.ungroup, icon: 'group', shortcut: '⌥⇧←', run: () => group(axis, false) } : { label: row ? text.groupRow : text.groupColumn, icon: 'group', shortcut: '⌥⇧→', run: () => group(axis, true) },
                'divider',
                ...from('sort'), ...from('filter'), 'divider', mergeEntry(), ...from('lock'), 'divider',
                ...from('dropdown'), ...from('fontSize'), ...from('conditional'), ...from('bookmark'), 'divider', ...from('history'),
            ];
        };
        contextMenu = (x, y) => menus.openAt(x, y, () => mode() === 'cell' ? cellEntries() : lineEntries(mode() as SheetAxis));
        filterMenu = (button, column) => menus.togglePanel(button, panel => {
            const sheet = host.sheet();
            const range = filterRange(sheet)!;
            const values = new Map<string, number[]>();
            const hidden = new Set<string>();
            const others = new Set<number>();
            for (let row = range.top + 1; row <= range.bottom; row++) {
                const cell = sheet.findRow(row)?.findCell(column);
                const shown = cell ? host.text(cell) : '';
                values.set(shown, [...values.get(shown) ?? [], row]);
            }
            // A value is off when all its rows are hidden; rows hidden by another column's filter stay hidden.
            for (const [value, rows] of values) {
                if (rows.every(row => sheet.findRow(row)?.hidden)) {
                    hidden.add(value);
                } else {
                    rows.filter(row => sheet.findRow(row)?.hidden).forEach(row => others.add(row));
                }
            }
            const order = document.createElement('div');
            order.className = 'office-sheet-row';
            order.append(officeButton(text.ascending, () => { menus.close(); sort(false, column); }), officeButton(text.descending, () => { menus.close(); sort(true, column); }));
            const list = document.createElement('div');
            list.className = 'office-sheet-checks';
            const boxes = Array.from(values.keys()).slice(0, 500).map(value => {
                const label = document.createElement('label');
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = !hidden.has(value);
                label.append(box, value || text.blank);
                list.append(label);
                return { value, box };
            });
            const every = document.createElement('label');
            const all = document.createElement('input');
            all.type = 'checkbox';
            all.checked = !hidden.size;
            all.onchange = () => boxes.forEach(({ box }) => { box.checked = all.checked; });
            every.append(all, text.selectAll);
            list.prepend(every);
            panel.append(heading(sheet.findRow(range.top)?.findCell(column)?.text || columnLabel(column)), order, list, primary(text.apply, () => {
                menus.close();
                focusGrid();
                const off = boxes.filter(({ box }) => !box.checked).flatMap(({ value }) => values.get(value)!);
                submit({ op: 'filter-rows', sheet: sheet.name, hidden: [...new Set([...others, ...off])] });
            }));
        });

        /** The menu cannot read the clipboard from this frame, so the host reads it; without permission, the cells copied here are pasted. */
        const pasteHere = (): void => {
            void host.paste(copiedHere => workbookRequest('clipboard', { copiedHere }).then(value => typeof value === 'string' && value ? value : undefined, () => undefined))
                .catch(error => { if (!(error instanceof Error) || error.message === 'There is nothing to paste.') { report(text.pasteHint); } });
        };
        formula.onfocus = () => begin(formula, formulaBox);
        scroller.addEventListener('dblclick', event => {
            const target = event.target as Element;
            if (target.closest('.office-grid-cell') && !target.closest('.office-cell-check, .office-cell-arrow, .office-cell-filter')) {
                inline();
            }
        });
        const shortcuts: Record<string, () => void> = {
            b: () => toggle('bold'), i: () => toggle('italic'), u: () => toggle('underline'), '\\': () => clear('format'), k: editLink,
            'shift+x': () => toggle('strikethrough'), 'shift+l': () => format({ alignment: 'left' }),
            'shift+e': () => format({ alignment: 'center' }), 'shift+r': () => format({ alignment: 'right' }),
            z: () => { void host.undo(false); }, 'shift+z': () => { void host.undo(true); }, y: () => { void host.undo(true); },
            x: () => host.copy(true), 'alt+KeyM': () => note.click(), 'alt+KeyL': () => copyLink('A1'),
            'alt+Equal': () => shift(isColumn() && !isRow() ? 'column' : 'row', 'before'), 'alt+Minus': () => shift(isColumn() && !isRow() ? 'column' : 'row', 'delete'),
            'alt+Digit9': () => hide('row', true), 'alt+Digit0': () => hide('column', true),
        };
        scroller.addEventListener('keydown', event => {
            if (event.isComposing) {
                return;
            }
            if (event.ctrlKey || event.metaKey) {
                // With Option, macOS types another character, so those shortcuts go by the physical key.
                const run = shortcuts[event.altKey ? `alt+${event.code}` : `${event.shiftKey ? 'shift+' : ''}${event.key.toLowerCase()}`];
                if (run) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    run();
                }
                return;
            }
            if (event.altKey) {
                if (event.shiftKey && mode() !== 'cell' && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    group(mode() as SheetAxis, event.key === 'ArrowRight');
                }
                return;
            }
            if (event.key === 'F11' && event.shiftKey) {
                event.preventDefault();
                addSheet();
                return;
            }
            if ((event.key === 'Delete' || event.key === 'Backspace') && host.removeDrawing()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
            if (event.key === 'Enter' || event.key === 'F2' || event.key.length === 1 || event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (event.key === 'Delete' || event.key === 'Backspace') {
                    clear('values');
                } else if ((event.key === ' ' || event.key === 'Enter') && choicesOf(host.sheet(), cellAddress(host.active()))?.checkbox) {
                    setCheck();
                } else {
                    inline(event.key.length === 1 ? event.key : undefined);
                }
            }
        }, true);
        scroller.addEventListener('paste', event => {
            const pasted = event.clipboardData?.getData('text/plain');
            if (pasted) {
                event.preventDefault();
                void host.paste(pasted).catch(() => undefined);
            }
        });

        // The toolbar. Each tool says from which width it shows; the rest is in "More".
        bold = iconButton('bold', `${labels.bold} (${keys('⌘B')})`);
        bold.onclick = () => toggle('bold');
        italic = iconButton('italic', `${labels.italic} (${keys('⌘I')})`);
        italic.onclick = () => toggle('italic');
        underline = iconButton('underline', `${text.underline} (${keys('⌘U')})`);
        underline.onclick = () => toggle('underline');
        const underlineMore = iconButton('chevron', text.moreStyles);
        underlineMore.classList.add('office-sheet-split');
        menuButton(underlineMore, underlineEntries);
        const wrapEntries = (): SheetMenuEntry[] => {
            const wrapped = !!cellOf()?.alignment?.wrapText;
            return [{ label: text.overflow, checked: !wrapped, run: () => format({ wrap: false }) }, { label: text.wrap, checked: wrapped, run: () => format({ wrap: true }) }];
        };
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
                { label: text.wrapping, icon: 'wrap', detail: alignment?.wrapText ? text.wrap : text.overflow, items: wrapEntries() },
            ];
        });
        const palette = (panel: HTMLElement, none: string, pick: (value: string) => void): void => {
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
            panel.append(officeButton(none, () => choose('none')), grid, custom);
        };
        const boxed = (icon: SheetIcon, title: string, none: string, key: 'color' | 'fill'): HTMLButtonElement => {
            const button = iconButton(icon, title);
            button.classList.add('office-sheet-boxed');
            button.setAttribute('aria-haspopup', 'dialog');
            button.onclick = () => menus.togglePanel(button, panel => palette(panel, none, value => format({ [key]: value })));
            return button;
        };
        const borders = menuButton(iconButton('borders', text.borders), borderEntries);
        const asker = (placeholder: string, prefix: string): SheetMenuField => ({ placeholder, submit: value => host.ask(`${prefix} ${value}`) });
        const conditional = menuButton(iconButton('conditional', text.conditional), conditionalEntries, asker(text.askRule, text.askRulePrefix));
        const chart = menuButton(iconButton('chart', text.insertChart), chartEntries, asker(text.askChart, text.askChartPrefix));
        const numbers = document.createElement('button');
        numbers.type = 'button';
        numbers.className = 'office-sheet-number';
        numbers.title = labels.number ?? '';
        numbers.setAttribute('aria-label', labels.number ?? '');
        numbers.append('123', sheetIcon('chevron', 12));
        menuButton(numbers, numberEntries, numberField);
        const dropdown = iconButton('dropdown', text.dropdown);
        dropdown.onclick = setChoice;
        const person = iconButton('person', text.person);
        person.onclick = setPerson;
        const date = iconButton('date', text.date);
        date.onclick = setDate;
        const checkbox = iconButton('checkbox', text.checkbox);
        checkbox.onclick = setChecks;
        const insertRow = menuButton(iconButton('rowAbove', text.insertRows, true), rowEntries);
        const insertColumn = menuButton(iconButton('columnLeft', text.insertColumns, true), columnEntries);
        const wrap = menuButton(iconButton('wrap', text.wrapping, true), wrapEntries);
        const filter = iconButton('filter', text.filter);
        filter.onclick = toggleFilter;
        const more = iconButton('more', text.more);
        const lines = [divider(), divider()];
        type Mode = 'cell' | 'row' | 'column';
        const parts: { readonly element: HTMLElement; readonly from: number; readonly modes?: readonly Mode[]; readonly entry?: () => SheetMenuEntry }[] = [
            { element: bold, from: 0 },
            { element: italic, from: 390, entry: () => styleEntries()[1] },
            { element: underline, from: 540, entry: () => underlineEntries()[0] },
            { element: underlineMore, from: 540, entry: () => underlineEntries()[1] },
            { element: align, from: 0 }, { element: lines[0], from: 0 },
            { element: boxed('textColor', text.textColor, text.defaultColor, 'color'), from: 0 }, { element: boxed('noFill', labels.fill ?? '', text.noFill, 'fill'), from: 0 },
            { element: borders, from: 390, entry: () => ({ label: text.borders, icon: 'borders', items: borderEntries() }) },
            { element: conditional, from: 390, entry: () => ({ label: text.conditional, icon: 'conditional', items: conditionalEntries() }) },
            { element: chart, from: 480, entry: () => ({ label: text.insertChart, icon: 'chart', items: chartEntries() }) },
            { element: lines[1], from: 0 }, { element: numbers, from: 0 },
            { element: dropdown, from: 590, modes: ['cell'] }, { element: person, from: 590, modes: ['cell'] }, { element: date, from: 590, modes: ['cell'] }, { element: checkbox, from: 590, modes: ['cell'] },
            { element: insertRow, from: 540, modes: ['row'] }, { element: insertColumn, from: 540, modes: ['column'] }, { element: wrap, from: 540, modes: ['row', 'column'] }, { element: filter, from: 540, modes: ['column'] },
        ];
        let width = viewport.clientWidth;
        const mode = (): Mode => isRow() && !isColumn() ? 'row' : isColumn() && !isRow() ? 'column' : 'cell';
        refresh = () => {
            const current = mode();
            for (const { element, from, modes } of parts) {
                element.hidden = width < from || (!!modes && !modes.includes(current));
            }
            ask.hidden = width >= 540 || width >= 390 && width < 440;
            filter.setAttribute('aria-pressed', String(!!filterRange(host.sheet())));
            lockMark.hidden = !protectedSheet();
        };
        menuButton(more, () => {
            const hidden = parts.filter(({ from, modes }) => width < from && (!modes || modes.includes(mode()))).flatMap(({ entry }) => entry?.() ?? []);
            const type: SheetMenuEntry[] = width < 590 && mode() === 'cell' ? [
                { label: text.checkbox, icon: 'checkbox', run: setChecks }, { label: text.dropdown, icon: 'dropdown', run: setChoice }, { label: text.person, icon: 'person', run: setPerson }, { label: text.date, icon: 'date', run: setDate }] : [];
            return [
                { label: text.insertRows, items: rowEntries() },
                { label: text.insertColumns, items: columnEntries() },
                'divider',
                ...hidden, ...(hidden.length ? ['divider' as const] : []),
                ...(type.length ? [{ label: text.cellType, icon: 'dropdown' as const, items: type }, 'divider' as const] : []),
                {
                    label: text.moreActions, items: [
                        { label: text.undo, shortcut: keys('⌘Z'), run: () => { void host.undo(false); } },
                        { label: text.redo, shortcut: keys('⇧⌘Z'), run: () => { void host.undo(true); } },
                        'divider',
                        { label: text.sort, icon: 'sort', items: [{ label: text.ascending, run: () => sort(false) }, { label: text.descending, run: () => sort(true) }] },
                        { label: filterRange(host.sheet()) ? text.removeFilter : text.filter, icon: 'filter', run: toggleFilter },
                        { label: text.freeze, icon: 'pin', items: freezeEntries() },
                        { label: text.link, icon: 'link', run: editLink },
                        { label: text.namedRanges, icon: 'bookmark', items: nameEntries() },
                        'divider',
                        { label: text.erase, icon: 'eraser', items: [{ label: text.contents, run: () => clear('values') }, { label: text.formatOnly, run: () => clear('format') }, { label: text.everything, run: () => clear('all') }] },
                        { label: text.deleteRows, icon: 'trash', run: () => shift('row', 'delete') },
                        { label: text.deleteColumns, icon: 'trash', run: () => shift('column', 'delete') },
                        'divider',
                        { label: text.history, icon: 'history', run: showHistory },
                    ],
                },
            ];
        });
        tools.append(...parts.map(({ element }) => element), more);
        const observer = new ResizeObserver(() => {
            width = viewport.clientWidth;
            refresh();
        });
        observer.observe(viewport);
        stop = () => observer.disconnect();
    } else {
        contextMenu = (x, y) => menus.openAt(x, y, () => [
            { label: text.askAgent, icon: 'ask', run: askSelection }, { label: text.copy, icon: 'copy', shortcut: keys('⌘C'), run: host.copy },
        ]);
    }
    const ask = iconButton('ask', labels.question);
    ask.classList.add('office-sheet-ask');
    const showTools = refresh;
    refresh = () => {
        showTools();
        showSave();
    };
    ask.setAttribute('aria-pressed', 'false');
    ask.onclick = () => {
        menus.close();
        askSelection();
    };
    function askSelection(): void {
        ask.setAttribute('aria-pressed', String(host.toggleAsk()));
    }
    tools.append(ask);
    viewport.append(tools);
    return {
        save: () => {
            if (host.draft()) {
                saveAs();
            } else if (editable) {
                report(text.savedAlready);
            }
        },
        texts: text, sync, renderTabs, status, point, report, refresh: () => refresh(), contextMenu: (x, y) => contextMenu(x, y), filterMenu: (button, column) => filterMenu(button, column),
        toggleCheck: setCheck, choiceMenu: button => menus.toggle(button, choiceEntries),
        dispose: () => {
            stop();
            clearTimeout(statusTimer);
            menus.dispose();
        },
    };
}
