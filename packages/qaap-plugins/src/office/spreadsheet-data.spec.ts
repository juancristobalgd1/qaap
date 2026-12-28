// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import { Workbook, type Worksheet } from 'exceljs';
import { CHART_KINDS, drawingsOf, sparklinesOf } from './spreadsheet-chart';
import { chartSeries, choicesOf, filterRange, hasHeader, isProtected, lineGroups, namedRanges, parseCsv, regionAround } from './spreadsheet-data';
import { openWorkbook, saveWorkbook } from './spreadsheet-package';
import { noteText, scaleOf } from './spreadsheet-structure';
import { applySpreadsheetEdit, editableWorkbook, type SheetEdit } from './spreadsheet-workbook';

describe('spreadsheet data tools', () => {
    const sheet = 'Data';
    let book: Workbook;
    const data = (name = sheet): Worksheet => book.getWorksheet(name)!;
    const edit = (change: SheetEdit): void => applySpreadsheetEdit(book, change);
    const reload = async (): Promise<void> => {
        const opened = await openWorkbook(await saveWorkbook(book));
        expect(editableWorkbook(opened.entries)).to.equal(true);
        book = opened.book;
    };
    const column = (index: number, top: number, bottom: number): unknown[] => Array.from({ length: bottom - top + 1 }, (_, row) => data().getCell(top + row, index).value);
    beforeEach(() => {
        book = new Workbook();
        edit({ op: 'create', sheet });
        edit({ op: 'write_cells', sheet, cell: 'A1', values: [['Region', 'Units', 'Double'], ['North', 5, '=B2*2'], ['South', 1, '=B3*2'], ['North', 3, '=B4*2']] });
    });

    it('calculates the functions the engine lacks', () => {
        const cases: [string, unknown][] = [['=MIN(B2:B4)', 1], ['=MAX(B2:B4)', 5], ['=COUNTA(A1:A4)', 4], ['=MEDIAN(B2:B4)', 3], ['=LARGE(B2:B4,2)', 3], ['=RANK(B4,B2:B4)', 2],
            ['=SUMIFS(B2:B4,A2:A4,"North",B2:B4,">3")', 5], ['=COUNTIFS(A2:A4,"n*")', 2], ['=AVERAGEIFS(B2:B4,A2:A4,"North")', 4], ['=INDEX(B2:B4,MATCH("South",A2:A4,0))', 1],
            ['=XLOOKUP("South",A2:A4,B2:B4)', 1], ['=XLOOKUP("East",A2:A4,B2:B4,"none")', 'none'], ['=LEN(A2)', 5], ['=UPPER(A2)', 'NORTH'], ['=SUBSTITUTE("a-b-c","-","+")', 'a+b+c'],
            ['=TEXTJOIN(", ",TRUE,A2:A4)', 'North, South, North'], ['=ROUND(STDEV(B2:B4),2)', 2], ['=VALUE("1,200")', 1200], ['=VLOOKUP("South",A2:B4,2,FALSE)', 1], ['=MIN(-2,-5)', -5],
            ['=SUM(B2:B4,1,"2",TRUE)', 13], ['=SUM(A1:B4)', 9], ['=AVERAGE(B2:B4)', 3]];
        edit({ op: 'write_cells', sheet, cell: 'F1', values: cases.map(([formula]) => [formula]) });
        expect(cases.map((_item, row) => data().getCell(row + 1, 6).result)).to.deep.equal(cases.map(([, value]) => value));
    });

    it('keeps the saved result of a formula it cannot calculate and refuses a new one', () => {
        data().getCell('E1').value = { formula: 'LET(x,1,x)', result: 42 };
        edit({ op: 'write_cells', sheet, cell: 'E2', values: [['=E1+1']] });
        expect(data().getCell('E1').result).to.equal(42);
        expect(data().getCell('E2').result).to.equal(43);
        expect(() => edit({ op: 'write_cells', sheet, cell: 'E3', values: [['=LET(x,1,x)']] })).to.throw();
    });

    it('stores every chart type, moves it with its rows and deletes it', async () => {
        edit({ op: 'write_cells', sheet, cell: 'A5', values: [['Total', '=SUM(B2:B4)', null]] });
        const range = 'A1:C5';
        const anchor = { fromRow: 7, fromColumn: 1, fromX: 0, fromY: 0, toRow: 20, toColumn: 6, toX: 0, toY: 0 };
        for (const kind of CHART_KINDS) {
            edit({ op: 'chart', sheet, range, kind, title: `A & B <${kind}>`, anchor });
        }
        await reload();
        const drawings = drawingsOf(data());
        expect(drawings.map(item => item.chart?.kind)).to.deep.equal(CHART_KINDS);
        expect(drawings[0].chart?.title).to.equal('A & B <column>');
        expect(drawings[0].anchor).to.deep.equal(anchor);
        expect(drawings[0].chart?.series).to.have.lengthOf(2);
        expect(drawings[0].chart?.series[0].values?.range).to.deep.equal({ top: 2, left: 2, bottom: 4, right: 2 });
        edit({ op: 'shift', sheet, axis: 'row', at: 2, count: 1 });
        edit({ op: 'drawing', sheet, index: 0, anchor: { ...anchor, fromColumn: 3 } });
        edit({ op: 'drawing', sheet, index: 1 });
        edit({ op: 'sheet', sheet, action: 'duplicate', newName: 'Copy' });
        await reload();
        expect(drawingsOf(data())).to.have.lengthOf(CHART_KINDS.length - 1);
        expect(drawingsOf(data())[0].anchor.fromColumn).to.equal(3);
        expect(drawingsOf(data())[0].chart?.series[0].values?.range.top).to.equal(3);
        expect(drawingsOf(data('Copy'))[0].chart?.series[0].values?.sheet).to.equal('Copy');
        expect(drawingsOf(data())[0].chart?.series[0].values?.sheet).to.equal(sheet);
    });

    it('keeps sparklines, and removes one', async () => {
        edit({ op: 'sparkline', sheet, cell: 'D2', range: 'B2:C2' });
        edit({ op: 'sparkline', sheet, cell: 'D3', range: 'B3:C3', column: true });
        await reload();
        expect(sparklinesOf(data()).map(({ cell, column: bars }) => [cell, bars])).to.deep.equal([['D2', false], ['D3', true]]);
        edit({ op: 'sparkline', sheet, cell: 'D2' });
        await reload();
        expect(sparklinesOf(data()).map(item => item.cell)).to.deep.equal(['D3']);
    });

    it('offers checkboxes and lists that survive saving and moving', async () => {
        edit({ op: 'choice', sheet, range: 'D2:D3', kind: 'checkbox' });
        edit({ op: 'choice', sheet, range: 'E2', kind: 'list', options: ['Open', ' Done '] });
        edit({ op: 'shift', sheet, axis: 'row', at: 1, count: 1 });
        await reload();
        expect(choicesOf(data(), 'D4')).to.deep.equal({ checkbox: true, options: [] });
        expect(data().getCell('D4').value).to.equal(false);
        expect(choicesOf(data(), 'E3')?.options).to.deep.equal(['Open', 'Done']);
        expect(choicesOf(data(), 'D2')).to.equal(undefined);
        expect(() => edit({ op: 'choice', sheet, range: 'E2', kind: 'list', options: ['a,b'] })).to.throw();
    });

    it('sorts the rows under a header and keeps each row formula on its own row', () => {
        edit({ op: 'sort', sheet, range: 'A1:C4', column: 2, descending: true });
        expect(column(2, 1, 4)).to.deep.equal(['Units', 5, 3, 1]);
        expect(column(1, 2, 4)).to.deep.equal(['North', 'North', 'South']);
        expect(data().getCell('C4').formula).to.equal('B4*2');
        expect(data().getCell('C4').result).to.equal(2);
    });

    it('takes notes and lists along when it sorts', () => {
        edit({ op: 'note', sheet, cell: 'A2', text: 'First' });
        edit({ op: 'choice', sheet, range: 'D3', kind: 'list', options: ['x'] });
        edit({ op: 'sort', sheet, range: 'A1:D4', column: 2, descending: false });
        expect(column(2, 2, 4)).to.deep.equal([1, 3, 5]);
        expect([2, 3, 4].map(row => noteText(data().getCell(row, 1)))).to.deep.equal(['', '', 'First']);
        expect([2, 3, 4].map(row => choicesOf(data(), `D${row}`)?.options)).to.deep.equal([['x'], undefined, undefined]);
    });

    it('spreads an imported error value to the formulas that use it', () => {
        data().getCell('B3').value = { error: '#N/A' };
        edit({ op: 'write_cells', sheet, cell: 'F1', values: [['=B3'], ['=SUM(B2:B4)'], ['=MAX(B2:B4)'], ['=IFERROR(B3,0)']] });
        expect([1, 2, 3].map(row => data().getCell(row, 6).result)).to.deep.equal([{ error: '#N/A' }, { error: '#N/A' }, { error: '#N/A' }]);
        expect(data().getCell('F4').result).to.equal(0);
    });

    it('filters rows, freezes, hides grid lines and names a range', async () => {
        edit({ op: 'filter', sheet, range: 'A1:C4' });
        edit({ op: 'filter-rows', sheet, hidden: [3] });
        edit({ op: 'freeze', sheet, rows: 1, columns: 1 });
        edit({ op: 'gridlines', sheet, show: false });
        edit({ op: 'name', sheet, range: 'B2:B4', name: 'units' });
        await reload();
        expect(filterRange(data())).to.deep.equal({ top: 1, left: 1, bottom: 4, right: 3 });
        expect(data().getRow(3).hidden).to.equal(true);
        expect(data().views[0]).to.deep.include({ state: 'frozen', xSplit: 1, ySplit: 1, showGridLines: false });
        edit({ op: 'write_cells', sheet, cell: 'E1', values: [['=SUM(units)']] });
        expect(data().getCell('E1').result).to.equal(9);
        edit({ op: 'shift', sheet, axis: 'row', at: 2, count: 1 });
        expect(namedRanges(book)).to.deep.equal([{ name: 'units', sheet, range: { top: 3, left: 2, bottom: 5, right: 2 } }]);
        expect(filterRange(data())?.bottom).to.equal(5);
        edit({ op: 'filter', sheet });
        expect(data().getRow(4).hidden).to.equal(false);
        expect(() => edit({ op: 'name', sheet, range: 'A1', name: 'B2' })).to.throw();
    });

    it('protects a sheet or some cells, and stops the edits that would change them', async () => {
        edit({ op: 'protect', sheet, on: true, range: 'A1:C1' });
        await reload();
        expect(isProtected(data())).to.equal(true);
        expect(() => edit({ op: 'write_cells', sheet, cell: 'A1', values: [['x']] })).to.throw('protected');
        expect(() => edit({ op: 'shift', sheet, axis: 'row', at: 1, count: 1 })).to.throw('protected');
        edit({ op: 'write_cells', sheet, cell: 'B2', values: [[9]] });
        expect(data().getCell('C2').result).to.equal(18);
        edit({ op: 'protect', sheet, on: false });
        edit({ op: 'write_cells', sheet, cell: 'A1', values: [['x']] });
        await reload();
        expect(isProtected(data())).to.equal(false);
    });

    it('draws color scales and data bars from the values of their range', async () => {
        edit({ op: 'scale', sheet, range: 'B2:B4', kind: 'colors', colors: ['#ffffff', '#000000'] });
        edit({ op: 'scale', sheet, range: 'C2:C4', kind: 'bars', colors: ['#4a86e8'] });
        await reload();
        expect(scaleOf(data(), data().getCell('B3'))?.fill?.toLowerCase()).to.equal('ffffff');
        expect(scaleOf(data(), data().getCell('B4'))?.fill).to.equal('808080');
        expect(scaleOf(data(), data().getCell('C2'))?.bar).to.equal(1);
        expect(scaleOf(data(), data().getCell('C3'))?.bar).to.be.closeTo(0.2, 0.001);
    });

    it('moves rows and columns with their formulas, notes, lists and size', async () => {
        edit({ op: 'note', sheet, cell: 'A3', text: 'Second' });
        edit({ op: 'choice', sheet, range: 'D3', kind: 'checkbox' });
        edit({ op: 'size', sheet, axis: 'row', first: 3, last: 3, pixels: 60 });
        edit({ op: 'write_cells', sheet, cell: 'F1', values: [['=B3'], ['=SUM(B2:B4)']] });
        edit({ op: 'move', sheet, axis: 'row', first: 3, last: 3, by: -1 });
        await reload();
        expect(column(1, 1, 4)).to.deep.equal(['Region', 'South', 'North', 'North']);
        expect(data().getCell('C2').formula).to.equal('B2*2');
        expect(data().getCell('F1').formula).to.equal('B2');
        expect(data().getCell('F1').result).to.equal(1);
        expect(data().getCell('F2').formula ?? data().getCell('F3').formula).to.equal('SUM(B2:B4)');
        expect(data().getRow(2).height).to.equal(45);
        expect(choicesOf(data(), 'D2')?.checkbox).to.equal(true);
        expect(choicesOf(data(), 'D3')).to.equal(undefined);
        edit({ op: 'move', sheet, axis: 'column', first: 1, last: 1, by: 1 });
        expect(data().getCell('C2').formula).to.equal('A2*2');
        expect(data().getCell('C2').result).to.equal(2);
        expect(() => edit({ op: 'move', sheet, axis: 'row', first: 1, last: 1, by: -1 })).to.throw();
    });

    it('hides, groups and merges', async () => {
        edit({ op: 'group', sheet, axis: 'row', first: 2, last: 3, on: true });
        edit({ op: 'hide', sheet, axis: 'row', first: 2, last: 3, hidden: true });
        edit({ op: 'hide', sheet, axis: 'column', first: 2, last: 2, hidden: true });
        edit({ op: 'merge', sheet, range: 'E1:F2', on: true });
        await reload();
        expect(lineGroups(data(), 'row')).to.deep.equal([{ first: 2, last: 3, folded: true }]);
        expect(data().getColumn(2).hidden).to.equal(true);
        expect(data().getCell('F2').isMerged).to.equal(true);
        edit({ op: 'group', sheet, axis: 'row', first: 2, last: 3, on: false });
        edit({ op: 'merge', sheet, range: 'E1', on: false });
        expect(lineGroups(data(), 'row')).to.deep.equal([]);
        expect(data().getRow(2).hidden).to.equal(false);
        expect(data().getCell('F2').isMerged).to.equal(false);
    });

    it('draws borders by side', () => {
        edit({ op: 'border', sheet, range: 'A1:B2', side: 'inner', color: '#c00000', style: 'medium' });
        expect(data().getCell('A1').border).to.have.all.keys('right', 'bottom');
        expect(data().getCell('A1').border.right).to.deep.equal({ style: 'medium', color: { argb: 'FFC00000' } });
        edit({ op: 'border', sheet, range: 'A1:B2', side: 'left', color: '#000000', style: 'thin' });
        expect(data().getCell('A2').border).to.include.keys('left');
        expect(data().getCell('B2').border).to.not.include.keys('bottom');
    });

    it('builds a live summary, resizes, links and erases', async () => {
        edit({ op: 'summary', sheet, range: 'A1:B4', group: 1, value: 2, measure: 'sum', newName: 'By region', total: 'Total' });
        const summary = data('By region');
        expect([2, 3, 4].map(row => [summary.getCell(row, 1).value, summary.getCell(row, 2).result])).to.deep.equal([['North', 8], ['South', 1], ['Total', 9]]);
        edit({ op: 'write_cells', sheet, cell: 'B3', values: [[10]] });
        expect(data('By region').getCell('B3').result).to.equal(10);
        edit({ op: 'size', sheet, axis: 'row', first: 5, last: 5, pixels: 57 });
        edit({ op: 'size', sheet, axis: 'column', first: 1, last: 1, pixels: 153 });
        edit({ op: 'link', sheet, cell: 'A2', text: 'Site', url: 'https://example.com/a' });
        await reload();
        expect(data().getRow(5).height).to.equal(42.75);
        expect(data().getColumn(1).width).to.equal(20);
        expect(data().getCell('A2').hyperlink).to.equal('https://example.com/a');
        expect(() => edit({ op: 'link', sheet, cell: 'A2', text: '', url: 'javascript:alert(1)' })).to.throw();
        edit({ op: 'erase', sheet, range: 'A2', what: 'all' });
        expect(data().getCell('A2').value).to.equal(null);
    });

    it('finds the table around a cell, its header and its chart columns', () => {
        edit({ op: 'write_cells', sheet, cell: 'E8', values: [['A title'], ['Item', 'Cost'], ['x', 1], ['Total', 1]] });
        const range = regionAround(data(), { top: 10, left: 6, bottom: 10, right: 6 });
        expect(range).to.deep.equal({ top: 9, left: 5, bottom: 11, right: 6 });
        expect(hasHeader(data(), range)).to.equal(true);
        expect(chartSeries(data(), range, 'column')[0].values?.range).to.deep.equal({ top: 10, left: 6, bottom: 10, right: 6 });
        expect(() => chartSeries(data(), { top: 2, left: 1, bottom: 4, right: 1 }, 'column')).to.throw();
    });

    it('reads CSV with quotes, line breaks and other separators', () => {
        expect(parseCsv('\uFEFFa,"b, ""c""",d\r\n1,"x\ny",\r\n')).to.deep.equal([['a', 'b, "c"', 'd'], ['1', 'x\ny', '']]);
        expect(parseCsv('a;b\n1,5;2')).to.deep.equal([['a', 'b'], ['1,5', '2']]);
    });
});
