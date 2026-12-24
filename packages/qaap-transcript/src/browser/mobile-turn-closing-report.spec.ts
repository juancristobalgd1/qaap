// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createMobileTurnClosingReportElement, MOBILE_TURN_CLOSING_REPORT_CLASS, parseMobileTurnClosingReport } from './mobile-turn-closing-report';

describe('parseMobileTurnClosingReport', () => {
    it('reads a blocked headline into the blocked tone without repeating the question the answer already shows', () => {
        const parsed = parseMobileTurnClosingReport('Blocked — needs your input: pick a database.\nChecks: failing (npm test).');
        expect(parsed.tone).to.equal('blocked');
        expect(parsed.details).to.deep.equal(['Checks: failing (npm test)']);
    });

    it('drops detail lines that say nothing and redundant Changes summaries', () => {
        const parsed = parseMobileTurnClosingReport([
            'Blocked — needs your input: pick a database.',
            'Checks: not run.',
            'Independent review: not run.',
            'Changes: not measured.',
            'Changes: none.',
            'Changes: 2 files, +2 −1 lines.',
        ].join('\n'));
        expect(parsed.details).to.deep.equal([]);
    });

    it('drops Changes summaries from warning details while keeping review feedback', () => {
        const parsed = parseMobileTurnClosingReport([
            'Completed with warnings — the independent review rejected the change.',
            'Independent review: rejected by claude — package.json:6.',
            'Changes: 2 files, +2 −1 lines.',
        ].join('\n'));
        expect(parsed.tone).to.equal('warning');
        expect(parsed.reviewRejected).to.equal(true);
        expect(parsed.details).to.deep.equal(['Independent review: rejected by claude — package.json:6']);
    });

    it('keeps an informative detail that only mentions none inside a list', () => {
        const parsed = parseMobileTurnClosingReport('Failed — checks did not pass.\nChecks: failing (npm test), none.');
        expect(parsed.tone).to.equal('failed');
        expect(parsed.details).to.deep.equal(['Checks: failing (npm test), none']);
    });

    it('reads a warning headline into the warning tone', () => {
        const parsed = parseMobileTurnClosingReport('Completed with warnings — x');
        expect(parsed.tone).to.equal('warning');
        expect(parsed.title).to.equal('Completed with warnings — x');
        expect(parsed.reviewRejected).to.equal(false);
    });

    it('marks reviewRejected when the independent review rejected the change', () => {
        const parsed = parseMobileTurnClosingReport([
            'Completed with warnings — the independent review rejected the change.',
            'Checks: passed (npm test).',
            'Independent review: rejected by codex — path check misses trailing separator.',
        ].join('\n'));
        expect(parsed.tone).to.equal('warning');
        expect(parsed.reviewRejected).to.equal(true);
    });

    it('reads a done headline into the done tone without details', () => {
        const parsed = parseMobileTurnClosingReport('Done.\nChecks: passing (npm test).');
        expect(parsed.tone).to.equal('done');
        expect(parsed.title).to.equal('Done');
        expect(parsed.details).to.deep.equal([]);
    });
});

describe('createMobileTurnClosingReportElement', () => {
    it('renders a row without a status role and with a decorative icon', () => {
        const row = createMobileTurnClosingReportElement('Completed with warnings.\nChecks: failing (npm test).')!;
        expect(row.classList.contains(MOBILE_TURN_CLOSING_REPORT_CLASS)).to.equal(true);
        expect(row.classList.contains('theia-mod-warning')).to.equal(true);
        expect(row.hasAttribute('role')).to.equal(false);
        const icon = row.querySelector('.codicon');
        expect(icon?.getAttribute('aria-hidden')).to.equal('true');
    });

    it('adds nothing under a finished turn or a question, except checks that failed', () => {
        expect(createMobileTurnClosingReportElement('Done.\nChecks: passing (npm test).')).to.equal(undefined);
        expect(createMobileTurnClosingReportElement('Blocked — needs your input: Which one?\nChecks: not run.')).to.equal(undefined);
        expect(createMobileTurnClosingReportElement('Blocked — needs your input: Which one?\nChecks: failing (npm test).')!.textContent).to.equal('Checks: failing (npm test)');
    });
});
