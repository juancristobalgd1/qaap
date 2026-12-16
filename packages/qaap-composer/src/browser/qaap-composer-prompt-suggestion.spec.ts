// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    attachQaapComposerPromptSuggestion,
    resetQaapComposerPromptSuggestionDismissals,
    type QaapComposerPromptSuggestionController,
    type QaapComposerPromptSuggestionSource,
} from './qaap-composer-prompt-suggestion';

describe('qaap-composer-prompt-suggestion', () => {

    let disableJSDOM: (() => void) | undefined;
    let input: HTMLTextAreaElement;
    let hintHost: HTMLElement;
    let source: QaapComposerPromptSuggestionSource | undefined;
    let working: boolean;
    let draft: string;
    let controller: QaapComposerPromptSuggestionController;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        resetQaapComposerPromptSuggestionDismissals();
        hintHost = document.createElement('div');
        input = document.createElement('textarea');
        input.placeholder = 'Message Claude';
        hintHost.append(input);
        document.body.append(hintHost);
        source = { conversationId: 'c1', suggestion: { text: 'run the tests', taskId: 't1' } };
        working = false;
        draft = '';
        input.addEventListener('input', () => { draft = input.value; });
        controller = attachQaapComposerPromptSuggestion({
            input,
            hintHost,
            getSource: () => source,
            isAvailable: () => !working,
            insert: text => {
                input.value = text;
                input.dispatchEvent(new window.Event('input'));
            },
        });
    });

    afterEach(() => {
        hintHost.remove();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const hint = (): HTMLButtonElement => hintHost.querySelector<HTMLButtonElement>('.qaap-composer-prompt-suggestion-hint')!;
    const key = (k: string, init: KeyboardEventInit = {}): KeyboardEvent => new window.KeyboardEvent('keydown', { key: k, cancelable: true, ...init });
    const type = (text: string): void => {
        input.value = text;
        input.dispatchEvent(new window.Event('input'));
    };

    it('shows the suggestion as ghost text with the Tab hint in the empty input', () => {
        expect(input.placeholder).to.equal('run the tests');
        expect(input.classList.contains('theia-mod-prompt-suggestion')).to.equal(true);
        expect(hint().hidden).to.equal(false);
        expect(controller.visibleText).to.equal('run the tests');
    });

    it('Tab inserts it into the draft', () => {
        const ev = key('Tab');
        expect(controller.handleKeydown(ev)).to.equal(true);
        expect(ev.defaultPrevented).to.equal(true);
        expect(draft).to.equal('run the tests');
        expect(hint().hidden).to.equal(true);
        expect(input.placeholder).to.equal('Message Claude');
    });

    it('ArrowRight on the empty draft inserts it; modified keys and IME composition do not', () => {
        expect(controller.handleKeydown(key('Tab', { shiftKey: true }))).to.equal(false);
        expect(controller.handleKeydown(key('Tab', { isComposing: true }))).to.equal(false);
        expect(controller.handleKeydown(key('ArrowRight'))).to.equal(true);
        expect(draft).to.equal('run the tests');
    });

    it('Escape dismisses it for that turn, across composer re-renders', () => {
        expect(controller.handleKeydown(key('Escape'))).to.equal(true);
        expect(input.placeholder).to.equal('Message Claude');
        expect(hint().hidden).to.equal(true);
        controller.sync();
        expect(controller.visibleText).to.equal(undefined);
        // A newer turn's suggestion shows again.
        source = { conversationId: 'c1', suggestion: { text: 'commit this', taskId: 't2' } };
        controller.sync();
        expect(controller.visibleText).to.equal('commit this');
    });

    it('typing hides it and Tab keeps its normal behaviour', () => {
        type('f');
        expect(hint().hidden).to.equal(true);
        expect(input.placeholder).to.equal('Message Claude');
        expect(controller.handleKeydown(key('Tab'))).to.equal(false);
        type('');
        expect(controller.visibleText).to.equal('run the tests');
    });

    it('a send dismisses it and a running turn hides it', () => {
        working = true;
        controller.sync();
        expect(controller.visibleText).to.equal(undefined);
        working = false;
        controller.noteSubmit();
        expect(controller.visibleText).to.equal(undefined);
    });

    it('tapping the hint chip inserts it (touch has no Tab)', () => {
        hint().click();
        expect(draft).to.equal('run the tests');
    });

    it('shows nothing without a suggestion (any other harness)', () => {
        source = undefined;
        controller.sync();
        expect(controller.visibleText).to.equal(undefined);
        expect(hint().hidden).to.equal(true);
        expect(controller.handleKeydown(key('Tab'))).to.equal(false);
    });

    it('preserves a placeholder set by another controller (e.g. moved-to-cloud lock) when hiding', () => {
        expect(input.placeholder).to.equal('run the tests');
        input.disabled = true;
        input.placeholder = 'This conversation is in Qaaq cloud';
        controller.sync();
        expect(controller.visibleText).to.equal(undefined);
        expect(hint().hidden).to.equal(true);
        expect(input.placeholder).to.equal('This conversation is in Qaaq cloud');
        // Subsequent syncs while disabled must not overwrite the locked placeholder either.
        controller.sync();
        expect(input.placeholder).to.equal('This conversation is in Qaaq cloud');
    });
});
