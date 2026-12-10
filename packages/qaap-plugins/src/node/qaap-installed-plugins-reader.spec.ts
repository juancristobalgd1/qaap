// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { QaapInstalledPluginsReader } from './qaap-installed-plugins-reader';
import { QaapPluginStore } from './qaap-plugin-store';
import {
    FakeQaapPluginGithubClient,
    FakeQaapPluginTokenResolver,
    makeTarball,
    skillFile,
    TarFixtureEntry,
} from './test/qaap-plugin-test-helpers';

const SHA_1 = '1111111111111111111111111111111111111111';

async function marketplaceRepository(extra: TarFixtureEntry[] = []): Promise<{ sha: string; files: Record<string, string>; archive: Buffer }> {
    const top = `o-mkt-${SHA_1.slice(0, 7)}/`;
    const files: Record<string, string> = {
        '.claude-plugin/marketplace.json': JSON.stringify({
            name: 'mkt',
            owner: { name: 'Owner' },
            metadata: { pluginRoot: './plugins' },
            plugins: [{ name: 'demo', source: './demo', description: 'Demo', version: '1.0.0' }],
        }),
        'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0' }),
        'plugins/demo/skills/greet/SKILL.md': skillFile('greet', 'Greets people'),
        'plugins/demo/commands/hello.md': '# hello',
    };
    const entries: TarFixtureEntry[] = [
        ...Object.entries(files).map(([name, content]) => ({ name: top + name, content })),
        ...extra.map(entry => ({ ...entry, name: top + entry.name })),
    ];
    return { sha: SHA_1, files, archive: await makeTarball(entries) };
}

describe('QaapInstalledPluginsReader', () => {
    let dir: string;
    let previousFlag: string | undefined;
    let previousConfigRoot: string | undefined;
    let github: FakeQaapPluginGithubClient;
    let store: QaapPluginStore;
    let catalog: QaapPluginCatalogService;
    let installer: QaapPluginInstaller;
    let reader: QaapInstalledPluginsReader;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-reader-'));
        previousFlag = process.env.QAAP_PLUGINS;
        previousConfigRoot = process.env.QAAP_TENANT_CONFIG_ROOT;
        process.env.QAAP_PLUGINS = '1';
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(dir, 'users');
        github = new FakeQaapPluginGithubClient();
        const tokens = new FakeQaapPluginTokenResolver();
        store = new QaapPluginStore({ databasePath: path.join(dir, 'plugins.sqlite'), connections: QaapSqliteConnectionRegistry.shared });
        catalog = new QaapPluginCatalogService();
        Object.assign(catalog, { store, github, tokens });
        installer = new QaapPluginInstaller();
        Object.assign(installer, { store, catalog, github, tokens });
        reader = new QaapInstalledPluginsReader();
        Object.assign(reader, { store });
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        restore('QAAP_PLUGINS', previousFlag);
        restore('QAAP_TENANT_CONFIG_ROOT', previousConfigRoot);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function restore(name: string, value: string | undefined): void {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }

    async function installDemo(owner: string): Promise<void> {
        github.repositories.set('o/mkt', await marketplaceRepository());
        await catalog.addMarketplace(owner, 'o/mkt', undefined);
        await installer.install(owner, 'demo@mkt');
    }

    it('lists an enabled plugin with its skill descriptions and commands', async () => {
        await installDemo('alice');
        const [plugin] = reader.listEnabled('alice');
        expect(plugin.id).to.equal('demo@mkt');
        expect(plugin.version).to.equal('1.0.0');
        expect(plugin.skills).to.deep.equal([{
            name: 'greet',
            description: 'Greets people',
            directory: path.join(plugin.path, 'skills', 'greet'),
        }]);
        expect(plugin.commands.map(command => command.name)).to.deep.equal(['hello']);
        expect(fs.existsSync(plugin.commands[0].file)).to.equal(true);
    });

    it('leaves out a disabled plugin and another owner\'s plugins', async () => {
        await installDemo('alice');
        await installer.setEnabled('alice', 'demo@mkt', false);
        expect(reader.listEnabled('alice')).to.deep.equal([]);
        await installer.setEnabled('alice', 'demo@mkt', true);
        expect(reader.listEnabled('bob')).to.deep.equal([]);
    });

    it('returns nothing while QAAP_PLUGINS is off, without touching the store', async () => {
        await installDemo('alice');
        delete process.env.QAAP_PLUGINS;
        expect(reader.listEnabled('alice')).to.deep.equal([]);
    });

    it('skips a plugin whose copy has been removed from disk', async () => {
        await installDemo('alice');
        const [plugin] = reader.listEnabled('alice');
        fs.rmSync(plugin.path, { recursive: true, force: true });
        expect(reader.listEnabled('alice')).to.deep.equal([]);
    });
});
