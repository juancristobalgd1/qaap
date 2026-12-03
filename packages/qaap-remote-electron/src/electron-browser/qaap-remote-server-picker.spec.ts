// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import SshConfig from 'ssh-config';
import { QaapRemoteServerPick, QaapRemoteServerPicker } from './qaap-remote-server-picker';

disableImportJSDOM();

describe('qaap remote server picker ("Open SSH server…")', () => {

    const config = SshConfig.parse('Host prod\n  HostName 203.0.113.7\n  User deploy\nHost *\n  ServerAliveInterval 30\nHost nouser\n  HostName n.example.com\n');

    interface Shown {
        items: Array<{ label?: string; description?: string; type?: string }>;
        options: { title?: string };
    }

    let shown: Shown | undefined;
    let choose: (items: Array<QaapRemoteServerPick | { type: 'separator' }>) => QaapRemoteServerPick | undefined;
    let connected: string[];
    let commands: string[];
    let events: string[];
    let configReads: Array<string | undefined>;
    let configFails: boolean;

    function createPicker(): QaapRemoteServerPicker {
        shown = undefined;
        connected = [];
        commands = [];
        events = [];
        configReads = [];
        configFails = false;
        choose = () => undefined;
        const picker = new QaapRemoteServerPicker();
        Object.assign(picker, {
            quickInputService: {
                showQuickPick: async (items: Array<QaapRemoteServerPick | { type: 'separator' }>, options: Shown['options']) => {
                    shown = { items: items as Shown['items'], options };
                    return choose(items);
                }
            },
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
                connectToConfigHostEntry: async (host: { alias: string }, newWindow: boolean) => {
                    events.push('connect');
                    connected.push(`${host.alias}:${newWindow}`);
                    return true;
                }
            },
            commandService: { executeCommand: async (id: string) => { commands.push(id); } },
            messageService: {
                showProgress: async () => {
                    events.push('progress');
                    return { cancel: () => { events.push('progress-done'); } };
                }
            }
        });
        return picker;
    }

    it('lists the hosts of the resolved SSH config (alias and user@hostname), skipping patterns, then "Other host…"', async () => {
        const picker = createPicker();
        await picker.pick();
        expect(configReads).to.deep.equal(['/home/u/.ssh/config']);
        expect(shown!.items.map(item => item.label ?? item.type)).to.deep.equal(['prod', 'nouser', 'separator', 'Other host…']);
        expect(shown!.items[0].description).to.equal('deploy@203.0.113.7');
        expect(shown!.items[1].description).to.equal('n.example.com');
        expect(shown!.options.title).to.equal('Open SSH server');
    });

    it('offers only "Other host…" when the config cannot be read', async () => {
        const picker = createPicker();
        configFails = true;
        await picker.pick();
        expect(shown!.items.map(item => item.label ?? item.type)).to.deep.equal(['Other host…']);
    });

    it('connects to the chosen host in a new window, with a progress entry that always ends', async () => {
        const picker = createPicker();
        choose = items => items.find(item => (item as QaapRemoteServerPick).host?.alias === 'prod') as QaapRemoteServerPick;
        await picker.pick();
        expect(connected).to.deep.equal(['prod:true']);
        expect(events).to.deep.equal(['progress', 'connect', 'progress-done']);
        expect(commands).to.deep.equal([]);
    });

    it('ends the progress entry when the connection throws', async () => {
        const picker = createPicker();
        choose = items => items[0] as QaapRemoteServerPick;
        (picker as unknown as { sshContribution: { connectToConfigHostEntry: () => Promise<boolean> } }).sshContribution.connectToConfigHostEntry = async () => {
            events.push('connect');
            throw new Error('boom');
        };
        let failure: unknown;
        await picker.pick().catch(error => { failure = error; });
        expect(failure).to.be.instanceOf(Error);
        expect(events).to.deep.equal(['progress', 'connect', 'progress-done']);
    });

    it('runs Theia\'s SSH: Connect to Host… for "Other host…"', async () => {
        const picker = createPicker();
        choose = items => items.find(item => (item as QaapRemoteServerPick).other) as QaapRemoteServerPick;
        await picker.pick();
        expect(commands).to.deep.equal(['remote.ssh.connect']);
        expect(connected).to.deep.equal([]);
    });

    it('does nothing when the picker is dismissed', async () => {
        const picker = createPicker();
        await picker.pick();
        expect(connected).to.deep.equal([]);
        expect(commands).to.deep.equal([]);
        expect(events).to.deep.equal([]);
    });
});
