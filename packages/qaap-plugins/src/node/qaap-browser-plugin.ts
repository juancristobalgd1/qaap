// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import {
    QAAP_BROWSER_PLUGIN_ID,
    QAAP_BROWSER_PLUGIN_NAME,
    QAAP_BUILTIN_MARKETPLACE,
} from '../common/qaap-browser-plugin';
import { QAAP_PLUGINS_API_PATH, QaapPluginDetailsDTO } from '../common/qaap-plugin-types';
import { QaapInstalledPluginRecord } from './qaap-plugin-store';

const BUNDLED_VERSION = '1.0.0';
const BUNDLED_SHA = 'bundled';
const BUNDLED_TIMESTAMP = 0;

function browserPluginDescription(): string {
    return nls.localize(
        'qaap/plugins/qaaqBrowserDescription',
        'Drives Qaaq\'s integrated Preview browser for agents (snapshots, navigation, clicks, JS evaluation, console logs, and visual verification). Disable to use another browser controller (such as Freefall or a custom MCP browser) while keeping the Preview tab and dev server running.',
    );
}

/**
 * Virtual installed record for Qaaq's built-in integrated browser controller plugin (`qaaq-browser@qaaq-builtin`).
 * Active by default (`enabled: true`) unless the user explicitly persisted an override in {@link QaapPluginStore}.
 */
export function browserPluginInstalledRecord(
    owner: string,
    id: string,
    override?: QaapInstalledPluginRecord,
): QaapInstalledPluginRecord | undefined {
    if (id !== QAAP_BROWSER_PLUGIN_ID) {
        return undefined;
    }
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

export function browserPluginIconUrl(name: string): string | undefined {
    return name === QAAP_BROWSER_PLUGIN_NAME
        ? `${QAAP_PLUGINS_API_PATH}/icons/${QAAP_BUILTIN_MARKETPLACE}/${name}.png`
        : undefined;
}

export function browserPluginIconFile(name: string): string | undefined {
    if (name !== QAAP_BROWSER_PLUGIN_NAME) {
        return undefined;
    }
    const relative = path.join('src', 'icons', QAAP_BUILTIN_MARKETPLACE, `${name}.png`);
    return findQaapPackageFile('@theia/qaap-plugins', relative, {
        directCandidate: path.join(__dirname, '../..', relative),
        startDirectory: __dirname,
    });
}
