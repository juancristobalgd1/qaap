// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { Worksheet } from 'exceljs';
import type { SpreadsheetEdit, SpreadsheetFormat, SpreadsheetValue } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { QAAP_WORKBOOK_REQUEST } from '../common/qaap-office-apps';
import { cellAddress, type GridCell, type GridRange, parseCellAddress } from './spreadsheet-grid';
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
    edit(edit: SpreadsheetEdit): Promise<void>;
    ask(): void;
    hideMenu(): void;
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
    readonly status: HTMLElement;
}

export function installSpreadsheetEditor(viewport: HTMLElement, scroller: HTMLElement, chooser: HTMLSelectElement, host: EditorHost, editable: boolean): SpreadsheetEditor {
    const labels = officeLabels();
    const bar = document.createElement('div');
    bar.className = 'office-formula';
    const address = document.createElement('input');
    address.setAttribute('aria-label', labels.cell ?? '');
    const fx = document.createElement('i');
    fx.textContent = 'fx';
    const formula = document.createElement('input');
    formula.setAttribute('aria-label', labels.formula ?? '');
    formula.readOnly = !editable;
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    if (!editable) {
        status.textContent = labels.viewOnly ?? '';
    }
    bar.append(address, fx, formula, status);
    const footer = document.createElement('div');
    footer.className = 'office-sheet-footer';
    const tabs = document.createElement('div');
    tabs.className = 'office-sheet-tabs';
    viewport.classList.add('office-edit-grid');
    viewport.append(bar, footer);
    const submit = (edit: SpreadsheetEdit): void => {
        void host.edit(edit).catch(() => { status.textContent = labels.saveFailed ?? ''; });
    };
    const sync = (): void => {
        const position = host.active();
        const cell = host.sheet().findRow(position.row)?.findCell(position.column);
        if (document.activeElement !== address) {
            address.value = cellAddress(position);
        }
        if (document.activeElement !== formula) {
            formula.value = cell?.formula ? `=${cell.formula}` : cell?.text ?? '';
        }
    };
    const renderTabs = (): void => {
        tabs.replaceChildren(...Array.from(chooser.options, (option, index) => {
            const button = officeButton(option.text, () => {
                chooser.selectedIndex = index;
                chooser.dispatchEvent(new Event('change'));
            });
            button.setAttribute('aria-pressed', String(index === chooser.selectedIndex));
            return button;
        }));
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
    const begin = (field: HTMLInputElement, initial?: string): void => {
        const sheet = host.sheet().name;
        const cell = cellAddress(host.active());
        const original = formula.value;
        host.hideMenu();
        editing = true;
        field.value = initial ?? original;
        field.onkeydown = event => {
            event.stopPropagation();
            if (event.key === 'Enter' || event.key === 'Escape') {
                event.preventDefault();
                if (event.key === 'Escape') {
                    field.value = original;
                }
                scroller.focus({ preventScroll: true });
            }
        };
        field.onblur = () => {
            editing = false;
            if (field.value !== original) {
                submit({ op: 'write_cells', sheet, cell, values: [[inputValue(field.value)]] });
            }
            if (field !== formula) {
                field.remove();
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
        field.className = 'office-cell-entry';
        const rect = element.getBoundingClientRect();
        field.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${Math.max(145, rect.width)}px;height:${Math.max(26, rect.height)}px`;
        viewport.append(field);
        begin(field, initial);
        field.focus();
        if (initial === undefined) {
            field.select();
        } else {
            field.setSelectionRange(field.value.length, field.value.length);
        }
    };
    if (editable) {
        formula.onfocus = () => begin(formula);
        scroller.ondblclick = event => {
            if ((event.target as Element).closest('.office-grid-cell')) {
                inline();
            }
        };
        scroller.addEventListener('keydown', event => {
            if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) {
                return;
            }
            if (event.key === 'Enter' || event.key === 'F2' || event.key.length === 1 || event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (event.key === 'Delete' || event.key === 'Backspace') {
                    submit({ op: 'write_cells', sheet: host.sheet().name, cell: cellAddress(host.active()), values: [[null]] });
                } else {
                    inline(event.key.length === 1 ? event.key : undefined);
                }
            }
        }, true);
        const format = (style: SpreadsheetFormat): void => {
            const { top, bottom, left, right } = host.range();
            const range = `${cellAddress({ row: top, column: left })}:${cellAddress({ row: bottom, column: right })}`;
            submit({ op: 'format_cells', sheet: host.sheet().name, range, format: style });
        };
        const tools = document.createElement('div');
        tools.className = 'office-sheet-tools';
        const button = (text: string, title: string | undefined, action: () => void): HTMLButtonElement => {
            const item = officeButton(text, action);
            item.title = title ?? text;
            item.setAttribute('aria-label', item.title);
            return item;
        };
        for (const key of ['bold', 'italic'] as const) {
            tools.append(button(key === 'bold' ? 'B' : 'I', labels[key], () => {
                const { row, column } = host.active();
                format({ [key]: !host.sheet().findRow(row)?.findCell(column)?.font?.[key] });
            }));
        }
        for (const [alignment, icon] of [['left', '⇤'], ['center', '↔'], ['right', '⇥']] as const) {
            tools.append(button(icon, labels[alignment], () => format({ alignment })));
        }
        const fill = document.createElement('input');
        fill.type = 'color';
        fill.value = '#b7e5d4';
        fill.setAttribute('aria-label', labels.fill ?? '');
        fill.onchange = () => format({ fill: fill.value });
        const numbers = document.createElement('select');
        numbers.setAttribute('aria-label', labels.number ?? '');
        for (const [label, pattern] of [['123', 'General'], ['1,234.00', '#,##0.00'], ['12.3%', '0.0%'], ['$12.34', '$#,##0.00']]) {
            numbers.add(new Option(label, pattern));
        }
        numbers.onchange = () => format({ numberFormat: numbers.value });
        tools.append(fill, numbers, button(labels.ask ?? '?', labels.ask, host.ask));
        footer.append(tools);
        const add = button('+', labels.addSheet, () => {
            let index = 1;
            const names = Array.from(chooser.options, option => option.text.toLowerCase());
            while (names.includes(`sheet${index}`)) {
                index++;
            }
            submit({ op: 'manage_sheets', action: 'add', sheet: `Sheet${index}` });
        });
        footer.append(add);
    }
    footer.append(tabs);
    return { sync, renderTabs, status, editing: () => editing };
}
