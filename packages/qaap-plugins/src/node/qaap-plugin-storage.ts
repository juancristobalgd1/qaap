// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { resolveQaapTenantConfigRoot, tenantSegmentKey } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QAAP_PLUGINS_FLAG_ENV } from '../common/qaap-plugin-types';

/** Environment variable that moves the plugin database (tests, operators). */
export const QAAP_PLUGINS_DB_PATH_ENV = 'QAAP_PLUGINS_DB_PATH';

/** True when the `QAAP_PLUGINS` flag is `1` or `true`. Anything else (including unset) is off. */
export function isQaapPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true)$/i.test(env[QAAP_PLUGINS_FLAG_ENV]?.trim() ?? '');
}

/** `~/.qaap/plugins.sqlite`, unless `QAAP_PLUGINS_DB_PATH` points elsewhere. Rows are owner-scoped inside it. */
export function resolveQaapPluginDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
    return env[QAAP_PLUGINS_DB_PATH_ENV]?.trim() || path.join(os.homedir(), '.qaap', 'plugins.sqlite');
}

/**
 * The owner's plugin root: `{tenant user root}/plugins`. It holds `cache/<marketplace>/<plugin>/<sha12>/`
 * (installed copies, pinned by commit) and `tmp/` (downloads in progress). The tenant user root is the same
 * owner-scoped directory user storage uses (case-folded like the tenant key), so every backend resolves it the same way.
 */
export function resolveQaapPluginUserRoot(ownerLogin: string): string {
    const owner = ownerLogin.trim();
    if (!owner) {
        throw new Error('Cannot resolve a plugin directory without an owner login.');
    }
    return path.join(resolveQaapTenantConfigRoot(), tenantSegmentKey(owner), 'plugins');
}

/** Directory of one installed plugin copy. `sha12` is the first 12 characters of the pinned commit. */
export function resolveQaapPluginCacheDirectory(ownerLogin: string, marketplace: string, pluginName: string, sha: string): string {
    return path.join(resolveQaapPluginUserRoot(ownerLogin), 'cache', marketplace, pluginName, sha.slice(0, 12));
}

/** Scratch directory for downloads and extraction. */
export function resolveQaapPluginTempDirectory(ownerLogin: string): string {
    return path.join(resolveQaapPluginUserRoot(ownerLogin), 'tmp');
}
