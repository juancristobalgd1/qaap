// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QaapSshConfigHost } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSshDialog } from './qaap-remote-ssh-dialog';
import { QaapRemoteSshDialogModel } from './qaap-remote-ssh-dialog-model';

disableImportJSDOM();

const FINGERPRINT = 'SHA256:abcDEF123+/xyz';
const HOST_KEY_REQUEST = { host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: FINGERPRINT };

describe('qaap remote ssh dialog (centered "Open SSH server" dialog)', () => {

    let disableJSDOM: (() => void) | undefined;
    before(() => {
        disableJSDOM = typeof document === 'undefined' ? enableJSDOM() : undefined;
    });
    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const hosts: QaapSshConfigHost[] = [
        { alias: 'prod', hostName: '203.0.113.7', user: 'deploy' },
        { alias: 'nouser', hostName: 'n.example.com' }
    ];

    let connects: Array<{ host: string; user: string; shouldOpen: () => boolean; resolve: () => void; reject: (error: Error) => void }>;
    let model: QaapRemoteSshDialogModel;
    let dialog: QaapRemoteSshDialog;
    let closed: boolean;

    function create(configHosts: readonly QaapSshConfigHost[] = hosts): void {
        dialog?.dispose();
        connects = [];
        closed = false;
        model = new QaapRemoteSshDialogModel({
            hosts: configHosts,
            connect: (host, user, shouldOpen) => new Promise<void>((resolve, reject) => { connects.push({ host, user, shouldOpen, resolve, reject }); }),
            findConfigUser: async () => undefined
        });
        dialog = new QaapRemoteSshDialog(model);
        void dialog.open().then(() => { closed = true; });
    }

    afterEach(() => {
        dialog?.dispose();
        document.body.innerHTML = '';
    });

    const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    const root = (): HTMLElement | null => document.querySelector<HTMLElement>('.qaap-ssh-dialog');
    const text = (selector: string): string[] => Array.from(document.querySelectorAll(selector)).map(element => element.textContent ?? '');
    const click = (selector: string): void => { document.querySelector<HTMLElement>(selector)!.click(); };
    const key = (target: Element, name: string, init: KeyboardEventInit = {}): void => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
    };
    // jsdom's own Event: Node's global `Event` is not accepted by jsdom's dispatchEvent.
    const domEvent = (name: string, init: EventInit): Event => new (document.defaultView!.Event)(name, init);
    const type = (input: HTMLInputElement, value: string): void => {
        input.value = value;
        input.dispatchEvent(domEvent('input', { bubbles: true }));
    };
    const buttons = (): string[] => text('.qaap-ssh-dialog-button');
    const submit = (): void => {
        document.querySelector('form')!.dispatchEvent(domEvent('submit', { bubbles: true, cancelable: true }));
    };

    describe('host list', () => {
        it('opens as a centered modal dialog (not a quick pick) listing the SSH config hosts and "Other host…"', () => {
            create();
            const dialogElement = root()!;
            expect(dialogElement.getAttribute('role')).to.equal('dialog');
            expect(dialogElement.getAttribute('aria-modal')).to.equal('true');
            expect(dialogElement.parentElement).to.equal(document.body);
            expect(document.querySelector('.qaap-ssh-dialog-title')!.textContent).to.equal('Open SSH server');
            expect(text('.qaap-ssh-dialog-row-label')).to.deep.equal(['prod', 'nouser', 'Other host…']);
            expect(text('.qaap-ssh-dialog-row-detail')[0]).to.equal('deploy@203.0.113.7');
            expect(document.activeElement).to.equal(document.querySelector('.qaap-ssh-dialog-filter-input'));
        });

        it('searches while typing and keeps "Other host…" last', () => {
            create();
            type(document.querySelector<HTMLInputElement>('.qaap-ssh-dialog-filter-input')!, 'prod');
            expect(text('.qaap-ssh-dialog-row-label')).to.deep.equal(['prod', 'Other host…']);
            type(document.querySelector<HTMLInputElement>('.qaap-ssh-dialog-filter-input')!, 'zzz');
            expect(text('.qaap-ssh-dialog-empty')).to.deep.equal(['No host matches your search.']);
            expect(text('.qaap-ssh-dialog-row-label')).to.deep.equal(['Other host…']);
        });

        it('explains an empty SSH config but still offers "Other host…"', () => {
            create([]);
            expect(text('.qaap-ssh-dialog-empty')[0]).to.contain('No hosts in your SSH config');
            expect(text('.qaap-ssh-dialog-row-label')).to.deep.equal(['Other host…']);
        });

        it('moves with the arrow keys (wrapping) and connects the highlighted host with Enter', () => {
            create();
            const input = document.querySelector<HTMLInputElement>('.qaap-ssh-dialog-filter-input')!;
            expect(document.querySelector('.qaap-ssh-dialog-row-active')!.textContent).to.contain('prod');
            key(input, 'ArrowDown');
            expect(document.querySelector('.qaap-ssh-dialog-row-active')!.textContent).to.contain('nouser');
            key(input, 'ArrowDown');
            expect(document.querySelector('.qaap-ssh-dialog-row-active')!.textContent).to.contain('Other host');
            key(input, 'ArrowDown');
            expect(document.querySelector('.qaap-ssh-dialog-row-active')!.textContent).to.contain('prod');
            key(input, 'ArrowUp');
            expect(document.querySelector('.qaap-ssh-dialog-row-active')!.textContent).to.contain('Other host');
            key(input, 'ArrowUp');
            key(input, 'ArrowUp');
            expect(input.getAttribute('aria-activedescendant')).to.equal('qaap-ssh-dialog-row-0');
            key(input, 'Enter');
            expect(connects.map(({ host, user }) => ({ host, user }))).to.deep.equal([{ host: 'prod', user: 'deploy' }]);
            expect(text('.qaap-ssh-dialog-status-text')).to.deep.equal(['Connecting to deploy@prod…']);
        });

        it('connects a host by clicking its row', () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            expect(connects).to.have.length(1);
        });

        it('closes with Escape, with the close button and with a click on the backdrop', async () => {
            create();
            key(document.querySelector('.qaap-ssh-dialog-filter-input')!, 'Escape');
            await tick();
            expect(closed, 'Escape').to.equal(true);
            expect(root()).to.equal(null);

            create();
            click('.qaap-ssh-dialog-close');
            await tick();
            expect(closed, 'close button').to.equal(true);

            create();
            click('.qaap-ssh-dialog-backdrop');
            await tick();
            expect(closed, 'backdrop').to.equal(true);
        });

        it('gives the focus back to what had it before the dialog opened', async () => {
            const opener = document.createElement('button');
            document.body.append(opener);
            opener.focus();
            create();
            expect(document.activeElement).to.not.equal(opener);
            dialog.close();
            await tick();
            expect(document.activeElement).to.equal(opener);
        });
    });

    describe('"Other host" form', () => {
        function openForm(): void {
            create();
            const input = document.querySelector<HTMLInputElement>('.qaap-ssh-dialog-filter-input')!;
            key(input, 'ArrowUp');
            key(input, 'Enter');
        }
        const hostInput = (): HTMLInputElement => document.querySelector<HTMLInputElement>('#qaap-ssh-dialog-host')!;
        const userInput = (): HTMLInputElement => document.querySelector<HTMLInputElement>('#qaap-ssh-dialog-user')!;

        it('opens with Enter on "Other host…", with labelled host and user fields', () => {
            openForm();
            expect(text('.qaap-ssh-dialog-title')).to.deep.equal(['Connect to another host']);
            expect(text('.qaap-ssh-dialog-label')).to.deep.equal(['Host', 'User']);
            expect(document.activeElement).to.equal(hostInput());
        });

        it('carries what was typed in the search box (when no host matched) into the host field', () => {
            create();
            const input = document.querySelector<HTMLInputElement>('.qaap-ssh-dialog-filter-input')!;
            type(input, 'new.example.com');
            key(input, 'Enter');
            expect(hostInput().value).to.equal('new.example.com');
        });

        it('shows a message on the field and attempts nothing for an invalid host or port', async () => {
            openForm();
            hostInput().value = 'example.com:70000';
            userInput().value = 'root';
            submit();
            await tick();
            expect(text('.qaap-ssh-dialog-field-error')).to.deep.equal(['The port must be a number from 1 to 65535.']);
            expect(hostInput().getAttribute('aria-invalid')).to.equal('true');
            expect(hostInput().value, 'what was typed is kept').to.equal('example.com:70000');
            expect(connects).to.have.length(0);
        });

        it('asks for the user of a host from the SSH config that has none, with the host fixed', () => {
            create();
            click('#qaap-ssh-dialog-row-1');
            expect(hostInput().value).to.equal('nouser');
            expect(hostInput().readOnly).to.equal(true);
            expect(document.activeElement).to.equal(userInput());
        });

        it('connects with host:port and the user, and goes back with Escape', async () => {
            openForm();
            hostInput().value = 'example.com:2222';
            userInput().value = 'root';
            submit();
            await tick();
            expect(connects.map(({ host, user }) => ({ host, user }))).to.deep.equal([{ host: 'example.com:2222', user: 'root' }]);

            create();
            key(document.querySelector('.qaap-ssh-dialog-filter-input')!, 'ArrowUp');
            key(document.querySelector('.qaap-ssh-dialog-filter-input')!, 'Enter');
            key(hostInput(), 'Escape');
            expect(root()!.dataset.view).to.equal('hosts');
        });
    });

    describe('connection states', () => {
        it('shows a spinner while connecting, and Cancel goes back to the hosts and abandons the attempt', () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            expect(document.querySelector('.qaap-ssh-dialog-spinner.codicon-modifier-spin')).to.not.equal(null);
            expect(document.querySelector('[role="status"]')).to.not.equal(null);
            click('.qaap-ssh-dialog-button');
            expect(root()!.dataset.view).to.equal('hosts');
            expect(connects[0].shouldOpen()).to.equal(false);
        });

        describe('progress of the connection', () => {
            const bar = (): HTMLElement => document.querySelector<HTMLElement>('[role="progressbar"]')!;
            const label = (): string => text('.qaap-ssh-dialog-status-text')[0];
            const detail = (): string => text('.qaap-ssh-dialog-status-detail')[0];

            it('starts with an indeterminate bar and the target', () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                expect(label()).to.equal('Connecting to deploy@prod…');
                expect(bar().classList.contains('qaap-ssh-dialog-progress-indeterminate')).to.equal(true);
                expect(bar().hasAttribute('aria-valuenow')).to.equal(false);
                expect(bar().getAttribute('aria-valuemin')).to.equal('0');
                expect(bar().getAttribute('aria-valuemax')).to.equal('100');
            });

            it('names each stage in words, indeterminate while it has no percentage', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                const stages: Array<['identifying' | 'node' | 'packaging' | 'starting', string]> = [
                    ['identifying', 'Checking the server…'],
                    ['node', 'Installing Node.js on the server…'],
                    ['packaging', 'Packaging Qaap…'],
                    ['starting', 'Starting Qaap on the server…']
                ];
                for (const [step, expected] of stages) {
                    await model.reportProgress({ step });
                    expect(label()).to.equal(expected);
                    expect(detail()).to.equal('');
                    expect(bar().classList.contains('qaap-ssh-dialog-progress-indeterminate')).to.equal(true);
                    expect(bar().getAttribute('aria-label')).to.equal(expected);
                }
                expect(text('.qaap-ssh-dialog-target')).to.deep.equal(['deploy@prod']);
                expect(document.querySelector<HTMLElement>('.qaap-ssh-dialog-target')!.hidden).to.equal(false);
            });

            it('shows the upload as a determinate bar with percent and megabytes', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                await model.reportProgress({ step: 'uploading', percent: 63, transferredBytes: 51 * 1024 * 1024, totalBytes: 81 * 1024 * 1024 });
                expect(label()).to.equal('Uploading Qaap to the server…');
                expect(detail()).to.equal('63 % (51 / 81 MB)');
                expect(bar().classList.contains('qaap-ssh-dialog-progress-indeterminate')).to.equal(false);
                expect(bar().getAttribute('aria-valuenow')).to.equal('63');
                expect(bar().getAttribute('aria-valuetext')).to.equal('63 % (51 / 81 MB)');
                expect(bar().style.getPropertyValue('--qaap-ssh-dialog-progress')).to.equal('63%');
            });

            it('shows the percentage alone for Node.js, and decimals for small files', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                await model.reportProgress({ step: 'node', percent: 42, transferredBytes: 12, totalBytes: 28 });
                expect(label()).to.equal('Installing Node.js on the server…');
                expect(detail()).to.equal('42 %');
                await model.reportProgress({ step: 'uploading', percent: 50, transferredBytes: 512 * 1024, totalBytes: 1024 * 1024 });
                expect(detail()).to.equal('50 % (0.5 / 1.0 MB)');
            });

            it('updates in place: the Cancel button keeps focus and the live region is not rebuilt', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                const status = document.querySelector('[role="status"]')!;
                const cancel = document.querySelector<HTMLElement>('.qaap-ssh-dialog-button')!;
                expect(document.activeElement).to.equal(cancel);
                await model.reportProgress({ step: 'uploading', percent: 10, transferredBytes: 8, totalBytes: 80 });
                await model.reportProgress({ step: 'uploading', percent: 11, transferredBytes: 9, totalBytes: 80 });
                expect(document.querySelector('[role="status"]')).to.equal(status);
                expect(document.activeElement).to.equal(cancel);
            });

            it('announces the stage politely and keeps the percentage out of the live region', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                await model.reportProgress({ step: 'uploading', percent: 30, transferredBytes: 24, totalBytes: 80 });
                const status = document.querySelector('[role="status"]')!;
                expect(status.getAttribute('aria-live')).to.equal('polite');
                const detailElement = status.querySelector('.qaap-ssh-dialog-status-detail')!;
                expect(detailElement.getAttribute('aria-hidden')).to.equal('true');
                expect(status.querySelector('.qaap-ssh-dialog-status-text')!.textContent).to.not.contain('%');
            });

            it('Cancel still works with progress showing, and later progress of the abandoned attempt is ignored', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                await model.reportProgress({ step: 'uploading', percent: 20, transferredBytes: 16, totalBytes: 80 });
                click('.qaap-ssh-dialog-button');
                expect(root()!.dataset.view).to.equal('hosts');
                await model.reportProgress({ step: 'uploading', percent: 21, transferredBytes: 17, totalBytes: 80 });
                expect(root()!.dataset.view).to.equal('hosts');
                expect(document.querySelector('[role="progressbar"]')).to.equal(null);
            });

            it('draws the progress again when the dialog comes back from a question', async () => {
                create();
                click('#qaap-ssh-dialog-row-0');
                await model.reportProgress({ step: 'packaging' });
                const secret = model.askInput({ title: 'Passphrase', secret: true });
                await tick();
                expect(document.querySelector('[role="progressbar"]')).to.equal(null);
                model.answerSecret('pw');
                await secret;
                expect(label()).to.equal('Packaging Qaap…');
            });
        });

        it('closing the dialog while connecting abandons the connection too', () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            click('.qaap-ssh-dialog-close');
            expect(root()).to.equal(null);
            expect(connects[0].shouldOpen()).to.equal(false);
        });

        it('shows the error and a Retry button that connects again', async () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            connects[0].reject(new Error('Connection refused'));
            await tick();
            expect(text('.qaap-ssh-dialog-title')).to.deep.equal(['Could not connect']);
            expect(text('.qaap-ssh-dialog-error')).to.deep.equal(['Connection refused']);
            expect(buttons()).to.deep.equal(['Back', 'Retry']);
            click('.qaap-ssh-dialog-button-primary');
            expect(connects).to.have.length(2);
            expect(root()!.dataset.view).to.equal('connecting');
        });

        it('closes itself once connected', async () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            connects[0].resolve();
            await tick();
            expect(closed).to.equal(true);
            expect(root()).to.equal(null);
        });
    });

    describe('host key question (TOFU)', () => {
        interface Asked { answer: Promise<string | undefined>; settled(): boolean }
        async function ask(request: typeof HOST_KEY_REQUEST & { knownKeyTypes?: string[] } = HOST_KEY_REQUEST): Promise<Asked> {
            create();
            click('#qaap-ssh-dialog-row-0');
            const answer = model.askHostKeyConfirmation(request);
            let isSettled = false;
            void answer.then(() => { isSettled = true; });
            await tick();
            return { answer, settled: () => isSettled };
        }
        const answerInput = (): HTMLInputElement => document.querySelector<HTMLInputElement>('#qaap-ssh-dialog-hostkey-answer')!;
        const trustButton = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('.qaap-ssh-dialog-button-primary')!;

        it('shows the SHA256 fingerprint inside the dialog and nothing is trusted by default', async () => {
            await ask();
            expect(text('.qaap-ssh-dialog-fingerprint')).to.deep.equal([FINGERPRINT]);
            expect(text('.qaap-ssh-dialog-title')).to.deep.equal(['Trust this server?']);
            expect(trustButton().disabled, 'Enter or the button cannot accept an empty answer').to.equal(true);
            expect(document.activeElement).to.equal(answerInput());
        });

        it('enables "Trust and connect" only for "yes" or the fingerprint', async () => {
            await ask();
            for (const wrong of ['', 'no', 'y', 'ok', 'yes please', 'SHA256:nope']) {
                type(answerInput(), wrong);
                expect(trustButton().disabled, wrong).to.equal(true);
            }
            for (const right of ['yes', 'YES', FINGERPRINT, 'abcDEF123+/xyz']) {
                type(answerInput(), right);
                expect(trustButton().disabled, right).to.equal(false);
            }
        });

        it('pressing Enter on a wrong answer only explains what to type', async () => {
            const { settled } = await ask();
            type(answerInput(), 'maybe');
            submit();
            await tick();
            expect(text('.qaap-ssh-dialog-field-error').join('')).to.contain('Type "yes" to continue');
            expect(settled()).to.equal(false);
            expect(root()!.dataset.view).to.equal('hostKey');
        });

        it('trusts when "yes" is typed and submitted, and the dialog goes back to connecting', async () => {
            const { answer } = await ask();
            type(answerInput(), 'yes');
            submit();
            expect(await answer).to.equal('yes');
            expect(root()!.dataset.view).to.equal('connecting');
        });

        it('trusts with the pasted fingerprint', async () => {
            const { answer } = await ask();
            type(answerInput(), FINGERPRINT);
            submit();
            expect(await answer).to.equal(FINGERPRINT);
        });

        it('Cancel and Escape refuse the host', async () => {
            let { answer } = await ask();
            click('.qaap-ssh-dialog-button');
            expect(await answer).to.equal(undefined);

            ({ answer } = await ask());
            key(answerInput(), 'Escape');
            expect(await answer).to.equal(undefined);
        });

        it('a click on the backdrop does not dismiss the question', async () => {
            const { settled } = await ask();
            click('.qaap-ssh-dialog-backdrop');
            await tick();
            expect(closed).to.equal(false);
            expect(settled()).to.equal(false);
            expect(root()).to.not.equal(null);
        });

        it('warns about a man-in-the-middle when the host is known with another key type', async () => {
            await ask({ ...HOST_KEY_REQUEST, knownKeyTypes: ['ssh-rsa'] });
            const warning = text('.qaap-ssh-dialog-warning').join('');
            expect(warning).to.contain('WARNING');
            expect(warning).to.contain('man-in-the-middle');
            expect(warning).to.contain('ssh-rsa');
        });

        it('keeps Tab inside the dialog', async () => {
            await ask();
            const focusable = Array.from(document.querySelectorAll<HTMLElement>('.qaap-ssh-dialog-sheet button:not([disabled]), .qaap-ssh-dialog-sheet input'));
            focusable[focusable.length - 1].focus();
            const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
            focusable[focusable.length - 1].dispatchEvent(event);
            expect(event.defaultPrevented).to.equal(true);
            expect(document.activeElement).to.equal(focusable[0]);
        });
    });

    describe('changed host key', () => {
        const refusal = { kind: 'changed' as const, host: 'example.com', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:newKey', knownFingerprints: ['SHA256:oldKey'] };

        async function refuse(): Promise<void> {
            create();
            click('#qaap-ssh-dialog-row-0');
            await model.notifyHostKeyRefused(refusal);
            connects[0].reject(new Error('REMOTE HOST IDENTIFICATION HAS CHANGED'));
            await tick();
        }

        it('shows both fingerprints and the warning, with only a way back: nothing to accept, type or retry', async () => {
            await refuse();
            expect(root()!.dataset.view).to.equal('refused');
            expect(text('.qaap-ssh-dialog-warning').join('')).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED for example.com');
            expect(text('.qaap-ssh-dialog-fingerprint')).to.deep.equal(['SHA256:newKey', 'SHA256:oldKey']);
            expect(document.querySelectorAll('input'), 'no field to type "yes" into').to.have.length(0);
            expect(document.querySelectorAll('form'), 'nothing to submit').to.have.length(0);
            expect(buttons(), 'no accept and no retry').to.deep.equal(['Back']);
            expect(text('.qaap-ssh-dialog-help, .qaap-ssh-dialog-description').join('')).to.contain('ssh-keygen -R');
        });

        it('cannot be accepted by answering the model either', async () => {
            await refuse();
            expect(model.answerHostKey('yes')).to.equal(false);
            expect(model.answerHostKey('SHA256:newKey')).to.equal(false);
            expect(root()!.dataset.view).to.equal('refused');
            expect(connects).to.have.length(1);
        });

        it('goes back to the hosts with Back and with Escape', async () => {
            await refuse();
            click('.qaap-ssh-dialog-button');
            expect(root()!.dataset.view).to.equal('hosts');

            await refuse();
            key(root()!, 'Escape');
            expect(root()!.dataset.view).to.equal('hosts');
        });

        it('a revoked key is shown the same way, naming the key type', async () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            await model.notifyHostKeyRefused({ kind: 'revoked', host: 'example.com', port: 2222, keyType: 'ssh-ed25519', fingerprint: 'SHA256:newKey' });
            expect(text('.qaap-ssh-dialog-title')).to.deep.equal(['Host key revoked']);
            expect(text('.qaap-ssh-dialog-warning').join('')).to.contain('example.com:2222');
            expect(buttons()).to.deep.equal(['Back']);
        });
    });

    describe('passphrase', () => {
        it('asks for the key passphrase inside the dialog, masked, and returns it', async () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            const answer = model.askInput({ title: 'Enter passphrase for /home/me/.ssh/id_ed25519', secret: true });
            await tick();
            const input = document.querySelector<HTMLInputElement>('#qaap-ssh-dialog-secret')!;
            expect(text('.qaap-ssh-dialog-label')).to.deep.equal(['Enter passphrase for /home/me/.ssh/id_ed25519']);
            expect(input.type).to.equal('password');
            input.value = 'hunter2';
            submit();
            expect(await answer).to.equal('hunter2');
            expect(root()!.dataset.view).to.equal('connecting');
        });

        it('Cancel dismisses it', async () => {
            create();
            click('#qaap-ssh-dialog-row-0');
            const answer = model.askInput({ title: 'Password', secret: true });
            await tick();
            click('.qaap-ssh-dialog-button');
            expect(await answer).to.equal(undefined);
        });
    });
});
