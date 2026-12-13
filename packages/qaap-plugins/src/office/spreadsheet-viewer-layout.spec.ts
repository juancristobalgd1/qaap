// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const stylesheet = readFileSync(resolve(__dirname, '../../src/office/viewer.css'), 'utf8');

function declarations(selector: string): Map<string, string> {
    const lines = stylesheet.split(/\r?\n/);
    const start = lines.findIndex((line, index) => line.trim() === `${selector} {` && lines[index - 1]?.trim().endsWith(',') !== true);
    const end = lines.indexOf('}', start);
    const block = start >= 0 && end > start ? lines.slice(start + 1, end).join('\n') : undefined;
    expect(block, `stylesheet rule for ${selector}`).to.be.a('string');
    const entries: [string, string][] = (block ?? '').replace(/\/\*[\s\S]*?\*\//g, '').split(';').map((declaration): [string, string] => {
        const [name, ...value] = declaration.split(':');
        return [name.trim(), value.join(':').trim()];
    }).filter(([name]) => !!name);
    return new Map(entries);
}

describe('spreadsheet viewer pinned layers', () => {
    it('pins the opaque corner on both axes above row and column headers', () => {
        const corner = declarations('.office-grid-corner');
        const band = declarations('.office-grid-column-band');
        const rowBand = declarations('.office-grid-row-band');
        const pinnedColumnHeaders = declarations('.office-grid-column-pinned');
        const pinnedRowHeaders = declarations('.office-grid-row-pinned');
        const cells = declarations('.office-grid-cell');
        expect(corner.get('position')).to.equal('sticky');
        expect(corner.get('top')).to.equal('0');
        expect(corner.get('left')).to.equal('0');
        expect(corner.get('z-index')).to.equal('60');
        expect(corner.get('background')).to.equal('var(--office-bg)');
        expect(band.get('z-index')).to.equal('55');
        expect(Number(band.get('z-index'))).to.be.greaterThan(Number(rowBand.get('z-index')));
        expect(corner.has('border-inline-end')).to.equal(true);
        expect(corner.has('border-bottom')).to.equal(true);
        expect(Number(corner.get('z-index'))).to.be.greaterThan(Number(band.get('z-index')));
        expect(Number(corner.get('z-index'))).to.be.greaterThan(Number(pinnedColumnHeaders.get('z-index')));
        expect(Number(corner.get('z-index'))).to.be.greaterThan(Number(pinnedRowHeaders.get('z-index')));
        expect(Number(corner.get('z-index'))).to.be.greaterThan(Number(cells.get('z-index')));
    });

    it('keeps the filename menu above sticky spreadsheet bands and clickable', () => {
        const toolbar = declarations('#office-toolbar');
        const popup = declarations('.office-popup');
        expect(toolbar.get('z-index')).to.equal('100');
        expect(Number(toolbar.get('z-index'))).to.be.greaterThan(60);
        expect(popup.get('position')).to.equal('absolute');
        expect(popup.get('overflow')).to.equal('auto');
        expect(popup.has('pointer-events')).to.equal(false);
    });
});
