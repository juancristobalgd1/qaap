// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_PLUGIN_ID_SEPARATOR } from './qaap-plugin-types';

/** Reserved marketplace name for bundled Qaaq built-in runtime drivers (toggleable per user). */
export const QAAP_BUILTIN_MARKETPLACE = 'qaaq-builtin';

/** Plugin name of Qaaq's built-in integrated browser controller (Live Preview iframe + headless Playwright fallback). */
export const QAAP_BROWSER_PLUGIN_NAME = 'qaaq-browser';

/** Stable plugin id of Qaaq's built-in integrated browser controller (`qaaq-browser@qaaq-builtin`). */
export const QAAP_BROWSER_PLUGIN_ID = `${QAAP_BROWSER_PLUGIN_NAME}${QAAP_PLUGIN_ID_SEPARATOR}${QAAP_BUILTIN_MARKETPLACE}`;

/** Plugin name of the Freefall (open-source Skydive alternative) browser/screen controller. */
export const QAAP_FREEFALL_PLUGIN_NAME = 'freefall';

/** Stable plugin id of the Freefall browser/screen controller (`freefall@qaaq-builtin`). */
export const QAAP_FREEFALL_PLUGIN_ID = `${QAAP_FREEFALL_PLUGIN_NAME}${QAAP_PLUGIN_ID_SEPARATOR}${QAAP_BUILTIN_MARKETPLACE}`;

/** Ordered list of all bundled browser-driver plugin ids (mutually exclusive when enabled). */
export const QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS: readonly string[] = [
    QAAP_BROWSER_PLUGIN_ID,
    QAAP_FREEFALL_PLUGIN_ID,
];

export function isQaapBuiltinMarketplace(marketplace: string): boolean {
    return marketplace === QAAP_BUILTIN_MARKETPLACE;
}

export function isQaapBrowserPluginId(id: string): boolean {
    return id === QAAP_BROWSER_PLUGIN_ID;
}

export function isQaapFreefallPluginId(id: string): boolean {
    return id === QAAP_FREEFALL_PLUGIN_ID;
}

export function isQaapBuiltinBrowserDriverPluginId(id: string): boolean {
    return QAAP_BUILTIN_BROWSER_DRIVER_PLUGIN_IDS.includes(id);
}
