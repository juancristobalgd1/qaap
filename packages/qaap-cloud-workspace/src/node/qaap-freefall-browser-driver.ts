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

/** Model-facing guidance appended when Freefall (`freefall@qaaq-builtin`) is the active browser driver. */
export const QAAP_AGENT_FREEFALL_GUIDANCE = [
    'Freefall (`freefall mcp`) is the active screen & browser automation driver.',
    'Use Qaaq\'s preview server tools (`preview_start`, `preview_status`, `preview_logs`, `preview_restart`, `preview_stop`) to supervise the project dev server,',
    'and use Freefall\'s MCP tools (`freefall_observe`, `freefall_run_task`, `freefall_act`, `freefall_decide`, `freefall_stop`) to inspect and interact with the running app on screen.',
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
 * Resolves the `freefall` CLI binary on the host (`QAAP_FREEFALL_BIN` or `PATH` lookup).
 * Returns `undefined` when Freefall is not installed so Qaaq never attempts to spawn a missing MCP binary.
 */
export function resolveQaapFreefallBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const explicit = env[QAAP_FREEFALL_BIN_ENV]?.trim();
    if (explicit) {
        return isExecutableFile(explicit) ? explicit : undefined;
    }
    const rawPath = env.PATH ?? '';
    for (const dir of rawPath.split(path.delimiter)) {
        const trimmed = dir.trim();
        if (!trimmed) {
            continue;
        }
        const candidate = path.join(trimmed, 'freefall');
        if (isExecutableFile(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

/**
 * Built-in optional browser-driver contribution for **Freefall** (`freefall@qaaq-builtin`),
 * an open-source macOS Skydive alternative (https://github.com/walidboulanouar/freefall).
 *
 * Opt-in (`defaultEnabled = false`). When enabled in Plugins and the `freefall` CLI is available
 * on the host, Qaaq attaches `freefall mcp` to agent turns alongside Qaaq's `preview-server`
 * dev-server lifecycle tools.
 */
@injectable()
export class QaapFreefallBrowserDriver implements QaapBrowserDriver {
    readonly id = 'freefall';
    readonly pluginId = QAAP_FREEFALL_PLUGIN_ID;
    readonly defaultEnabled = false;
    readonly priority = 200;
    readonly usesExternalMcpTools = true;

    protected envProvider: () => NodeJS.ProcessEnv = () => process.env;

    isAvailable(): boolean {
        return resolveQaapFreefallBin(this.envProvider()) !== undefined;
    }

    externalMcpServer(): QaapBrowserDriverMcpServer | undefined {
        const command = resolveQaapFreefallBin(this.envProvider());
        if (!command) {
            return undefined;
        }
        return {
            name: 'freefall',
            command,
            args: ['mcp'],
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
