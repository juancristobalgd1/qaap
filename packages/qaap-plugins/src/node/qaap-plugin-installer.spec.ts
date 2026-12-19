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
import { QaapPluginInstaller, parsePluginId } from './qaap-plugin-installer';
import { QaapPluginStore } from './qaap-plugin-store';
import { resolveQaapPluginCacheDirectory } from './qaap-plugin-storage';
import {
    FakeQaapPluginGithubClient,
    FakeQaapPluginTokenResolver,
    makeTarball,
    skillFile,
    TarFixtureEntry,
} from './test/qaap-plugin-test-helpers';

const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const SHA_3 = '3333333333333333333333333333333333333333';

const marketplaceJson = (name: string, extra: object[] = []): string => JSON.stringify({
    name,
    owner: { name: 'Owner' },
    metadata: { pluginRoot: './plugins' },
    plugins: [
        { name: 'demo', source: './demo', description: 'Demo plugin', version: '1.0.0' },
        { name: 'lite', source: './lite', strict: false, skills: './skills', description: 'Lite plugin' },
        { name: 'gh', source: { source: 'github', repo: 'o/other' }, description: 'In another repo' },
        { name: 'npm-pkg', source: { source: 'npm', package: 'x' }, description: 'Npm' },
        ...extra,
    ],
});

/** Builds a fake repository whose archive has one top directory, the way GitHub names them. */
async function repository(
    repo: string,
    sha: string,
    files: Record<string, string>,
    extra: TarFixtureEntry[] = [],
): Promise<{ sha: string; files: Record<string, string>; archive: Buffer }> {
    const top = `${repo.replace('/', '-')}-${sha.slice(0, 7)}/`;
    const entries: TarFixtureEntry[] = [
        ...Object.entries(files).map(([name, content]) => ({ name: top + name, content })),
        ...extra.map(entry => ({ ...entry, name: top + entry.name })),
    ];
    return { sha, files, archive: await makeTarball(entries) };
}

async function standardRepository(sha: string, version: string): Promise<{ sha: string; files: Record<string, string>; archive: Buffer }> {
    return repository('o/mkt', sha, {
        '.claude-plugin/marketplace.json': marketplaceJson('mkt'),
        'outside.txt': 'not part of the plugin',
        'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version, description: 'Demo', hooks: {} }),
        'plugins/demo/skills/greet/SKILL.md': skillFile('greet', 'Greets people'),
        'plugins/demo/commands/hello.md': '# hello',
        'plugins/demo/hooks/hooks.json': '{}',
        'plugins/demo/.mcp.json': '{}',
        'plugins/lite/skills/tidy/SKILL.md': skillFile('tidy', 'Tidies things'),
    });
}

describe('QaapPluginInstaller', () => {
    let dir: string;
    let previousConfigRoot: string | undefined;
    let github: FakeQaapPluginGithubClient;
    let store: QaapPluginStore;
    let catalog: QaapPluginCatalogService;
    let installer: QaapPluginInstaller;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-installer-'));
        previousConfigRoot = process.env.QAAP_TENANT_CONFIG_ROOT;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dir, 'users');
        github = new FakeQaapPluginGithubClient();
        const tokens = new FakeQaapPluginTokenResolver();
        store = new QaapPluginStore({ databasePath: path.join(dir, 'plugins.sqlite'), connections: QaapSqliteConnectionRegistry.shared });
        catalog = new QaapPluginCatalogService();
        Object.assign(catalog, { store, github, tokens, logger: new MockLogger() });
        installer = new QaapPluginInstaller();
        Object.assign(installer, { store, catalog, github, tokens });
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

    async function addMarketplace(owner: string, repo: string, repository: { sha: string; files: Record<string, string>; archive: Buffer }): Promise<void> {
        github.repositories.set(repo, repository);
        await catalog.addMarketplace(owner, repo, undefined);
    }

    it('parses a plugin id at its last separator and refuses malformed ids', () => {
        expect(parsePluginId('demo@mkt')).to.deep.equal({ name: 'demo', marketplace: 'mkt' });
        expect(() => parsePluginId('demo')).to.throw(QaapPluginError);
        expect(() => parsePluginId('@mkt')).to.throw(QaapPluginError);
        expect(() => parsePluginId('Demo@mkt')).to.throw(QaapPluginError);
    });

    it('installs a pinned copy with only its skills and commands, and records unsupported components', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        const record = await installer.install('alice', 'demo@mkt');

        expect(record.sha).to.equal(SHA_1);
        expect(record.version).to.equal('1.0.0');
        expect(record.components).to.deep.equal({ skills: ['greet'], commands: ['hello'] });
        expect(record.unsupported).to.include.members(['hooks', '.mcp.json']);
        expect(record.path).to.equal(resolveQaapPluginCacheDirectory('alice', 'mkt', 'demo', SHA_1));
        expect(fs.existsSync(path.join(record.path, 'skills', 'greet', 'SKILL.md'))).to.equal(true);
        expect(fs.existsSync(path.join(record.path, 'commands', 'hello.md'))).to.equal(true);
        expect(fs.existsSync(path.join(record.path, 'hooks'))).to.equal(false);
        expect(fs.existsSync(path.join(record.path, '.mcp.json'))).to.equal(false);
        expect(fs.existsSync(path.join(record.path, 'outside.txt'))).to.equal(false);
        expect(store.listInstalled('alice').map(plugin => plugin.id)).to.deep.equal(['demo@mkt']);
    });

    it('uses the marketplace entry as the manifest for strict:false entries without a plugin manifest', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        const record = await installer.install('alice', 'lite@mkt');
        expect(record.components.skills).to.deep.equal(['tidy']);
        expect(record.version).to.equal('unversioned');
    });

    it('caches pinned catalog details without installing and keeps unsupported server configuration private', async () => {
        const fixture = await standardRepository(SHA_1, '1.2.0');
        fixture.files['plugins/demo/.mcp.json'] = JSON.stringify({ mcpServers: { drawing: { command: 'secret-command' } } });
        await addMarketplace('alice', 'o/mkt', await repository('o/mkt', SHA_1, fixture.files));
        const first = await installer.details('alice', 'demo@mkt');
        expect(first.sha).to.equal(SHA_1);
        expect(first.skills).to.deep.equal([{ name: 'greet', description: 'Greets people' }]);
        expect(first.mcpServers).to.deep.equal(['drawing']);
        expect(JSON.stringify(first)).not.to.include('secret-command');
        expect(store.listInstalled('alice')).to.be.empty;
        github.repositories.delete('o/mkt');
        expect(JSON.parse(JSON.stringify(await installer.details('alice', 'demo@mkt')))).to.deep.equal(JSON.parse(JSON.stringify(first)));
        await expectError(installer.details('bob', 'demo@mkt'), 'not-found');
    });

    it('only serves an explicitly declared standalone app from an enabled plugin owned by the caller', async () => {
        const fixture = await standardRepository(SHA_1, '1.0.0');
        fixture.files['plugins/demo/.claude-plugin/plugin.json'] = JSON.stringify({
            name: 'demo',
            ui: { surfaces: [
                { id: 'editor', title: 'Editor', entry: './app.html' },
                { id: 'missing', entry: './does-not-exist.html' },
                { id: 'outside', entry: '../outside.html' },
                { id: 'mcp', server: 'tools', resourceUri: 'ui://tools/editor.html' },
            ] },
        });
        fixture.files['plugins/demo/app.html'] = '<button>Open file</button>';
        await addMarketplace('alice', 'o/mkt', await repository('o/mkt', SHA_1, fixture.files));
        await installer.install('alice', 'demo@mkt');
        expect(catalog.listInstalled('alice').find(plugin => plugin.id === 'demo@mkt')?.apps).to.deep.equal([{ id: 'editor', title: 'Editor' }]);
        expect(installer.readApp('alice', 'demo@mkt', 'editor')).to.equal('<button>Open file</button>');
        expect(() => installer.readApp('bob', 'demo@mkt', 'editor')).to.throw(QaapPluginError);
        expect(() => installer.readApp('alice', 'demo@mkt', 'mcp')).to.throw(QaapPluginError);
        await installer.setEnabled('alice', 'demo@mkt', false);
        expect(() => installer.readApp('alice', 'demo@mkt', 'editor')).to.throw(QaapPluginError);
    });

    it('lists bundled viewers in Community independently of its external marketplace', async () => {
        catalog.setMarketplaceEnabled('alice', 'claude-plugins-community', false);
        const entries = await catalog.getCatalog('alice', { tab: 'community' });
        expect(entries.filter(entry => entry.bundled).map(entry => entry.name))
            .to.deep.equal(['qaaq-browser', 'qaaqdive', 'qaaq-devices', 'pdf', 'presentations', 'spreadsheets', 'documents']);
        const matching = await catalog.getCatalog('alice', { tab: 'community', q: 'spreadsheets' });
        expect(matching.map(entry => entry.name)).to.deep.equal(['spreadsheets']);
    });

    it('serves bundled viewers immediately and keeps their enabled setting per owner', async () => {
        const apps = catalog.listInstalled('alice').filter(plugin => plugin.bundled);
        expect(apps.map(plugin => plugin.name)).to.deep.equal(['qaaq-browser', 'qaaqdive', 'qaaq-devices', 'pdf', 'presentations', 'spreadsheets', 'documents']);
        const id = 'pdf@qaaq-office';
        expect(installer.readApp('alice', id, 'viewer')).to.include('accept=".pdf"');
        expect(() => installer.readApp('alice', id, 'bad-surface')).to.throw(QaapPluginError);
        await installer.setEnabled('alice', id, false);
        expect(() => installer.readApp('alice', id, 'viewer')).to.throw(QaapPluginError);
        expect(installer.readApp('bob', id, 'viewer')).to.include('accept=".pdf"');
        expect(catalog.listInstalled('alice').find(plugin => plugin.id === id)?.enabled).to.equal(false);
    });

    it('refuses to install twice and refuses sources it cannot run', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        await installer.install('alice', 'demo@mkt');
        await expectError(installer.install('alice', 'demo@mkt'), 'already-installed');
        await expectError(installer.install('alice', 'npm-pkg@mkt'), 'unsupported-source');
    });

    it('refuses a plugin whose manifest name differs from the catalog entry', async () => {
        await addMarketplace('alice', 'o/mkt', await repository('o/mkt', SHA_1, {
            '.claude-plugin/marketplace.json': marketplaceJson('mkt'),
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'someone-else' }),
        }));
        await expectError(installer.install('alice', 'demo@mkt'), 'name-mismatch');
        expect(store.listInstalled('alice')).to.deep.equal([]);
    });

    it('refuses an archive that contains a symbolic link, and leaves nothing behind', async () => {
        const evil = await repository('o/evil', SHA_1, {
            '.claude-plugin/marketplace.json': marketplaceJson('evil'),
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo' }),
        }, [{ name: 'plugins/demo/escape', type: 'symlink', linkname: '/etc' }]);
        await addMarketplace('alice', 'o/evil', evil);
        await expectError(installer.install('alice', 'demo@evil'), 'invalid-archive');
        expect(store.listInstalled('alice')).to.deep.equal([]);
        expect(fs.existsSync(path.join(dir, 'users', 'alice', 'plugins', 'cache'))).to.equal(false);
    });

    it('installs a plugin when a link sits in another plugin of the same marketplace', async () => {
        await addMarketplace('alice', 'o/mkt', await repository('o/mkt', SHA_1, {
            '.claude-plugin/marketplace.json': marketplaceJson('mkt'),
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0' }),
            'plugins/demo/skills/greet/SKILL.md': skillFile('greet', 'Greets people'),
        }, [{ name: 'plugins/other/escape', type: 'symlink', linkname: '/etc' }]));
        const record = await installer.install('alice', 'demo@mkt');
        expect(record.components.skills).to.deep.equal(['greet']);
        expect(fs.existsSync(path.join(record.path, 'skills', 'greet', 'SKILL.md'))).to.equal(true);
        expect(fs.existsSync(path.join(record.path, '..', 'other'))).to.equal(false);
    });

    it('refuses an archive entry that climbs out of the archive', async () => {
        const dots = await repository('o/dots', SHA_1, {
            '.claude-plugin/marketplace.json': marketplaceJson('dots'),
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo' }),
        }, [{ name: 'plugins/demo/../../../escape.txt', content: 'x' }]);
        await addMarketplace('alice', 'o/dots', dots);
        await expectError(installer.install('alice', 'demo@dots'), 'invalid-archive');
    });

    it('updates to a newer commit, then removes the old copy', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        const first = await installer.install('alice', 'demo@mkt');
        github.repositories.set('o/mkt', await standardRepository(SHA_2, '2.0.0'));

        const updated = await installer.update('alice', 'demo@mkt');

        expect(updated.sha).to.equal(SHA_2);
        expect(updated.version).to.equal('2.0.0');
        expect(fs.existsSync(first.path)).to.equal(false);
        expect(fs.existsSync(updated.path)).to.equal(true);
        expect(store.getInstalled('alice', 'demo@mkt')?.sha).to.equal(SHA_2);
    });

    it('keeps a disabled plugin disabled when it is updated', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        await installer.install('alice', 'demo@mkt');
        await installer.setEnabled('alice', 'demo@mkt', false);
        github.repositories.set('o/mkt', await standardRepository(SHA_2, '2.0.0'));

        const updated = await installer.update('alice', 'demo@mkt');

        expect(updated.sha).to.equal(SHA_2);
        expect(updated.enabled).to.equal(false);
        expect(store.getInstalled('alice', 'demo@mkt')?.enabled).to.equal(false);
    });

    it('updates a relative-source plugin to the snapshot of a marketplace added on another ref, not the default branch', async () => {
        github.repositories.set('o/mkt', await standardRepository(SHA_1, '1.0.0'));
        github.commits.set(`o/mkt#${SHA_2}`, await standardRepository(SHA_2, '2.0.0'));
        github.commits.set(`o/mkt#${SHA_3}`, await standardRepository(SHA_3, '3.0.0'));
        github.refs.set('o/mkt#beta', SHA_2);
        await catalog.addMarketplace('alice', 'o/mkt', 'beta');
        const first = await installer.install('alice', 'demo@mkt');
        expect(first.sha).to.equal(SHA_2);

        github.refs.set('o/mkt#beta', SHA_3);
        const updated = await installer.update('alice', 'demo@mkt');

        expect(updated.sha).to.equal(SHA_3);
        expect(updated.version).to.equal('3.0.0');
        expect(fs.existsSync(first.path)).to.equal(false);
    });

    it('keeps installed plugins owner-scoped', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        await installer.install('alice', 'demo@mkt');
        expect(store.listInstalled('bob')).to.deep.equal([]);
        expect(store.getInstalled('bob', 'demo@mkt')).to.equal(undefined);
        await expectError(installer.uninstall('bob', 'demo@mkt'), 'not-installed');
        await expectError(installer.setEnabled('bob', 'demo@mkt', false), 'not-installed');
    });

    it('toggles enabled and uninstalls the row and the copy', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        const record = await installer.install('alice', 'demo@mkt');
        expect((await installer.setEnabled('alice', 'demo@mkt', false)).enabled).to.equal(false);
        expect(store.getInstalled('alice', 'demo@mkt')?.enabled).to.equal(false);
        await installer.uninstall('alice', 'demo@mkt');
        expect(store.getInstalled('alice', 'demo@mkt')).to.equal(undefined);
        expect(fs.existsSync(record.path)).to.equal(false);
        // The now-empty plugin and marketplace folders go too; the cache root stays.
        expect(fs.existsSync(path.dirname(record.path))).to.equal(false);
        expect(fs.existsSync(path.dirname(path.dirname(record.path)))).to.equal(false);
        expect(fs.existsSync(path.dirname(path.dirname(path.dirname(record.path))))).to.equal(true);
    });

    it('sends the owner token only to the GitHub calls it makes, never to a stored copy', async () => {
        await addMarketplace('alice', 'o/mkt', await standardRepository(SHA_1, '1.0.0'));
        github.tokensSeen.length = 0;
        await installer.install('alice', 'demo@mkt');
        expect(github.tokensSeen.every(token => token === undefined)).to.equal(true);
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
