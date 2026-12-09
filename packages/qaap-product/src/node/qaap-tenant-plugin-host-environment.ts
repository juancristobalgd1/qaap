// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { PluginHostEnvironmentVariable } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { stripBackendOnlyEnv } from '@theia/qaap-shared-core/lib/node/qaap-child-process-env';

/** Root-owned image directory holding the plugin host's `git` wrapper (`resources/qaap-plugin-host-git.sh`). */
export const QAAP_PLUGIN_HOST_GIT_DIR = '/opt/qaap/plugin-host-bin';

/**
 * Credential-looking variables an extension has no use for in a tenant backend: tokens, passwords, API and private keys.
 * The backend-only QAAP_* secrets are stripped by {@link stripBackendOnlyEnv} as well.
 */
const PLUGIN_HOST_CREDENTIAL_ENV_KEY = /(?:^|_)(?:TOKEN|SECRETS?|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)(?:_|$)/i;

/**
 * Command-line-scope git config (beats repository config) for the case the wrapper is missing: no hooks, no fsmonitor.
 * Filter and textconv drivers have arbitrary names and cannot be switched off this way, so this is only a fallback.
 */
const PLUGIN_HOST_GIT_FALLBACK_CONFIG: ReadonlyArray<readonly [string, string]> = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
];

/**
 * Plugin host environment of a per-tenant backend that runs as root (rootless container uid 0).
 *
 * The plugin host runs as the backend and its extensions start `git` on the user's repositories, whose config, hooks and
 * attributes the agent uid can write. Git runs what they name (`core.fsmonitor` on every `git status`, filter and
 * textconv drivers, hooks), so the agent could run programs as the backend, which holds `CAP_SETUID` and the tenant's
 * sealed data. This puts {@link QAAP_PLUGIN_HOST_GIT_DIR} first on the plugin host's PATH: its `git` runs the real git as
 * the agent uid. vscode.git resolves `git` through PATH (`git.path` is machine-scoped, so a workspace settings file the
 * agent writes cannot point it elsewhere). It also strips the backend's secrets, which no extension needs.
 *
 * A no-op anywhere else: desktop, local development, the control plane, and a non-root tenant backend.
 */
@injectable()
export class QaapTenantPluginHostEnvironment implements PluginHostEnvironmentVariable {

    process(env: NodeJS.ProcessEnv): void {
        if (!this.isRootTenantBackend()) {
            return;
        }
        stripBackendOnlyEnv(env);
        for (const key of Object.keys(env)) {
            if (PLUGIN_HOST_CREDENTIAL_ENV_KEY.test(key)) {
                delete env[key];
            }
        }
        const directory = this.wrapperDirectory();
        const problem = this.wrapperProblem(directory);
        if (problem) {
            console.error(`[qaap-security] plugin host git would run as the tenant backend (${problem}); `
                + 'falling back to command-line config without hooks or fsmonitor.');
            this.applyGitFallbackConfig(env);
            return;
        }
        // Only a Linux tenant container gets here (root backend): its PATH is POSIX whatever host runs the specs.
        const entries = (env.PATH ?? '').split(path.posix.delimiter).filter(entry => entry !== '' && entry !== directory);
        env.PATH = [directory, ...entries].join(path.posix.delimiter);
    }

    /** Same gating as the tenant spawn service: tenant-backend mode, running as root, never the desktop app. */
    protected isRootTenantBackend(): boolean {
        return /^(1|true)$/i.test(process.env.QAAP_TENANT_BACKEND_MODE?.trim() ?? '')
            && this.isBackendRoot()
            && !isQaapDesktopRuntime(process.env);
    }

    /** Overridable in tests. */
    protected isBackendRoot(): boolean {
        return typeof process.getuid === 'function' && process.getuid() === 0;
    }

    protected wrapperDirectory(): string {
        return QAAP_PLUGIN_HOST_GIT_DIR;
    }

    /**
     * Why the wrapper cannot be trusted, or `undefined`: the directory and `git` must be root-owned, not writable by
     * group or others, and `git` an executable regular file. A writable one would let its writer run as the backend.
     */
    protected wrapperProblem(directory: string): string | undefined {
        try {
            const dir = fs.statSync(directory);
            const git = fs.lstatSync(path.join(directory, 'git'));
            if (!dir.isDirectory() || !git.isFile()) {
                return `${directory}/git is not a regular file in a directory`;
            }
            for (const [name, stat] of [[directory, dir], [`${directory}/git`, git]] as const) {
                if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
                    return `${name} is not root-owned and protected from writes`;
                }
            }
            return (git.mode & 0o111) === 0 ? `${directory}/git is not executable` : undefined;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    }

    protected applyGitFallbackConfig(env: NodeJS.ProcessEnv): void {
        const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
        let index = Number.isInteger(existing) && existing > 0 ? existing : 0;
        for (const [key, value] of PLUGIN_HOST_GIT_FALLBACK_CONFIG) {
            env[`GIT_CONFIG_KEY_${index}`] = key;
            env[`GIT_CONFIG_VALUE_${index}`] = value;
            index++;
        }
        env.GIT_CONFIG_COUNT = String(index);
        // Without the system config's `safe.directory=*`, git as root refuses repositories the agent owns outright.
        env.GIT_CONFIG_NOSYSTEM = '1';
        env.GIT_TERMINAL_PROMPT = '0';
    }
}
