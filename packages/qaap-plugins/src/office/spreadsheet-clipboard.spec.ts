// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import { Workbook, type Worksheet } from 'exceljs';
import { pasteArea, readCells, takeCells } from './spreadsheet-clipboard';
import { connectedSource } from './spreadsheet-data';
import { parseRange } from './spreadsheet-grid';
import { languageSeparators, localNumber, plainInput, setNumberStyle, typedValue } from './spreadsheet-typing';
import { applySpreadsheetEdit } from './spreadsheet-workbook';

describe('spreadsheet clipboard', () => {
    let book: Workbook;
    let sheet: Worksheet;
    const at = (text: string): NonNullable<ReturnType<typeof parseRange>> => parseRange(text)!;
    const copy = (range: string, target: string, cut = false, name = 'Data'): void =>
        applySpreadsheetEdit(book, { op: 'paste', sheet: name, target: at(target), source: takeCells(sheet, at(range), '', cut) });

    beforeEach(() => {
        book = new Workbook();
        sheet = book.addWorksheet('Data');
        book.addWorksheet('Other').getCell('A1').value = { formula: 'Data!B2+Data!A1', result: 0 };
        sheet.addRows([['Item', 'Price', 'Double'], ['Pen', 2, { formula: 'B2*2' }], ['Ink', 5, { formula: 'B3*$B$2' }]]);
        sheet.getCell('B2').numFmt = '$#,##0.00';
        sheet.getCell('C2').font = { bold: true };
    });

    it('copies formulas with their references moved, and the look of the cells', () => {
        copy('B2:C3', 'E5');
        expect(sheet.getCell('F5').formula).to.equal('E5*2');
        expect(sheet.getCell('F6').formula).to.equal('E6*$B$2');
        expect(sheet.getCell('F6').result).to.equal(10);
        expect(sheet.getCell('E5').numFmt).to.equal('$#,##0.00');
        expect(sheet.getCell('F5').font?.bold).to.equal(true);
    });

    it('fills a selection that holds whole copies, and pastes once in any other', () => {
        copy('B2', 'E1:F2');
        expect(['E1', 'F1', 'E2', 'F2'].map(cell => sheet.getCell(cell).value)).to.deep.equal([2, 2, 2, 2]);
        const source = takeCells(sheet, at('B2:B3'), '', false);
        expect(pasteArea(at('H1:H4'), source)).to.deep.equal(at('H1:H4'));
        expect(pasteArea(at('H1:H3'), source)).to.deep.equal(at('H1:H2'));
    });

    it('moves cut cells, and every formula follows them', () => {
        copy('B2:C2', 'B7', true);
        expect(sheet.getCell('B2').value).to.equal(null);
        expect(sheet.getCell('B7').value).to.equal(2);
        expect(sheet.getCell('C7').formula).to.equal('B7*2');
        expect(sheet.getCell('C3').formula).to.equal('B3*$B$7');
        expect(sheet.getCell('C3').result).to.equal(10);
        expect(book.getWorksheet('Other')!.getCell('A1').formula).to.equal('Data!B7+Data!A1');
    });

    it('moves cut cells to another sheet', () => {
        copy('C2', 'D4', true, 'Other');
        expect(book.getWorksheet('Other')!.getCell('D4').formula).to.equal("'Data'!B2*2");
        expect(book.getWorksheet('Other')!.getCell('D4').result).to.equal(4);
        copy('B2', 'A5', true, 'Other');
        expect(book.getWorksheet('Other')!.getCell('D4').formula).to.equal('A5*2');
        expect(sheet.getCell('C3').formula).to.equal("B3*'Other'!$A$5");
    });

    it('keeps the result Excel gave to a formula this engine lacks, while it reads the same cells', () => {
        sheet.getCell('D2').value = { formula: 'ODDPRICE(B2,B3)', result: 42 };
        sheet.getCell('D3').value = { formula: 'ODDPRICE($B$2,$B$3)', result: 43 };
        sheet.getCell('E2').value = { formula: 'D2+1', result: 43 };
        copy('D3', 'G3');
        expect(sheet.getCell('G3').result).to.equal(43);
        copy('D2', 'G5');
        expect(sheet.getCell('G5').formula).to.equal('ODDPRICE(E5,E6)');
        expect(sheet.getCell('G5').result).to.equal(undefined);
        copy('D2', 'H8', true);
        expect(sheet.getCell('H8').result).to.equal(42);
        expect(sheet.getCell('E2').formula).to.equal('H8+1');
        expect(sheet.getCell('E2').result).to.equal(43);
    });

    it('keeps merged blocks and refuses to break one', () => {
        sheet.mergeCells('A5:B5');
        copy('A5:B5', 'D8');
        expect(sheet.getCell('E8').isMerged).to.equal(true);
        expect(() => copy('B2:B3', 'B4')).to.throw('merged block');
    });

    it('reads text of other programs: numbers, money, quotes and formulas', () => {
        applySpreadsheetEdit(book, { op: 'paste', sheet: 'Data', target: at('E1'), source: readCells('Name\t$1,234.50\r\n"two\nlines"\t12%\n=1+1\t007\n') });
        expect(sheet.getCell('F1').value).to.equal(1234.5);
        expect(sheet.getCell('F1').numFmt).to.equal('$#,##0.00');
        expect(sheet.getCell('E2').value).to.equal('two\nlines');
        expect([sheet.getCell('F2').value, sheet.getCell('F2').numFmt]).to.deep.equal([0.12, '0%']);
        expect(sheet.getCell('E3').result).to.equal(2);
        expect(sheet.getCell('F3').value).to.equal('007');
        expect(() => applySpreadsheetEdit(book, { op: 'paste', sheet: 'Data', target: at('E1'), source: readCells('=WEBSERVICE("https://x.test")') })).to.throw('Unsupported');
    });

    it('refreshes a connected sheet without touching what is beside its data', () => {
        const load = (values: string[][]): void => applySpreadsheetEdit(book, { op: 'import', sheet: 'sales', values, source: 'data/sales.csv' });
        load([['Month', 'Total'], ['2026-01-31', '10'], ['Feb', '20']]);
        const target = book.getWorksheet('sales')!;
        expect(connectedSource(target)?.file).to.equal('data/sales.csv');
        target.getCell('C2').value = { formula: 'B2*2' };
        target.getCell('B2').font = { bold: true };
        load([['Month', 'Total'], ['Jan', '15']]);
        expect(target.getCell('B2').value).to.equal(15);
        expect(target.getCell('B2').font?.bold).to.equal(true);
        expect(target.getCell('A3').value).to.equal(null);
        expect(target.getCell('C2').result).to.equal(30);
        expect(() => load([['Month', 'Total', 'New'], ['Jan', '1', '2']])).to.throw('cover other cells');
        expect(() => applySpreadsheetEdit(book, { op: 'import', sheet: 'Data', values: [['x']] })).to.throw('already exists');
    });
});

describe('typed spreadsheet values', () => {
    afterEach(() => setNumberStyle('auto'));

    it('understands numbers, percentages, money, dates and times', () => {
        setNumberStyle('point');
        expect(typedValue('1,234.5')).to.deep.equal({ value: 1234.5, numberFormat: '#,##0.00' });
        expect(typedValue('-12.5%')).to.deep.equal({ value: -0.125, numberFormat: '0.00%' });
        expect(typedValue('€20')).to.deep.equal({ value: 20, numberFormat: '[$€]#,##0' });
        expect(typedValue('2026-12-28')).to.deep.equal({ value: 46384, numberFormat: 'yyyy-mm-dd' });
        expect(typedValue('14:30').numberFormat).to.equal('hh:mm');
        for (const text of ['007', '1,5', '2026-02-31', '1.2.3', '+34 600', 'A1', '12-']) {
            expect(typedValue(text).value, text).to.equal(text);
        }
        expect(plainInput('$5')).to.equal('$5');
    });

    it('reads and shows numbers with a decimal comma', () => {
        setNumberStyle('comma');
        expect(typedValue('1.234,5').value).to.equal(1234.5);
        expect(typedValue('1234,5').value).to.equal(1234.5);
        expect(typedValue('1.5').value).to.equal(1.5);
        expect(localNumber('$49,803.00')).to.equal('$49.803,00');
        expect(languageSeparators('es')).to.deep.equal({ decimal: ',', group: '.' });
        expect(languageSeparators('en-US')).to.deep.equal({ decimal: '.', group: ',' });
    });
});
