// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import { expect } from 'chai';
import { QAAP_AGENT_OFFICE_READ_MAX_CHARS } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { isQaapOfficeAgentCommand } from '../common/qaap-office-apps';
import {
    type OfficeAgentAdapter,
    type OfficeAgentRect,
    officeAgentCellPosition,
    officeAgentCellReference,
    officeAgentNumbers,
    parseOfficeAgentReadRange,
    readOfficeUnits,
    resetOfficeAgentFind,
    runOfficeAgentOp,
} from './office-agent';
import type { OfficeDocument } from './viewer';

disableImportJSDOM();

const RECT: OfficeAgentRect = { left: 10, top: 20, width: 30, height: 40 };

/** A three-page document whose adapter records where the view is. */
function fakeDocument(withFind: boolean = true): { view: OfficeDocument; state: { current: number } } {
    const state = { current: 1 };
    const agent: OfficeAgentAdapter = {
        location: () => ({ page: state.current, label: `page ${state.current} of 3` }),
        counts: () => ({ pages: 3 }),
        read: async () => ({ text: 'hello', truncated: false }),
        goto: async target => {
            if (target.page === undefined) {
                throw new Error('A PDF moves by page: use "page N".');
            }
            state.current = target.page;
            return RECT;
        },
        viewRect: () => RECT,
        matchRect: () => RECT,
    };
    const view: OfficeDocument = {
        dispose: () => undefined,
        agent,
        ...(withFind ? {
            find: async (query: string) => {
                expect(query).to.equal(query.toLowerCase());
                return [() => { state.current = 2; }, () => { state.current = 3; }];
            },
        } : {}),
    };
    return { view, state };
}

describe('office agent viewer operations', () => {
    let disableSuiteJSDOM: (() => void) | undefined;

    before(() => {
        disableSuiteJSDOM = enableJSDOM();
    });

    after(() => {
        disableSuiteJSDOM?.();
        disableSuiteJSDOM = undefined;
    });

    beforeEach(() => resetOfficeAgentFind());

    describe('read ranges', () => {
        it('parses pages, slides and cell ranges', () => {
            expect(parseOfficeAgentReadRange(undefined)).to.deep.equal({ ok: true, value: undefined });
            expect(parseOfficeAgentReadRange('page 3')).to.deep.equal({ ok: true, value: { kind: 'pages', from: 3, to: 3 } });
            expect(parseOfficeAgentReadRange('pages 2-4')).to.deep.equal({ ok: true, value: { kind: 'pages', from: 2, to: 4 } });
            expect(parseOfficeAgentReadRange('slide 5')).to.deep.equal({ ok: true, value: { kind: 'slide', slide: 5 } });
            expect(parseOfficeAgentReadRange('Sheet1!a1:d20')).to.deep.equal({
                ok: true, value: { kind: 'cells', sheet: 'Sheet1', first: 'A1', last: 'D20' },
            });
            expect(parseOfficeAgentReadRange("'My sheet'!B2")).to.deep.equal({
                ok: true, value: { kind: 'cells', sheet: 'My sheet', first: 'B2', last: 'B2' },
            });
        });

        it('refuses ranges it cannot read, and backwards page ranges', () => {
            expect(parseOfficeAgentReadRange('banana').ok).to.equal(false);
            expect(parseOfficeAgentReadRange('pages 4-2').ok).to.equal(false);
        });

        it('converts A1 references both ways', () => {
            expect(officeAgentCellPosition('AB20')).to.deep.equal({ row: 20, column: 28 });
            expect(officeAgentCellReference(20, 28)).to.equal('AB20');
            expect(officeAgentCellReference(1, 26)).to.equal('Z1');
            expect(officeAgentCellReference(1, 27)).to.equal('AA1');
            expect(() => officeAgentCellPosition('20B')).to.throw();
        });

        it('lists page numbers only inside the document', () => {
            expect(officeAgentNumbers(2, 4, 5, 'page')).to.deep.equal([2, 3, 4]);
            expect(() => officeAgentNumbers(0, 1, 3, 'page')).to.throw();
            expect(() => officeAgentNumbers(4, 6, 5, 'page')).to.throw();
            expect(() => officeAgentNumbers(3, 2, 5, 'page')).to.throw();
        });
    });

    it('reads units in order and stops at the text cap', async () => {
        const long = 'x'.repeat(5000);
        const cut = await readOfficeUnits('Page', [1, 2, 3], async () => long);
        expect(cut.truncated).to.equal(true);
        expect(cut.text?.length).to.be.at.most(QAAP_AGENT_OFFICE_READ_MAX_CHARS);
        expect(cut.text?.startsWith('Page 1:\n')).to.equal(true);

        const short = await readOfficeUnits('Slide', [7], async () => 'Title');
        expect(short).to.deep.equal({ text: 'Slide 7:\nTitle', truncated: false });
    });

    it('reports state with the location and the page count', async () => {
        const { view } = fakeDocument();
        const body = await runOfficeAgentOp(view, 'state', {}, 'Inspecting document');
        expect(body).to.deep.equal({ location: { page: 1, label: 'page 1 of 3' }, pages: 3 });
    });

    it('reads the requested pages, and refuses a bad range before the viewer reads anything', async () => {
        const { view } = fakeDocument();
        expect(await runOfficeAgentOp(view, 'read', { range: 'page 2' }, undefined))
            .to.deep.include({ text: 'hello', truncated: false });
        let refused: Error | undefined;
        try {
            await runOfficeAgentOp(view, 'read', { range: 'banana' }, undefined);
        } catch (error) {
            refused = error as Error;
        }
        expect(refused?.message).to.contain('range must be');
    });

    it('moves to a page and reports where it landed; refuses a goto with no place', async () => {
        const { view, state } = fakeDocument();
        expect(await runOfficeAgentOp(view, 'goto', { page: 3 }, 'Going to page 3')).to.deep.equal({
            location: { page: 3, label: 'page 3 of 3' },
        });
        expect(state.current).to.equal(3);
        let refused: Error | undefined;
        try {
            await runOfficeAgentOp(view, 'goto', { page: 1, slide: 2 }, undefined);
        } catch (error) {
            refused = error as Error;
        }
        expect(refused?.message).to.contain('Pass only one');
    });

    it('finds text case-insensitively, steps with next and wraps around', async () => {
        const { view, state } = fakeDocument();
        const first = await runOfficeAgentOp(view, 'find', { query: 'Revenue' }, undefined);
        expect(first).to.deep.include({ matches: 2, current: 1 });
        expect(state.current).to.equal(2);
        const second = await runOfficeAgentOp(view, 'find', { query: 'revenue', next: true }, undefined);
        expect(second).to.deep.include({ matches: 2, current: 2 });
        const wrapped = await runOfficeAgentOp(view, 'find', { query: 'REVENUE', next: true }, undefined);
        expect(wrapped).to.deep.include({ matches: 2, current: 1 });
    });

    it('refuses search the viewer does not offer, and operations with no document', async () => {
        const { view } = fakeDocument(false);
        let noSearch: Error | undefined;
        try {
            await runOfficeAgentOp(view, 'find', { query: 'x' }, undefined);
        } catch (error) {
            noSearch = error as Error;
        }
        expect(noSearch?.message).to.equal('Search is not available for this document.');
        let noDocument: Error | undefined;
        try {
            await runOfficeAgentOp(undefined, 'state', {}, undefined);
        } catch (error) {
            noDocument = error as Error;
        }
        expect(noDocument?.message).to.equal('No document is open in the viewer.');
    });

    describe('command guard', () => {
        it('accepts a known op with bounded args, and a File for load only', () => {
            expect(isQaapOfficeAgentCommand({ type: 'qaap.office.agent.v1', requestId: 1, op: 'state', args: {} })).to.equal(true);
            expect(isQaapOfficeAgentCommand({ type: 'qaap.office.agent.v1', requestId: 2, op: 'aura', args: { active: true } })).to.equal(true);
            expect(isQaapOfficeAgentCommand({ type: 'qaap.office.agent.v1', requestId: 3, op: 'load', file: new File(['x'], 'a.pdf') }))
                .to.equal(true);
            expect(isQaapOfficeAgentCommand({ type: 'qaap.office.agent.v1', requestId: 4, op: 'load' })).to.equal(false);
        });

        it('refuses unknown ops, unsafe ids, oversized args and long labels', () => {
            const base = { type: 'qaap.office.agent.v1', requestId: 5, op: 'state' };
            expect(isQaapOfficeAgentCommand({ ...base, op: 'delete' })).to.equal(false);
            expect(isQaapOfficeAgentCommand({ ...base, requestId: 1.5 })).to.equal(false);
            expect(isQaapOfficeAgentCommand({ ...base, args: { text: 'x'.repeat(3000) } })).to.equal(false);
            expect(isQaapOfficeAgentCommand({ ...base, label: 'y'.repeat(200) })).to.equal(false);
            expect(isQaapOfficeAgentCommand({ ...base, type: 'other' })).to.equal(false);
        });
    });
});
