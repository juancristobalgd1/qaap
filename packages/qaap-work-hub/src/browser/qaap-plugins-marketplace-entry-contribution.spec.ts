// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The contribution touches the DOM when started; the jsdom is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { QaapPluginsAvailability } from '@theia/qaap-plugins/lib/browser/qaap-plugins-availability';
import { QaapPluginsClient } from '@theia/qaap-plugins/lib/browser/qaap-plugins-client';
import { createTranscriptUserPluginChips, setQaapTranscriptPluginChipProvider } from '@theia/qaap-transcript/lib/browser/qaap-transcript-plugin-chips';
import { getQaapPluginsMarketplaceEntry, setQaapPluginsMarketplaceEntry } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';
import { QaapPluginsMarketplaceEntryContribution } from './qaap-plugins-marketplace-entry-contribution';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('QaapPluginsMarketplaceEntryContribution', () => {
    useSuiteJSDOM();

    const commands = {
        isEnabled: () => false,
        executeCommand: async () => undefined,
    } as unknown as CommandRegistry;

    /** The sessions sidebar Plugins entry, as the mobile Work Hub renders it. */
    function addPluginsEntry(): HTMLElement {
        const entry = document.createElement('div');
        entry.className = 'theia-mobile-work-hub-sessions-sidebar-nav-item theia-mod-plugins';
        document.body.append(entry);
        return entry;
    }

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('starts and keeps the Plugins entry hidden when QaapPluginsAvailability is not bound', () => {
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        const contribution = container.get(QaapPluginsMarketplaceEntryContribution);
        const entry = addPluginsEntry();

        expect(() => contribution.onStart()).to.not.throw();
        expect(entry.hidden).to.equal(true);
    });

    it('shows the Plugins entry when the bound availability reports the plugin API', () => {
        const availability = {
            isAvailable: () => true,
            onDidChange: () => ({ dispose: () => undefined }),
        } as unknown as QaapPluginsAvailability;
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsAvailability).toConstantValue(availability);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        const contribution = container.get(QaapPluginsMarketplaceEntryContribution);
        const entry = addPluginsEntry();

        contribution.onStart();
        expect(entry.hidden).to.equal(false);
    });

    it('lists the catalog for the composer menu: installed first (bundled ones included, not duplicated), catalog order kept, uninstalled bundled and uninstallable left out', async () => {
        const entry = (id: string, extra: object = {}): object => ({ id, name: id.split('@')[0], marketplace: 'official', description: `${id} d`, installable: true, ...extra });
        const client = {
            catalog: async () => [
                entry('aws-transform@official'),
                entry('figma@official'),
                entry('broken@official', { installable: false }),
                entry('office@official', { bundled: true, installed: { enabled: true } }),
                entry('pdf@official', { bundled: true }),
                entry('sentry@official', { iconUrl: '/qaap/api/plugins/icons/sentry.png' }),
            ],
            listInstalled: async () => [
                { id: 'sentry@official', name: 'sentry', description: 'Errors', enabled: true, iconUrl: '/qaap/api/plugins/icons/sentry.png' },
                { id: 'aws-transform@official', name: 'aws-transform', enabled: false },
                { id: 'office@official', name: 'office', enabled: true, bundled: true },
                { id: 'gone@elsewhere', name: 'gone', enabled: true },
            ],
        } as unknown as QaapPluginsClient;
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsClient).toConstantValue(client);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        try {
            container.get(QaapPluginsMarketplaceEntryContribution).onStart();
            const plugins = await getQaapPluginsMarketplaceEntry()!.listPlugins!();

            expect(plugins.map(plugin => [plugin.id, plugin.installed, plugin.enabled])).to.deep.equal([
                ['aws-transform@official', true, false],
                ['office@official', true, true],
                ['sentry@official', true, true],
                ['gone@elsewhere', true, true],
                ['figma@official', false, false],
            ]);
            expect(plugins.filter(plugin => plugin.id === 'office@official')).to.have.length(1);
            expect(plugins[0].name).to.equal('Aws Transform');
            expect(plugins[2].iconUrl).to.equal('/qaap/api/plugins/icons/sentry.png');
        } finally {
            setQaapPluginsMarketplaceEntry(undefined);
        }
    });

    it('tries a plugin through the client and reports a refusal as its user-facing message', async () => {
        const calls: Array<[string, boolean]> = [];
        let fail = false;
        const client = {
            listInstalled: async () => [{ id: 'a@official', name: 'a', enabled: false }],
            installAndEnable: async (id: string, known: unknown) => {
                calls.push([id, !!known]);
                if (fail) {
                    throw new Error('boom');
                }
                return undefined;
            },
        } as unknown as QaapPluginsClient;
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsClient).toConstantValue(client);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        try {
            container.get(QaapPluginsMarketplaceEntryContribution).onStart();
            const entry = getQaapPluginsMarketplaceEntry()!;
            await entry.tryPlugin!('a@official');
            await entry.tryPlugin!('b@official');
            fail = true;
            let message: string | undefined;
            await entry.tryPlugin!('c@official').catch((error: Error) => { message = error.message; });

            expect(calls).to.deep.equal([['a@official', true], ['b@official', false], ['c@official', false]]);
            expect(message).to.be.a('string').and.not.equal('');
        } finally {
            setQaapPluginsMarketplaceEntry(undefined);
        }
    });

    it('gives the transcript the installed plugins name and icon for a user message chip', async () => {
        const client = {
            listInstalled: async () => [{ id: 'aws-transform@official', name: 'aws-transform', enabled: true, iconUrl: '/qaap/api/plugins/icons/aws.png' }],
        } as unknown as QaapPluginsClient;
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsClient).toConstantValue(client);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        try {
            container.get(QaapPluginsMarketplaceEntryContribution).onStart();
            const [chip] = createTranscriptUserPluginChips(['aws-transform@official']);
            document.body.append(chip);
            await new Promise(resolve => window.setTimeout(resolve, 0));

            expect(chip.textContent).to.equal('Aws Transform');
            expect(chip.querySelector('img')?.getAttribute('src')).to.equal('/qaap/api/plugins/icons/aws.png');
        } finally {
            setQaapTranscriptPluginChipProvider(undefined);
            setQaapPluginsMarketplaceEntry(undefined);
        }
    });

    it('offers no plugin listing without the plugins client', () => {
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        try {
            container.get(QaapPluginsMarketplaceEntryContribution).onStart();

            expect(getQaapPluginsMarketplaceEntry()!.listPlugins).to.equal(undefined);
        } finally {
            setQaapPluginsMarketplaceEntry(undefined);
        }
    });
});
