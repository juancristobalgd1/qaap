// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
// Modules below may touch the DOM while loading; it is removed again after the imports
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { createQaapEmptyWelcomeHints, resolveEmptyWelcomeHintIds, syncQaapEmptyWelcomeHints } from './qaap-empty-welcome-hints';

disableJSDOM();

describe('qaap-empty-welcome-hints', () => {

    let restoreDOM: () => void;
    const visible = (group: HTMLElement): (string | undefined)[] =>
        [...group.querySelectorAll<HTMLElement>('button')].filter(chip => !chip.hidden).map(chip => chip.dataset.welcomeHint);

    beforeEach(() => {
        restoreDOM = enableJSDOM();
    });

    afterEach(() => {
        restoreDOM();
    });

    it('offers Connect GitHub only while no account is signed in', () => {
        expect(resolveEmptyWelcomeHintIds(false)).to.deep.equal(['openProject', 'connectGithub']);
        expect(resolveEmptyWelcomeHintIds(true)).to.deep.equal(['openProject']);
    });

    it('omits Open a project when a project is already open', () => {
        expect(resolveEmptyWelcomeHintIds(false, true)).to.deep.equal(['connectGithub']);
        expect(resolveEmptyWelcomeHintIds(true, true)).to.deep.equal([]);
        expect(createQaapEmptyWelcomeHints(true, {
            openProject: () => undefined,
            connectGithub: () => undefined,
        }, true).hidden).to.equal(true);
    });

    it('renders one chip per hint and runs the matching existing action on click', () => {
        const calls: string[] = [];
        const group = createQaapEmptyWelcomeHints(false, {
            openProject: () => calls.push('openProject'),
            connectGithub: () => calls.push('connectGithub'),
        })!;
        const chips = [...group.querySelectorAll<HTMLButtonElement>('button.theia-mobile-agent-transcript-empty-hint')];
        expect(chips.map(chip => chip.getAttribute('data-welcome-hint'))).to.deep.equal(['openProject', 'connectGithub']);
        expect(chips.map(chip => chip.textContent)).to.deep.equal(['Open a project', 'Connect GitHub']);
        chips.forEach(chip => chip.click());
        expect(calls).to.deep.equal(['openProject', 'connectGithub']);
    });

    it('omits Connect GitHub when signed in', () => {
        const group = createQaapEmptyWelcomeHints(true, {
            openProject: () => undefined,
            connectGithub: () => undefined,
        })!;
        expect(visible(group)).to.deep.equal(['openProject']);
        expect(group.hidden).to.equal(false);
    });

    it('stops asking for GitHub when the account arrives after the chat was drawn', () => {
        const group = createQaapEmptyWelcomeHints(false, { openProject: () => undefined, connectGithub: () => undefined }, true);
        document.body.replaceChildren(group);
        expect(visible(group)).to.deep.equal(['connectGithub']);
        syncQaapEmptyWelcomeHints(document, true);
        expect([visible(group), group.hidden]).to.deep.equal([[], true]);
        syncQaapEmptyWelcomeHints(document, false);
        expect([visible(group), group.hidden]).to.deep.equal([['connectGithub'], false]);
    });
});
