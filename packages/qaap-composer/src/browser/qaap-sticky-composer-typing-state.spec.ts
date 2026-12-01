// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    discardStickyComposerTypingState,
    restoreStickyComposerTypingState,
    stashStickyComposerTypingState,
} from './qaap-sticky-composer-typing-state';

describe('qaap-sticky-composer-typing-state', () => {

    let disableJSDOM: (() => void) | undefined;
    let clock: sinon.SinonFakeTimers | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        clock = sinon.useFakeTimers();
    });

    afterEach(() => {
        clock?.restore();
        clock = undefined;
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    /** A composer host whose textarea mirrors every keystroke into `draft`, like the real composer. */
    function createComposer(): { host: HTMLElement; draft: () => string; remount: (restore: boolean) => void } {
        const host = document.createElement('div');
        document.body.append(host);
        let draft = '';
        const build = (): void => {
            const input = document.createElement('textarea');
            input.className = 'theia-mobile-projects-sticky-composer-input';
            input.value = draft;
            input.addEventListener('input', () => { draft = input.value; });
            host.append(input);
        };
        build();
        host.querySelector<HTMLTextAreaElement>('textarea')!.focus();
        return {
            host,
            draft: () => draft,
            remount: restore => {
                stashStickyComposerTypingState(host);
                host.replaceChildren();
                build();
                if (restore) {
                    restoreStickyComposerTypingState(host);
                }
            },
        };
    }

    /** The jsdom window's own `Event`: the Node global one is rejected by jsdom's dispatchEvent. */
    function inputEvent(): Event {
        return new (document.defaultView!.Event)('input', { bubbles: true });
    }

    /** A key press goes to whatever has the focus; with nothing focused it is lost, as in the browser. */
    function pressKey(char: string): void {
        const target = document.activeElement;
        if (target instanceof HTMLTextAreaElement) {
            const start = target.selectionStart ?? target.value.length;
            const end = target.selectionEnd ?? start;
            target.value = target.value.slice(0, start) + char + target.value.slice(end);
            target.setSelectionRange(start + 1, start + 1);
            target.dispatchEvent(inputEvent());
        }
    }

    /**
     * Types `text` in bursts of `burstLength` keys, `keyDelayMs` apart, with `pauseMs` between bursts. A background
     * remount (summary update, catalog refresh...) lands `remountAfterMs` into every pause.
     */
    function typeInBursts(composer: ReturnType<typeof createComposer>, text: string, options: {
        burstLength: number; keyDelayMs: number; pauseMs: number; remountAfterMs: number; restore: boolean;
    }): void {
        let at = 0;
        for (let index = 0; index < text.length; index++) {
            const char = text[index];
            setTimeout(() => pressKey(char), at);
            const endOfBurst = (index + 1) % options.burstLength === 0 && index + 1 < text.length;
            if (endOfBurst) {
                setTimeout(() => composer.remount(options.restore), at + options.remountAfterMs);
                at += options.pauseMs;
            } else {
                at += options.keyDelayMs;
            }
        }
        clock!.tick(at + 1);
    }

    const prompt = 'Add a /qa-fo page with a counter, a reset button and a test that clicks both buttons and checks the count.';

    it('keeps every character when the composer remounts during the pauses between bursts', () => {
        const composer = createComposer();
        typeInBursts(composer, prompt, { burstLength: 12, keyDelayMs: 80, pauseMs: 300, remountAfterMs: 280, restore: true });
        expect(composer.draft()).to.equal(prompt);
        expect(document.activeElement).to.equal(composer.host.querySelector('textarea'));
    });

    it('loses the typing after a remount that does not restore the focus (the bug)', () => {
        const composer = createComposer();
        typeInBursts(composer, prompt, { burstLength: 12, keyDelayMs: 80, pauseMs: 300, remountAfterMs: 280, restore: false });
        expect(composer.draft()).to.equal(prompt.slice(0, 12));
    });

    it('puts the caret back where it was when the user edits in the middle of the text', () => {
        const composer = createComposer();
        const input = composer.host.querySelector<HTMLTextAreaElement>('textarea')!;
        input.value = 'hello world';
        input.dispatchEvent(inputEvent());
        input.setSelectionRange(5, 5);
        composer.remount(true);
        pressKey(',');
        expect(composer.draft()).to.equal('hello, world');
    });

    it('never pulls the focus into the composer when it did not have it', () => {
        const composer = createComposer();
        const other = document.createElement('input');
        document.body.append(other);
        other.focus();
        composer.remount(true);
        expect(document.activeElement).to.equal(other);
    });

    it('keeps the new draft when the remount changed it on purpose and moves the caret to its end', () => {
        const composer = createComposer();
        const input = composer.host.querySelector<HTMLTextAreaElement>('textarea')!;
        input.value = 'sent prompt';
        input.dispatchEvent(inputEvent());
        stashStickyComposerTypingState(composer.host);
        composer.host.replaceChildren();
        const rebuilt = document.createElement('textarea');
        rebuilt.className = 'theia-mobile-projects-sticky-composer-input';
        rebuilt.value = 'restored draft after a failed send';
        composer.host.append(rebuilt);
        expect(restoreStickyComposerTypingState(composer.host)).to.equal(true);
        expect(rebuilt.value).to.equal('restored draft after a failed send');
        expect(rebuilt.selectionStart).to.equal(rebuilt.value.length);
        expect(document.activeElement).to.equal(rebuilt);
    });

    it('does nothing after the stash was discarded', () => {
        const composer = createComposer();
        stashStickyComposerTypingState(composer.host);
        discardStickyComposerTypingState(composer.host);
        expect(restoreStickyComposerTypingState(composer.host)).to.equal(false);
    });
});
