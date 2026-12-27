// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsStickyComposerColumnUi, type MobileProjectsStickyComposerColumnHost } from './mobile-projects-sticky-composer-column-ui';
import { resolveStickyComposerContextEntry } from './qaap-sticky-composer-context-ui';
import { QAAP_COMPOSER_STOP_CLICK_GUARD_MS } from '../common/qaap-composer-send-stop';

/** The composer is rebuilt while a turn starts and runs; the double-tap guard of Stop must not start over each time. */
describe('sticky composer Stop guard across rebuilds', () => {
    let disableJSDOM: () => void;
    const realNow = Date.now;
    let now: number;
    let stops: number;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        now = 1_000_000;
        stops = 0;
        Date.now = () => now;
    });

    afterEach(() => {
        Date.now = realNow;
        document.body.innerHTML = '';
        disableJSDOM();
    });

    const build = (conversationId: string | undefined): HTMLButtonElement => {
        const host = {
            stickyComposerAgentsUi: {
                isAgentDisconnected: () => false,
                resolveModelLabel: () => '',
                resolveStickyComposerAgentModel: () => undefined,
                warmModelLabels: () => undefined,
            },
        } as unknown as MobileProjectsStickyComposerColumnHost;
        const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
            project: { id: 'p' } as MobileProjectEntry,
            conversationId,
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: resolveStickyComposerContextEntry,
            getDraft: () => '',
            setDraft: () => undefined,
            resolveAgentLabel: () => 'Claude',
            resolveAgentId: () => 'claude',
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            canSubmit: true,
            isAgentWorking: () => true,
            onStop: () => { stops++; },
            onSubmit: () => undefined,
        });
        document.body.replaceChildren(column);
        return column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
    };

    it('stops on a click past the window even when the composer was rebuilt just before it', () => {
        build('conv-rebuilt');
        now += QAAP_COMPOSER_STOP_CLICK_GUARD_MS - 100;
        build('conv-rebuilt');
        now += 200;
        build('conv-rebuilt').click();
        expect(stops).to.equal(1);
    });

    it('still ignores a quick second tap, rebuilt or not', () => {
        build('conv-double-tap');
        now += 100;
        build('conv-double-tap').click();
        expect(stops).to.equal(0);
    });

    it('keeps one conversation\'s window apart from another\'s', () => {
        build('conv-first');
        now += QAAP_COMPOSER_STOP_CLICK_GUARD_MS * 2;
        build('conv-second').click();
        expect(stops).to.equal(0);
    });

    it('guards each build on its own without a conversation', () => {
        build(undefined);
        now += QAAP_COMPOSER_STOP_CLICK_GUARD_MS * 2;
        build(undefined).click();
        expect(stops).to.equal(0);
    });
});
