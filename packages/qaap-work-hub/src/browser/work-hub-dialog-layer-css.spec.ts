// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Theia dialogs (layer 5000) opened from the Work Hub (9550) or over the open conversation (composer sheet 2147483002)
 * must render above both, and below the Work Hub snackbar (2147483020) so errors still show on top.
 */
describe('Work Hub dialog layer CSS', () => {
    function read(file: string): string {
        // Windows checkouts get CRLF; the selectors below are matched with `\n`.
        return fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'browser', 'style', file), 'utf8').replace(/\r\n/g, '\n');
    }

    /** The z-index of the first rule whose selector list contains exactly `selector` and that sets one. */
    function zIndexOf(css: string, selector: string): number {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rule = new RegExp(`(?:^|\\n|,\\s*)${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, 'g');
        for (let match = rule.exec(css); match; match = rule.exec(css)) {
            const zIndex = /z-index:\s*(\d+)/.exec(match[1]);
            if (zIndex) {
                return Number(zIndex[1]);
            }
        }
        expect.fail(`no z-index rule for ${selector}`);
    }

    const conversation = read('mobile-workbench-conversation.css');
    const chrome = read('mobile-workbench-chrome.css');
    const handoff = read('qaap-cloud-handoff.css');
    const projects = read('mobile-workbench-projects.css');

    const snackbar = zIndexOf(chrome, '.theia-mobile-snackbar');
    const conversationSheet = zIndexOf(conversation, '.theia-mobile-sticky-composer-sheet.theia-mod-transcript-overlay');
    const workHub = zIndexOf(projects, '#theia-app-shell.theia-mod-mobile-one-column .theia-mobile-projects');

    it('lifts every Theia dialog while the Work Hub is visible, not only with the sidebar open or the transcript overlay', () => {
        const layer = zIndexOf(conversation, 'body.theia-mobile-mod-has-work-hub-visible.theia-mobile-mod-has-work-hub-visible .lm-Widget.dialogOverlay');
        expect(layer).to.be.greaterThan(workHub);
        expect(layer).to.be.greaterThan(conversationSheet);
        expect(layer).to.be.lessThan(snackbar);
    });

    it('always lifts the cloud-handoff dialogs, whatever the body classes say', () => {
        const layer = zIndexOf(handoff, '.lm-Widget.dialogOverlay.qaap-cloud-handoff-dialog-overlay');
        expect(layer).to.be.greaterThan(workHub);
        expect(layer).to.be.greaterThan(conversationSheet);
        expect(layer).to.be.lessThan(snackbar);
    });
});
