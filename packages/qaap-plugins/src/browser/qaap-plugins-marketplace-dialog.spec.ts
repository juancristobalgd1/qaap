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
import type {
    QaapInstalledPluginDTO,
    QaapPluginCatalogEntryDTO,
    QaapPluginMarketplaceDTO,
} from '../common/qaap-plugin-types';
import { QaapPluginsMarketplaceDialog } from './qaap-plugins-marketplace-dialog';

disableImportJSDOM();

const OFFICIAL: QaapPluginMarketplaceDTO = {
    name: 'claude-plugins-official', source: 'anthropics/claude-plugins-official', enabled: true, builtIn: true, tab: 'public',
};
const COMMUNITY_OFF: QaapPluginMarketplaceDTO = {
    name: 'claude-plugins-community', source: 'anthropics/claude-plugins-community', enabled: false, builtIn: true, tab: 'community',
};
const PERSONAL: QaapPluginMarketplaceDTO = {
    name: 'acme-tools', source: 'acme/tools', enabled: true, builtIn: false, tab: 'personal',
};

function docEntries(count: number): QaapPluginCatalogEntryDTO[] {
    return Array.from({ length: count }, (_, index) => ({
        id: `doc-${index}@claude-plugins-official`,
        name: `doc-${index}`,
        marketplace: 'claude-plugins-official',
        description: `Documentation helper ${index}`,
        category: 'docs',
        installable: true,
    }));
}

describe('QaapPluginsMarketplaceDialog', () => {

    let disableJSDOM: () => void;
    let dialog: QaapPluginsMarketplaceDialog;
    let client: Record<string, sinon.SinonStub>;
    let messages: { error: sinon.SinonStub };
    let marketplaces: QaapPluginMarketplaceDTO[];
    let entries: QaapPluginCatalogEntryDTO[];
    let installed: QaapInstalledPluginDTO[];

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        marketplaces = [OFFICIAL, COMMUNITY_OFF];
        entries = docEntries(10);
        installed = [];
        client = {
            listMarketplaces: sinon.stub().callsFake(async () => marketplaces),
            catalog: sinon.stub().callsFake(async () => entries),
            listInstalled: sinon.stub().callsFake(async () => installed),
            refreshMarketplace: sinon.stub().callsFake(async (name: string) => marketplaces.find(item => item.name === name)),
            setMarketplaceEnabled: sinon.stub().callsFake(async (name: string, enabled: boolean) => {
                marketplaces = marketplaces.map(item => item.name === name ? { ...item, enabled } : item);
                return marketplaces.find(item => item.name === name);
            }),
            addMarketplace: sinon.stub().callsFake(async () => {
                marketplaces = [...marketplaces, PERSONAL];
                return PERSONAL;
            }),
            install: sinon.stub().callsFake(async () => {
                installed = [{
                    id: 'doc-0@claude-plugins-official', name: 'doc-0', marketplace: 'claude-plugins-official', version: '1.0.0',
                    sha: 'abcdef1234', enabled: true, installedAt: 1, components: { skills: ['doc'], commands: [] }, unsupportedComponents: [],
                }];
                entries = entries.map((item, index) => index === 0 ? {
                    ...item, installed: { version: '1.0.0', sha: 'abcdef1234', enabled: true, installedAt: 1 },
                } : item);
                return installed[0];
            }),
            setInstalledEnabled: sinon.stub().resolves(undefined),
            update: sinon.stub().resolves(undefined),
            uninstall: sinon.stub().resolves(undefined),
            removeMarketplace: sinon.stub().resolves(undefined),
        };
        messages = { error: sinon.stub().resolves(undefined) };
        dialog = new QaapPluginsMarketplaceDialog();
        const internals = dialog as unknown as Record<string, unknown>;
        internals.client = client;
        internals.messages = messages;
        internals.confirm = async (): Promise<boolean> => true;
    });

    afterEach(() => {
        dialog.close();
    });

    async function waitFor(predicate: () => boolean | Element | null | undefined): Promise<void> {
        const started = Date.now();
        while (!predicate()) {
            if (Date.now() - started > 1500) {
                throw new Error('condition not reached');
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }

    const root = (): HTMLElement => document.querySelector('.qaap-plugins-dialog') as HTMLElement;
    const tab = (label: string): HTMLButtonElement => Array.from(root().querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(item => item.textContent === label)!;
    const button = (label: string): HTMLButtonElement | undefined => Array.from(root().querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent === label);
    /** Catalog and installed rows only (the loading skeleton rows carry no plugin id). */
    const rows = (): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>('.qaap-plugins-row[data-plugin-id]'));

    it('renders the three tabs, the grouped entries and a show-more control after eight', async () => {
        dialog.open('browse');
        await waitFor(() => rows().length > 0);

        expect(Array.from(root().querySelectorAll('[role="tab"]')).map(item => item.textContent)).to.deep.equal(['Public', 'Community', 'Personal']);
        expect(root().querySelector('[role="tab"][aria-selected="true"]')?.textContent).to.equal('Public');
        expect(rows()).to.have.length(8);
        expect(root().querySelector('.qaap-plugins-section-title')?.textContent).to.equal('Docs');

        button('Show 2 more')!.click();
        await waitFor(() => rows().length === 10);
    });

    it('installs an entry and flips its row to the enable switch', async () => {
        dialog.open('browse');
        await waitFor(() => rows().length > 0);

        const install = button('Install')!;
        install.click();
        await waitFor(() => root().querySelector('[role="switch"]') !== null);

        expect(client.install.calledOnceWith('doc-0@claude-plugins-official')).to.be.true;
        expect(root().querySelector('[role="switch"]')?.getAttribute('aria-checked')).to.equal('true');
    });

    it('shows the community off card and turns the catalog on', async () => {
        dialog.open('browse');
        await waitFor(() => rows().length > 0);
        tab('Community').click();
        await waitFor(() => root().textContent?.includes('The community catalog is off') === true);

        button('Turn on')!.click();
        await waitFor(() => client.setMarketplaceEnabled.calledOnce);
        expect(client.setMarketplaceEnabled.calledWith('claude-plugins-community', true)).to.be.true;
    });

    it('shows the personal empty state with the add action', async () => {
        dialog.open('browse');
        await waitFor(() => rows().length > 0);
        tab('Personal').click();
        await waitFor(() => root().textContent?.includes('Add a marketplace from GitHub') === true);

        expect(root().textContent).to.contain('Add a marketplace from GitHub to see its plugins here.');
    });

    it('filters on the search text after the debounce', async () => {
        dialog.open('browse');
        await waitFor(() => rows().length > 0);
        const search = root().querySelector<HTMLInputElement>('.qaap-plugins-search-input')!;
        search.value = 'no-such-plugin';
        const inputEvent = document.createEvent('Event');
        inputEvent.initEvent('input', true, true);
        search.dispatchEvent(inputEvent);
        await waitFor(() => root().textContent?.includes('No plugins match your search.') === true);
        expect(rows()).to.be.empty;
    });

    it('offers browse in the manage view when nothing is installed', async () => {
        dialog.open('manage');
        await waitFor(() => root().textContent?.includes('No plugins installed yet.') === true);
        expect(button('Browse plugins')).to.not.be.undefined;
    });

    it('lists the installed plugins in the manage view', async () => {
        installed = [{
            id: 'doc-0@claude-plugins-official', name: 'doc-0', marketplace: 'claude-plugins-official', version: '1.0.0',
            sha: 'abcdef1234', enabled: true, installedAt: 1, components: { skills: [], commands: [] }, unsupportedComponents: ['mcp'],
        }];
        dialog.open('manage');
        await waitFor(() => rows().length === 1);
        expect(rows()[0].querySelector('.qaap-plugins-row-name')?.textContent).to.equal('Doc 0');
        expect(rows()[0].querySelector('.qaap-plugins-row-name')?.getAttribute('title')).to.equal('doc-0@claude-plugins-official');
        expect(root().querySelector('[role="switch"]')?.getAttribute('aria-checked')).to.equal('true');
    });

    it('closes on Escape and gives the focus back', async () => {
        const opener = document.createElement('button');
        document.body.append(opener);
        opener.focus();
        dialog.open('browse');
        await waitFor(() => rows().length > 0);
        expect(dialog.isOpen()).to.be.true;

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(dialog.isOpen()).to.be.false;
        expect(document.querySelector('.qaap-plugins-overlay')).to.be.null;
        expect(document.activeElement).to.equal(opener);
        opener.remove();
    });

    it('reports a failed install with the server message and leaves the row installable', async () => {
        client.install.rejects(new QaapUserFacingError('This plugin is already installed.', 409, 'already-installed'));
        dialog.open('browse');
        await waitFor(() => rows().length > 0);

        button('Install')!.click();
        await waitFor(() => messages.error.calledOnce);
        expect(messages.error.firstCall.args[0]).to.equal('This plugin is already installed.');
        await waitFor(() => button('Install') !== undefined);
    });
});
