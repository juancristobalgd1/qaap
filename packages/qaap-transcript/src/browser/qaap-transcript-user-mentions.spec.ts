// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { decorateTranscriptUserMentions, markTranscriptUserText } from './qaap-transcript-user-mentions';

describe('qaap-transcript-user-mentions', () => {

    useSuiteJSDOM();

    const mentions = (html: string, fileNames?: readonly string[]): string[] => {
        const host = document.createElement('div');
        host.innerHTML = html;
        if (fileNames) {
            markTranscriptUserText(host, fileNames);
        }
        decorateTranscriptUserMentions(host, host);
        return [...host.querySelectorAll('.qaap-transcript-user-mention')].map(node => `${node.className.split('theia-mod-')[1]}:${node.textContent}`);
    };

    it('paints a harness mention and the files sent with the message', () => {
        const found = mentions('<p>@codex what is wrong in image.png and a+b (1).txt?</p>', ['image.png', 'a+b (1).txt']);
        expect(found).to.have.length(3);
        expect(found[0]).to.match(/^agent:Codex/);
        expect(found.slice(1)).to.deep.equal(['file:image.png', 'file:a+b (1).txt']);
    });

    it('leaves code, links, emails, unknown names and longer paths alone', () => {
        expect(mentions('<p><code>@codex</code> <a href="#">image.png</a> me@codex.dev @nobody src/image.png image.png-old</p>', ['image.png'])).to.deep.equal([]);
    });

    it('does nothing in a message that is not the user\'s', () => {
        expect(mentions('<p>@codex image.png</p>')).to.deep.equal([]);
    });

    it('keeps the text around the mentions', () => {
        const host = document.createElement('div');
        host.innerHTML = '<p>see image.png now</p>';
        markTranscriptUserText(host, ['image.png']);
        decorateTranscriptUserMentions(host, host);
        decorateTranscriptUserMentions(host, host);
        expect(host.textContent).to.equal('see image.png now');
        expect(host.querySelectorAll('.qaap-transcript-user-mention')).to.have.length(1);
    });
});
