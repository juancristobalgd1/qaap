// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_BROWSER_PLUGIN_ID, QAAP_BUILTIN_MARKETPLACE, QAAP_DIVE_PLUGIN_ID } from '../common/qaap-browser-plugin';
import { QAAP_BUILTIN_DEVICES_PLUGIN_ID, qaapBuiltinExclusiveSiblingIds } from '../common/qaap-builtin-plugins';
import { QAAP_PLUGINS_API_PATH, QAAP_PLUGINS_FLAG_ENV, QaapPluginError } from '../common/qaap-plugin-types';
import { findQaapPluginIcon } from './qaap-plugin-icons';
import { QaapInstalledPluginsReader } from './qaap-installed-plugins-reader';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginGithubClient } from './qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { QaapPluginStore } from './qaap-plugin-store';

describe('bundled Qaaq Devices plugin', () => {
    let tempDir: string;
    let registry: QaapSqliteConnectionRegistry;
    let catalog: QaapPluginCatalogService;
    let installer: QaapPluginInstaller;
    let reader: QaapInstalledPluginsReader;
    let previousFlag: string | undefined;

    beforeEach(() => {
        previousFlag = process.env[QAAP_PLUGINS_FLAG_ENV];
        process.env[QAAP_PLUGINS_FLAG_ENV] = '1';
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-devices-plugin-test-'));
        registry = new QaapSqliteConnectionRegistry();
        const store = new QaapPluginStore({ databasePath: path.join(tempDir, 'plugins.sqlite'), connections: registry });
        const github = {
            resolveCommit: async () => 'deadbeef',
            readFile: async (_repo: string, _sha: string, filePath: string) =>
                filePath === '.claude-plugin/marketplace.json'
                    ? JSON.stringify({ name: QAAP_BUILTIN_MARKETPLACE, owner: { name: 'someone' }, plugins: [] })
                    : undefined,
        } as unknown as QaapPluginGithubClient;
        const tokens = { resolve: () => undefined } as unknown as QaapPluginGithubTokenResolver;

        catalog = new QaapPluginCatalogService();
        Object.assign(catalog, { store, github, tokens });
        installer = new QaapPluginInstaller();
        Object.assign(installer, { store, catalog, github, tokens });
        reader = new QaapInstalledPluginsReader();
        Object.assign(reader, { store });
    });

    afterEach(() => {
        registry.closeAll();
        fs.rmSync(tempDir, { recursive: true, force: true });
        if (previousFlag === undefined) {
            delete process.env[QAAP_PLUGINS_FLAG_ENV];
        } else {
            process.env[QAAP_PLUGINS_FLAG_ENV] = previousFlag;
        }
    });

    it('is installed, bundled and enabled by default, with an SVG icon', async () => {
        const devices = catalog.listInstalled('alice').find(plugin => plugin.id === QAAP_BUILTIN_DEVICES_PLUGIN_ID);
        expect(devices).to.not.equal(undefined);
        expect(devices?.bundled).to.equal(true);
        expect(devices?.enabled).to.equal(true);
        expect(devices?.marketplace).to.equal(QAAP_BUILTIN_MARKETPLACE);
        expect(devices?.iconUrl).to.match(new RegExp(`^${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/qaaq-devices\\.svg\\?v=[0-9a-f]{10}$`));

        const iconFile = findQaapPluginIcon('qaaq-devices', QAAP_BUILTIN_MARKETPLACE);
        expect(iconFile).to.be.a('string');
        expect(path.extname(iconFile!)).to.equal('.svg');
        expect(fs.existsSync(iconFile!)).to.equal(true);

        const entries = await catalog.getCatalog('alice', { tab: 'public', q: 'simulator' });
        const entry = entries.find(item => item.id === QAAP_BUILTIN_DEVICES_PLUGIN_ID);
        expect(entry?.installable).to.equal(false);
        expect(entry?.bundled).to.equal(true);
        expect(entry?.installed?.enabled).to.equal(true);
        expect(entry?.category).to.equal('Built-in tools');
    });

    it('can be disabled and re-enabled per owner without affecting other owners', async () => {
        const disabled = await installer.setEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, false);
        expect(disabled.enabled).to.equal(false);
        expect(reader.isPluginEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true)).to.equal(false);
        expect(reader.isPluginEnabled('bob', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true)).to.equal(true);
        expect(catalog.listInstalled('alice').find(plugin => plugin.id === QAAP_BUILTIN_DEVICES_PLUGIN_ID)?.enabled).to.equal(false);

        const reenabled = await installer.setEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true);
        expect(reenabled.enabled).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true)).to.equal(true);
    });

    it('stays enabled when a browser driver is activated, and activating Devices leaves the drivers alone', async () => {
        await installer.setEnabled('alice', QAAP_DIVE_PLUGIN_ID, true);
        expect(reader.isPluginEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true)).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(false);

        await installer.setEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true);
        expect(reader.isPluginEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true)).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_DIVE_PLUGIN_ID, false)).to.equal(false);

        await installer.setEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, false);
        await installer.setEnabled('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID, true);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
    });

    it('is not a driver group member and is never listed as a skill pack', () => {
        expect(qaapBuiltinExclusiveSiblingIds(QAAP_BUILTIN_DEVICES_PLUGIN_ID)).to.deep.equal([]);
        expect(qaapBuiltinExclusiveSiblingIds(QAAP_BROWSER_PLUGIN_ID)).to.deep.equal([QAAP_DIVE_PLUGIN_ID]);
        expect(reader.listEnabled('alice').some(plugin => plugin.id === QAAP_BUILTIN_DEVICES_PLUGIN_ID)).to.equal(false);
    });

    it('refuses uninstall', async () => {
        let caught: unknown;
        try {
            await installer.uninstall('alice', QAAP_BUILTIN_DEVICES_PLUGIN_ID);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(QaapPluginError);
        expect((caught as QaapPluginError).code).to.equal('invalid-input');
    });
});
