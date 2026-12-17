// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_BROWSER_PLUGIN_ID,
    QAAP_BROWSER_PLUGIN_NAME,
    QAAP_BUILTIN_MARKETPLACE,
    QAAP_DIVE_PLUGIN_ID,
    QAAP_DIVE_PLUGIN_NAME,
} from '../common/qaap-browser-plugin';
import { QAAP_PLUGINS_API_PATH, QAAP_PLUGINS_FLAG_ENV, QaapPluginError } from '../common/qaap-plugin-types';
import { findQaapPluginIcon } from './qaap-plugin-icons';
import { QaapInstalledPluginsReader } from './qaap-installed-plugins-reader';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginGithubClient } from './qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { QaapPluginStore } from './qaap-plugin-store';

describe('bundled Qaaq Browser plugin', () => {
    let tempDir: string;
    let dbPath: string;
    let registry: QaapSqliteConnectionRegistry;
    let store: QaapPluginStore;
    let catalog: QaapPluginCatalogService;
    let installer: QaapPluginInstaller;
    let reader: QaapInstalledPluginsReader;
    let previousFlag: string | undefined;

    beforeEach(() => {
        previousFlag = process.env[QAAP_PLUGINS_FLAG_ENV];
        process.env[QAAP_PLUGINS_FLAG_ENV] = '1';
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-browser-plugin-test-'));
        dbPath = path.join(tempDir, 'plugins.sqlite');
        registry = new QaapSqliteConnectionRegistry();
        store = new QaapPluginStore({ databasePath: dbPath, connections: registry });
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

    it('is pre-installed, bundled, and enabled by default in listInstalled and catalog', async () => {
        const installed = catalog.listInstalled('alice');
        const browser = installed.find(plugin => plugin.id === QAAP_BROWSER_PLUGIN_ID);
        expect(browser).to.not.equal(undefined);
        expect(browser?.bundled).to.equal(true);
        expect(browser?.enabled).to.equal(true);
        expect(browser?.marketplace).to.equal(QAAP_BUILTIN_MARKETPLACE);
        // Versioned by content hash so a new logo is not hidden by the day-long browser cache of the icon route.
        expect(browser?.iconUrl).to.match(new RegExp(`^${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/${QAAP_BROWSER_PLUGIN_NAME}\\.png\\?v=[0-9a-f]{10}$`));
        const iconFile = findQaapPluginIcon(QAAP_BROWSER_PLUGIN_NAME, QAAP_BUILTIN_MARKETPLACE);
        expect(iconFile).to.be.a('string');
        expect(fs.existsSync(iconFile!)).to.equal(true);

        const entries = await catalog.getCatalog('alice', { tab: 'public', q: 'browser' });
        const entry = entries.find(item => item.id === QAAP_BROWSER_PLUGIN_ID);
        expect(entry).to.not.equal(undefined);
        expect(entry?.bundled).to.equal(true);
        expect(entry?.installable).to.equal(false);
        expect(entry?.installed?.enabled).to.equal(true);
    });

    it('persists enable/disable toggles per owner without affecting other owners', async () => {
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
        expect(reader.isPluginEnabled('bob', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);

        const disabled = await installer.setEnabled('alice', QAAP_BROWSER_PLUGIN_ID, false);
        expect(disabled.enabled).to.equal(false);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(false);
        expect(reader.isPluginEnabled('bob', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);

        const installedAlice = catalog.listInstalled('alice').find(plugin => plugin.id === QAAP_BROWSER_PLUGIN_ID);
        expect(installedAlice?.enabled).to.equal(false);

        const reenabled = await installer.setEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true);
        expect(reenabled.enabled).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
    });

    it('refuses uninstall and keeps update as a no-op while exposing details', async () => {
        let caught: unknown;
        try {
            await installer.uninstall('alice', QAAP_BROWSER_PLUGIN_ID);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(QaapPluginError);
        expect((caught as QaapPluginError).code).to.equal('invalid-input');

        const updated = await installer.update('alice', QAAP_BROWSER_PLUGIN_ID);
        expect(updated.id).to.equal(QAAP_BROWSER_PLUGIN_ID);

        const details = await installer.details('alice', QAAP_BROWSER_PLUGIN_ID);
        expect(details.manifest.name).to.equal('Qaaq Browser');
        expect(details.installed?.enabled).to.equal(true);
    });

    it('is never returned as a filesystem skill pack by listEnabled and respects QAAP_PLUGINS off without creating SQLite', () => {
        expect(reader.listEnabled('alice').some(plugin => plugin.id === QAAP_BROWSER_PLUGIN_ID)).to.equal(false);

        const isolatedDb = path.join(tempDir, 'untouched.sqlite');
        const isolatedStore = new QaapPluginStore({ databasePath: isolatedDb, connections: registry });
        const isolatedReader = new QaapInstalledPluginsReader();
        Object.assign(isolatedReader, { store: isolatedStore });

        delete process.env[QAAP_PLUGINS_FLAG_ENV];
        expect(isolatedReader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
        expect(fs.existsSync(isolatedDb)).to.equal(false);
    });

    it('reserves the qaaq-builtin marketplace name', async () => {
        let caught: unknown;
        try {
            await catalog.addMarketplace('alice', `someone/${QAAP_BUILTIN_MARKETPLACE}`, undefined);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.instanceOf(QaapPluginError);
        expect((caught as QaapPluginError).code).to.equal('reserved-name');
    });

    it('ships QaaqDive disabled by default with its icon and enforces single active built-in browser driver per owner', async () => {
        const installed = catalog.listInstalled('alice');
        const dive = installed.find(plugin => plugin.id === QAAP_DIVE_PLUGIN_ID);
        expect(dive).to.not.equal(undefined);
        expect(dive?.bundled).to.equal(true);
        expect(dive?.enabled).to.equal(false);
        expect(dive?.iconUrl).to.match(new RegExp(`^${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/${QAAP_DIVE_PLUGIN_NAME}\\.png\\?v=[0-9a-f]{10}$`));
        const iconFile = findQaapPluginIcon(QAAP_DIVE_PLUGIN_NAME, QAAP_BUILTIN_MARKETPLACE);
        expect(iconFile).to.be.a('string');
        expect(fs.existsSync(iconFile!)).to.equal(true);

        const catalogEntries = await catalog.getCatalog('alice', { tab: 'public', q: 'qaaqdive' });
        const diveEntry = catalogEntries.find(item => item.id === QAAP_DIVE_PLUGIN_ID);
        expect(diveEntry?.author).to.equal('Qaaq');
        expect(diveEntry?.bundled).to.equal(true);
        expect(diveEntry?.installed?.enabled).to.equal(false);

        // Enabling QaaqDive automatically disables sibling Qaaq Browser for alice only.
        const enabledDive = await installer.setEnabled('alice', QAAP_DIVE_PLUGIN_ID, true);
        expect(enabledDive.enabled).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_DIVE_PLUGIN_ID, false)).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(false);
        expect(reader.isPluginEnabled('bob', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
        expect(reader.isPluginEnabled('bob', QAAP_DIVE_PLUGIN_ID, false)).to.equal(false);

        // Re-enabling Qaaq Browser automatically disables QaaqDive for alice.
        const reenabledBrowser = await installer.setEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true);
        expect(reenabledBrowser.enabled).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(true);
        expect(reader.isPluginEnabled('alice', QAAP_DIVE_PLUGIN_ID, false)).to.equal(false);

        // Disabling the active driver still allows running with zero browser drivers enabled.
        await installer.setEnabled('alice', QAAP_BROWSER_PLUGIN_ID, false);
        expect(reader.isPluginEnabled('alice', QAAP_BROWSER_PLUGIN_ID, true)).to.equal(false);
        expect(reader.isPluginEnabled('alice', QAAP_DIVE_PLUGIN_ID, false)).to.equal(false);

        // Neither built-in driver is ever returned as a filesystem skill pack.
        expect(reader.listEnabled('alice').some(plugin => plugin.id === QAAP_DIVE_PLUGIN_ID)).to.equal(false);
    });
});
