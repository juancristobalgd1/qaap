// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import { Workbook } from 'exceljs';
import JSZip = require('jszip');
import { parseSpreadsheetEdit } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { applySpreadsheetEdit, editableWorkbook, formattedNumber, loadSpreadsheet, spreadsheetDetail } from './spreadsheet-workbook';

describe('spreadsheet edits', () => {
    let book: Workbook;
    const sheet = 'Top 5 S&P 500';
    beforeEach(() => {
        book = new Workbook();
        applySpreadsheetEdit(book, { op: 'create', sheet });
    });

    it('reports the range error, corrects the formula and caches dependent cells after an edit and reload', async () => {
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'C5', values: [[1], [2], [3], [4], [5], ['=C5:C9']] });
        const target = book.worksheets[0].getCell('C10');
        expect(spreadsheetDetail(target)).to.deep.equal({ address: 'C10', formula: '=C5:C9', error: '#VALUE!', value: null });
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'C10', values: [['=SUM(C5:C9)'], ['=C10*2']] });
        expect(target.result).to.equal(15);
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'C5', values: [[10]] });
        applySpreadsheetEdit(book, { op: 'format_cells', sheet, range: 'C10:C11', format: { bold: true, numberFormat: '$#,##0.00', width: 18 } });
        const copy = new Workbook();
        await copy.xlsx.load(await book.xlsx.writeBuffer());
        const summary = copy.worksheets[0];
        expect(spreadsheetDetail(summary.getCell('C10'))).to.deep.equal({ address: 'C10', formula: '=SUM(C5:C9)', value: 24, numberFormat: '$#,##0.00' });
        expect(summary.getCell('C11').result).to.equal(48);
        expect(summary.getCell('C10').font.bold).to.equal(true);
        expect(summary.getColumn(3).width).to.equal(18);
        expect(formattedNumber(24, '$#,##0.00')).to.equal('$24.00');
    });

    it('opens the cell data from an openpyxl-style drawing without enabling destructive round trips', async () => {
        book.worksheets[0].getCell('C5').value = 'AAPL';
        const archive = await JSZip.loadAsync(await book.xlsx.writeBuffer());
        const drawing = '<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><oneCellAnchor/></wsDr>';
        archive.file('xl/drawings/drawing1.xml', drawing);
        archive.file('xl/drawings/_rels/drawing1.xml.rels',
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="chart" Target="/xl/charts/chart1.xml"/></Relationships>');
        const data = await archive.generateAsync({ type: 'arraybuffer' });
        const entries = Object.keys(archive.files);
        const opened = await loadSpreadsheet(data, entries);
        expect(opened.worksheets[0].getCell('C5').value).to.equal('AAPL');
        expect(editableWorkbook(entries, opened)).to.equal(false);
        expect(await (await JSZip.loadAsync(data)).file('xl/drawings/drawing1.xml')!.async('string')).to.equal(drawing);
    });

    it('handles forward references, cycles and arithmetic errors without evaluating external functions', () => {
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'A1', values: [['=B1+1', '=2*3', '=1/0', '=D1']] });
        const row = book.worksheets[0];
        expect(row.getCell('A1').result).to.equal(7);
        expect(spreadsheetDetail(row.getCell('C1')).error).to.equal('#DIV/0!');
        expect(spreadsheetDetail(row.getCell('D1')).error).to.equal('#REF!');
        expect(() => applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'D1', values: [['=WEBSERVICE("https://example.com")']] })).to.throw();
    });

    it('adds and renames a sheet without changing the existing cells', () => {
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'B3', values: [[0, false, 'AAPL']] });
        applySpreadsheetEdit(book, { op: 'manage_sheets', action: 'add', sheet: 'Notes' });
        applySpreadsheetEdit(book, { op: 'manage_sheets', action: 'rename', sheet: 'Notes', newName: 'Sources' });
        expect(book.worksheets.map(item => item.name)).to.deep.equal([sheet, 'Sources']);
        expect(book.worksheets[0].getCell('D3').value).to.equal('AAPL');
    });

    it('writes a title over a table in one edit and fits the columns to the data, not to the title', () => {
        const values = [['A long title for this whole table'], [], ['Company', 'Market value (USD)'], ['Alphabet Incorporated', 5023000]];
        expect(parseSpreadsheetEdit('write_cells', { sheet, cell: 'A1', values })).to.not.equal(undefined);
        const target = book.worksheets[0];
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'A1', values });
        expect(target.getColumn(1).width).to.be.within(21, 26);
        expect(target.getColumn(2).width).to.be.within(18, 22);
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'C1', values: [['A single typed text keeps the width']] });
        expect(target.getColumn(3).width).to.equal(undefined);
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'D4', values: [[123456789012]] });
        expect(target.getColumn(4).width).to.be.within(12, 15);
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'A3', values: [['Name'], ['x', 'y']] });
        expect(target.getCell('B3').value).to.equal('Market value (USD)');
    });

    it('refuses oversized or empty ranges, invalid styles and writes beyond Excel limits', () => {
        for (const values of [[], [[]], [[], []], [Array(2001).fill(0)], [[{ formula: 'A1' }]]]) {
            expect(parseSpreadsheetEdit('write_cells', { sheet, cell: 'A1', values })).to.equal(undefined);
        }
        expect(parseSpreadsheetEdit('format_cells', { sheet, range: 'C2', format: { fill: 'url(file)' } })).to.equal(undefined);
        expect(() => applySpreadsheetEdit(book, { op: 'format_cells', sheet, range: 'A1:Z9999', format: { bold: true } })).to.throw();
        expect(() => applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'XFD1', values: [[1, 2]] })).to.throw();
    });
});
