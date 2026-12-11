// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPluginError } from '../common/qaap-plugin-types';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginMessages } from './qaap-plugin-messages';
import { QaapPluginStore } from './qaap-plugin-store';
import { FakeQaapPluginGithubClient, FakeQaapPluginTokenResolver, makeTarball } from './test/qaap-plugin-test-helpers';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const catalogJson = (name: string): string => JSON.stringify({
    name,
    metadata: { pluginRoot: 'plugins' },
    plugins: [
        { name: 'local', source: './local', description: 'Local plugin about Testing', keywords: ['alpha'] },
        { name: 'remote', source: { source: 'github', repo: 'o/remote', ref: 'v2' }, description: 'Remote one' },
        { name: 'pinned', source: { source: 'github', repo: 'o/pinned', sha: SHA }, description: 'Pinned one' },
        { name: 'sub', source: { source: 'git-subdir', url: 'https://github.com/o/mono', path: 'packages/sub' }, description: 'Subdir' },
        { name: 'npm', source: { source: 'npm', package: 'x' }, description: 'Npm one' },
        { name: 'gitlab', source: { source: 'url', url: 'https://gitlab.com/o/r' }, description: 'Other host' },
    ],
});

describe('QaapPluginCatalogService', () => {
    let dir: string;
    let previousConfigRoot: string | undefined;
    let github: FakeQaapPluginGithubClient;
    let catalog: QaapPluginCatalogService;
    let store: QaapPluginStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-catalog-'));
        previousConfigRoot = process.env.QAAP_TENANT_CONFIG_ROOT;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dir, 'users');
        github = new FakeQaapPluginGithubClient();
        store = new QaapPluginStore({ databasePath: path.join(dir, 'plugins.sqlite'), connections: QaapSqliteConnectionRegistry.shared });
        catalog = new QaapPluginCatalogService();
        Object.assign(catalog, { store, github, tokens: new FakeQaapPluginTokenResolver(), logger: new MockLogger() });
        github.repositories.set('o/market', {
            sha: SHA,
            files: { '.claude-plugin/marketplace.json': catalogJson('market') },
            archive: await makeTarball([]),
        });
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        if (previousConfigRoot === undefined) {
            delete process.env.QAAP_TENANT_CONFIG_ROOT;
        } else {
            process.env.QAAP_TENANT_CONFIG_ROOT = previousConfigRoot;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('lists the built-in marketplaces, official enabled and community disabled', () => {
        const list = catalog.listMarketplaces('alice');
        expect(list.map(item => [item.name, item.enabled, item.builtIn, item.tab])).to.deep.equal([
            ['claude-plugins-community', false, true, 'community'],
            ['claude-plugins-official', true, true, 'public'],
        ]);
    });

    it('adds a GitHub marketplace and maps every source type of its catalog', async () => {
        const added = await catalog.addMarketplace('alice', 'https://github.com/o/market', undefined);
        expect(added).to.include({ name: 'market', source: 'o/market', enabled: true, builtIn: false, tab: 'personal' });

        const entries = await catalog.getCatalog('alice', { tab: 'personal' });
        const byName = Object.fromEntries(entries.map(entry => [entry.name, entry]));
        expect(Object.keys(byName)).to.have.members(['local', 'remote', 'pinned', 'sub', 'npm', 'gitlab']);
        expect(byName.local).to.include({ id: 'local@market', installable: true, description: 'Local plugin about Testing' });
        expect(byName.remote.installable).to.equal(true);
        expect(byName.pinned.installable).to.equal(true);
        expect(byName.sub.installable).to.equal(true);
        expect(byName.npm).to.include({ installable: false, reason: 'unsupported-source' });
        expect(byName.gitlab).to.include({ installable: false, reason: 'unsupported-source' });
        expect(byName.local.installed).to.equal(undefined);
    });

    it('filters the catalog by text and by tab', async () => {
        await catalog.addMarketplace('alice', 'o/market', undefined);
        expect((await catalog.getCatalog('alice', { q: 'ALPHA' })).map(entry => entry.name)).to.deep.equal(['local']);
        expect((await catalog.getCatalog('alice', { q: 'nothing-matches' }))).to.deep.equal([]);
        expect((await catalog.getCatalog('alice', { tab: 'community' })).every(entry => entry.marketplace !== 'market')).to.equal(true);
    });

    it('refuses the reserved built-in names, duplicates, other hosts and bad refs', async () => {
        github.repositories.set('o/official', {
            sha: SHA,
            files: { '.claude-plugin/marketplace.json': catalogJson('claude-plugins-official') },
            archive: await makeTarball([]),
        });
        await expectError(catalog.addMarketplace('alice', 'o/official', undefined), 'reserved-name');
        await catalog.addMarketplace('alice', 'o/market', undefined);
        await expectError(catalog.addMarketplace('alice', 'o/market', undefined), 'marketplace-exists');
        await expectError(catalog.addMarketplace('alice', 'https://gitlab.com/o/market', undefined), 'unsupported-host');
        await expectError(catalog.addMarketplace('alice', 'o/market', '../evil'), 'invalid-input');
    });

    it('keeps built-ins from being removed, and removes user marketplaces', async () => {
        await expectError(Promise.resolve().then(() => catalog.removeMarketplace('alice', 'claude-plugins-official')), 'reserved-name');
        await catalog.addMarketplace('alice', 'o/market', undefined);
        catalog.removeMarketplace('alice', 'market');
        expect(catalog.listMarketplaces('alice').map(item => item.name)).to.not.include('market');
        await expectError(Promise.resolve().then(() => catalog.removeMarketplace('alice', 'market')), 'not-found');
    });

    it('toggles a marketplace and keeps the other owners apart', async () => {
        await catalog.addMarketplace('alice', 'o/market', undefined);
        expect(catalog.setMarketplaceEnabled('alice', 'market', false).enabled).to.equal(false);
        expect(catalog.listMarketplaces('bob').map(item => item.name)).to.not.include('market');
    });

    it('records a failing refresh on the marketplace and keeps its previous catalog', async () => {
        await catalog.addMarketplace('alice', 'o/market', undefined);
        github.repositories.delete('o/market');
        await expectError(catalog.refreshMarketplace('alice', 'market'), 'fetch-failed');
        const record = catalog.listMarketplaces('alice').find(item => item.name === 'market');
        expect(record?.error).to.equal(QaapPluginMessages.of('fetch-failed'));
        expect(store.getMarketplace('alice', 'market')?.error).to.equal('fetch-failed');
        expect((await catalog.getCatalog('alice', { tab: 'personal' })).length).to.equal(6);
    });

    it('localizes a stored refresh code, and maps a row that holds a message to refresh-failed', async () => {
        await catalog.addMarketplace('alice', 'o/market', undefined);
        const record = store.getMarketplace('alice', 'market');
        const errorOf = (): string | undefined => catalog.listMarketplaces('alice').find(item => item.name === 'market')?.error;
        store.putMarketplace({ ...record!, error: 'invalid-manifest' });
        expect(errorOf()).to.equal(QaapPluginMessages.of('invalid-manifest'));
        store.putMarketplace({ ...record!, error: 'The marketplace could not be read.' });
        expect(errorOf()).to.equal(QaapPluginMessages.of('refresh-failed'));
        expect(errorOf()).to.not.equal('The marketplace could not be read.');
        store.putMarketplace({ ...record!, error: undefined });
        expect(errorOf()).to.equal(undefined);
    });

    async function expectError(promise: Promise<unknown>, code: string): Promise<void> {
        try {
            await promise;
        } catch (error) {
            expect(error, 'error type').to.be.instanceOf(QaapPluginError);
            expect((error as QaapPluginError).code).to.equal(code);
            return;
        }
        throw new Error(`expected ${code}`);
    }
});
