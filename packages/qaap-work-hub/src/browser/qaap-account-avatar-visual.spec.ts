// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import { clearQaapAuthSession, placeholderQaapAuthUser, readQaapAccountUser, readQaapSignedIn, writeQaapAuthSession } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { renderQaapAccountAvatarVisual, resolveQaapAccountMenuProfile } from './qaap-account-avatar-visual';
disableImportJSDOM();

describe('account avatar and menu profile', () => {

    let disable: () => void;
    let nodeCustomEvent: typeof CustomEvent;
    beforeEach(() => {
        disable = enableJSDOM();
        // Node has a CustomEvent of its own, which a jsdom window does not take.
        nodeCustomEvent = globalThis.CustomEvent;
        globalThis.CustomEvent = window.CustomEvent as typeof CustomEvent;
    });
    afterEach(() => {
        clearQaapAuthSession();
        globalThis.CustomEvent = nodeCustomEvent;
        disable();
    });

    const avatar = (): HTMLElement => {
        const host = document.createElement('div');
        renderQaapAccountAvatarVisual(host, { titleTarget: host });
        return host;
    };

    it('shows nobody in local mode: its stand-in user is not an account', () => {
        writeQaapAuthSession('gitlab', placeholderQaapAuthUser('gitlab'));
        expect(readQaapSignedIn()).to.equal(true);
        expect(readQaapAccountUser()).to.equal(undefined);
        expect(resolveQaapAccountMenuProfile()).to.equal(undefined);
        expect(avatar().textContent).to.equal('');
        expect(avatar().querySelector('.codicon-account')).to.not.equal(null);
        expect(avatar().title).to.equal('Sign in with GitHub');
    });

    it('shows the GitHub account that is signed in', () => {
        writeQaapAuthSession('github', { provider: 'github', login: 'octo', name: 'Octo Cat' });
        expect(resolveQaapAccountMenuProfile()).to.include({ name: 'Octo Cat', login: 'octo' });
        expect(avatar().textContent).to.equal('OC');
        expect(avatar().title).to.equal('Octo Cat');
    });
});
