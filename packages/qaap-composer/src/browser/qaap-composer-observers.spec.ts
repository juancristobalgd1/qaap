// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QaapChatInputCodexLayoutContribution } from './qaap-chat-input-codex-contribution';
import { QaapChatMicTranscribeContribution } from './qaap-chat-mic-transcribe-contribution';

disableImportJSDOM();

describe('composer document.body MutationObservers', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM();
    });

    it('QaapChatMicTranscribeContribution ignores streaming transcript mutations and reacts to new toolbars', async () => {
        const contribution = new QaapChatMicTranscribeContribution();
        contribution.onStart();
        let qsaCalls = 0;
        const origQSA = Element.prototype.querySelectorAll;
        Element.prototype.querySelectorAll = function (sel: string): NodeListOf<Element> {
            qsaCalls++;
            return origQSA.call(this, sel);
        };
        try {
            const content = document.createElement('div');
            content.className = 'theia-mobile-agent-transcript-content';
            document.body.append(content);
            await Promise.resolve();
            qsaCalls = 0;

            for (let i = 0; i < 40; i++) {
                const line = document.createElement('div');
                line.className = 'qaap-code-line';
                line.textContent = `line ${i}`;
                content.append(line);
            }
            await Promise.resolve();
            expect(qsaCalls).to.equal(0);

            const chatInput = document.createElement('div');
            chatInput.className = 'theia-ChatInput';
            const right = document.createElement('div');
            right.className = 'theia-ChatInputOptions-right';
            chatInput.append(right);
            document.body.append(chatInput);
            await Promise.resolve();
            expect(right.querySelector('.qaap-chat-mic-btn')).to.not.equal(null);
        } finally {
            Element.prototype.querySelectorAll = origQSA;
            contribution.onStop();
        }
    });

    it('QaapChatInputCodexLayoutContribution ignores streaming transcript mutations and reacts to new editor boxes', async () => {
        const contribution = new QaapChatInputCodexLayoutContribution();
        contribution.onStart();
        let qsaCalls = 0;
        const origQSA = Element.prototype.querySelectorAll;
        Element.prototype.querySelectorAll = function (sel: string): NodeListOf<Element> {
            qsaCalls++;
            return origQSA.call(this, sel);
        };
        try {
            const content = document.createElement('div');
            content.className = 'theia-mobile-agent-transcript-content';
            document.body.append(content);
            await Promise.resolve();
            qsaCalls = 0;

            for (let i = 0; i < 40; i++) {
                const line = document.createElement('div');
                line.className = 'qaap-code-line';
                line.textContent = `line ${i}`;
                content.append(line);
            }
            await Promise.resolve();
            expect(qsaCalls).to.equal(0);

            const box = document.createElement('div');
            box.className = 'theia-ChatInput-Editor-Box';
            document.body.append(box);
            await Promise.resolve();
            expect(box.classList.contains('qaap-codex-input-shell')).to.equal(true);
        } finally {
            Element.prototype.querySelectorAll = origQSA;
            contribution.onStop();
        }
    });
});
