// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS } from '../common/qaap-browser-plugin';
import { QaapInstalledPluginRecord } from './qaap-plugin-store';
import { builtinPluginIconFile, builtinPluginIconUrl, builtinPluginInstalledRecord, listBuiltinPlugins } from './qaap-builtin-plugins';

/**
 * Aliases kept for the browser-driver call sites. The built-in plugins are described once in
 * `../common/qaap-builtin-plugins`; these delegate to the generic functions in `./qaap-builtin-plugins`.
 */

/** Virtual installed record for a bundled browser driver (`qaaq-browser@qaaq-builtin`, `qaaqdive@qaaq-builtin`). */
export function browserPluginInstalledRecord(
    owner: string,
    id: string,
    override?: QaapInstalledPluginRecord,
): QaapInstalledPluginRecord | undefined {
    return QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS.includes(id) ? builtinPluginInstalledRecord(owner, id, override) : undefined;
}

/** Lists every bundled browser-driver plugin record for `owner`, applying any stored enable overrides. */
export function listBuiltinBrowserPlugins(
    owner: string,
    getStored: (id: string) => QaapInstalledPluginRecord | undefined,
): QaapInstalledPluginRecord[] {
    return listBuiltinPlugins(owner, getStored).filter(record => QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS.includes(record.id));
}

export const browserPluginIconUrl = builtinPluginIconUrl;
export const browserPluginIconFile = builtinPluginIconFile;
