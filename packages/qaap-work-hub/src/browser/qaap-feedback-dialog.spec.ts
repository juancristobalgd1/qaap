// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { CommandRegistry } from '@theia/core/lib/common/command';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND } from '../common/qaap-work-hub-command-palette';
import { QaapFeedbackDialog } from './qaap-feedback-dialog';

disableImportJSDOM();

interface SeenRequest {
    url: string;
    method: string;
    body?: Record<string, unknown>;
}

interface Reply {
    status: number;
    body: unknown;
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('QaapFeedbackDialog', () => {

    useSuiteJSDOM();

    let requests: SeenRequest[];
    let answer: (request: SeenRequest) => Reply;
    let originalFetch: typeof fetch | undefined;
    let executed: unknown[][];
    let dialog: QaapFeedbackDialog | undefined;

    const commands = (): CommandRegistry => ({
        executeCommand: async (...args: unknown[]) => {
            executed.push(args);
            return undefined;
        },
    } as unknown as CommandRegistry);

    const inbox = (operator: boolean, entries: unknown[] = []): Reply => ({ status: 200, body: operator ? { operator: true, entries } : { operator: false } });

    beforeEach(() => {
        requests = [];
        executed = [];
        answer = (request: SeenRequest): Reply => {
            if (request.url.endsWith('/qaap/api/feedback') && request.method === 'GET') {
                return inbox(false);
            }
            if (request.url.endsWith('/qaap/api/feedback') && request.method === 'POST') {
                return { status: 201, body: { id: 'e1' } };
            }
            return { status: 404, body: {} };
        };
        originalFetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const request: SeenRequest = {
                url: String(input),
                method: init?.method ?? 'GET',
                body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined,
            };
            requests.push(request);
            const reply = answer(request);
            return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        window.sessionStorage.clear();
    });

    afterEach(() => {
        dialog?.close();
        dialog = undefined;
        document.querySelectorAll('.theia-qaap-feedback-backdrop').forEach(node => node.remove());
        if (originalFetch) {
            globalThis.fetch = originalFetch;
        }
        window.sessionStorage.clear();
    });

    const open = async (): Promise<QaapFeedbackDialog> => {
        dialog = new QaapFeedbackDialog(commands(), async () => ({ build: 'abc1234' }));
        dialog.open();
        await flush();
        return dialog;
    };

    const q = <T extends Element = HTMLElement>(selector: string): T => {
        const found = document.querySelector<T>(selector);
        if (!found) {
            throw new Error(`missing ${selector}`);
        }
        return found;
    };

    const typeText = (text: string): void => {
        const textarea = q<HTMLTextAreaElement>('.theia-qaap-feedback-text');
        textarea.value = text;
        textarea.dispatchEvent(new window.Event('input'));
    };

    const sendButton = (): HTMLButtonElement => q<HTMLButtonElement>('.theia-qaap-feedback-button-primary');
    const status = (): string => q('.theia-qaap-feedback-status').textContent ?? '';

    it('opens on the Send form with Problem selected and Send disabled while empty', async () => {
        await open();
        expect(q('.theia-qaap-feedback-title').textContent).to.equal('Send feedback');
        const group = q('.theia-qaap-feedback-kinds');
        expect(group.getAttribute('role')).to.equal('radiogroup');
        const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
        expect(radios.map(radio => radio.value)).to.deep.equal(['problem', 'idea', 'other']);
        expect(radios[0].checked).to.equal(true);
        expect(sendButton().disabled).to.equal(true);
        expect(q<HTMLTextAreaElement>('.theia-qaap-feedback-text').maxLength).to.equal(4000);
        expect(q('.theia-qaap-feedback-text').getAttribute('placeholder')).to.equal('What happened, or what would you improve?');
    });

    it('hides the Received tab from a non-operator', async () => {
        await open();
        expect(requests.some(request => request.url.endsWith('/qaap/api/feedback') && request.method === 'GET')).to.equal(true);
        expect(q('.theia-qaap-feedback-tabs').hidden).to.equal(true);
    });

    it('shows the exact context that would be sent, and nothing when it is unticked', async () => {
        await open();
        const line = q('.theia-qaap-feedback-context');
        expect(line.textContent).to.contain('build abc1234');
        expect(line.textContent).to.contain('web');
        expect(line.textContent).to.contain(navigator.userAgent);

        typeText('Slow start');
        q<HTMLInputElement>('.theia-qaap-feedback-check input').click();
        expect(line.textContent).to.equal('Nothing about this app or device is sent.');
        sendButton().click();
        await flush();
        const post = requests.find(request => request.method === 'POST');
        expect(post?.body).to.deep.equal({ kind: 'problem', text: 'Slow start' });
    });

    it('sends the kind, the text and the context, then replaces the form with the thank-you', async () => {
        await open();
        q<HTMLInputElement>('input[value="idea"]').click();
        typeText('  Dark mode please ');
        sendButton().click();
        await flush();
        const post = requests.find(request => request.method === 'POST');
        expect(post?.body).to.deep.include({ kind: 'idea', text: 'Dark mode please' });
        expect((post?.body?.context as { build?: string }).build).to.equal('abc1234');
        expect(q('.theia-qaap-feedback-thanks').textContent).to.equal('Thanks! We read every message.');
        expect(q('.theia-qaap-feedback-form').hidden).to.equal(true);
    });

    it('locks the text while it is being sent, also after closing and opening again', async () => {
        answer = (request: SeenRequest): Reply => request.method === 'POST' ? { status: 500, body: {} } : inbox(false);
        const current = await open();
        const text = q<HTMLTextAreaElement>('.theia-qaap-feedback-text');
        typeText('Slow network');
        sendButton().click();
        expect(text.readOnly).to.equal(true);
        current.close();
        current.open();
        expect(text.readOnly).to.equal(true);
        await flush();
        expect(text.readOnly).to.equal(false);
        expect(text.value).to.equal('Slow network');
    });

    it('keeps the text and shows the error when sending fails', async () => {
        answer = (request: SeenRequest): Reply => request.method === 'POST' ? { status: 500, body: { error: 'boom' } } : inbox(false);
        await open();
        typeText('Keep me');
        sendButton().click();
        await flush();
        expect(status()).to.equal('Could not send. Your text is still here; try again.');
        expect(q<HTMLTextAreaElement>('.theia-qaap-feedback-text').value).to.equal('Keep me');
        expect(q('.theia-qaap-feedback-status').getAttribute('role')).to.equal('status');
    });

    it('keeps unsent text when the dialog is closed and opened again in the same page session', async () => {
        const first = await open();
        typeText('Half written');
        first.close();
        // A new instance (a reload of the module, or another entry point) reads the same session draft.
        document.querySelectorAll('.theia-qaap-feedback-backdrop').forEach(node => node.remove());
        await open();
        expect(q<HTMLTextAreaElement>('.theia-qaap-feedback-text').value).to.equal('Half written');
    });

    it('offers Open Settings on the cloud and devices section when the device is not linked', async () => {
        answer = (request: SeenRequest): Reply => request.method === 'POST' ? { status: 409, body: { error: 'not_linked' } } : inbox(false);
        await open();
        typeText('Please help');
        sendButton().click();
        await flush();
        expect(status()).to.equal('Connect this app to your Qaaq account to send feedback.');
        const settings = q<HTMLButtonElement>('.theia-qaap-feedback-button-secondary');
        expect(settings.hidden).to.equal(false);
        expect(settings.textContent).to.equal('Open Settings');
        settings.click();
        await flush();
        expect(executed).to.deep.equal([[QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND, 'section:cloud-devices']]);
        expect(document.querySelector('.theia-qaap-feedback-backdrop')?.hasAttribute('hidden')).to.equal(true);
    });

    describe('operator inbox', () => {

        const entries = [
            { id: 'done-1', login: 'bob', kind: 'other', text: 'old one', context: {}, source: 'web', createdAt: 1000, doneAt: 2000 },
            { id: 'open-1', login: 'ada', kind: 'problem', text: 'First line\nSecond line', context: { build: 'f00ba12', surface: 'phone' }, source: 'desktop', createdAt: 3000 },
            { id: 'open-2', login: 'carol', kind: 'idea', text: 'newest', context: {}, source: 'web', createdAt: 4000 },
        ];

        beforeEach(() => {
            answer = (request: SeenRequest): Reply => request.url.endsWith('/qaap/api/feedback') && request.method === 'GET'
                ? inbox(true, entries)
                : { status: 404, body: {} };
        });

        it('shows a Received tab with the open count, open entries first, and done ones dimmed', async () => {
            await open();
            expect(q('.theia-qaap-feedback-tabs').hidden).to.equal(false);
            const received = [...document.querySelectorAll<HTMLButtonElement>('.theia-qaap-feedback-tab')][1];
            expect(received.textContent).to.equal('Received (2)');
            received.click();
            await flush();
            const items = [...document.querySelectorAll<HTMLElement>('.theia-qaap-feedback-item')];
            expect(items.map(item => item.querySelector('.theia-qaap-feedback-item-login')?.textContent)).to.deep.equal(['@carol', '@ada', '@bob']);
            expect(items[2].classList.contains('theia-qaap-feedback-item-done')).to.equal(true);
            expect(items[0].classList.contains('theia-qaap-feedback-item-done')).to.equal(false);
            expect(items[1].querySelector('.theia-qaap-feedback-item-text')?.textContent).to.equal('First line\nSecond line');
            expect(items[1].querySelector('.theia-qaap-feedback-item-context')?.textContent).to.contain('build f00ba12');
            expect(items[2].querySelector('button')?.textContent).to.equal('Reopen');
        });

        it('renders hostile text as text, never as markup', async () => {
            entries[1] = { ...entries[1], text: '<img src=x onerror="window.__pwned=1"><b>bold</b>' } as typeof entries[1];
            await open();
            [...document.querySelectorAll<HTMLButtonElement>('.theia-qaap-feedback-tab')][1].click();
            await flush();
            const text = document.querySelectorAll('.theia-qaap-feedback-item-text')[1];
            expect(text.textContent).to.equal('<img src=x onerror="window.__pwned=1"><b>bold</b>');
            expect(document.querySelector('.theia-qaap-feedback-inbox img')).to.equal(null);
            expect(document.querySelector('.theia-qaap-feedback-inbox b')).to.equal(null);
        });
    });

    it('closes on Escape and restores focus to the element that was focused before', async () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        anchor.focus();
        await open();
        expect(q('.theia-qaap-feedback-backdrop').hidden).to.equal(false);
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(q('.theia-qaap-feedback-backdrop').hidden).to.equal(true);
        expect(document.activeElement).to.equal(anchor);
    });
});
