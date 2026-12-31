// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { FileUri } from '@theia/core/lib/common/file-uri';

export namespace QaapPluginCodeRoots {

    /**
     * Directories holding deployed VS Code extension code: the Theia config dir's
     * `deployedPlugins` / `extensions` and the app's `local-dir:` plugin folders. They contain no
     * per-user data (storage lives in `globalStorage` / `workspace-storage`, not listed here).
     */
    export function resolve(env: NodeJS.ProcessEnv = process.env): string[] {
        const configDir = env.THEIA_CONFIG_DIR?.trim() || path.join(os.homedir(), '.theia');
        const roots = [path.join(configDir, 'deployedPlugins'), path.join(configDir, 'extensions')];
        const pluginsDir = env.THEIA_PLUGINS_DIR?.trim();
        if (pluginsDir) {
            roots.push(pluginsDir);
        }
        for (const entry of (env.THEIA_DEFAULT_PLUGINS ?? '').split(',')) {
            const localDir = entry.trim().match(/^local-dir:(.+)$/)?.[1]?.trim();
            if (localDir) {
                roots.push(localDir.startsWith('file://') ? FileUri.fsPath(localDir) : localDir);
            }
        }
        return roots.filter(root => path.isAbsolute(root));
    }
}
