// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { OfficeViewer, startOfficeViewer } from './viewer';

const SHELL = `
<header id="office-toolbar" hidden>
    <div id="office-toolbar-main">
        <button id="office-navigation-toggle" type="button" hidden></button>
        <details id="office-files"><summary><span id="office-filename"></span></summary>
            <div><div id="office-recent"></div><button id="office-replace" type="button">Open file</button></div></details>
        <div id="office-controls" data-add-to-chat="Add to chat"></div>
        <button id="office-find" type="button" hidden></button>
        <details id="office-menu"><summary>···</summary>
            <div><div id="office-fit" hidden></div><button id="office-menu-find" type="button" hidden></button>
                <kbd id="office-find-shortcut"></kbd><button id="office-reload" type="button">Reload from disk</button></div></details>
    </div>
    <div id="office-search" hidden>
        <input id="office-query" type="search"><span id="office-search-count"></span>
        <button id="office-search-prev" type="button"></button><button id="office-search-next" type="button"></button>
        <button id="office-search-close" type="button"></button>
    </div>
</header>
<input id="office-input" type="file" accept=".pdf" hidden>
<div id="office-status" hidden></div>
<div id="office-error" role="alert" data-format="Choose a .pdf file." data-picker="The file picker could not open."
    data-size="Too large." data-open="Could not open."></div>
<section id="office-drop">
    <button id="office-pick" type="button">Open file</button>
</section>
<div id="office-layout" hidden>
    <aside id="office-navigation" hidden></aside>
    <div id="office-content-host">
        <main id="office-content"></main>
        <div id="office-floating-controls"></div>
    </div>
</div>`;

const VIEWER: OfficeViewer = {
    open: async () => ({ dispose: () => undefined }),
};

describe('office viewer open path', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        document.body.innerHTML = SHELL;
        startOfficeViewer(VIEWER);
    });

    afterEach(() => {
        sinon.restore();
    });

    it('opens the file chooser synchronously inside the click and schedules no timer', () => {
        const input = document.getElementById('office-input') as HTMLInputElement;
        const click = sinon.stub(input, 'click');
        const timer = sinon.spy(globalThis, 'setTimeout');

        document.getElementById('office-pick')!.click();

        expect(click.calledOnce).to.equal(true);
        expect(timer.called).to.equal(false);
    });

    it('uses the same synchronous path for Open file in the menu and for Reload without a host handle', () => {
        const input = document.getElementById('office-input') as HTMLInputElement;
        const click = sinon.stub(input, 'click');
        const timer = sinon.spy(globalThis, 'setTimeout');

        document.getElementById('office-replace')!.click();
        document.getElementById('office-reload')!.click();

        expect(click.callCount).to.equal(2);
        expect(timer.called).to.equal(false);
    });

    it('shows the picker error only when the file input cannot be clicked', () => {
        const input = document.getElementById('office-input') as HTMLInputElement;
        sinon.stub(input, 'click').throws(new Error('blocked'));

        document.getElementById('office-pick')!.click();

        expect(document.getElementById('office-error')!.textContent).to.equal('The file picker could not open.');
    });
});
