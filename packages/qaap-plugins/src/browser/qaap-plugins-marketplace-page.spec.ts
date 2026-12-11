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
import { QaapPluginsClient } from './qaap-plugins-client';
import { QaapPluginsMarketplacePage } from './qaap-plugins-marketplace-page';
import { addQaapPluginsPageHost } from './qaap-plugins-page-host';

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

describe('QaapPluginsMarketplacePage', () => {

    let disableJSDOM: () => void;
    let dialog: QaapPluginsMarketplacePage;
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
            details: sinon.stub().callsFake(async (id: string) => ({
                manifest: { name: id.split('@')[0] },
                sha: 'abcdef1234',
                skills: [{ name: 'doc', description: 'Reads documentation' }],
                commands: [],
                mcpServers: [],
                agents: 0,
                hooks: false,
                unsupportedComponents: [],
            })),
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
            // The real flow, over this stub's install/listInstalled/setInstalledEnabled.
            installAndEnable: QaapPluginsClient.prototype.installAndEnable as never,
            update: sinon.stub().resolves(undefined),
            uninstall: sinon.stub().resolves(undefined),
            removeMarketplace: sinon.stub().resolves(undefined),
        };
        messages = { error: sinon.stub().resolves(undefined) };
        dialog = new QaapPluginsMarketplacePage();
        const internals = dialog as unknown as Record<string, unknown>;
        internals.client = client;
        internals.messages = messages;
        internals.confirm = async (): Promise<boolean> => true;
    });

    afterEach(() => {
        dialog.hide();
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

    const root = (): HTMLElement => document.querySelector('.qaap-plugins-page') as HTMLElement;
    const tab = (label: string): HTMLButtonElement => Array.from(root().querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(item => item.textContent === label)!;
    const button = (label: string): HTMLButtonElement | undefined => Array.from(root().querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent === label);
    /** Catalog and installed rows only (the loading skeleton rows carry no plugin id). */
    const rows = (): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>('.qaap-plugins-row[data-plugin-id]'));

    it('renders the three tabs, the grouped entries and a show-more control after eight', async () => {
        dialog.show('browse');
        await waitFor(() => rows().length > 0);

        expect(Array.from(root().querySelectorAll('[role="tab"]')).map(item => item.textContent)).to.deep.equal(['Public', 'Community', 'Personal']);
        expect(root().querySelector('[role="tab"][aria-selected="true"]')?.textContent).to.equal('Public');
        expect(rows()).to.have.length(8);
        expect(root().querySelector('.qaap-plugins-section-title')?.textContent).to.equal('Docs');

        button('Show 2 more')!.click();
        await waitFor(() => rows().length === 10);
    });

    it('installs an entry and flips its row to the enable switch', async () => {
        dialog.show('browse');
        await waitFor(() => rows().length > 0);

        const install = button('Install')!;
        install.click();
        await waitFor(() => root().querySelector('[role="switch"]') !== null);

        expect(client.install.calledOnceWith('doc-0@claude-plugins-official')).to.be.true;
        expect(root().querySelector('[role="switch"]')?.getAttribute('aria-checked')).to.equal('true');
    });

    it('shows the community off card and turns the catalog on', async () => {
        dialog.show('browse');
        await waitFor(() => rows().length > 0);
        tab('Community').click();
        await waitFor(() => root().textContent?.includes('The community catalog is off') === true);

        button('Turn on')!.click();
        await waitFor(() => client.setMarketplaceEnabled.calledOnce);
        expect(client.setMarketplaceEnabled.calledWith('claude-plugins-community', true)).to.be.true;
    });

    it('shows the personal empty state with the add action', async () => {
        dialog.show('browse');
        await waitFor(() => rows().length > 0);
        tab('Personal').click();
        await waitFor(() => root().textContent?.includes('Add a marketplace from GitHub') === true);

        expect(root().textContent).to.contain('Add a marketplace from GitHub to see its plugins here.');
    });

    it('filters on the search text after the debounce', async () => {
        dialog.show('browse');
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
        dialog.show('manage');
        await waitFor(() => root().textContent?.includes('No plugins installed yet.') === true);
        expect(button('Browse plugins')).to.not.be.undefined;
    });

    it('lists the installed plugins in the manage view', async () => {
        installed = [{
            id: 'doc-0@claude-plugins-official', name: 'doc-0', marketplace: 'claude-plugins-official', version: '1.0.0',
            sha: 'abcdef1234', enabled: true, installedAt: 1, components: { skills: [], commands: [] }, unsupportedComponents: ['mcp'],
        }];
        dialog.show('manage');
        await waitFor(() => rows().length === 1);
        expect(rows()[0].querySelector('.qaap-plugins-row-name')?.textContent).to.equal('Doc 0');
        expect(rows()[0].querySelector('.qaap-plugins-row-name')?.getAttribute('title')).to.equal('doc-0@claude-plugins-official');
        expect(root().querySelector('[role="switch"]')?.getAttribute('aria-checked')).to.equal('true');
    });

    it('hides the page and takes it off the screen without a focus trap', async () => {
        const opener = document.createElement('button');
        document.body.append(opener);
        opener.focus();
        dialog.show('browse');
        await waitFor(() => rows().length > 0);
        expect(dialog.isVisible()).to.be.true;

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(dialog.isVisible()).to.be.true;
        dialog.hide();
        expect(dialog.isVisible()).to.be.false;
        expect(document.querySelector('.qaap-plugins-page')).to.be.null;
        opener.remove();
    });

    it('mounts into the host center column and reports its visibility to the host', async () => {
        const host = document.createElement('div');
        document.body.append(host);
        const visibility: boolean[] = [];
        const release = addQaapPluginsPageHost({ resolveMount: () => host, onDidChangeVisibility: (visible: boolean) => { visibility.push(visible); } });
        try {
            dialog.show('browse');
            await waitFor(() => rows().length > 0);
            expect(host.querySelector('.qaap-plugins-page')).to.not.be.null;
            expect(document.body.querySelector(':scope > .qaap-plugins-page')).to.be.null;
            dialog.hide();
            expect(visibility).to.deep.equal([true, false]);
        } finally {
            release();
            host.remove();
        }
    });

    it('opens the details of the plugin it is given', async () => {
        installed = [{
            id: 'doc-0@claude-plugins-official', name: 'doc-0', marketplace: 'claude-plugins-official', version: '1.0.0',
            sha: 'abcdef1234', enabled: true, installedAt: 1, components: { skills: ['doc'], commands: [] }, unsupportedComponents: [],
        }];
        dialog.show('browse', 'doc-0@claude-plugins-official');
        await waitFor(() => root().querySelector('.qaap-plugins-component-list') !== null);
        expect(root().querySelector('.qaap-plugins-details h2')?.textContent).to.equal('Doc 0');
        expect(root().textContent).to.include('Skills (1)').and.include('Reads documentation');
        expect(root().querySelector<HTMLDetailsElement>('.qaap-plugins-advanced')?.open).to.equal(false);
    });

    it('installs an uninstalled plugin and returns its selection to the composer', async () => {
        const mount = document.createElement('main');
        document.body.append(mount);
        const attach = sinon.stub().returns(true);
        const release = addQaapPluginsPageHost({ resolveMount: () => mount, onDidChangeVisibility: () => undefined, tryPlugin: attach });
        const id = 'doc-0@claude-plugins-official';
        client.install.resolves({ id, enabled: true });
        try {
            dialog.show('browse', id);
            await waitFor(() => button('Try now') !== undefined);
            button('Try now')!.click();
            await waitFor(() => !dialog.isVisible());
            expect(client.install.calledOnceWithExactly(id)).to.equal(true);
            expect(attach.firstCall.args[0]).to.deep.include({ id, name: 'Doc 0' });
        } finally {
            release();
            mount.remove();
        }
    });

    it('reports a failed install with the server message and leaves the row installable', async () => {
        client.install.rejects(new QaapUserFacingError('This plugin is already installed.', 409, 'already-installed'));
        dialog.show('browse');
        await waitFor(() => rows().length > 0);

        button('Install')!.click();
        await waitFor(() => messages.error.calledOnce);
        expect(messages.error.firstCall.args[0]).to.equal('This plugin is already installed.');
        await waitFor(() => button('Install') !== undefined);
    });
});
