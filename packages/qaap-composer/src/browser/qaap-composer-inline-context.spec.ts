// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import { expect } from 'chai';
import {
    attachComposerMcp, attachComposerPlugin, composerContextRequests, composerPluginIds, type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { QaapComposerInlineTokens } from '../common/qaap-composer-inline-tokens';
import { attachComposerInlineContext } from './qaap-composer-inline-context';
disableJSDOM();

describe('attachComposerInlineContext', () => {

    let restore: () => void;
    before(() => { restore = enableJSDOM(); });
    after(() => restore());

    const { fileText, toSentDraft, skillText } = QaapComposerInlineTokens;

    function setUp(draft: string): { input: HTMLTextAreaElement; context: StickyComposerContextEntry[]; switches: boolean[]; type(value: string): void; write(value: string): void } {
        const input = document.createElement('textarea');
        input.value = draft;
        const context: StickyComposerContextEntry[] = [];
        const switches: boolean[] = [];
        attachComposerPlugin(context, { id: 'jupyter@mkt', name: 'Jupyter Notebook' });
        attachComposerMcp(context, { id: 's1', name: 'Linear', setAttached: attached => switches.push(attached) });
        attachComposerInlineContext({ input, getContext: () => context, setDraft: () => undefined });
        const change = (value: string, event: Event): void => { input.value = value; input.dispatchEvent(event); };
        return {
            input, context, switches,
            type: value => change(value, new window.InputEvent('input', { inputType: 'insertText' })),
            write: value => change(value, new window.Event('input')),
        };
    }

    it('writes what goes with the message, once', () => {
        const { input, context } = setUp(`run ${fileText('Linear')} `);
        expect(input.value).to.equal(`run ${fileText('Linear')} ${fileText('Jupyter Notebook')} `);
        expect(composerContextRequests(context)).to.deep.equal([]);
        expect(toSentDraft(`${skillText('plugin-creator')} ${input.value}`).text).to.equal('/plugin-creator run Linear Jupyter Notebook');
    });

    it('drops what the user deletes from the text, and undo gives it back', () => {
        const { input, context, switches, type } = setUp('run ');
        const all = input.value;
        type(`run ${fileText('Linear')} `);
        expect(composerPluginIds(context)).to.equal(undefined);
        type('run ');
        expect(context).to.have.length(0);
        type(all);
        expect(composerPluginIds(context)).to.deep.equal(['jupyter@mkt']);
        expect(switches).to.deep.equal([false, true]);
    });

    it('takes back a server the backend refused to switch off, once', () => {
        const { input, context, switches, type, write } = setUp('run ');
        const server = context.find(entry => entry.mcp)!.mcp!;
        type(`run ${fileText('Jupyter Notebook')} `);
        attachComposerMcp(context, server);
        write(`${input.value}${fileText('Linear')} `);
        type(`${input.value}now`);
        expect(context.filter(entry => entry.mcp)).to.have.length(1);
        expect(switches).to.deep.equal([false]);
    });

    it('keeps it when Qaap rewrites the text, and lets it go when Qaap clears it', () => {
        const { input, context, write } = setUp('run ');
        write('a better prompt');
        expect(input.value).to.equal(`a better prompt ${fileText('Jupyter Notebook')} ${fileText('Linear')} `);
        expect(context).to.have.length(2);
        write('');
        expect(context).to.have.length(0);
    });
});
