// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { Disposable } from '@theia/core/lib/common/disposable';
import { expect } from 'chai';
import SshConfig from 'ssh-config';
import { QaapRemoteSshPromptClient } from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteServerPicker } from './qaap-remote-server-picker';

disableImportJSDOM();

describe('qaap remote server picker ("Open SSH server…" dialog)', () => {

    let disableJSDOM: (() => void) | undefined;
    before(() => {
        disableJSDOM = typeof document === 'undefined' ? enableJSDOM() : undefined;
    });
    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const config = SshConfig.parse('Host prod\n  HostName 203.0.113.7\n  User deploy\nHost *\n  ServerAliveInterval 30\nHost nouser\n  HostName n.example.com\n');

    let configReads: Array<string | undefined>;
    let configFails: boolean;
    let connects: Array<{ host: string; user: string; shouldOpen: () => boolean; resolve: () => void; reject: (error: Error) => void }>;
    let attached: QaapRemoteSshPromptClient[];
    let detached: number;
    let quickPicks: number;

    function createPicker(): QaapRemoteServerPicker {
        configReads = [];
        configFails = false;
        connects = [];
        attached = [];
        detached = 0;
        quickPicks = 0;
        const picker = new QaapRemoteServerPicker();
        Object.assign(picker, {
            sshConnectionProvider: {
                getSSHConfig: async (file?: string) => {
                    configReads.push(file);
                    if (configFails) {
                        throw new Error('unreadable');
                    }
                    return config;
                }
            },
            remotePreferences: { 'remote.ssh.configFile': '${env:HOME}/.ssh/config' },
            variableResolver: { resolve: async (value: string) => value.replace('${env:HOME}', '/home/u') },
            sshContribution: {
                connectToHost: (host: string, user: string, shouldOpen: () => boolean) =>
                    new Promise<void>((resolve, reject) => { connects.push({ host, user, shouldOpen, resolve, reject }); }),
                findConfigUser: async () => undefined
            },
            promptService: {
                attach: (handler: QaapRemoteSshPromptClient) => {
                    attached.push(handler);
                    return Disposable.create(() => { detached++; });
                }
            },
            // The old QuickPick must not come back.
            quickInputService: { showQuickPick: async () => { quickPicks++; return undefined; } }
        });
        return picker;
    }

    afterEach(() => {
        document.body.innerHTML = '';
    });

    const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    const waitForDialog = async (): Promise<HTMLElement> => {
        for (let attempt = 0; attempt < 50 && !document.querySelector('.qaap-ssh-dialog'); attempt++) {
            await tick();
        }
        return document.querySelector<HTMLElement>('.qaap-ssh-dialog')!;
    };
    const labels = (): string[] => Array.from(document.querySelectorAll('.qaap-ssh-dialog-row-label')).map(element => element.textContent ?? '');

    it('opens a centered dialog (no quick pick) with the hosts of the resolved SSH config, skipping patterns, then "Other host…"', async () => {
        const picker = createPicker();
        const picked = picker.pick();
        const dialog = await waitForDialog();
        expect(dialog.getAttribute('role')).to.equal('dialog');
        expect(configReads).to.deep.equal(['/home/u/.ssh/config']);
        expect(labels()).to.deep.equal(['prod', 'nouser', 'Other host…']);
        expect(Array.from(document.querySelectorAll('.qaap-ssh-dialog-row-detail')).map(element => element.textContent)).to.deep.equal([
            'deploy@203.0.113.7', 'n.example.com', 'Enter a host name'
        ]);
        expect(quickPicks).to.equal(0);
        document.querySelector<HTMLElement>('.qaap-ssh-dialog-close')!.click();
        await picked;
        expect(document.querySelector('.qaap-ssh-dialog')).to.equal(null);
    });

    it('offers only "Other host…" when the config cannot be read', async () => {
        const picker = createPicker();
        configFails = true;
        const warn = console.warn;
        console.warn = () => undefined;
        try {
            const picked = picker.pick();
            await waitForDialog();
            expect(labels()).to.deep.equal(['Other host…']);
            document.querySelector<HTMLElement>('.qaap-ssh-dialog-close')!.click();
            await picked;
        } finally {
            console.warn = warn;
        }
    });

    it('does not stack a second dialog over the first', async () => {
        const picker = createPicker();
        const first = picker.pick();
        const second = picker.pick();
        expect(second).to.equal(first);
        await waitForDialog();
        expect(document.querySelectorAll('.qaap-ssh-dialog')).to.have.length(1);
        document.querySelector<HTMLElement>('.qaap-ssh-dialog-close')!.click();
        await first;
        const third = picker.pick();
        expect(third, 'a closed dialog can be opened again').to.not.equal(first);
        await waitForDialog();
        document.querySelector<HTMLElement>('.qaap-ssh-dialog-close')!.click();
        await third;
    });

    it('connects the chosen host through the Qaap provider API, routes its questions to the dialog and closes when it is up', async () => {
        const picker = createPicker();
        const picked = picker.pick();
        await waitForDialog();
        expect(attached, 'the dialog answers the backend\'s questions while it is open').to.have.length(1);
        document.querySelector<HTMLElement>('#qaap-ssh-dialog-row-0')!.click();
        expect(connects.map(({ host, user }) => ({ host, user }))).to.deep.equal([{ host: 'prod', user: 'deploy' }]);
        expect(connects[0].shouldOpen()).to.equal(true);
        connects[0].resolve();
        await picked;
        await tick();
        expect(document.querySelector('.qaap-ssh-dialog')).to.equal(null);
        expect(detached, 'the quick input takes the questions again afterwards').to.equal(1);
    });

    it('keeps refusing the questions of an abandoned connection until it ends, and never opens its window', async () => {
        const picker = createPicker();
        const picked = picker.pick();
        await waitForDialog();
        document.querySelector<HTMLElement>('#qaap-ssh-dialog-row-0')!.click();
        document.querySelector<HTMLElement>('.qaap-ssh-dialog-close')!.click();
        await picked;
        await tick();
        expect(detached, 'still attached: a late host-key question must not fall back to the quick input').to.equal(0);
        expect(await attached[0].askHostKeyConfirmation({ host: 'h', port: 22, keyType: 'k', fingerprint: 'SHA256:x' })).to.equal(undefined);
        expect(connects[0].shouldOpen()).to.equal(false);
        connects[0].reject(new Error('refused'));
        await tick();
        expect(detached).to.equal(1);
    });
});
