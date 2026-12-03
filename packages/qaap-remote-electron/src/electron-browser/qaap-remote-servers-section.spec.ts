// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { Emitter } from '@theia/core/lib/common/event';
import { expect } from 'chai';
import SshConfig from 'ssh-config';
import { QAAP_REMOTE_SSH_ENABLED_PREFERENCE, QaapRemoteSshPreferenceSchema } from '../common/qaap-remote-ssh-preferences';
import { QAAP_REMOTE_SERVERS_SECTION_ID, QaapRemoteServersSection } from './qaap-remote-servers-section';

disableImportJSDOM();

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('qaap remote servers section (Work Hub sidebar)', () => {

    let disableJSDOM: (() => void) | undefined;
    before(() => {
        disableJSDOM = typeof document === 'undefined' ? enableJSDOM() : undefined;
    });
    after(() => {
        disableJSDOM?.();
    });

    const config = SshConfig.parse('Host prod\n  HostName 203.0.113.7\n  User deploy\nHost *\n  ServerAliveInterval 30\nHost nouser\n  HostName n.example.com\n');

    let enabled: boolean;
    let preferenceEmitter: Emitter<{ preferenceName: string }>;
    let connected: string[];
    let commands: string[];
    let configReads: Array<string | undefined>;

    function createSection(): QaapRemoteServersSection {
        enabled = true;
        preferenceEmitter = new Emitter();
        connected = [];
        commands = [];
        configReads = [];
        const section = new QaapRemoteServersSection();
        Object.assign(section, {
            preferenceService: {
                get: (name: string, fallback: boolean) => name === QAAP_REMOTE_SSH_ENABLED_PREFERENCE ? enabled : fallback,
                onPreferenceChanged: preferenceEmitter.event
            },
            sshConnectionProvider: {
                getSSHConfig: async (file?: string) => { configReads.push(file); return config; }
            },
            remotePreferences: { 'remote.ssh.configFile': '${env:HOME}/.ssh/config' },
            variableResolver: { resolve: async (value: string) => value.replace('${env:HOME}', '/home/u') },
            sshContribution: {
                connectToConfigHostEntry: async (host: { alias: string }, newWindow: boolean) => {
                    connected.push(`${host.alias}:${newWindow}`);
                    return true;
                }
            },
            commandService: { executeCommand: async (id: string) => { commands.push(id); } }
        });
        return section;
    }

    it('is registered under a stable id', () => {
        expect(createSection().id).to.equal(QAAP_REMOTE_SERVERS_SECTION_ID);
    });

    it('declares the preference on by default', () => {
        expect(QaapRemoteSshPreferenceSchema.properties[QAAP_REMOTE_SSH_ENABLED_PREFERENCE].default).to.equal(true);
    });

    it('lists the hosts of the resolved SSH config file, skipping patterns', async () => {
        const section = createSection();
        const host = document.createElement('section');
        const subscription = section.mount(host);
        await flush();
        expect(configReads).to.deep.equal(['/home/u/.ssh/config']);
        expect(host.querySelector('.theia-mobile-tasks-inbox-section-label')?.textContent).to.equal('Servers');
        const rows = Array.from(host.querySelectorAll<HTMLElement>('.qaap-remote-servers-item'));
        expect(rows.map(row => row.dataset.qaapRemoteHost)).to.deep.equal(['prod', 'nouser']);
        expect(rows[0].querySelector('.qaap-remote-servers-detail')?.textContent).to.equal('deploy@203.0.113.7');
        expect(rows[0].querySelector('button')?.textContent).to.equal('Connect');
        subscription.dispose();
    });

    it('shows nothing when qaap.remote.ssh.enabled is off, and reacts to the preference changing', async () => {
        const section = createSection();
        enabled = false;
        const host = document.createElement('section');
        const subscription = section.mount(host);
        await flush();
        expect(host.childElementCount).to.equal(0);
        expect(configReads, 'the SSH config is not even read while disabled').to.deep.equal([]);

        enabled = true;
        preferenceEmitter.fire({ preferenceName: QAAP_REMOTE_SSH_ENABLED_PREFERENCE });
        await flush();
        expect(host.querySelectorAll('.qaap-remote-servers-item')).to.have.length(2);

        enabled = false;
        preferenceEmitter.fire({ preferenceName: QAAP_REMOTE_SSH_ENABLED_PREFERENCE });
        await flush();
        expect(host.childElementCount).to.equal(0);
        subscription.dispose();
    });

    it('ignores unrelated preference changes', async () => {
        const section = createSection();
        const host = document.createElement('section');
        const subscription = section.mount(host);
        await flush();
        const reads = configReads.length;
        preferenceEmitter.fire({ preferenceName: 'editor.fontSize' });
        await flush();
        expect(configReads).to.have.length(reads);
        subscription.dispose();
    });

    it('opens the clicked host in a new window and disables the buttons while connecting', async () => {
        const section = createSection();
        let release: () => void = () => undefined;
        (section as unknown as { sshContribution: { connectToConfigHostEntry: unknown } }).sshContribution.connectToConfigHostEntry =
            (entry: { alias: string }, newWindow: boolean) => new Promise<boolean>(resolve => {
                connected.push(`${entry.alias}:${newWindow}`);
                release = () => resolve(true);
            });
        const host = document.createElement('section');
        const subscription = section.mount(host);
        await flush();

        host.querySelector<HTMLButtonElement>('[data-qaap-remote-host="prod"] button')!.click();
        expect(connected).to.deep.equal(['prod:true']);
        const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-remote-servers-connect'));
        expect(buttons.every(button => button.disabled)).to.equal(true);
        expect(buttons[0].textContent).to.equal('Connecting…');

        // A second click while one connection is in flight does nothing.
        buttons[1].click();
        expect(connected).to.have.length(1);

        release();
        await flush();
        const after = Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-remote-servers-connect'));
        expect(after.every(button => !button.disabled && button.textContent === 'Connect')).to.equal(true);
        subscription.dispose();
    });

    it('shows a q-empty state with Theia\'s own connect command when there are no hosts', async () => {
        const section = createSection();
        (section as unknown as { sshConnectionProvider: { getSSHConfig: () => Promise<unknown> } }).sshConnectionProvider.getSSHConfig =
            async () => SshConfig.parse('');
        const host = document.createElement('section');
        const subscription = section.mount(host);
        await flush();
        expect(host.querySelector('.q-empty .q-empty-title')?.textContent).to.equal('No servers yet');
        host.querySelector<HTMLButtonElement>('.q-empty-action')!.click();
        expect(commands).to.deep.equal(['remote.ssh.connect']);
        subscription.dispose();
    });

    it('shows the empty state when the config cannot be read', async () => {
        const section = createSection();
        (section as unknown as { sshConnectionProvider: { getSSHConfig: () => Promise<unknown> } }).sshConnectionProvider.getSSHConfig =
            async () => { throw new Error('backend gone'); };
        const warn = console.warn;
        console.warn = () => undefined;
        try {
            const host = document.createElement('section');
            const subscription = section.mount(host);
            await flush();
            expect(host.querySelector('.q-empty')).to.not.equal(null);
            subscription.dispose();
        } finally {
            console.warn = warn;
        }
    });

    it('stops touching the DOM after it is disposed', async () => {
        const section = createSection();
        const host = document.createElement('section');
        const subscription = section.mount(host);
        subscription.dispose();
        await flush();
        // The list that finished loading after dispose is not painted: only the loading state from before it is there.
        expect(host.querySelector('.qaap-remote-servers-item')).to.equal(null);
        expect(host.querySelector('[aria-busy="true"]')).to.not.equal(null);
    });
});
