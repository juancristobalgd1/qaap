// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import {
    clearGridHeaders, createGridPanes, GridPanes, gridCellPane, GridHeaderPosition, setGridFlag, sizeGridPanes, syncGridHeaders,
} from './spreadsheet-panes';
import { GRID_COLUMN_HEADER_HEIGHT, GRID_ROW_HEADER_WIDTH } from './spreadsheet-grid';

describe('spreadsheet-panes', () => {
    let disableJSDOM: () => void;
    let panes: GridPanes;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        panes = createGridPanes(document.createElement('div'));
    });

    /** Column headers at fixed offsets: index 1 at 0px, each following column 60px further on. */
    const columnPositions = (indexes: number[]): GridHeaderPosition[] => indexes.map(index => ({
        index, offset: GRID_ROW_HEADER_WIDTH + (index - 1) * 60, size: 60,
    }));

    const columnHeader = (index: number): HTMLElement | undefined =>
        Array.from(panes.columnBand.querySelectorAll<HTMLElement>('.office-grid-column-header')).find(header => header.dataset.index === String(index));

    it('does not translate column headers when the window scrolls', () => {
        syncGridHeaders(panes.columnBand, 'column', columnPositions([2, 3, 4]), () => false);
        const before = columnHeader(3)!;
        const leftBefore = before.style.left;

        // A scroll changes the window: column 2 leaves it, column 5 enters it. Nothing is moved from script.
        syncGridHeaders(panes.columnBand, 'column', columnPositions([3, 4, 5]), () => false);

        expect(columnHeader(3)).to.equal(before, 'a header that stays in the window keeps its element');
        expect(columnHeader(2)).to.be.undefined;
        expect(before.style.left).to.equal(leftBefore);
        expect(before.style.transform).to.equal('');
        expect(columnHeader(5)!.style.transform).to.equal('');
        expect(columnHeader(5)!.style.left).to.equal(`${GRID_ROW_HEADER_WIDTH + 4 * 60}px`);
    });

    it('marks the header of the active column with a "true" attribute and clears it', () => {
        syncGridHeaders(panes.columnBand, 'column', columnPositions([1, 2]), index => index === 2);
        expect(columnHeader(2)!.getAttribute('data-current')).to.equal('true');
        expect(columnHeader(1)!.hasAttribute('data-current')).to.equal(false);
        syncGridHeaders(panes.columnBand, 'column', columnPositions([1, 2]), () => false);
        expect(columnHeader(2)!.hasAttribute('data-current')).to.equal(false);
        setGridFlag(columnHeader(1)!, 'data-current', true);
        expect(columnHeader(1)!.getAttribute('data-current')).to.equal('true');
    });

    it('keeps the corner and the other bands when a band syncs its own headers', () => {
        syncGridHeaders(panes.columnBand, 'column', columnPositions([1]), () => false);
        syncGridHeaders(panes.columnBand, 'column', [], () => false);
        expect(panes.columnBand.contains(panes.corner)).to.equal(true);
        expect(panes.columnBand.contains(panes.frozenColumnHeaders)).to.equal(true);
    });

    it('routes body cells to the pane that pins them', () => {
        expect(gridCellPane(panes, false, false)).to.equal(panes.sheet);
        expect(gridCellPane(panes, true, false)).to.equal(panes.frozenRows);
        expect(gridCellPane(panes, false, true)).to.equal(panes.frozenColumns);
        expect(gridCellPane(panes, true, true)).to.equal(panes.frozenCorner);
    });

    it('sizes the bands so the corner, the frozen panes and the sheet tile without gaps', () => {
        sizeGridPanes(panes, { width: 500, height: 300, frozenWidth: 120, frozenHeight: 40 });
        expect(panes.sheet.style.width).to.equal('500px');
        expect(panes.sheet.style.height).to.equal('300px');
        expect(panes.corner.style.width).to.equal(`${GRID_ROW_HEADER_WIDTH}px`);
        expect(panes.corner.style.height).to.equal(`${GRID_COLUMN_HEADER_HEIGHT}px`);
        expect(panes.columnBand.style.width).to.equal('500px');
        expect(panes.rowBand.style.height).to.equal(`${300 - GRID_COLUMN_HEADER_HEIGHT}px`);
        expect(panes.frozenColumns.style.height).to.equal(`${300 - GRID_COLUMN_HEADER_HEIGHT - 40}px`);
        expect(panes.frozenCorner.style.width).to.equal('120px');
        expect(panes.frozenCorner.style.height).to.equal('40px');
    });

    it('labels column headers A, B, ... and row headers 1, 2, ... for the visible window', () => {
        syncGridHeaders(panes.columnBand, 'column', columnPositions([1, 2, 3]), () => false);
        syncGridHeaders(panes.columnBand, 'column', columnPositions([2, 3, 26, 27]), () => false);
        const labels = Array.from(panes.columnBand.querySelectorAll<HTMLElement>('.office-grid-column-header'))
            .map(header => header.textContent);
        expect(labels).to.deep.equal(['B', 'C', 'Z', 'AA']);

        const rowPositions: GridHeaderPosition[] = [1, 2, 3].map(index => ({ index, offset: (index - 1) * 20, size: 20 }));
        syncGridHeaders(panes.rowBand, 'row', rowPositions, () => false);
        const rowLabels = Array.from(panes.rowBand.querySelectorAll<HTMLElement>('.office-grid-row-header'))
            .map(header => header.textContent);
        expect(rowLabels).to.deep.equal(['1', '2', '3']);
    });

    it('drops every header on clear', () => {
        syncGridHeaders(panes.columnBand, 'column', columnPositions([1, 2]), () => false);
        clearGridHeaders(panes);
        expect(panes.columnBand.querySelectorAll('.office-grid-column-header').length).to.equal(0);
    });
});
