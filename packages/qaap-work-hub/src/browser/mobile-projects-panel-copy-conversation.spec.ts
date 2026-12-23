// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { copyConversationToClipboardExtracted } from './mobile-projects-panel-streaming';

disableImportJSDOM();

describe('copyConversationToClipboardExtracted', () => {

    useSuiteJSDOM();

    const sandbox = sinon.createSandbox();
    const globals = globalThis as unknown as { ClipboardItem?: unknown };
    let originalClipboardItem: unknown;
    let originalClipboard: PropertyDescriptor | undefined;
    let toasts: string[];
    let written: string[];

    class FakeClipboardItem {
        constructor(readonly data: Record<string, Promise<Blob>>) { }
    }

    const conversation = (content: string): QaapAgentConversationDTO => ({
        id: 'c', title: 'T', messages: content ? [{ id: 'm', role: 'user', content, createdAt: 1 }] : [],
    } as unknown as QaapAgentConversationDTO);

    const context = (): { previewClipboard: { writeText(text: string): Promise<void> } } => ({
        previewClipboard: { writeText: async (text: string) => { written.push(text); } },
    });

    const copy = (pending: Promise<QaapAgentConversationDTO | undefined>): Promise<void> =>
        copyConversationToClipboardExtracted(context() as unknown as Parameters<typeof copyConversationToClipboardExtracted>[0], pending);

    const useClipboardWrite = (write: (items: FakeClipboardItem[]) => Promise<void>): void => {
        globals.ClipboardItem = FakeClipboardItem;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    };

    beforeEach(() => {
        toasts = [];
        written = [];
        originalClipboardItem = globals.ClipboardItem;
        originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        sandbox.stub(MobileSnackbar, 'show').callsFake(message => { toasts.push(message); });
    });

    afterEach(() => {
        sandbox.restore();
        globals.ClipboardItem = originalClipboardItem;
        if (originalClipboard) {
            Object.defineProperty(navigator, 'clipboard', originalClipboard);
        } else {
            delete (navigator as unknown as { clipboard?: unknown }).clipboard;
        }
    });

    it('starts the write inside the tap, before the full conversation has arrived', async () => {
        let started = false;
        let blob: Promise<Blob> | undefined;
        useClipboardWrite(async items => {
            started = true;
            blob = items[0].data['text/plain'];
            await blob;
        });
        let arrive: (conv: QaapAgentConversationDTO) => void = () => undefined;
        const done = copy(new Promise(resolve => { arrive = resolve; }));
        expect(started).to.equal(true);
        arrive(conversation('hello'));
        await done;
        expect((await blob!).size).to.be.greaterThan(0);
        expect(written).to.deep.equal([]);
        expect(toasts).to.deep.equal(['Conversation copied']);
    });

    it('writes the usual way when the browser refuses the promised write', async () => {
        useClipboardWrite(async () => { throw new Error('NotAllowedError'); });
        await copy(Promise.resolve(conversation('hello')));
        expect(written).to.have.lengthOf(1);
        expect(written[0]).to.include('hello');
        expect(toasts).to.deep.equal(['Conversation copied']);
    });

    it('never reports a copy when the conversation could not be read or is empty', async () => {
        useClipboardWrite(async items => { await items[0].data['text/plain']; });
        await copy(Promise.reject(new Error('offline')));
        await copy(Promise.resolve(conversation('')));
        expect(written).to.deep.equal([]);
        expect(toasts).to.deep.equal(['Could not copy', 'No messages to copy']);
    });
});
