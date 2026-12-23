// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { readFileSync } from 'fs';
import * as path from 'path';

describe('virtual transcript scroller style', () => {
    const css = readFileSync(path.resolve(__dirname, '../../src/browser/style/mobile-workbench-conversation.css'), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (selector: string): string => {
        const start = css.indexOf(`\n${selector} {`);
        expect(start, `${selector} rule`).to.be.greaterThan(-1);
        return css.slice(start, css.indexOf('}', start));
    };

    // jsdom has no scroll anchoring: the movement itself is covered by qaap-transcript-long-streaming-perf.ui-spec.ts.
    it('turns native scroll anchoring off for the scroller, not only for the list inside it', () => {
        // The live status row is a sibling of the list. When only the list was excluded, the browser anchored to that
        // row and streaming below moved a reader who had scrolled up from the end.
        expect(rule('.theia-mobile-agent-transcript.theia-mod-virtual-scroll')).to.match(/overflow-anchor:\s*none/);
    });
});
