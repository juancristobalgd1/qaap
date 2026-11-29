// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapPackageManager } from './qaap-project-bootstrap-types';
import { guardQaapInstallCommand, isQaapDependencyInstallCommand } from '../common/qaap-project-install-lock';
import { isWorkspaceHostWindows } from './qaap-project-bootstrap-port';

export interface QaapBootstrapInstallOptions {
    /** The install root has an npm lockfile (`package-lock.json` / `npm-shrinkwrap.json`). */
    readonly npmLockfile?: boolean;
}

/**
 * Install command for project bootstrap. Docker / production hosts often set
 * `NODE_ENV=production`, which makes npm/yarn/pnpm skip `devDependencies` — but dev
 * servers (Vite, Next, esbuild, …) live there. We force a development install.
 */
export function buildBootstrapInstallCommand(pm: QaapPackageManager, options: QaapBootstrapInstallOptions = {}): string {
    const env = 'NODE_ENV=development HUSKY=0 CI=true';
    switch (pm) {
        case 'native':
            // Native/custom preview descriptors are already runnable. This is a portable no-op
            // because Node is the Qaap host runtime even when the app itself is not JavaScript.
            return 'node -e ""';
        case 'pnpm':
            return `${env} pnpm install`;
        case 'yarn':
            return `${env} yarn install`;
        case 'bun':
            return `${env} bun install`;
        default: {
            // No lockfile: `--include=optional` and `--force` repair platform-specific optional packages
            // when a workspace was prepared on another OS (for example Rollup's Linux binary missing from a
            // node_modules tree created on Windows, 8b8355591), and `--no-package-lock` keeps the repo free of
            // a generated lockfile: preview bootstrap must repair the runtime tree, not create review noise.
            const unlocked = `${env} npm install --include=dev --include=optional --force --no-package-lock`;
            if (!options.npmLockfile) {
                return unlocked;
            }
            // With a lockfile, install exactly what it pins: `npm ci` never rewrites it (no review noise),
            // removes any foreign-OS tree first and installs the lockfile's per-platform optional packages,
            // which is what `--force` was approximating. `--no-package-lock` would instead re-resolve the whole
            // tree from package.json ranges, ignoring the pins. When the lockfile is out of sync with
            // package.json (an agent edited dependencies) `npm ci` refuses; fall back to the unlocked repair.
            return `${env} npm ci --include=dev --include=optional --no-audit --no-fund || ${unlocked}`;
        }
    }
}

/**
 * The bootstrap install as run in its terminal: holds the project install lock (shared with agent `qaaq-bg`
 * installs, see qaap-project-install-lock.ts) and waits while another install runs there. POSIX hosts only;
 * Windows hosts and non-install commands (static/native no-ops) are returned unchanged.
 */
export function wrapBootstrapInstallWithLock(command: string, backendIsWindows?: boolean): string {
    if (isWorkspaceHostWindows(backendIsWindows) || !isQaapDependencyInstallCommand(command)) {
        return command;
    }
    return guardQaapInstallCommand(command, 'wait', 'bootstrap');
}
