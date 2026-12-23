// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import { expect } from 'chai';
import { withoutTextsRepeatingError } from './mobile-projects-transcript-messages-artifacts-ui-render';
disableJSDOM();

describe('withoutTextsRepeatingError', () => {

    const limit = "You've hit your weekly limit";

    it('leaves the error to the failure card and keeps everything else', () => {
        const tool = { type: 'tool' as const, id: 't', name: 'Read' };
        expect(withoutTextsRepeatingError([
            { type: 'text', content: `${limit}\n\nError: ${limit}` }, tool as never, { type: 'text', content: `Half done.\n\n${limit}` },
        ], limit)).to.deep.equal([tool, { type: 'text', content: 'Half done.' }]);
    });

    it('keeps a text that only mentions the error', () => {
        const text = { type: 'text' as const, content: `The page shows "${limit}" now.` };
        expect(withoutTextsRepeatingError([text], limit)).to.deep.equal([text]);
    });
});
