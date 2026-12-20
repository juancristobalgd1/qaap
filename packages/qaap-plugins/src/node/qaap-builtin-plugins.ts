// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import { QAAP_BROWSER_PLUGIN_ID, QAAP_BUILTIN_MARKETPLACE, QAAP_DIVE_PLUGIN_ID } from '../common/qaap-browser-plugin';
import { findQaapBuiltinPlugin, QAAP_BUILTIN_PLUGINS, QaapBuiltinPluginDescriptor } from '../common/qaap-builtin-plugins';
import { QAAP_PLUGINS_API_PATH, QaapPluginDetailsDTO } from '../common/qaap-plugin-types';
import { QaapInstalledPluginRecord } from './qaap-plugin-store';

const BUNDLED_VERSION = '1.0.0';
const BUNDLED_SHA = 'bundled';
const BUNDLED_TIMESTAMP = 0;

function localizedDescription(descriptor: QaapBuiltinPluginDescriptor): string {
    return nls.localize(`qaap/plugins/builtin/${descriptor.name}/description`, descriptor.description);
}

/**
 * Virtual installed record for a built-in plugin (`<name>@qaaq-builtin`). It starts with the descriptor's default
 * enabled state and keeps the owner's stored toggle once one exists. Returns `undefined` for a non-built-in id.
 */
export function builtinPluginInstalledRecord(
    owner: string,
    id: string,
    override?: QaapInstalledPluginRecord,
): QaapInstalledPluginRecord | undefined {
    const descriptor = findQaapBuiltinPlugin(id);
    if (!descriptor) {
        return undefined;
    }
    const description = localizedDescription(descriptor);
    const details: QaapPluginDetailsDTO = {
        manifest: {
            name: nls.localize(`qaap/plugins/builtin/${descriptor.name}/title`, descriptor.displayName),
            description,
            version: BUNDLED_VERSION,
            author: 'Qaaq',
        },
        skills: [],
        commands: [],
        mcpServers: [...descriptor.mcpServers],
        agents: 0,
        hooks: false,
        unsupportedComponents: [],
        sha: BUNDLED_SHA,
    };
    return {
        owner,
        id: descriptor.id,
        name: descriptor.name,
        marketplace: QAAP_BUILTIN_MARKETPLACE,
        version: BUNDLED_VERSION,
        sha: BUNDLED_SHA,
        path: '',
        enabled: override?.enabled ?? descriptor.defaultEnabled,
        installedAt: override?.installedAt ?? BUNDLED_TIMESTAMP,
        manifest: { description, details },
        components: { skills: [], commands: [] },
        unsupported: [],
    };
}

/** Lists every built-in plugin record for `owner`, applying any stored enable overrides. */
export function listBuiltinPlugins(
    owner: string,
    getStored: (id: string) => QaapInstalledPluginRecord | undefined,
): QaapInstalledPluginRecord[] {
    const records: QaapInstalledPluginRecord[] = [];
    for (const descriptor of QAAP_BUILTIN_PLUGINS) {
        let override = getStored(descriptor.id);
        // Legacy migration: users who previously enabled QaaqDive (which disabled the old slow Qaaq Browser)
        // keep Qaaq Browser enabled now that QaaqDive IS Qaaq Browser.
        if (descriptor.id === QAAP_BROWSER_PLUGIN_ID && getStored(QAAP_DIVE_PLUGIN_ID)?.enabled === true) {
            override = override ? { ...override, enabled: true } : undefined;
        }
        const record = builtinPluginInstalledRecord(owner, descriptor.id, override);
        if (record) {
            records.push(record);
        }
    }
    return records;
}

function builtinIconDescriptor(name: string): QaapBuiltinPluginDescriptor | undefined {
    return QAAP_BUILTIN_PLUGINS.find(plugin => plugin.name === name);
}

const builtinIconVersions = new Map<string, string>();

/**
 * Short content hash of a built-in icon, added to its URL: the icon route allows a day of browser caching, so a new
 * logo (same file name) would otherwise keep showing the old one until the cache expired.
 */
function builtinIconVersion(name: string): string | undefined {
    if (!builtinIconVersions.has(name)) {
        const file = builtinPluginIconFile(name);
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

export function builtinPluginIconUrl(name: string): string | undefined {
    const descriptor = builtinIconDescriptor(name);
    if (!descriptor) {
        return undefined;
    }
    const version = builtinIconVersion(name);
    return `${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/${name}.${descriptor.iconExtension}${version ? `?v=${version}` : ''}`;
}

export function builtinPluginIconFile(name: string): string | undefined {
    const descriptor = builtinIconDescriptor(name);
    if (!descriptor) {
        return undefined;
    }
    const relative = path.join('src', 'icons', QAAP_BUILTIN_MARKETPLACE, `${name}.${descriptor.iconExtension}`);
    return findQaapPackageFile('@theia/qaap-plugins', relative, {
        directCandidate: path.join(__dirname, '../..', relative),
        startDirectory: __dirname,
    });
}
