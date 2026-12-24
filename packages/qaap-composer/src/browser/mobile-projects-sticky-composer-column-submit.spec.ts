// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsStickyComposerColumnUi, type MobileProjectsStickyComposerColumnHost } from './mobile-projects-sticky-composer-column-ui';
import { resolveStickyComposerContextEntry } from './qaap-sticky-composer-context-ui';

describe('sticky composer submit validation', () => {
    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM();
    });

    it('keeps the original draft and permits an immediate retry after rejection', () => {
        const originalDraft = '  Send this prompt  ';
        let savedDraft = originalDraft;
        let blocked = true;
        const submitted: string[] = [];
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
            getContext: () => [],
            clearContext: () => undefined,
            removeContextItem: () => undefined,
            formatContextChip: resolveStickyComposerContextEntry,
            getDraft: () => savedDraft,
            setDraft: value => { savedDraft = value; },
            resolveAgentLabel: () => 'Claude',
            resolveAgentId: () => 'claude',
            onAttach: () => undefined,
            onOpenAgentSheet: () => undefined,
            canSubmit: true,
            onSubmitWithValidation: (draft, sent, accept) => {
                expect(sent.source).to.equal(originalDraft.trim());
                expect(savedDraft).to.equal(originalDraft);
                if (blocked) {
                    return;
                }
                accept();
                expect(savedDraft).to.equal('');
                submitted.push(draft);
            },
        });
        document.body.appendChild(column);
        const input = column.querySelector('textarea')!;
        const pressEnter = (): void => {
            input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        };

        pressEnter();
        expect(input.value).to.equal(originalDraft);
        expect(savedDraft).to.equal(originalDraft);
        expect(submitted).to.deep.equal([]);

        blocked = false;
        pressEnter();
        expect(input.value).to.equal('');
        expect(submitted).to.deep.equal([originalDraft.trim()]);
        column.remove();
    });
});
