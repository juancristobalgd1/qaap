// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/** Keyboard open on a phone: the welcome chips stay on one line, and the welcome gives up space in a fixed order. */
describe('keyboard-open welcome CSS', () => {
    // Windows checkouts get CRLF; the selectors below are matched with `\n`.
    const styleDir = path.join(__dirname, '..', '..', 'src', 'browser', 'style');
    const readStyle = (name: string): string => fs.readFileSync(path.join(styleDir, name), 'utf8').replace(/\r\n/g, '\n');
    const tabsCss = readStyle('qaap-work-hub-header-tabs.css');
    const conversationCss = readStyle('mobile-workbench-conversation.css');

    /** Declarations of the first rule for `selector`, also when it sits inside an @media block (indented). */
    function declarations(css: string, selector: string): string {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`(?:^|\\n)[ \\t]*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
        expect(match, `rule ${selector}`).to.not.equal(null);
        return match![1];
    }

    it('keeps the welcome chips on one line that scrolls sideways when the keyboard is open on a phone', () => {
        const media = /@media \(max-width: 767px\) \{[\s\S]*?body\.theia-mobile-mod-keyboard-open \.qaap-empty-welcome-workspace-controls \{/;
        expect(tabsCss).to.match(media);
        const row = declarations(tabsCss, 'body.theia-mobile-mod-keyboard-open .qaap-empty-welcome-workspace-controls');
        expect(row).to.match(/flex-wrap:\s*nowrap;/);
        expect(row).to.match(/overflow-x:\s*auto;/);
        expect(row).to.match(/min-width:\s*0;/);
        expect(declarations(tabsCss, 'body.theia-mobile-mod-keyboard-open .qaap-empty-welcome-workspace-controls>.qaap-empty-welcome-project'))
            .to.match(/flex:\s*0 0 auto;/);
        // The wrapper is centred by its parent: without a width the one-line row widens the welcome.
        expect(declarations(tabsCss, 'body.theia-mobile-mod-keyboard-open .qaap-empty-welcome-extras')).to.match(/width:\s*100%;/);
    });

    it('hides the welcome mark first, then the quick-action strip, on a short keyboard-open viewport', () => {
        const logoRule = /@media \(max-width: 767px\) and \(max-height: 480px\) \{\s*body\.theia-mobile-mod-keyboard-open /;
        expect(conversationCss).to.match(logoRule);
        expect(conversationCss).to.match(/\.theia-mobile-agent-transcript-empty-logo \{\s*display:\s*none;/);
        const stripRule = /@media \(max-width: 767px\) and \(max-height: 440px\) \{\s*body\.theia-mobile-mod-keyboard-open /;
        expect(conversationCss).to.match(stripRule);
        expect(conversationCss).to.match(/\.theia-mobile-projects-sticky-composer>\.theia-mobile-agent-transcript-empty-actions \{\s*display:\s*none;/);
    });

    it('never hides the chips or the composer, and scopes every keyboard rule to the keyboard class', () => {
        const hiding = /display:\s*none;/g;
        const block = /@media \(max-width: 767px\) and \(max-height: 4\d0px\) \{[\s\S]*?\n\}\n/g;
        const blocks = conversationCss.match(block) ?? [];
        expect(blocks.length).to.equal(2);
        for (const rule of blocks) {
            expect(rule).to.contain('body.theia-mobile-mod-keyboard-open');
            expect(rule).to.not.match(/qaap-empty-welcome-project|sticky-composer-card/);
            expect(rule.match(hiding)?.length ?? 0).to.equal(1);
        }
    });
});
