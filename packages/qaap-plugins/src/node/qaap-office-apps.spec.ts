// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { editProblems } from './qaap-office-apps';

/** Refusals no menu can cause: a broken request or file. People see the general message for them. */
const INTERNAL = /^(?:Invalid |No such |Could not write )/;

describe('sheet editor problems', () => {
    it('translates every refusal a person can cause', () => {
        const directory = path.resolve(__dirname, '../../src/office');
        const thrown = ['spreadsheet-data.ts', 'spreadsheet-structure.ts', 'spreadsheet-workbook.ts', 'spreadsheet-chart.ts', 'spreadsheet-package.ts']
            .flatMap(file => Array.from(fs.readFileSync(path.join(directory, file), 'utf8').matchAll(/new Error\(([^;]*)\);/g)))
            .flatMap(([, code]) => Array.from(code.matchAll(/'([A-Z][^']+)'/g), match => match[1]))
            .filter(message => !INTERNAL.test(message));
        expect(thrown).to.have.length.greaterThan(20);
        const known = editProblems();
        expect(thrown.filter(message => !known[message] && message !== 'This sheet has no filter.')).to.deep.equal([]);
    });
});
