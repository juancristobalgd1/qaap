// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { Workbook } from 'exceljs';
import { addOfficePager, startOfficeViewer } from './viewer';

const ROWS_PER_PAGE = 60;
const COLUMNS_PER_PAGE = 30;

function heading(text: string, scope: 'row' | 'col'): HTMLTableCellElement {
    const cell = document.createElement('th');
    cell.scope = scope;
    cell.textContent = text;
    return cell;
}

function columnLabel(index: number): string {
    let label = '';
    for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
        label = String.fromCharCode(65 + (value - 1) % 26) + label;
    }
    return label;
}

startOfficeViewer({
    async open(file, viewport, controls) {
        const workbook = new Workbook();
        await workbook.xlsx.load(file);
        const sheets = workbook.worksheets.filter(sheet => sheet.state === 'visible');
        if (!sheets.length) {
            throw new Error('No worksheets found');
        }
        const labels = document.getElementById('office-controls')?.dataset;
        const chooser = document.createElement('select');
        chooser.setAttribute('aria-label', labels?.sheets ?? '');
        for (const sheet of sheets) {
            chooser.add(new Option(sheet.name, String(sheet.id)));
        }
        const sheetControls = document.createElement('div');
        sheetControls.className = 'office-view-controls';
        controls.append(chooser, sheetControls);

        const showSheet = (): void => {
            const sheet = sheets[chooser.selectedIndex];
            let rowPage = 0;
            let colPage = 0;
            const render = (): void => {
                const firstRow = rowPage * ROWS_PER_PAGE + 1;
                const firstCol = colPage * COLUMNS_PER_PAGE + 1;
                const lastRow = Math.min(Math.max(1, sheet.rowCount), firstRow + ROWS_PER_PAGE - 1);
                const lastCol = Math.min(Math.max(1, sheet.columnCount), firstCol + COLUMNS_PER_PAGE - 1);
                const table = document.createElement('table');
                table.className = 'office-sheet';
                table.setAttribute('aria-label', sheet.name);
                const top = table.createTHead().insertRow();
                top.append(heading('', 'col'));
                for (let column = firstCol; column <= lastCol; column++) {
                    top.append(heading(columnLabel(column), 'col'));
                }
                const body = table.createTBody();
                for (let row = firstRow; row <= lastRow; row++) {
                    const line = body.insertRow();
                    line.append(heading(String(row), 'row'));
                    for (let column = firstCol; column <= lastCol; column++) {
                        const value = sheet.findRow(row)?.findCell(column);
                        const cell = line.insertCell();
                        cell.textContent = value?.text ?? '';
                        cell.title = value?.formula ? `=${value.formula}` : cell.textContent;
                    }
                }
                viewport.replaceChildren(table);
            };

            sheetControls.replaceChildren();
            if (sheet.rowCount > ROWS_PER_PAGE) {
                addOfficePager(sheetControls, Math.ceil(sheet.rowCount / ROWS_PER_PAGE), index => { rowPage = index; render(); });
            }
            if (sheet.columnCount > COLUMNS_PER_PAGE) {
                addOfficePager(sheetControls, Math.ceil(sheet.columnCount / COLUMNS_PER_PAGE), index => { colPage = index; render(); });
            }
            render();
        };

        chooser.addEventListener('change', showSheet);
        showSheet();
        return () => viewport.replaceChildren();
    },
});
