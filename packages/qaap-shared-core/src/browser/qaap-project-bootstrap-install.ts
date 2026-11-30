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
            // `--include=optional` and `--force` repair platform-specific optional packages
            // when a workspace was prepared on another OS (for example Rollup's Linux binary missing from a
            // node_modules tree created on Windows, 8b8355591), and `--no-package-lock` keeps the repo free of
            // a generated lockfile: preview bootstrap must repair the runtime tree, not create review noise.
            // Never `npm ci` here, even with a lockfile: it deletes node_modules before installing, so a preview start that
            // only needed a repair wiped a working multi-GB tree and reinstalled it from scratch (prod, 30 Nov 2026: the
            // Qaap repo's node_modules was removed and a full monorepo install ran on 2 CPUs; npm ci then refused the
            // locally edited lockfile anyway). The incremental repair below keeps what is already installed.
            void options;
            return `${env} npm install --include=dev --include=optional --force --no-package-lock`;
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
