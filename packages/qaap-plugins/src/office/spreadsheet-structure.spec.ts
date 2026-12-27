// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import { Workbook, type Worksheet } from 'exceljs';
import JSZip = require('jszip');
import { applySpreadsheetEdit, editableWorkbook } from './spreadsheet-workbook';
import { formulaReferences, highlightOf, noteText, shiftFormula, type SpreadsheetUserEdit, translateFormula } from './spreadsheet-structure';

describe('spreadsheet structure', () => {
    const sheet = 'Data';
    let book: Workbook;
    beforeEach(() => {
        book = new Workbook();
        applySpreadsheetEdit(book, { op: 'create', sheet });
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'A1', values: [['Name', 'Value'], ['a', 1], ['b', 2], ['c', 3], ['Total', '=SUM(B2:B4)']] });
    });
    const data = (): Worksheet => book.getWorksheet(sheet)!;
    /** Saves and loads the workbook, as every edit in the viewer does. */
    const reload = async (): Promise<string[]> => {
        const bytes = await book.xlsx.writeBuffer();
        book = new Workbook();
        await book.xlsx.load(bytes);
        return Object.keys((await JSZip.loadAsync(bytes)).files);
    };

    it('translates relative references only, outside strings and names', () => {
        expect(translateFormula('SUM(A1:$B$2)+C$3&"A1"', 1, 1)).to.equal('SUM(B2:$B$2)+D$3&"A1"');
        expect(translateFormula("'Q1 B2'!A1*LOG10(B1)", 2, 0)).to.equal("'Q1 B2'!A3*LOG10(B3)");
        expect(translateFormula('A1', -1, 0)).to.equal('#REF!');
    });

    it('finds the references of a formula while it is typed', () => {
        expect(formulaReferences('=A13+B14').map(({ start, end }) => [start, end])).to.deep.equal([[1, 4], [5, 8]]);
        expect(formulaReferences("=SUM('My data'!$C$5:C9,")).to.deep.equal([{ start: 5, end: 22, sheet: 'My data', range: { top: 5, left: 3, bottom: 9, right: 3 } }]);
        expect(formulaReferences('A1')).to.deep.equal([]);
        expect(formulaReferences('="A1"&LOG10(')).to.deep.equal([]);
    });

    it('shifts references for the changed sheet only and cuts deleted ranges', () => {
        expect(shiftFormula('SUM(B2:B4)+Other!B4', true, 'Data', 'row', 3, 2)).to.equal('SUM(B2:B6)+Other!B4');
        expect(shiftFormula('Data!B4+B4', false, 'Data', 'row', 1, 1)).to.equal('Data!B5+B4');
        expect(shiftFormula('SUM(B2:B4)', true, 'Data', 'row', 3, -1)).to.equal('SUM(B2:B3)');
        expect(shiftFormula('SUM(B2:B4)', true, 'Data', 'row', 1, -9)).to.equal('SUM(#REF!)');
        expect(shiftFormula('$B$2', true, 'Data', 'column', 1, 1)).to.equal('$C$2');
    });

    it('inserts and deletes rows and columns with formulas, styles, merges, notes and heights', async () => {
        applySpreadsheetEdit(book, { op: 'format_cells', sheet, range: 'B5', format: { bold: true, border: 'all' } });
        data().mergeCells('A7:B7');
        data().getRow(5).height = 40;
        applySpreadsheetEdit(book, { op: 'note', sheet, cell: 'B5', text: 'Checked' });
        applySpreadsheetEdit(book, { op: 'shift', sheet, axis: 'row', at: 3, count: 2 });
        await reload();
        const total = data().getCell('B7');
        expect(total.formula).to.equal('SUM(B2:B6)');
        expect(total.result).to.equal(6);
        expect(total.font.bold).to.equal(true);
        expect(data().getRow(7).height).to.equal(40);
        expect(noteText(total)).to.equal('Checked');
        expect(noteText(data().getCell('B5'))).to.equal('');
        expect(data().getCell('B9').isMerged).to.equal(true);
        expect(data().getCell('B3').value).to.equal(null);
        applySpreadsheetEdit(book, { op: 'shift', sheet, axis: 'row', at: 3, count: -3 });
        expect(data().getCell('B4').formula).to.equal('SUM(B2:B3)');
        expect(data().getCell('B4').result).to.equal(4);
        applySpreadsheetEdit(book, { op: 'shift', sheet, axis: 'column', at: 1, count: 1 });
        await reload();
        expect(data().getCell('C4').formula).to.equal('SUM(C2:C3)');
        expect(data().getCell('C4').font.bold).to.equal(true);
        expect(data().getCell('B2').value).to.equal('a');
    });

    it('fills formulas, series and repeated text', () => {
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'C2', values: [['=B2*2']] });
        applySpreadsheetEdit(book, { op: 'fill', sheet, from: { top: 2, left: 3, bottom: 2, right: 3 }, to: { top: 2, left: 3, bottom: 4, right: 3 } });
        expect(data().getCell('C4').formula).to.equal('B4*2');
        expect(data().getCell('C4').result).to.equal(6);
        applySpreadsheetEdit(book, { op: 'fill', sheet, from: { top: 2, left: 1, bottom: 4, right: 2 }, to: { top: 2, left: 1, bottom: 8, right: 2 } });
        expect([6, 7, 8].map(row => data().getCell(row, 1).value)).to.deep.equal(['b', 'c', 'a']);
        expect(data().getCell('B8').value).to.equal(7);
    });

    it('keeps notes and highlights after saving, and the file stays editable', async () => {
        applySpreadsheetEdit(book, { op: 'note', sheet, cell: 'A2', text: 'Source' });
        applySpreadsheetEdit(book, { op: 'highlight', sheet, range: 'B2:B4', condition: 'greaterThan', value: '1', fill: '#ffe699' });
        applySpreadsheetEdit(book, { op: 'highlight', sheet, range: 'A2:A4', condition: 'containsText', value: 'C', fill: '#c6e0b4' });
        const entries = await reload();
        expect(editableWorkbook(entries, book)).to.equal(true);
        expect(editableWorkbook([...entries, 'xl/drawings/drawing1.xml'], book)).to.equal(false);
        expect(noteText(data().getCell('A2'))).to.equal('Source');
        expect(highlightOf(data(), data().getCell('B2'))).to.equal(undefined);
        expect(highlightOf(data(), data().getCell('B3'))?.fill).to.equal('FFFFE699');
        expect(highlightOf(data(), data().getCell('A4'))?.fill).to.equal('FFC6E0B4');
        await reload();
        applySpreadsheetEdit(book, { op: 'highlight', sheet, range: 'B3' });
        expect(highlightOf(data(), data().getCell('B4'))).to.equal(undefined);
        expect(highlightOf(data(), data().getCell('A4'))?.fill).to.equal('FFC6E0B4');
    });

    it('duplicates a sheet and refuses to delete one in use or the last one', async () => {
        applySpreadsheetEdit(book, { op: 'format_cells', sheet, range: 'A1:B1', format: { fill: '#1f3864', color: '#ffffff', width: 20 } });
        applySpreadsheetEdit(book, { op: 'sheet', sheet, action: 'duplicate', newName: 'Data (2)' });
        await reload();
        const copy = book.getWorksheet('Data (2)')!;
        expect(copy.getCell('B5').formula).to.equal('SUM(B2:B4)');
        expect(copy.getCell('A1').font.color?.argb?.toUpperCase()).to.equal('FFFFFFFF');
        expect(copy.getColumn(1).width).to.equal(20);
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'D1', values: [["='Data (2)'!B2"]] });
        const remove: SpreadsheetUserEdit = { op: 'sheet', sheet: 'Data (2)', action: 'delete' };
        expect(() => applySpreadsheetEdit(book, remove)).to.throw('formula');
        applySpreadsheetEdit(book, { op: 'write_cells', sheet, cell: 'D1', values: [[null]] });
        applySpreadsheetEdit(book, remove);
        expect(book.worksheets.map(item => item.name)).to.deep.equal([sheet]);
        expect(() => applySpreadsheetEdit(book, { op: 'sheet', sheet, action: 'delete' })).to.throw();
    });

    it('refuses to move cells when a whole column is referenced', () => {
        data().getCell('D1').value = { formula: 'SUM(B:B)' };
        expect(() => applySpreadsheetEdit(book, { op: 'shift', sheet, axis: 'row', at: 1, count: 1 })).to.throw('whole');
    });
});
