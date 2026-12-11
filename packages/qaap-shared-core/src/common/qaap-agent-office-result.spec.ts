// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_AGENT_OFFICE_READ_MAX_CELLS,
    QAAP_AGENT_OFFICE_READ_MAX_CHARS,
    QAAP_AGENT_OFFICE_RESULT_NOTES,
    QAAP_AGENT_OFFICE_SELECTION_MAX_CHARS,
    capQaapAgentOfficeFields,
    parseQaapOfficeResult,
} from './qaap-agent-office-protocol';

describe('parseQaapOfficeResult (viewer results)', () => {

    it('accepts a state result, sets the fixed note and caps the selection text', () => {
        const parsed = parseQaapOfficeResult('state', {
            app: 'pdf',
            file: 'reports/review.pdf',
            location: { page: 2, label: 'page 2 of 14' },
            pages: 14,
            selection: { label: 'Selected text', text: 'z'.repeat(QAAP_AGENT_OFFICE_SELECTION_MAX_CHARS + 500) },
            unexpected: 'dropped',
        });
        expect(parsed.ok).to.equal(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.value.note).to.equal(QAAP_AGENT_OFFICE_RESULT_NOTES.state);
        expect(parsed.value).to.not.have.property('unexpected');
        expect((parsed.value.selection as { text: string }).text).to.have.lengthOf(QAAP_AGENT_OFFICE_SELECTION_MAX_CHARS);
        expect(parsed.value.location).to.deep.equal({ page: 2, label: 'page 2 of 14' });
    });

    it('refuses an unknown viewer, a non-path file and a missing app', () => {
        expect(parseQaapOfficeResult('state', { app: 'exe', location: { label: 'x' } }).ok).to.equal(false);
        expect(parseQaapOfficeResult('open', { app: 'pdf', file: 'a\u0007.pdf' }).ok).to.equal(false);
        expect(parseQaapOfficeResult('read', { truncated: false }).ok).to.equal(false);
    });

    it('requires a file for open and a location for goto', () => {
        expect(parseQaapOfficeResult('open', { app: 'pdf' })).to.deep.include({ ok: false, error: 'file is required.' });
        expect(parseQaapOfficeResult('goto', { app: 'pdf' }).ok).to.equal(false);
        expect(parseQaapOfficeResult('goto', { location: { label: 'slide 3 of 9', slide: 3 } }).ok).to.equal(true);
    });

    it('caps read text and spreadsheet cells, and says so', () => {
        const long = parseQaapOfficeResult('read', { app: 'documents', text: 'w'.repeat(QAAP_AGENT_OFFICE_READ_MAX_CHARS + 900) });
        expect(long.ok && (long.value.text as string).length).to.equal(QAAP_AGENT_OFFICE_READ_MAX_CHARS);
        expect(long.ok && long.value.truncated).to.equal(true);

        const row = Array.from({ length: 10 }, (_, column) => `c${column}`).join('\t');
        const rows = Array.from({ length: QAAP_AGENT_OFFICE_READ_MAX_CELLS }, () => row).join('\n');
        const grid = parseQaapOfficeResult('read', { app: 'spreadsheets', tsv: rows, truncated: false });
        expect(grid.ok).to.equal(true);
        if (grid.ok) {
            const kept = (grid.value.tsv as string).split('\n').reduce((count, line) => count + line.split('\t').length, 0);
            expect(kept).to.be.at.most(QAAP_AGENT_OFFICE_READ_MAX_CELLS);
            expect(grid.value.truncated).to.equal(true);
        }
    });

    it('checks the find counts', () => {
        expect(parseQaapOfficeResult('find', { matches: 3, current: 2, location: { label: 'page 2 of 9', page: 2 } }).ok).to.equal(true);
        expect(parseQaapOfficeResult('find', { current: 1 }).ok).to.equal(false);
        expect(parseQaapOfficeResult('find', { matches: 2, current: 3 }).ok).to.equal(false);
        expect(parseQaapOfficeResult('find', { matches: 2001 }).ok).to.equal(false);
    });

    it('checks the location: label, page range and cell form', () => {
        expect(parseQaapOfficeResult('goto', { location: { label: '' , page: 1 } }).ok).to.equal(false);
        expect(parseQaapOfficeResult('goto', { location: { label: 'p', page: 0 } }).ok).to.equal(false);
        expect(parseQaapOfficeResult('goto', { location: { label: 'Sheet1!b20', sheet: 'Sheet1', cell: 'b20' } })).to.deep.include({
            ok: true,
        });
        expect(parseQaapOfficeResult('goto', { location: { label: 'x', cell: 'B0x' } }).ok).to.equal(false);
    });

    it('caps fields without changing the input', () => {
        const input = { text: 'q'.repeat(QAAP_AGENT_OFFICE_READ_MAX_CHARS + 1) };
        const capped = capQaapAgentOfficeFields(input) as { text: string; truncated: boolean };
        expect(capped.text).to.have.lengthOf(QAAP_AGENT_OFFICE_READ_MAX_CHARS);
        expect(input.text).to.have.lengthOf(QAAP_AGENT_OFFICE_READ_MAX_CHARS + 1);
    });
});
