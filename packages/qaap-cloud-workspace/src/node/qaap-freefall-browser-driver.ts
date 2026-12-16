// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_FREEFALL_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import {
    QaapAgentPreviewError,
    type QaapAgentPreviewConsoleResult,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewSnapshotResult,
    type QaapPreviewConsoleRequest,
    type QaapPreviewEvaluateRequest,
    type QaapPreviewInteractRequest,
    type QaapPreviewNavigateRequest,
    type QaapPreviewSnapshotRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import type {
    QaapBrowserDriver,
    QaapBrowserDriverMcpServer,
    QaapBrowserDriverTarget,
} from './qaap-browser-driver';

/** Optional override path to the `freefall` CLI binary (for custom installs or tests). */
export const QAAP_FREEFALL_BIN_ENV = 'QAAP_FREEFALL_BIN';

/** Relative path of the bundled Python interpreter inside macOS `Freefall.app` (official DMG / install.sh). */
export const QAAP_FREEFALL_APP_BRAIN_PYTHON_REL = path.join('Contents', 'Resources', 'brain', 'python', 'bin', 'python3');
/** Relative path of the brain manifest inside macOS `Freefall.app`, used to verify the bundle layout. */
export const QAAP_FREEFALL_APP_BRAIN_MANIFEST_REL = path.join('Contents', 'Resources', 'brain', 'manifest.json');

/** Resolved stdio command and arguments to launch Freefall's MCP server. */
export interface QaapFreefallCommand {
    readonly command: string;
    readonly args: readonly string[];
}

export interface ResolveQaapFreefallOptions {
    readonly platform?: NodeJS.Platform;
    readonly appBundlePaths?: readonly string[];
}

/** Model-facing guidance appended when Freefall (`freefall@qaaq-builtin`) is the active browser driver. */
export const QAAP_AGENT_FREEFALL_GUIDANCE = [
    'Freefall (`freefall mcp`) is the active screen & browser automation driver.',
    'Use Qaaq\'s preview server tools (`preview_start`, `preview_status`, `preview_logs`, `preview_restart`, `preview_stop`) to supervise the project dev server,',
    'and use Freefall\'s MCP tools (`freefall_observe`, `freefall_run_task`, `freefall_task_status`, `freefall_tasks`, `freefall_act`, `freefall_point`, `freefall_decide`, `freefall_stop`, `freefall_set_mode`) to inspect and interact with the running app on screen.',
    'Keep Freefall.app (or `freefall serve`) running for live `background`/`drive` actions; without it Freefall observes in `dry-run` mode only.',
].join(' ');

function isExecutableFile(candidate: string): boolean {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
            return false;
        }
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Resolves the command and arguments to start Freefall's stdio MCP server:
 * 1. `QAAP_FREEFALL_BIN` explicit binary override -> `[bin, 'mcp']`
 * 2. `freefall` executable on `PATH` -> `[bin, 'mcp']`
 * 3. macOS official app bundle (`/Applications/Freefall.app` or `~/Applications/Freefall.app`) -> `[python3, '-m', 'freefall.cli', 'mcp']`
 *
 * Returns `undefined` when Freefall is not installed so Qaaq never attempts to spawn a missing MCP binary.
 */
export function resolveQaapFreefallCommand(
    env: NodeJS.ProcessEnv = process.env,
    options?: ResolveQaapFreefallOptions,
): QaapFreefallCommand | undefined {
    const explicit = env[QAAP_FREEFALL_BIN_ENV]?.trim();
    if (explicit) {
        return isExecutableFile(explicit) ? { command: explicit, args: ['mcp'] } : undefined;
    }
    const rawPath = env.PATH ?? '';
    for (const dir of rawPath.split(path.delimiter)) {
        const trimmed = dir.trim();
        if (!trimmed) {
            continue;
        }
        const candidate = path.join(trimmed, 'freefall');
        if (isExecutableFile(candidate)) {
            return { command: candidate, args: ['mcp'] };
        }
    }
    const platform = options?.platform ?? process.platform;
    if (platform === 'darwin') {
        const home = env.HOME?.trim();
        const bundles = options?.appBundlePaths ?? [
            '/Applications/Freefall.app',
            ...(home ? [path.join(home, 'Applications', 'Freefall.app')] : []),
        ];
        for (const bundlePath of bundles) {
            const pythonBin = path.join(bundlePath, QAAP_FREEFALL_APP_BRAIN_PYTHON_REL);
            const manifest = path.join(bundlePath, QAAP_FREEFALL_APP_BRAIN_MANIFEST_REL);
            if (isExecutableFile(pythonBin) && fs.existsSync(manifest)) {
                return { command: pythonBin, args: ['-m', 'freefall.cli', 'mcp'] };
            }
        }
    }
    return undefined;
}

/**
 * Resolves the executable path used to launch Freefall's MCP server (`QAAP_FREEFALL_BIN`, `PATH`, or macOS `Freefall.app`).
 */
export function resolveQaapFreefallBin(
    env: NodeJS.ProcessEnv = process.env,
    options?: ResolveQaapFreefallOptions,
): string | undefined {
    return resolveQaapFreefallCommand(env, options)?.command;
}

/**
 * Built-in optional browser-driver contribution for **Freefall** (`freefall@qaaq-builtin`),
 * an open-source macOS Skydive alternative (https://github.com/walidboulanouar/freefall).
 *
 * Opt-in (`defaultEnabled = false`). When enabled in Plugins and Freefall is installed (CLI on `PATH`
 * or official macOS `Freefall.app`), Qaaq attaches its MCP server to agent turns alongside Qaaq's
 * `preview-server` dev-server lifecycle tools.
 */
@injectable()
export class QaapFreefallBrowserDriver implements QaapBrowserDriver {
    readonly id = 'freefall';
    readonly pluginId = QAAP_FREEFALL_PLUGIN_ID;
    readonly defaultEnabled = false;
    readonly priority = 200;
    readonly usesExternalMcpTools = true;

    protected envProvider: () => NodeJS.ProcessEnv = () => process.env;
    protected resolveOptions?: ResolveQaapFreefallOptions;

    isAvailable(): boolean {
        return resolveQaapFreefallCommand(this.envProvider(), this.resolveOptions) !== undefined;
    }

    externalMcpServer(): QaapBrowserDriverMcpServer | undefined {
        const resolved = resolveQaapFreefallCommand(this.envProvider(), this.resolveOptions);
        if (!resolved) {
            return undefined;
        }
        return {
            name: 'freefall',
            command: resolved.command,
            args: resolved.args,
            guidance: QAAP_AGENT_FREEFALL_GUIDANCE,
        };
    }

    async snapshot(_target: QaapBrowserDriverTarget, _request: QaapPreviewSnapshotRequest): Promise<QaapAgentPreviewSnapshotResult> {
        throw this.unsupportedError();
    }

    async navigate(_target: QaapBrowserDriverTarget, _request: QaapPreviewNavigateRequest): Promise<QaapAgentPreviewSnapshotResult> {
        throw this.unsupportedError();
    }

    async interact(_target: QaapBrowserDriverTarget, _request: QaapPreviewInteractRequest): Promise<QaapAgentPreviewSnapshotResult> {
        throw this.unsupportedError();
    }

    async evaluate(_target: QaapBrowserDriverTarget, _request: QaapPreviewEvaluateRequest): Promise<QaapAgentPreviewEvaluateResult> {
        throw this.unsupportedError();
    }

    async console(
        _target: QaapBrowserDriverTarget | undefined,
        _entryKey: string,
        _request: QaapPreviewConsoleRequest,
    ): Promise<QaapAgentPreviewConsoleResult> {
        throw this.unsupportedError();
    }

    protected unsupportedError(): QaapAgentPreviewError {
        return new QaapAgentPreviewError(
            'disabled',
            'Freefall is the active browser driver: use its native MCP tools (freefall_observe, freefall_run_task, freefall_act, freefall_decide, freefall_stop) instead of Qaaq Browser preview commands.',
        );
    }
}
