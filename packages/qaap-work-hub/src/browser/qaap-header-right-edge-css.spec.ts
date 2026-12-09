// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Desktop Work Hub, 1363 px: the view switch ("Toggle views panel") sat 14 px from the viewport edge with the
 * sessions sidebar closed and 30 px with it open (second external QA, Dec 2026). The sidebar-open header rules set a
 * 28 px right padding over the view's own 12 px. Both states must keep the same right edge.
 */
describe('Work Hub header right edge with the sessions sidebar open', () => {
    const styleDir = path.join(__dirname, '..', '..', 'src', 'browser', 'style');
    const sidebarCss = fs.readFileSync(path.join(styleDir, 'qaap-work-hub-sessions-sidebar.css'), 'utf8');
    const workHubCss = fs.readFileSync(path.join(styleDir, 'mobile-workbench-work-hub.css'), 'utf8');
    const handoffCss = fs.readFileSync(path.join(styleDir, 'qaap-cloud-handoff.css'), 'utf8');

    /** Declaration blocks of the rules whose selector list mentions the sidebar-open header. */
    function sidebarOpenHeaderBlocks(): string[] {
        const blocks: string[] = [];
        const rule = /([^{}]+)\{([^{}]*)\}/g;
        let match: RegExpExecArray | null;
        while ((match = rule.exec(sidebarCss)) !== null) {
            const selector = match[1];
            if (/theia-mobile-mod-sessions-sidebar-open/.test(selector) && /\.theia-mobile-projects-header(?![-\w])/.test(selector)) {
                blocks.push(match[2]);
            }
        }
        return blocks;
    }

    it('never sets the header\'s right padding (nor the padding shorthand) when the sidebar is open', () => {
        const blocks = sidebarOpenHeaderBlocks();
        expect(blocks.length, 'the sidebar-open header rules exist').to.be.greaterThan(0);
        for (const block of blocks) {
            expect(block).to.not.match(/padding-right\s*:/);
            expect(block).to.not.match(/(^|[;\s])padding\s*:/);
        }
    });

    it('keeps the 28 px left inset with the sidebar open', () => {
        expect(sidebarOpenHeaderBlocks().some(block => /padding-left\s*:\s*28px/.test(block))).to.equal(true);
    });

    it('leaves the right edge to the task view header (the same 12 px pad in both states)', () => {
        expect(workHubCss).to.match(
            /\.theia-mobile-projects\.theia-mod-agents-hub-shell-active \.theia-mobile-projects-header[^{]*\{[^}]*padding-right:\s*max\(var\(--theia-mobile-execution-chrome-pad-x\)/s,
        );
    });

    it('keeps the hidden header handoff button out of the layout', () => {
        expect(handoffCss).to.match(/\.qaap-work-hub-header-cloud-handoff-btn\[hidden\]\s*\{\s*display:\s*none !important;/);
    });
});
