// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import {
    QAAP_BROWSER_PLUGIN_ID,
    QAAP_BROWSER_PLUGIN_NAME,
    QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS,
    QAAP_BUILTIN_MARKETPLACE,
    QAAP_DIVE_PLUGIN_ID,
    QAAP_DIVE_PLUGIN_NAME,
} from '../common/qaap-browser-plugin';
import { QAAP_PLUGINS_API_PATH, QaapPluginDetailsDTO } from '../common/qaap-plugin-types';
import { QaapInstalledPluginRecord } from './qaap-plugin-store';

const BUNDLED_VERSION = '1.0.0';
const BUNDLED_SHA = 'bundled';
const BUNDLED_TIMESTAMP = 0;

function browserPluginDescription(): string {
    return nls.localize(
        'qaap/plugins/qaaqBrowserDescription',
        'Drives Qaaq\'s integrated Preview browser for agents (snapshots, navigation, clicks, JS evaluation, console logs, and visual verification). Disable or switch to QaaqDive while keeping the Preview tab and dev server running.',
    );
}

function qaaqDivePluginDescription(): string {
    return nls.localize(
        'qaap/plugins/qaaqDiveDescription',
        'Instant, zero-turn browser automation driver for Qaaq\'s integrated Preview. Lets the active harness chain multi-step flows (goto, fill, click, select, press, scroll, wait, assert) in a single call using semantic target labels and Qaaq\'s live cursor — no voice or external apps.',
    );
}

/**
 * Virtual installed record for bundled browser-driver plugins (`qaaq-browser@qaaq-builtin` and
 * `qaaqdive@qaaq-builtin`). Qaaq Browser starts enabled by default; QaaqDive starts disabled (opt-in)
 * and takes over as the active browser driver when enabled.
 */
export function browserPluginInstalledRecord(
    owner: string,
    id: string,
    override?: QaapInstalledPluginRecord,
): QaapInstalledPluginRecord | undefined {
    if (id === QAAP_BROWSER_PLUGIN_ID) {
        const description = browserPluginDescription();
        const details: QaapPluginDetailsDTO = {
            manifest: {
                name: nls.localize('qaap/plugins/qaaqBrowserTitle', 'Qaaq Browser'),
                description,
                version: BUNDLED_VERSION,
                author: 'Qaaq',
            },
            skills: [],
            commands: [],
            mcpServers: ['qaaq-browser'],
            agents: 0,
            hooks: false,
            unsupportedComponents: [],
            sha: BUNDLED_SHA,
        };
        return {
            owner,
            id: QAAP_BROWSER_PLUGIN_ID,
            name: QAAP_BROWSER_PLUGIN_NAME,
            marketplace: QAAP_BUILTIN_MARKETPLACE,
            version: BUNDLED_VERSION,
            sha: BUNDLED_SHA,
            path: '',
            enabled: override?.enabled ?? true,
            installedAt: override?.installedAt ?? BUNDLED_TIMESTAMP,
            manifest: { description, details },
            components: { skills: [], commands: [] },
            unsupported: [],
        };
    }
    if (id === QAAP_DIVE_PLUGIN_ID) {
        const description = qaaqDivePluginDescription();
        const details: QaapPluginDetailsDTO = {
            manifest: {
                name: nls.localize('qaap/plugins/qaaqDiveTitle', 'QaaqDive'),
                description,
                version: BUNDLED_VERSION,
                author: 'Qaaq',
            },
            skills: [],
            commands: [],
            mcpServers: ['qaaqdive'],
            agents: 0,
            hooks: false,
            unsupportedComponents: [],
            sha: BUNDLED_SHA,
        };
        return {
            owner,
            id: QAAP_DIVE_PLUGIN_ID,
            name: QAAP_DIVE_PLUGIN_NAME,
            marketplace: QAAP_BUILTIN_MARKETPLACE,
            version: BUNDLED_VERSION,
            sha: BUNDLED_SHA,
            path: '',
            enabled: override?.enabled ?? false,
            installedAt: override?.installedAt ?? BUNDLED_TIMESTAMP,
            manifest: { description, details },
            components: { skills: [], commands: [] },
            unsupported: [],
        };
    }
    return undefined;
}

/** Lists every bundled browser-driver plugin record for `owner`, applying any stored enable overrides. */
export function listBuiltinBrowserPlugins(
    owner: string,
    getStored: (id: string) => QaapInstalledPluginRecord | undefined,
): QaapInstalledPluginRecord[] {
    const records: QaapInstalledPluginRecord[] = [];
    for (const id of QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS) {
        const record = browserPluginInstalledRecord(owner, id, getStored(id));
        if (record) {
            records.push(record);
        }
    }
    return records;
}

const BUILTIN_ICON_NAMES = new Set<string>([QAAP_BROWSER_PLUGIN_NAME, QAAP_DIVE_PLUGIN_NAME]);

const builtinIconVersions = new Map<string, string>();

/**
 * Short content hash of a built-in icon, added to its URL: the icon route allows a day of browser caching, so a new
 * logo (same file name) would otherwise keep showing the old one until the cache expired.
 */
function builtinIconVersion(name: string): string | undefined {
    if (!builtinIconVersions.has(name)) {
        const file = browserPluginIconFile(name);
        let version = '';
        try {
            version = file ? crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10) : '';
        } catch {
            version = '';
        }
        builtinIconVersions.set(name, version);
    }
    return builtinIconVersions.get(name) || undefined;
}

export function browserPluginIconUrl(name: string): string | undefined {
    if (!BUILTIN_ICON_NAMES.has(name)) {
        return undefined;
    }
    const version = builtinIconVersion(name);
    return `${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/${name}.png${version ? `?v=${version}` : ''}`;
}

export function browserPluginIconFile(name: string): string | undefined {
    if (!BUILTIN_ICON_NAMES.has(name)) {
        return undefined;
    }
    const relative = path.join('src', 'icons', QAAP_BUILTIN_MARKETPLACE, `${name}.png`);
    return findQaapPackageFile('@theia/qaap-plugins', relative, {
        directCandidate: path.join(__dirname, '../..', relative),
        startDirectory: __dirname,
    });
}
