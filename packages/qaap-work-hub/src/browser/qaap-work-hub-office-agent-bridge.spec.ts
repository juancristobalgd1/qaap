// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import { expect } from 'chai';
import type { QaapOfficeAgentResult, QaapOfficeDocumentNotice } from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import type { QaapAgentOfficeLiveCommandEvent, QaapOfficeAppId } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { QaapWorkHubOfficeAgentBridge, type QaapWorkHubOfficeOutcome } from './qaap-work-hub-office-agent-bridge';

disableImportJSDOM();

interface Asked {
    readonly op: string;
    readonly body: { readonly args?: Readonly<Record<string, unknown>>; readonly label?: string; readonly file?: File };
}

/**
 * The bridge with its DOM and viewer seams replaced: one fake frame, canned viewer answers, recorded commands. The
 * routing, the file fetch, the validation of the answer, the document notices and the glow are the real code. Like the
 * real viewer, a `load` first sends the agent's document notice, then answers.
 */
class TestBridge extends QaapWorkHubOfficeAgentBridge {
    frame: HTMLIFrameElement | undefined;
    answer: QaapOfficeAgentResult | undefined;
    readonly opened: QaapOfficeAppId[];
    asked: Asked[] = [];
    private tokens = 0;

    constructor(openable: boolean, fetchImpl: typeof fetch) {
        const log: QaapOfficeAppId[] = [];
        super({ openApp: async app => { log.push(app); return openable; } }, fetchImpl);
        this.opened = log;
    }

    protected override visibleFrame(app: QaapOfficeAppId | undefined): HTMLIFrameElement | undefined {
        return this.frame && (app === undefined || this.frame.dataset.qaapOfficeApp === app) ? this.frame : undefined;
    }

    protected override async openAndWait(app: QaapOfficeAppId): Promise<HTMLIFrameElement | undefined> {
        return (await this.host.openApp(app)) ? this.frame : undefined;
    }

    protected override async ask(frame: HTMLIFrameElement, op: string, body: Asked['body']): Promise<QaapOfficeAgentResult | undefined> {
        this.asked.push({ op, body });
        if (op === 'load' && body.file) {
            this.handleDocumentNotice(frame, { type: 'qaap.office.document.v1', name: body.file.name, source: 'agent', token: ++this.tokens });
        }
        return this.answer;
    }

    /** A request of the workbook viewer, as its message brings it. */
    request(conversationId: string | undefined, data: Record<string, unknown>): Promise<unknown> {
        return this.workbookRequest(this.frame!, conversationId, data);
    }

    /** The user switches documents in the viewer (picker, drop or Recent). */
    userOpens(name: string, token: number): void {
        if (this.frame) {
            this.handleDocumentNotice(this.frame, { type: 'qaap.office.document.v1', name, source: 'user', token } as QaapOfficeDocumentNotice);
        }
    }

    /** A notice as the viewer would send it, to be delivered out of order. */
    notice(notice: QaapOfficeDocumentNotice): void {
        if (this.frame) {
            this.handleDocumentNotice(this.frame, notice);
        }
    }

    endPresence(frame: HTMLIFrameElement): void {
        this.endActivity(frame);
    }
}

function command(overrides: Partial<QaapAgentOfficeLiveCommandEvent>): QaapAgentOfficeLiveCommandEvent {
    return {
        kind: 'office-command',
        requestId: 'request-1',
        conversationId: 'conv-1',
        operation: 'state',
        request: {},
        action: { kind: 'inspect', args: [] },
        timestamp: 0,
        ...overrides,
    } as QaapAgentOfficeLiveCommandEvent;
}

function fakeFetch(ok: boolean, body: unknown = undefined): { readonly fetch: typeof fetch; readonly urls: string[] } {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
        urls.push(String(input));
        return {
            ok,
            json: async () => body,
            headers: new Headers({ ETag: '"v1"' }),
            blob: async () => new Blob(['%PDF-1.4']),
        } as unknown as Response;
    }) as unknown as typeof fetch;
    return { fetch: fetchImpl, urls };
}

function okResult(result: Record<string, unknown>): QaapOfficeAgentResult {
    return { type: 'qaap.office.agent.result.v1', requestId: 1, ok: true, result } as QaapOfficeAgentResult;
}

describe('QaapWorkHubOfficeAgentBridge', () => {
    let bridge: TestBridge | undefined;
    let wrapper: HTMLDivElement | undefined;
    let disableSuiteJSDOM: (() => void) | undefined;

    before(() => {
        disableSuiteJSDOM = enableJSDOM();
    });

    after(() => {
        disableSuiteJSDOM?.();
        disableSuiteJSDOM = undefined;
    });

    afterEach(() => {
        bridge?.dispose();
        wrapper?.remove();
        bridge = undefined;
        wrapper = undefined;
    });

    function openFrame(app: QaapOfficeAppId): HTMLIFrameElement {
        wrapper = document.createElement('div');
        const frame = document.createElement('iframe');
        frame.dataset.qaapOfficeApp = app;
        wrapper.append(frame);
        document.body.append(wrapper);
        return frame;
    }

    it('opens the right viewer, fetches the file and sends it as a load', async () => {
        const fetched = fakeFetch(true);
        bridge = new TestBridge(true, fetched.fetch);
        bridge.frame = openFrame('pdf');
        bridge.answer = okResult({ location: { page: 1, label: 'page 1 of 2' }, pages: 2 });
        const outcome = await bridge.run(command({ operation: 'open', request: { path: 'reports/review.pdf', app: 'pdf' }, action: { kind: 'open', args: ['review.pdf'] } }), new AbortController().signal);

        expect(bridge.opened).to.deep.equal(['pdf']);
        expect(fetched.urls[0]).to.equal('/qaap/api/agent-office/file?conversationId=conv-1&path=reports%2Freview.pdf');
        expect(bridge.asked).to.have.lengthOf(1);
        expect(bridge.asked[0].op).to.equal('load');
        expect(bridge.asked[0].body.file).to.be.instanceOf(File);
        expect(bridge.asked[0].body.file?.name).to.equal('review.pdf');
        expect(bridge.asked[0].body.file?.type).to.equal('application/pdf');
        expect(bridge.asked[0].body.label).to.equal('Opening review.pdf');
        expect(outcome).to.deep.include({ handled: true, ok: true });
        const result = (outcome as QaapWorkHubOfficeOutcome & { result: Record<string, unknown> }).result;
        expect(result).to.deep.include({ app: 'pdf', file: 'reports/review.pdf', workspacePath: 'reports/review.pdf', openedBy: 'agent', location: { page: 1, label: 'page 1 of 2' } });
    });

    it('binds a sheet edit to the current workspace path, document and conversation', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('spreadsheets');
        bridge.answer = okResult({});
        const signal = new AbortController().signal;
        const path = 'reports/budget.xlsx';
        await bridge.run(command({ operation: 'open', request: { path, app: 'spreadsheets' } }), signal);
        const write = command({ operation: 'write_cells', request: { path, sheet: 'Data', cell: 'B1', values: [[1]] } });
        expect(await bridge.run(write, signal)).to.deep.include({ ok: true });
        expect(bridge.asked[1].op).to.equal('edit');
        expect(bridge.asked[1].body.args?.token).to.equal(1);
        expect(await bridge.run({ ...write, conversationId: 'other' }, signal)).to.deep.include({ ok: false });
        expect(await bridge.run({ ...write, request: { ...write.request, path: 'other.xlsx' } }, signal)).to.deep.include({ ok: false });
        bridge.userOpens('budget.xlsx', 2);
        expect(await bridge.run(write, signal)).to.deep.include({ ok: false });
        expect(bridge.asked).to.have.lengthOf(2);
    });

    it('is not handled when the viewer tab cannot open, and when the file route refuses', async () => {
        bridge = new TestBridge(false, fakeFetch(true).fetch);
        bridge.frame = openFrame('pdf');
        expect(await bridge.run(command({ operation: 'open', request: { path: 'a.pdf', app: 'pdf' } }), new AbortController().signal))
            .to.deep.equal({ handled: false });
        expect(bridge.asked).to.have.lengthOf(0);

        bridge.dispose();
        bridge = new TestBridge(true, fakeFetch(false, { error: 'No file named a.pdf in this project.' }).fetch);
        bridge.frame = openFrame('pdf');
        const refused = await bridge.run(command({ operation: 'open', request: { path: 'a.pdf', app: 'pdf' } }), new AbortController().signal);
        expect(refused).to.deep.equal({ handled: true, ok: false, error: 'No file named a.pdf in this project.' });
        expect(bridge.asked).to.have.lengthOf(0);
    });

    it('is not handled for a read when no viewer is open, and posts nothing', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        const outcome = await bridge.run(command({ operation: 'state' }), new AbortController().signal);
        expect(outcome).to.deep.equal({ handled: false });
        expect(bridge.asked).to.have.lengthOf(0);
    });

    it('sends a goto to the open viewer and passes its answer through', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('documents');
        bridge.answer = okResult({ location: { page: 2, label: 'page 2 of 9' } });
        const outcome = await bridge.run(command({ operation: 'goto', request: { page: 2 }, action: { kind: 'goto-page', args: ['2'] } }), new AbortController().signal);
        expect(bridge.asked[0]).to.deep.include({ op: 'goto' });
        expect(bridge.asked[0].body.args).to.deep.equal({ page: 2 });
        expect(bridge.asked[0].body.label).to.equal('Going to page 2');
        expect(outcome).to.deep.include({ handled: true, ok: true });
        expect((outcome as QaapWorkHubOfficeOutcome & { result: Record<string, unknown> }).result).to.deep.include({ app: 'documents' });
    });

    it('turns a viewer error, a timeout and an answer that fails validation into failed outcomes', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('spreadsheets');
        bridge.answer = { type: 'qaap.office.agent.result.v1', requestId: 3, ok: false, error: 'There is no sheet named Budget.' } as QaapOfficeAgentResult;
        expect(await bridge.run(command({ operation: 'read', request: { range: 'Budget!A1' } }), new AbortController().signal))
            .to.deep.equal({ handled: true, ok: false, error: 'There is no sheet named Budget.' });

        bridge.answer = undefined;
        expect(await bridge.run(command({ operation: 'read', request: {} }), new AbortController().signal))
            .to.deep.include({ handled: true, ok: false });

        bridge.answer = okResult({ current: 1 });
        expect(await bridge.run(command({ operation: 'find', request: { query: 'x' } }), new AbortController().signal))
            .to.deep.equal({ handled: true, ok: false, error: 'find needs a matches count.' });
    });

    it('stays silent for a command cancelled before it starts', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        const controller = new AbortController();
        controller.abort();
        expect(await bridge.run(command({ operation: 'state' }), controller.signal)).to.equal(undefined);
    });

    it('draws the frame glow and the Agent pill while it works, and clears them', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('pdf');
        bridge.answer = okResult({ location: { page: 1, label: 'page 1 of 2' } });
        await bridge.run(command({ operation: 'state', action: { kind: 'inspect', args: [] } }), new AbortController().signal);

        const parent = bridge.frame.parentElement as HTMLElement;
        expect(parent.classList.contains('qaap-mod-agent-controlling')).to.equal(true);
        const pill = parent.querySelector<HTMLElement>('.qaap-office-agent-pill');
        expect(pill?.textContent).to.contain('Inspecting document');

        bridge.endPresence(bridge.frame);
        expect(parent.classList.contains('qaap-mod-agent-controlling')).to.equal(false);
        expect(parent.querySelector('.qaap-office-agent-pill')).to.equal(null);
    });

    it('localizes the action in the pill and the cursor label, and keeps file names and queries as arguments', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('pdf');
        bridge.answer = okResult({ matches: 3, current: 1 });
        await bridge.run(command({ operation: 'find', request: { query: 'revenue' }, action: { kind: 'find', args: ['revenue'] } }), new AbortController().signal);

        expect(bridge.asked[0].body.label).to.equal('Finding “revenue”');
        const pill = (bridge.frame.parentElement as HTMLElement).querySelector<HTMLElement>('.qaap-office-agent-pill');
        expect(pill?.textContent).to.contain('Finding “revenue”');
    });

    it('reports the document the user opened after the agent, never the agent path', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('pdf');
        bridge.answer = okResult({ pages: 2 });
        await bridge.run(command({ operation: 'open', request: { path: 'reports/a.pdf', app: 'pdf' } }), new AbortController().signal);

        bridge.answer = okResult({ pages: 5 });
        bridge.userOpens('b.pdf', 2);
        const outcome = await bridge.run(command({ operation: 'state' }), new AbortController().signal);

        const result = (outcome as QaapWorkHubOfficeOutcome & { result: Record<string, unknown> }).result;
        expect(result).to.deep.include({ app: 'pdf', file: 'b.pdf', openedBy: 'user' });
        expect(result).to.not.have.property('workspacePath');
        expect(JSON.stringify(result)).to.not.contain('reports/a.pdf');
    });

    it('ignores a late notice that is not newer than the document held', async () => {
        bridge = new TestBridge(true, fakeFetch(true).fetch);
        bridge.frame = openFrame('pdf');
        bridge.answer = okResult({ pages: 2 });
        await bridge.run(command({ operation: 'open', request: { path: 'reports/a.pdf', app: 'pdf' } }), new AbortController().signal);
        bridge.userOpens('b.pdf', 5);

        bridge.notice({ type: 'qaap.office.document.v1', name: 'a.pdf', source: 'agent', token: 1 });
        const outcome = await bridge.run(command({ operation: 'state' }), new AbortController().signal);

        expect((outcome as QaapWorkHubOfficeOutcome & { result: Record<string, unknown> }).result).to.deep.include({ file: 'b.pdf', openedBy: 'user' });
    });

    describe('workbook requests of the person', () => {
        const bytes = new ArrayBuffer(40);
        const refused = async (work: Promise<unknown>): Promise<{ reason?: string }> => work.then(() => { throw new Error('Expected a refusal.'); }, error => error);
        const make = (status: number, body: unknown): { bridge: TestBridge; calls: { url: string; init?: RequestInit }[] } => {
            const calls: { url: string; init?: RequestInit }[] = [];
            const bridge = new TestBridge(true, (async (url: string, init?: RequestInit) => {
                calls.push({ url, init });
                return { ok: status < 400, status, json: async () => body, text: async () => String(body) };
            }) as unknown as typeof fetch);
            bridge.frame = document.createElement('iframe');
            bridge.frame.dataset.qaapOfficeApp = 'spreadsheets';
            bridge.userOpens('Untitled.xlsx', 1);
            return { bridge, calls };
        };

        it('saves an untitled workbook as a new project file and keeps saving there', async () => {
            const { bridge, calls } = make(200, { revision: '"r1"' });
            await bridge.request('c1', { action: 'save-as', token: 1, path: 'sales.xlsx', bytes });
            expect(calls[0].url).to.contain('path=sales.xlsx');
            expect((calls[0].init?.headers as Record<string, string>)['If-None-Match']).to.equal('*');
            expect(await bridge.request('c1', { action: 'path', token: 1 })).to.equal('sales.xlsx');
            await bridge.request('c1', { action: 'save', token: 1, bytes });
            expect((calls[1].init?.headers as Record<string, string>)['If-Match']).to.equal('"r1"');
            bridge.dispose();
        });

        it('saves to the project of a chat that has not started, and keeps saving there after it starts', async () => {
            const { bridge, calls } = make(200, { revision: '"r1"' });
            await bridge.request('folder:/repos/a b', { action: 'save-as', token: 1, path: 'sales.xlsx', bytes });
            await bridge.request('c1', { action: 'save', token: 1, bytes });
            expect(calls.map(call => call.url.includes('?cwd=%2Frepos%2Fa%20b&'))).to.deep.equal([true, true]);
            bridge.dispose();
        });

        it('reads connected files from the project of the workbook, not of the conversation open now', async () => {
            const { bridge, calls } = make(200, { revision: '"r1"', paths: [] });
            await bridge.request('c1', { action: 'list-tables', token: 1 });
            await bridge.request('c1', { action: 'save-as', token: 1, path: 'sales.xlsx', bytes });
            await bridge.request('c2', { action: 'read-table', token: 1, path: 'data/sales.csv' });
            expect(calls.map(call => /conversationId=(\w+)/.exec(call.url)?.[1])).to.deep.equal(['c1', 'c1', 'c1']);
            await refused(bridge.request('c2', { action: 'read-table', token: 9, path: 'data/sales.csv' }));
            expect(calls).to.have.lengthOf(3);
            bridge.dispose();
        });

        it('sends a workbook changed by something else once, and saves over it only after it was shown', async () => {
            const calls: { url: string; init?: RequestInit }[] = [];
            let revision = '"r1"';
            const bridge = new TestBridge(true, (async (url: string, init?: RequestInit) => {
                calls.push({ url, init });
                return { ok: true, status: 200, json: async () => ({ revision }), blob: async () => new Blob(['book']), headers: { get: () => revision } };
            }) as unknown as typeof fetch);
            const frame = document.createElement('iframe');
            frame.dataset.qaapOfficeApp = 'spreadsheets';
            frame.getClientRects = () => [{}] as unknown as DOMRectList;
            bridge.frame = frame;
            bridge.userOpens('Untitled.xlsx', 1);
            await bridge.request('c1', { action: 'save-as', token: 1, path: 'sales.xlsx', bytes });
            expect(await bridge.request('c1', { action: 'latest', token: 1 })).to.equal(undefined);
            revision = '"r2"';
            expect(await bridge.request('c1', { action: 'latest', token: 1 })).to.not.equal(undefined);
            expect(await bridge.request('c1', { action: 'latest', token: 1 }), 'the same change again').to.equal(undefined);
            const saveWith = async (): Promise<string> => {
                await bridge.request('c1', { action: 'save', token: 1, bytes });
                return (calls[calls.length - 1].init?.headers as Record<string, string>)['If-Match'];
            };
            await bridge.request('c1', { action: 'accept', token: 1 });
            expect(await saveWith()).to.equal('"r2"');
            bridge.dispose();
        });

        it('says why it cannot save: a taken name or no conversation', async () => {
            const { bridge } = make(409, { error: 'exists' });
            expect((await refused(bridge.request('c1', { action: 'save-as', token: 1, path: 'sales.xlsx', bytes }))).reason).to.equal('exists');
            expect((await refused(bridge.request(undefined, { action: 'save-as', token: 1, path: 'sales.xlsx', bytes }))).reason).to.equal('no-conversation');
            bridge.dispose();
        });

        it('refuses to save outside the project, over another document, or to read the clipboard without a click', async () => {
            const { bridge, calls } = make(200, { revision: '"r1"' });
            for (const data of [{ token: 1, path: '../sales.xlsx' }, { token: 1, path: 'sales.csv' }, { token: 2, path: 'sales.xlsx' }]) {
                await refused(bridge.request('c1', { action: 'save-as', bytes, ...data }));
            }
            await refused(bridge.request('c1', { action: 'clipboard' }));
            await refused(bridge.request('c1', { action: 'clipboard', copiedHere: true }));
            expect(calls).to.deep.equal([]);
            bridge.dispose();
        });
    });
});
