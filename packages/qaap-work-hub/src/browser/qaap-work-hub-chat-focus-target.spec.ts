// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { resolveWorkHubChatFocusTarget as ResolveWorkHubChatFocusTarget } from './qaap-work-hub-chat-focus-target';

disableImportJSDOM();

describe('qaap-work-hub-chat-focus-target', () => {

    let disableJSDOM: (() => void) | undefined;
    let resolveWorkHubChatFocusTarget: typeof ResolveWorkHubChatFocusTarget;

    before(() => {
        disableJSDOM = enableJSDOM();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        resolveWorkHubChatFocusTarget = require('./qaap-work-hub-chat-focus-target').resolveWorkHubChatFocusTarget;
    });

    after(() => {
        disableJSDOM?.();
    });

    /** Panel markup in the order it has in the chat: the header with the sessions history button comes first. */
    function createPanel(options: { composer: boolean; composerDisabled?: boolean }): { panel: HTMLElement; root: HTMLElement; sessionsButton: HTMLButtonElement } {
        const root = document.createElement('div');
        root.tabIndex = -1;
        const panel = document.createElement('div');
        const header = document.createElement('header');
        const sessionsButton = document.createElement('button');
        sessionsButton.className = 'theia-mobile-projects-sessions-menu';
        header.appendChild(sessionsButton);
        panel.appendChild(header);
        if (options.composer) {
            const textarea = document.createElement('textarea');
            textarea.disabled = options.composerDisabled === true;
            panel.appendChild(textarea);
        }
        root.appendChild(panel);
        document.body.appendChild(root);
        return { panel, root, sessionsButton };
    }

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('focuses the composer input, not the sessions history button, on activation', () => {
        const { panel, root, sessionsButton } = createPanel({ composer: true });
        const target = resolveWorkHubChatFocusTarget(panel, root);
        expect(target.tagName).to.equal('TEXTAREA');
        expect(target).to.not.equal(sessionsButton);
    });

    it('falls back to the widget root (tabindex -1) when there is no composer', () => {
        const { panel, root, sessionsButton } = createPanel({ composer: false });
        const target = resolveWorkHubChatFocusTarget(panel, root);
        expect(target).to.equal(root);
        expect(target.tabIndex).to.equal(-1);
        expect(target).to.not.equal(sessionsButton);
    });

    it('does not pick a disabled composer; the widget root is focused instead', () => {
        const { panel, root, sessionsButton } = createPanel({ composer: true, composerDisabled: true });
        const target = resolveWorkHubChatFocusTarget(panel, root);
        expect(target).to.equal(root);
        expect(target).to.not.equal(sessionsButton);
    });

    it('falls back to the widget root when the panel is not rendered yet', () => {
        const { root } = createPanel({ composer: false });
        expect(resolveWorkHubChatFocusTarget(undefined, root)).to.equal(root);
    });
});
