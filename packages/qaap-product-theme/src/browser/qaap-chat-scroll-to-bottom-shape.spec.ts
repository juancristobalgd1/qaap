// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/** Stylesheet of the scroll-to-end control, read from the source tree (CSS is not compiled). */
const stylesheet = path.resolve(__dirname, '../../src/browser/style/qaap-chat-scroll-to-bottom.css');

const rulesFor = (selectorPart: string): string[] => {
    const css = fs.readFileSync(stylesheet, 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules: string[] = [];
    const pattern = /([^{}]+)\{([^{}]*)\}/g;
    let match = pattern.exec(css);
    while (match) {
        if (match[1].includes(selectorPart)) {
            rules.push(match[2]);
        }
        match = pattern.exec(css);
    }
    return rules;
};

describe('scroll-to-end button shape', () => {
    it('is a square with softly rounded corners on every host, never a circle', () => {
        for (const selector of ['.theia-mobile-agent-transcript-scroll-to-bottom', '.theia-ChatTree-ScrollToBottom']) {
            const declarations = rulesFor(selector).join('\n');
            expect(declarations, selector).to.not.match(/border-radius:\s*50%/);
            expect(declarations, selector).to.match(/border-radius:\s*var\(--qaap-scroll-to-bottom-radius,\s*10px\)/);
            expect(declarations, selector).to.match(/width:\s*44px/);
            expect(declarations, selector).to.match(/height:\s*44px/);
        }
    });

    it('stays centred on the transcript column: no right-gutter override on the transcript hosts', () => {
        const declarations = rulesFor('.theia-mobile-agent-transcript-root .theia-mobile-agent-transcript-scroll-to-bottom').join('\n');
        expect(declarations).to.not.match(/right:\s*12px/);
        expect(declarations).to.not.match(/left:\s*auto/);
    });

    it('shows the unseen-message count as a corner badge that is not clipped by the button', () => {
        expect(rulesFor('.theia-mobile-agent-transcript-scroll-to-bottom').join('\n')).to.match(/overflow:\s*visible/);
        const badge = rulesFor('.theia-mobile-agent-transcript-scroll-badge').join('\n');
        expect(badge).to.match(/position:\s*absolute/);
        expect(badge).to.match(/min-width:\s*20px/);
    });
});
