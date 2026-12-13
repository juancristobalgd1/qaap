// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { parseHTML } from 'linkedom';
import {
    applySyncChatMarkdownHost,
    applyWorkerStreamPatchToHost,
} from './qaap-chat-markdown-worker-bridge';
import { resetSharedChatMarkdownItForTests } from './qaap-chat-markdown-render';
import {
    TRANSCRIPT_STREAM_FROZEN_CLASS,
    TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS,
    TRANSCRIPT_STREAM_TAIL_CLASS,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-streaming-markdown-view';

disableImportJSDOM();

describe('qaap-chat-markdown-worker-bridge', () => {
    const { document } = parseHTML('<!DOCTYPE html><html><body></body></html>');
    let previousDocument: Document | undefined;

    beforeEach(() => {
        previousDocument = globalThis.document;
        (globalThis as typeof globalThis & { document: Document }).document = document as unknown as Document;
    });

    afterEach(() => {
        resetSharedChatMarkdownItForTests();
        if (previousDocument) {
            globalThis.document = previousDocument;
        }
    });

    it('keeps worker-rendered block nodes when the settled IDE markdown is identical', () => {
        const host = document.createElement('div');
        document.body.append(host);
        const markdown = 'Finished.\n\n**answer**';
        applyWorkerStreamPatchToHost(host, {
            stableLength: 11,
            totalLength: markdown.length,
            frozenHtml: '<p>Finished.</p>\n',
            tailHtml: '<p><strong>answer</strong></p>\n',
        }, markdown);
        const frozen = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)!;
        const tail = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)!;
        const frozenBlock = frozen.firstElementChild;
        const tailBlock = tail.firstElementChild;

        applySyncChatMarkdownHost(host, markdown);

        expect(frozen.firstElementChild).to.equal(frozenBlock);
        expect(tail.firstElementChild).to.equal(tailBlock);
        expect(frozenBlock?.isConnected).to.equal(true);
        expect(tailBlock?.isConnected).to.equal(true);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`)).to.equal(null);
        expect(host.querySelector('strong')?.textContent).to.equal('answer');
    });

    it('keeps the div wrapper for ordinary synchronous markdown', () => {
        const host = document.createElement('div');
        document.body.append(host);

        applySyncChatMarkdownHost(host, 'Ordinary **markdown**.');

        expect(host.children).to.have.length(1);
        expect(host.firstElementChild?.tagName).to.equal('DIV');
        expect(host.firstElementChild?.querySelector('strong')?.textContent).to.equal('markdown');
    });
});
