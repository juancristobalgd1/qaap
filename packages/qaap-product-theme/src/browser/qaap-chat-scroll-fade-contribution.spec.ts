// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { FrontendApplication } from '@theia/core/lib/browser/frontend-application';
import { QaapChatScrollFadeContribution } from './qaap-chat-scroll-fade-contribution';

describe('QaapChatScrollFadeContribution', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM();
    });

    it('ignores streaming transcript mutations and still patches newly mounted scroll hosts', async () => {
        const contribution = new QaapChatScrollFadeContribution();
        contribution.onStart({} as FrontendApplication);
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
                if (i % 10 === 0) {
                    line.classList.add('is-streaming');
                }
            }
            await Promise.resolve();
            expect(qsaCalls).to.equal(0);

            const transcript = document.createElement('div');
            transcript.className = 'theia-mobile-agent-transcript';
            document.body.append(transcript);
            await Promise.resolve();
            expect(transcript.dataset.qaapChatScrollFade).to.equal('true');
        } finally {
            Element.prototype.querySelectorAll = origQSA;
            contribution.onStop({} as FrontendApplication);
        }
    });
});
