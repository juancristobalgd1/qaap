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

async function marketplaceRepository(
    extra: TarFixtureEntry[] = [],
    overrides: Record<string, string> = {},
): Promise<{ sha: string; files: Record<string, string>; archive: Buffer }> {
    const top = `o-mkt-${SHA_1.slice(0, 7)}/`;
    const defaults: Record<string, string> = {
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
    const files: Record<string, string> = { ...defaults, ...overrides };
    const entries: TarFixtureEntry[] = [
        ...Object.entries(files).map(([name, content]) => ({ name: top + name, content })),
        ...extra.map(entry => ({ ...entry, name: top + entry.name })),
    ];
    return { sha: SHA_1, files, archive: await makeTarball(entries) };
}

describe('QaapInstalledPluginsReader', function (): void {
    // Real plugin folders on disk: cold Windows runners need more than mocha's 2 s default.
    this.timeout(10_000);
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
        Object.assign(catalog, { store, github, tokens, logger: new MockLogger() });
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

    /** Installs the demo plugin with some of its files replaced, e.g. a manifest that declares other directories. */
    async function installWithFiles(overrides: Record<string, string>): Promise<void> {
        github.repositories.set('o/mkt', await marketplaceRepository([], overrides));
        await catalog.addMarketplace('alice', 'o/mkt', undefined);
        await installer.install('alice', 'demo@mkt');
    }

    it('lists the skills of a custom skills path given as a string', async () => {
        await installWithFiles({
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0', skills: './my-skills' }),
            'plugins/demo/my-skills/greet/SKILL.md': skillFile('greet', 'Greets people from my-skills'),
        });
        const [plugin] = reader.listEnabled('alice');
        expect(plugin.skills).to.deep.equal([{
            name: 'greet',
            description: 'Greets people from my-skills',
            directory: path.join(plugin.path, 'my-skills', 'greet'),
        }]);
    });

    it('lists the skills of every path in an array of custom skills paths, in declaration order', async () => {
        await installWithFiles({
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0', skills: ['./alpha', './beta'] }),
            'plugins/demo/alpha/alpha-skill/SKILL.md': skillFile('alpha-skill', 'Alpha'),
            'plugins/demo/beta/beta-skill/SKILL.md': skillFile('beta-skill', 'Beta'),
        });
        const [plugin] = reader.listEnabled('alice');
        expect(plugin.skills.map(skill => skill.name)).to.deep.equal(['alpha-skill', 'beta-skill']);
        expect(plugin.skills[1].directory).to.equal(path.join(plugin.path, 'beta', 'beta-skill'));
    });

    it('lists the commands of a custom commands path and not the default folder', async () => {
        await installWithFiles({
            'plugins/demo/.claude-plugin/plugin.json': JSON.stringify({ name: 'demo', version: '1.0.0', commands: './cli-commands' }),
            'plugins/demo/cli-commands/deploy.md': '# deploy',
        });
        const [plugin] = reader.listEnabled('alice');
        expect(plugin.commands).to.deep.equal([{ name: 'deploy', file: path.join(plugin.path, 'cli-commands', 'deploy.md') }]);
        expect(fs.existsSync(plugin.commands[0].file)).to.equal(true);
    });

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

    it('finds the plugins of an owner whose login has another letter case, as the API stores it', async () => {
        await installDemo('alice');
        expect(reader.listEnabled('Alice')).to.have.length(1);
        expect(reader.listEnabled(' ALICE ')).to.have.length(1);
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
