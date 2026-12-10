// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/** Restore lives in the ⋮ overflow menu, so maximizing must never hide the ⋮ button. */
describe('maximized preview toolbar CSS', () => {
    // Windows checkouts get CRLF; selectors are matched line by line.
    const css = fs.readFileSync(
        path.join(__dirname, '..', '..', 'src', 'browser', 'style', 'qaap-agent-preview-chrome.css'),
        'utf8',
    ).replace(/\r\n/g, '\n');

    it('exempts the overflow button from every rule that hides toolbar children while maximized', () => {
        const hidingToolbarChildren = css.split('\n')
            .filter(line => line.startsWith('body.qaap-mod-preview-maximized ')
                && /toolbar(-read-only)? > :not\(\.theia-mini-browser-workbench-controls\)/.test(line));
        expect(hidingToolbarChildren.length, 'maximized toolbar rules').to.be.greaterThan(0);
        for (const line of hidingToolbarChildren) {
            expect(line, line).to.contain(':not(.qaap-agent-preview-toolbar-overflow)');
        }
    });
});
