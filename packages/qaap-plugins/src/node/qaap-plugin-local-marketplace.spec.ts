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
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { QaapPluginStore } from './qaap-plugin-store';
import { skillFile, FakeQaapPluginGithubClient, FakeQaapPluginTokenResolver } from './test/qaap-plugin-test-helpers';

const HOSTED_VARIABLES = ['NODE_ENV', 'QAAP_CLOUD_MODE', 'QAAP_TENANT_BACKEND_MODE'] as const;

/** Writes a marketplace `name` with one plugin `demo` (a skill and a hook that is not run) under `root`. */
function writeMarketplace(root: string, name = 'localmkt', version = '1.0.0', description = 'Demo plugin'): void {
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        name,
        plugins: [{ name: 'demo', source: './demo', description, version }],
    }));
    fs.mkdirSync(path.join(root, 'demo', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'demo', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version, description }));
    fs.mkdirSync(path.join(root, 'demo', 'skills', 'greet'), { recursive: true });
    fs.writeFileSync(path.join(root, 'demo', 'skills', 'greet', 'SKILL.md'), skillFile('greet', 'Greets people'));
    fs.mkdirSync(path.join(root, 'demo', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'demo', 'hooks', 'hooks.json'), '{}');
}

describe('QaapPluginCatalogService local marketplaces', () => {
    let dir: string;
    let root: string;
    let previousConfigRoot: string | undefined;
    let previousHosted: Record<string, string | undefined>;
    let catalog: QaapPluginCatalogService;
    let installer: QaapPluginInstaller;
    let store: QaapPluginStore;

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-local-marketplace-')));
        root = path.join(dir, 'market');
        fs.mkdirSync(root);
        writeMarketplace(root);
        previousConfigRoot = process.env.QAAP_TENANT_CONFIG_ROOT;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dir, 'users');
        previousHosted = Object.fromEntries(HOSTED_VARIABLES.map(name => [name, process.env[name]]));
        for (const name of HOSTED_VARIABLES) {
            delete process.env[name];
        }
        store = new QaapPluginStore({ databasePath: path.join(dir, 'plugins.sqlite'), connections: QaapSqliteConnectionRegistry.shared });
        catalog = new QaapPluginCatalogService();
        Object.assign(catalog, { store, github: new FakeQaapPluginGithubClient(), tokens: new FakeQaapPluginTokenResolver(), logger: new MockLogger() });
        installer = new QaapPluginInstaller();
        Object.assign(installer, { store, catalog, github: new FakeQaapPluginGithubClient(), tokens: new FakeQaapPluginTokenResolver() });
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        for (const name of HOSTED_VARIABLES) {
            if (previousHosted[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = previousHosted[name];
            }
        }
        if (previousConfigRoot === undefined) {
            delete process.env.QAAP_TENANT_CONFIG_ROOT;
        } else {
            process.env.QAAP_TENANT_CONFIG_ROOT = previousConfigRoot;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('adds a directory marketplace and lists its plugin as installable', async () => {
        const added = await catalog.addMarketplace('alice', root, undefined);
        expect(added.name).to.equal('localmkt');
        expect(added.source).to.equal(root);
        const entry = (await catalog.getCatalog('alice')).find(item => item.id === 'demo@localmkt');
        expect(entry?.installable).to.equal(true);
    });

    it('accepts the marketplace.json file itself and stores the directory above .claude-plugin', async () => {
        const added = await catalog.addMarketplace('alice', path.join(root, '.claude-plugin', 'marketplace.json'), undefined);
        expect(added.source).to.equal(root);
    });

    it('refresh reads the directory again from disk', async () => {
        await catalog.addMarketplace('alice', root, undefined);
        writeMarketplace(root, 'localmkt', '2.0.0', 'Demo plugin, updated');
        await catalog.refreshMarketplace('alice', 'localmkt');
        const entry = (await catalog.getCatalog('alice')).find(item => item.id === 'demo@localmkt');
        expect(entry?.version).to.equal('2.0.0');
        expect(entry?.description).to.equal('Demo plugin, updated');
    });

    it('installs a copy of the plugin directory with its skills and records a content pin', async () => {
        await catalog.addMarketplace('alice', root, undefined);
        const record = await installer.install('alice', 'demo@localmkt');
        expect(record.sha).to.match(/^[0-9a-f]{40}$/);
        expect(record.components.skills).to.deep.equal(['greet']);
        expect(record.unsupported).to.include('hooks');
        expect(fs.existsSync(path.join(record.path, 'skills', 'greet', 'SKILL.md'))).to.equal(true);
        expect(fs.existsSync(path.join(record.path, 'hooks'))).to.equal(false);
    });

    it('refuses a plugin that contains a symbolic link', async () => {
        fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(root, 'demo', 'leak'));
        fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
        await catalog.addMarketplace('alice', root, undefined);
        const error = await installer.install('alice', 'demo@localmkt').then(() => undefined, (reason: unknown) => reason);
        expect(error).to.be.instanceOf(QaapPluginError);
        expect((error as QaapPluginError).code).to.equal('invalid-archive');
    });

    it('refuses a plugin that contains a hard link', async () => {
        fs.linkSync(path.join(root, 'demo', 'hooks', 'hooks.json'), path.join(root, 'demo', 'copy.json'));
        await catalog.addMarketplace('alice', root, undefined);
        const error = await installer.install('alice', 'demo@localmkt').then(() => undefined, (reason: unknown) => reason);
        expect((error as QaapPluginError).code).to.equal('invalid-archive');
    });

    it('refuses a plugin directory that is a link leaving the marketplace', async () => {
        const outside = path.join(dir, 'outside');
        fs.mkdirSync(path.join(outside, 'skills', 'x'), { recursive: true });
        fs.writeFileSync(path.join(outside, 'skills', 'x', 'SKILL.md'), skillFile('x', 'Outside'));
        fs.mkdirSync(path.join(root, 'escape'));
        fs.rmSync(path.join(root, 'escape'), { recursive: true });
        fs.symlinkSync(outside, path.join(root, 'escape'));
        fs.writeFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({
            name: 'localmkt',
            plugins: [{ name: 'escape', source: './escape', description: 'Escapes' }],
        }));
        await catalog.addMarketplace('alice', root, undefined);
        const error = await installer.install('alice', 'escape@localmkt').then(() => undefined, (reason: unknown) => reason);
        expect((error as QaapPluginError).code).to.equal('invalid-input');
    });

    it('does not list a relative source that climbs out of the marketplace', async () => {
        fs.writeFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({
            name: 'localmkt',
            plugins: [{ name: 'up', source: '../outside', description: 'Climbs' }],
        }));
        await catalog.addMarketplace('alice', root, undefined);
        expect((await catalog.getCatalog('alice')).some(item => item.id === 'up@localmkt')).to.equal(false);
    });

    it('refuses a ref with a local directory', async () => {
        const error = await catalog.addMarketplace('alice', root, 'main').then(() => undefined, (reason: unknown) => reason);
        expect((error as QaapPluginError).code).to.equal('invalid-input');
    });

    it('refuses a directory that has no marketplace manifest', async () => {
        const empty = path.join(dir, 'empty');
        fs.mkdirSync(empty);
        const error = await catalog.addMarketplace('alice', empty, undefined).then(() => undefined, (reason: unknown) => reason);
        expect((error as QaapPluginError).code).to.equal('invalid-manifest');
    });

    it('refuses a relative path and reports the other git hosts as unsupported', async () => {
        const relative = await catalog.addMarketplace('alice', './plugins', undefined).then(() => undefined, (reason: unknown) => reason);
        expect((relative as QaapPluginError).code).to.equal('invalid-input');
        const gitlab = await catalog.addMarketplace('alice', 'https://gitlab.com/acme/tools', undefined).then(() => undefined, (reason: unknown) => reason);
        expect((gitlab as QaapPluginError).code).to.equal('unsupported-host');
        const ssh = await catalog.addMarketplace('alice', 'git@github.com:acme/tools.git', undefined).then(() => undefined, (reason: unknown) => reason);
        expect((ssh as QaapPluginError).code).to.equal('unsupported-host');
    });

    describe('on a hosted backend', () => {
        beforeEach(() => {
            process.env.NODE_ENV = 'production';
        });

        it('reports local sources as unavailable', () => {
            expect(catalog.capabilities()).to.deep.equal({ localSources: false });
        });

        it('refuses to add a directory with local-sources-disabled', async () => {
            const error = await catalog.addMarketplace('alice', root, undefined).then(() => undefined, (reason: unknown) => reason);
            expect((error as QaapPluginError).code).to.equal('local-sources-disabled');
            expect(store.listMarketplaces('alice').some(item => item.name === 'localmkt')).to.equal(false);
        });

        it('refuses to refresh a directory marketplace stored before the backend became hosted', async () => {
            delete process.env.NODE_ENV;
            await catalog.addMarketplace('alice', root, undefined);
            process.env.NODE_ENV = 'production';
            const error = await catalog.refreshMarketplace('alice', 'localmkt').then(() => undefined, (reason: unknown) => reason);
            expect((error as QaapPluginError).code).to.equal('local-sources-disabled');
        });

        it('keeps refusing other git hosts', async () => {
            expect(catalog.localSourcesAllowed()).to.equal(false);
            const error = await catalog.addMarketplace('alice', 'https://gitlab.com/acme/tools', undefined).then(() => undefined, (reason: unknown) => reason);
            expect((error as QaapPluginError).code).to.equal('unsupported-host');
        });
    });

    it('reports local sources as available on a local backend', () => {
        expect(catalog.capabilities()).to.deep.equal({ localSources: true });
    });
});
