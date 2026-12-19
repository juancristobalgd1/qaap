// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { createStartProjectEmptyState } from './mobile-projects-start-project-empty-state';

disableImportJSDOM();

describe('mobile-projects-start-project-empty-state', () => {

    useSuiteJSDOM();

    it('shows the title and the desktop hint with "Open local folder…" primary and "Clone repository…" secondary', () => {
        const el = createStartProjectEmptyState({ isDesktop: true, onOpenLocalFolder: () => undefined, onAddRepository: () => undefined });
        expect(el.classList.contains('q-empty')).to.equal(true);
        expect(el.querySelector('.q-empty-title')?.textContent).to.equal('Start with a project');
        expect(el.querySelector('.q-empty-hint')?.textContent).to.equal('Open a folder on this computer or clone a repository.');
        const buttons = el.querySelectorAll<HTMLButtonElement>('button');
        expect(buttons.length).to.equal(2);
        expect(buttons[0].classList.contains('q-empty-action')).to.equal(true);
        expect(buttons[0].textContent).to.equal('Open local folder…');
        expect(buttons[1].textContent).to.equal('Clone repository…');
    });

    it('wires the desktop buttons to the open-folder and add-repository actions', () => {
        let opened = 0;
        let added = 0;
        const el = createStartProjectEmptyState({
            isDesktop: true,
            onOpenLocalFolder: () => { opened++; },
            onAddRepository: () => { added++; },
        });
        const buttons = el.querySelectorAll<HTMLButtonElement>('button');
        buttons[0].click();
        buttons[1].click();
        expect(opened).to.equal(1);
        expect(added).to.equal(1);
    });

    it('shows only "Add repository" on the web, with the web hint', () => {
        let added = 0;
        let opened = 0;
        const el = createStartProjectEmptyState({
            isDesktop: false,
            onOpenLocalFolder: () => { opened++; },
            onAddRepository: () => { added++; },
        });
        expect(el.querySelector('.q-empty-hint')?.textContent).to.equal('Add a repository to start.');
        const buttons = el.querySelectorAll<HTMLButtonElement>('button');
        expect(buttons.length).to.equal(1);
        expect(buttons[0].textContent).to.equal('Add repository');
        buttons[0].click();
        expect(added).to.equal(1);
        expect(opened).to.equal(0);
    });
});
