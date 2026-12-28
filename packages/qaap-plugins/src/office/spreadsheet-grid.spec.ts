// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    cellAddress, clipBox, fillTarget, columnLabel, extentFor, GridAxis, GridMerges, GRID_GROW_ROWS, growExtent, initialExtent, mergedFrame, parseCellAddress,
    parseRange, rangeBetween, rangeText, selectionLabel, spillWidth, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS, visibleIndexes,
} from './spreadsheet-grid';

describe('spreadsheet-grid', () => {

    describe('A1 names', () => {
        it('labels columns the way Excel does, including the two-letter and last columns', () => {
            expect(columnLabel(1)).to.equal('A');
            expect(columnLabel(26)).to.equal('Z');
            expect(columnLabel(27)).to.equal('AA');
            expect(columnLabel(52)).to.equal('AZ');
            expect(columnLabel(702)).to.equal('ZZ');
            expect(columnLabel(703)).to.equal('AAA');
            expect(columnLabel(SPREADSHEET_MAX_COLUMNS)).to.equal('XFD');
        });

        it('names cells with a column label and a row number', () => {
            expect(cellAddress({ row: 20, column: 2 })).to.equal('B20');
            expect(cellAddress({ row: SPREADSHEET_MAX_ROWS, column: SPREADSHEET_MAX_COLUMNS })).to.equal('XFD1048576');
        });

        it('parses references inside the sheet limits only', () => {
            expect(parseCellAddress('B20')).to.deep.equal({ row: 20, column: 2 });
            expect(parseCellAddress('xfd16384')).to.deep.equal({ row: 16384, column: SPREADSHEET_MAX_COLUMNS });
            expect(parseCellAddress('XFE1')).to.be.undefined;
            expect(parseCellAddress('A0')).to.be.undefined;
            expect(parseCellAddress('A1048577')).to.be.undefined;
            expect(parseCellAddress('12')).to.be.undefined;
        });

        it('parses ranges and normalises their corners', () => {
            expect(parseRange('B2:D5')).to.deep.equal({ top: 2, left: 2, bottom: 5, right: 4 });
            expect(parseRange('D5:B2')).to.deep.equal({ top: 2, left: 2, bottom: 5, right: 4 });
            expect(parseRange('C3')).to.deep.equal({ top: 3, left: 3, bottom: 3, right: 3 });
            expect(parseRange('A1:nonsense')).to.be.undefined;
        });
    });

    it('grows a fill along one axis and keeps its source inside', () => {
        const from = { top: 5, left: 2, bottom: 6, right: 2 };
        expect(fillTarget(from, { row: 9, column: 3 })).to.deep.equal({ top: 5, left: 2, bottom: 9, right: 2 });
        expect(fillTarget(from, { row: 6, column: 5 })).to.deep.equal({ top: 5, left: 2, bottom: 6, right: 5 });
        expect(fillTarget(from, { row: 5, column: 2 })).to.deep.equal(from);
    });

    it('runs a long text over the empty cells to its right only', () => {
        const axis = new GridAxis(new Float64Array([50, 60, 0, 70]), 40);
        expect(spillWidth(1, 5, axis, () => true)).to.equal(170);
        expect(spillWidth(1, 5, axis, column => column !== 4)).to.equal(60);
        expect(spillWidth(1, 5, axis, () => false)).to.equal(0);
        expect(spillWidth(2, 2, axis, () => true)).to.equal(0);
    });

    describe('menu label and copy text', () => {
        it('labels a single cell and a range with the sheet name', () => {
            expect(selectionLabel('Sheet1', { top: 20, left: 2, bottom: 20, right: 2 })).to.equal('Sheet1 · B20');
            expect(selectionLabel('Sheet1', rangeBetween({ row: 5, column: 3 }, { row: 1, column: 1 }))).to.equal('Sheet1 · A1:C5');
        });

        it('copies a range as tab-separated rows and stops at the cell cap', () => {
            const values: Record<string, string> = { '1:1': 'a', '1:2': 'b\tc', '2:1': 'd', '2:2': 'e' };
            const valueAt = (cell: { row: number; column: number }): string => values[`${cell.row}:${cell.column}`] ?? '';
            const range = { top: 1, left: 1, bottom: 2, right: 2 };
            expect(rangeText(range, valueAt, 400)).to.equal('a\tb c\nd\te');
            expect(rangeText(range, valueAt, 3)).to.equal('a\tb c\nd');
        });
    });

    describe('axis sizes', () => {
        // Row 2 is hidden (size 0); rows beyond the four stored ones use the default size of 15.
        const axis = new GridAxis(Float64Array.from([10, 0, 20]), 15);

        it('gives offsets and sizes with hidden and default-sized indexes', () => {
            expect(axis.size(1)).to.equal(10);
            expect(axis.size(2)).to.equal(0);
            expect(axis.size(9)).to.equal(15);
            expect(axis.offset(1)).to.equal(0);
            expect(axis.offset(2)).to.equal(10);
            expect(axis.offset(3)).to.equal(10);
            expect(axis.offset(4)).to.equal(30);
            expect(axis.offset(5)).to.equal(45);
        });

        it('finds the index under a position, skipping hidden indexes', () => {
            expect(axis.at(0)).to.equal(1);
            expect(axis.at(9)).to.equal(1);
            expect(axis.at(10)).to.equal(3);
            expect(axis.at(29.9)).to.equal(3);
            expect(axis.at(30)).to.equal(4);
            expect(axis.at(45)).to.equal(5);
        });

        it('keeps position lookups exact far down a sheet with only default rows', () => {
            const empty = new GridAxis(new Float64Array(0), 20);
            expect(empty.at(0)).to.equal(1);
            expect(empty.at(1000)).to.equal(51);
            expect(empty.offset(51)).to.equal(1000);
        });
    });

    describe('visible window', () => {
        it('returns the rows under a scroll offset with variable sizes, plus overscan', () => {
            const axis = new GridAxis(Float64Array.from([10, 40, 10, 10, 10, 10]), 20);
            // Scrolled to 45px, 60px tall: row 2 (10..50) is the first visible row and the window ends at 105px (row 7); overscan 4 widens both ends.
            expect(visibleIndexes(axis, 1000, 45, 60)).to.deep.equal({ first: 1, last: 11 });
            // Far down in the default-size region (row 22 starts at 390px) the window is 18..36 with overscan on both sides.
            expect(visibleIndexes(axis, 1000, 400, 200)).to.deep.equal({ first: 18, last: 36 });
        });

        it('never leaves the extent', () => {
            const axis = new GridAxis(new Float64Array(0), 20);
            expect(visibleIndexes(axis, 25, 400, 200)).to.deep.equal({ first: 17, last: 25 });
        });
    });

    describe('extent growth', () => {
        it('starts at the used range or the viewport, plus one growth step', () => {
            expect(initialExtent(50000, 40, GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS)).to.equal(50200);
            expect(initialExtent(0, 40, GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS)).to.equal(240);
        });

        it('grows only when the visible edge comes near the extent end', () => {
            expect(growExtent(200, 100, 40, 200, SPREADSHEET_MAX_ROWS)).to.equal(200);
            expect(growExtent(200, 180, 40, 200, SPREADSHEET_MAX_ROWS)).to.equal(400);
        });

        it('stops at the sheet limit', () => {
            expect(growExtent(SPREADSHEET_MAX_ROWS, SPREADSHEET_MAX_ROWS, 40, 200, SPREADSHEET_MAX_ROWS)).to.equal(SPREADSHEET_MAX_ROWS);
            expect(growExtent(SPREADSHEET_MAX_ROWS - 10, SPREADSHEET_MAX_ROWS - 5, 40, 200, SPREADSHEET_MAX_ROWS)).to.equal(SPREADSHEET_MAX_ROWS);
        });

        it('extends the extent to a jump target and keeps it inside the limit', () => {
            expect(extentFor(200, 150, 200, SPREADSHEET_MAX_ROWS)).to.equal(200);
            expect(extentFor(200, 500, 200, SPREADSHEET_MAX_ROWS)).to.equal(700);
            expect(extentFor(200, SPREADSHEET_MAX_ROWS, 200, SPREADSHEET_MAX_ROWS)).to.equal(SPREADSHEET_MAX_ROWS);
        });
    });

    describe('merged blocks', () => {
        const box = { top: 1, left: 1, bottom: 2, right: 2 };
        const merges = new GridMerges([box]);

        it('draws the top-left cell and skips the others of the block', () => {
            expect(merges.isCovered({ row: 1, column: 1 })).to.be.false;
            expect(merges.isCovered({ row: 1, column: 2 })).to.be.true;
            expect(merges.isCovered({ row: 2, column: 2 })).to.be.true;
            expect(merges.masterBox({ row: 1, column: 1 })).to.deep.equal(box);
        });

        it('returns only the blocks that touch the window', () => {
            expect(merges.intersecting({ first: 3, last: 5 }, { first: 1, last: 4 })).to.deep.equal([]);
            expect(merges.intersecting({ first: 2, last: 5 }, { first: 2, last: 4 })).to.deep.equal([box]);
        });

        it('clips a block to the last rendered row and column', () => {
            const wide = { top: 1, left: 1, bottom: 100, right: 50 };
            expect(clipBox(wide, { first: 1, last: 20 }, { first: 1, last: 10 })).to.deep.equal({ top: 1, left: 1, bottom: 20, right: 10 });
            expect(clipBox(box, { first: 1, last: 20 }, { first: 1, last: 20 })).to.deep.equal(box);
        });

        it('sizes a block to the newly visible area when the window scrolls past its initial clip', () => {
            const rowAxis = new GridAxis(Float64Array.from([]), 15);
            const columnAxis = new GridAxis(Float64Array.from([]), 10);
            const tall = { top: 1, left: 1, bottom: 100, right: 30 };
            const initialRows = { first: 1, last: 20 };
            const initialColumns = { first: 1, last: 5 };
            expect(mergedFrame(tall, initialRows, initialColumns, rowAxis, columnAxis)).to.deep.equal({ width: 50, height: 300 });

            // Scrolled down and right: the block must cover rows 60..90 and columns 20..25 of the merge, not stay at the first window.
            const scrolledRows = { first: 60, last: 90 };
            const scrolledColumns = { first: 20, last: 25 };
            expect(mergedFrame(tall, scrolledRows, scrolledColumns, rowAxis, columnAxis)).to.deep.equal({ width: 250, height: 1350 });
            // Past the block's end the size stops at the block's last row (100), not at the window.
            expect(mergedFrame(tall, { first: 95, last: 130 }, { first: 1, last: 50 }, rowAxis, columnAxis)).to.deep.equal({ width: 300, height: 1500 });
        });
    });
});
