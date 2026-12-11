// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The dialog module may touch the DOM while loading; jsdom is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { QaapUserFacingError } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { QaapPluginsAddMarketplaceDialog, QaapAddMarketplaceDialogOptions } from './qaap-plugins-add-marketplace-dialog';

disableImportJSDOM();

describe('QaapPluginsAddMarketplaceDialog', () => {

    let disableJSDOM: () => void;
    let dialog: QaapPluginsAddMarketplaceDialog;
    let options: QaapAddMarketplaceDialogOptions & { submit: sinon.SinonStub; chooseDirectory: sinon.SinonStub };

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        dialog = new QaapPluginsAddMarketplaceDialog();
        options = {
            localSources: true,
            chooseDirectory: sinon.stub().resolves('/Users/me/plugins'),
            submit: sinon.stub().resolves(undefined),
        };
    });

    afterEach(() => {
        dialog.close();
    });

    const root = (): HTMLElement | null => document.querySelector('.qaap-plugins-add-dialog');
    const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.qaap-plugins-add-source')!;
    const checkbox = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.qaap-plugins-add-ack input')!;
    const submit = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('.qaap-plugins-add-submit')!;
    const choose = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('.qaap-plugins-add-choose');
    const errorLine = (): HTMLElement => document.querySelector<HTMLElement>('.qaap-plugins-add-error')!;
    const hint = (): HTMLElement => document.querySelector<HTMLElement>('.qaap-plugins-add-drop-hint')!;
    const fire = (element: EventTarget, name: string, init?: (event: Event) => void): Event => {
        const event = document.createEvent('Event');
        event.initEvent(name, true, true);
        init?.(event);
        element.dispatchEvent(event);
        return event;
    };
    const type = (value: string): void => {
        input().value = value;
        fire(input(), 'input');
    };
    const tick = (): void => {
        checkbox().checked = true;
        fire(checkbox(), 'change');
    };

    it('shows the unofficial-marketplace warning, the input and the risk box', () => {
        dialog.open(options);
        expect(root()).to.not.be.null;
        expect(document.querySelector('.qaap-plugins-add-warning')?.textContent).to.contain('Unofficial plugin marketplaces can contain malicious plugins');
        expect(input().placeholder).to.equal('GitHub repository, Git URL, file or directory');
        expect(document.querySelector('.qaap-plugins-add-ack')?.textContent).to.contain('I understand the risks, have verified the source and taken precautions.');
    });

    it('keeps "Add marketplace" disabled until the input is filled and the risk box ticked', () => {
        dialog.open(options);
        expect(submit().disabled).to.equal(true);
        type('acme/tools');
        expect(submit().disabled).to.equal(true);
        tick();
        expect(submit().disabled).to.equal(false);
        type('');
        expect(submit().disabled).to.equal(true);
    });

    it('submits the trimmed source and closes on success', async () => {
        dialog.open(options);
        type('  https://github.com/acme/tools.git#v2 ');
        tick();
        submit().click();
        await waitFor(() => !dialog.isOpen());
        expect(options.submit.calledOnceWithExactly('https://github.com/acme/tools.git#v2')).to.equal(true);
    });

    it('shows a server error under the input and keeps the dialog open', async () => {
        options.submit.rejects(new QaapUserFacingError('A marketplace with that name is already added.', 409, 'marketplace-exists'));
        dialog.open(options);
        type('acme/tools');
        tick();
        submit().click();
        await waitFor(() => !errorLine().hidden);
        expect(errorLine().textContent).to.equal('A marketplace with that name is already added.');
        expect(dialog.isOpen()).to.equal(true);
        expect(submit().disabled).to.equal(false);
    });

    it('explains an unsupported host inline, disables Add and does not send the request', () => {
        dialog.open(options);
        type('https://gitlab.com/acme/tools');
        tick();
        expect(errorLine().textContent).to.equal('Only GitHub repositories are supported for now.');
        expect(submit().disabled).to.equal(true);
        submit().click();
        expect(options.submit.called).to.equal(false);
    });

    it('disables Add for Bitbucket and git@ addresses, and enables it again for GitHub or a local path', () => {
        dialog.open(options);
        tick();
        type('https://bitbucket.org/acme/tools');
        expect(submit().disabled).to.equal(true);
        type('git@github.com:acme/tools.git');
        expect(submit().disabled).to.equal(true);
        type('acme/tools');
        expect(errorLine().hidden).to.equal(true);
        expect(submit().disabled).to.equal(false);
        type('/Users/me/plugins');
        expect(submit().disabled).to.equal(false);
    });

    it('hides the desktop-only controls when local sources are not allowed', () => {
        dialog.open({ ...options, localSources: false });
        expect(choose()).to.be.null;
        expect(hint().hidden).to.equal(true);
        type('/Users/me/plugins');
        tick();
        expect(errorLine().textContent).to.equal('Local directories can only be added on the desktop app.');
    });

    it('fills the input from the chosen directory', async () => {
        dialog.open(options);
        choose()!.click();
        await waitFor(() => input().value === '/Users/me/plugins');
        expect(options.chooseDirectory.calledOnce).to.equal(true);
    });

    it('fills the input from dropped text anywhere in the body', () => {
        dialog.open(options);
        const body = document.querySelector<HTMLElement>('.qaap-plugins-add-dialog-body')!;
        const transfer = { files: { item: () => null, length: 0 }, getData: (format: string) => format === 'text/uri-list' ? 'https://github.com/acme/tools\n' : '' };
        fire(body, 'drop', event => Object.defineProperty(event, 'dataTransfer', { value: transfer }));
        expect(input().value).to.equal('https://github.com/acme/tools');
        expect(submit().disabled).to.equal(true);
    });

    it('closes on Escape and returns focus to the element that opened it', () => {
        const opener = document.createElement('button');
        document.body.append(opener);
        opener.focus();
        try {
            dialog.open(options);
            fire(document, 'keydown', event => Object.defineProperty(event, 'key', { value: 'Escape' }));
            expect(dialog.isOpen()).to.equal(false);
            expect(document.activeElement).to.equal(opener);
        } finally {
            opener.remove();
        }
    });

    it('keeps Tab inside the dialog', () => {
        dialog.open(options);
        const focusable = Array.from(root()!.querySelectorAll<HTMLElement>('button, input')).filter(element => !(element as HTMLButtonElement).disabled);
        const last = focusable[focusable.length - 1];
        last.focus();
        fire(document, 'keydown', event => Object.defineProperty(event, 'key', { value: 'Tab' }));
        expect(document.activeElement).to.equal(focusable[0]);
    });

    async function waitFor(predicate: () => boolean): Promise<void> {
        const started = Date.now();
        while (!predicate()) {
            if (Date.now() - started > 1500) {
                throw new Error('condition not reached');
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }
});
