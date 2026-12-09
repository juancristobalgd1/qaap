// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapNewProjectSubmitFailure, QaapNewProjectValue } from './qaap-new-project-dialog';

// The dialog module pulls @lumino/widgets, which needs a DOM: required once JSDOM is up.
let dialogModule: typeof import('./qaap-new-project-dialog');

interface DialogFields {
    readonly nameInput: HTMLInputElement;
    readonly privateRadio: HTMLInputElement | undefined;
}

describe('QaapNewProjectDialog', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
        dialogModule = require('./qaap-new-project-dialog');
        // The overlay service is a frontend contribution, not running in a spec: give attached dialogs one.
        const { DialogOverlayService } = require('@theia/core/lib/browser/dialogs');
        new DialogOverlayService().initialize();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('reports no open dialog before one is shown', () => {
        expect(dialogModule.isQaapNewProjectDialogOpen()).to.equal(false);
    });

    it('returns a trimmed name and a local project is never public', () => {
        const dialog = new dialogModule.QaapNewProjectDialog({ kind: 'local' });
        (dialog as unknown as DialogFields).nameInput.value = '  my-app  ';
        expect(dialog.value).to.deep.equal({ name: 'my-app', private: true });
    });

    it('defaults a GitHub repository to private and shows the owner', () => {
        const dialog = new dialogModule.QaapNewProjectDialog({ kind: 'github', owner: 'octo' });
        const fields = dialog as unknown as DialogFields;
        expect(fields.privateRadio?.checked).to.equal(true);
        expect(dialog.node.textContent).to.contain('octo');
        fields.nameInput.value = 'repo';
        expect(dialog.value).to.deep.equal({ name: 'repo', private: true });
    });

    it('lets the user pick a public GitHub repository', () => {
        const dialog = new dialogModule.QaapNewProjectDialog({ kind: 'github', owner: 'octo' });
        const fields = dialog as unknown as DialogFields;
        fields.nameInput.value = 'repo';
        if (fields.privateRadio) {
            const publicRadio = fields.privateRadio.parentElement?.parentElement?.querySelectorAll<HTMLInputElement>('input[type=radio]')[1];
            if (publicRadio) {
                publicRadio.checked = true;
            }
        }
        expect(dialog.value.private).to.equal(false);
    });

    describe('creating while the dialog stays open', () => {
        interface SubmitHarness {
            readonly dialog: InstanceType<typeof dialogModule.QaapNewProjectDialog>;
            readonly result: Promise<QaapNewProjectValue | undefined>;
            readonly accept: () => Promise<void>;
            readonly finish: (failure?: QaapNewProjectSubmitFailure) => void;
            readonly upgrades: number[];
        }

        function openWithSubmit(withUpgrade = true): SubmitHarness {
            let finish: (failure?: QaapNewProjectSubmitFailure) => void = () => undefined;
            const upgrades: number[] = [];
            const dialog = new dialogModule.QaapNewProjectDialog({
                kind: 'github',
                owner: 'octo',
                submit: () => new Promise(resolve => { finish = resolve; }),
                onUpgrade: withUpgrade ? () => upgrades.push(1) : undefined,
            });
            const result = dialog.open();
            (dialog as unknown as DialogFields).nameInput.value = 'demo';
            const accept = (): Promise<void> => (dialog as unknown as { accept(): Promise<void> }).accept();
            return { dialog, result, accept, finish: failure => finish(failure), upgrades };
        }

        const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

        it('stays open and busy while the request runs, then shows the plan limit inline with Upgrade plan', async () => {
            const { dialog, accept, finish, upgrades, result } = openWithSubmit();
            const accepted = accept();
            await tick();
            expect(dialog.isBusy).to.equal(true);
            expect(dialog.isAttached, 'still open while creating').to.equal(true);
            const button = dialog.node.querySelector<HTMLButtonElement>('.dialogControl button.main')!;
            expect(button.disabled).to.equal(true);
            expect(button.textContent).to.equal('Creating…');
            expect((dialog as unknown as DialogFields).nameInput.disabled).to.equal(true);
            dialog.close();
            expect(dialog.isAttached, 'Escape/close is ignored while busy').to.equal(true);

            finish({ message: 'You have reached the number of active repositories your plan allows.', planLimit: 'repo_limit' });
            await accepted;
            expect(dialog.isBusy).to.equal(false);
            expect(dialog.isAttached, 'a refusal keeps the dialog open').to.equal(true);
            const error = dialog.node.querySelector<HTMLElement>('.qaap-new-project-dialog-submit-error')!;
            expect(error.hidden).to.equal(false);
            expect(error.textContent).to.contain('active repositories your plan allows');
            const upgrade = dialog.node.querySelector<HTMLButtonElement>('.qaap-new-project-dialog-upgrade')!;
            expect(upgrade.hidden).to.equal(false);
            expect(upgrade.textContent).to.equal('Upgrade plan');
            expect(button.disabled).to.equal(false);

            upgrade.click();
            expect(upgrades).to.deep.equal([1]);
            expect(await result).to.equal(undefined);
        });

        it('shows any other error inline without Upgrade, and closes with the value once a retry succeeds', async () => {
            const { dialog, accept, finish, result } = openWithSubmit();
            const first = accept();
            await tick();
            finish({ message: 'name already exists on this account' });
            await first;
            expect(dialog.node.querySelector<HTMLElement>('.qaap-new-project-dialog-submit-error')!.textContent).to.contain('already exists');
            expect(dialog.node.querySelector<HTMLButtonElement>('.qaap-new-project-dialog-upgrade')!.hidden).to.equal(true);

            const second = accept();
            await tick();
            expect(dialog.node.querySelector<HTMLElement>('.qaap-new-project-dialog-submit-error')!.hidden, 'a retry clears the old error').to.equal(true);
            finish(undefined);
            await second;
            expect(await result).to.deep.equal({ name: 'demo', private: true });
            expect(dialog.isAttached).to.equal(false);
        });
    });
});
