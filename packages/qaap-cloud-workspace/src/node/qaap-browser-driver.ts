// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { QAAP_BROWSER_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import type {
    QaapAgentPreviewConsoleResult,
    QaapAgentPreviewEvaluateResult,
    QaapAgentPreviewFlowResult,
    QaapAgentPreviewSnapshotResult,
    QaapPreviewConsoleRequest,
    QaapPreviewEvaluateRequest,
    QaapPreviewFlowRequest,
    QaapPreviewInteractRequest,
    QaapPreviewNavigateRequest,
    QaapPreviewSnapshotRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { resolveQaapUserMcpAgentOwner } from './user-mcp/qaap-user-mcp-agent-service';

/** Target metadata passed to a {@link QaapBrowserDriver} for a ready preview. */
export interface QaapBrowserDriverTarget {
    readonly signal?: AbortSignal;
    readonly ownerLogin: string;
    readonly conversationId: string;
    readonly ownership: 'agent' | 'user';
    readonly previewId: string;
    readonly entryKey: string;
    readonly previewPath: string;
    readonly publicUrl?: string;
    readonly baseUrl: string;
    readonly httpStatus?: number;
}

/** Optional external stdio MCP server provided by a third-party/OSS browser driver plugin. */
export interface QaapBrowserDriverMcpServer {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly guidance?: string;
}

/**
 * Pluggable controller for Qaaq's integrated Preview browser.
 *
 * Each implementation is bound to a plugin id in `packages/qaap-plugins` so users can toggle Qaaq's
 * built-in browser driver (`qaaq-browser@qaaq-builtin`) off — or swap in an alternative driver plugin
 * (such as `qaaqdive@qaaq-builtin` for instant zero-turn multi-step `preview_flow` execution) —
 * without affecting the Preview tab or dev server lifecycle (`preview_start`, `preview_status`,
 * `preview_logs`, `preview_restart`, `preview_stop`).
 */
export const QaapBrowserDriver = Symbol('QaapBrowserDriver');
export interface QaapBrowserDriver {
    /** Short stable driver identifier (e.g. `'qaaq-browser'`, `'qaaqdive'`). */
    readonly id: string;
    /** Plugin id controlling activation for each owner (e.g. `'qaaq-browser@qaaq-builtin'`). */
    readonly pluginId: string;
    /** True for bundled drivers that start enabled until explicitly toggled off; false for opt-in plugins. */
    readonly defaultEnabled?: boolean;
    /** Higher priority wins when multiple browser driver plugins are enabled for the same owner. */
    readonly priority?: number;
    /**
     * When true, this driver exposes the fast zero-turn `preview_flow` tool (`preview-dive` toolset)
     * in addition to standard preview browser tools.
     */
    readonly supportsFlow?: boolean;
    /**
     * When true, agents drive the UI through this driver's own MCP server (see {@link externalMcpServer})
     * rather than Qaaq's built-in `preview_snapshot`/`preview_interact` tools, while Qaaq still supplies
     * the `preview-server` dev-server lifecycle tools.
     */
    readonly usesExternalMcpTools?: boolean;
    /** Optional runtime availability check (e.g. external daemon or platform requirement). */
    isAvailable?(ownerLogin: string | undefined): boolean;
    /** Optional stdio MCP server to attach to agent turns while this driver is active. */
    externalMcpServer?(ownerLogin: string | undefined): QaapBrowserDriverMcpServer | undefined;
    snapshot(target: QaapBrowserDriverTarget, request: QaapPreviewSnapshotRequest): Promise<QaapAgentPreviewSnapshotResult>;
    navigate(target: QaapBrowserDriverTarget, request: QaapPreviewNavigateRequest): Promise<QaapAgentPreviewSnapshotResult>;
    interact(target: QaapBrowserDriverTarget, request: QaapPreviewInteractRequest): Promise<QaapAgentPreviewSnapshotResult>;
    flow?(target: QaapBrowserDriverTarget, request: QaapPreviewFlowRequest): Promise<QaapAgentPreviewFlowResult>;
    evaluate(target: QaapBrowserDriverTarget, request: QaapPreviewEvaluateRequest): Promise<QaapAgentPreviewEvaluateResult>;
    console(
        target: QaapBrowserDriverTarget | undefined,
        entryKey: string,
        request: QaapPreviewConsoleRequest,
    ): Promise<QaapAgentPreviewConsoleResult>;
}

/**
 * Resolves the active {@link QaapBrowserDriver} for a given user based on their enabled plugins.
 */
@injectable()
export class QaapBrowserDriverRegistry {

    @inject(ContributionProvider) @named(QaapBrowserDriver)
    protected readonly driverContributions: ContributionProvider<QaapBrowserDriver>;

    @inject(QaapInstalledPluginsReader) @optional()
    protected readonly plugins?: QaapInstalledPluginsReader;

    /** Returns the highest-priority enabled and available browser driver for `ownerLogin`, or `undefined` if all are disabled. */
    resolveForOwner(ownerLogin: string | undefined): QaapBrowserDriver | undefined {
        const candidates = this.driverContributions.getContributions()
            .filter(driver => this.isDriverActive(ownerLogin, driver))
            .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
        return candidates[0];
    }

    /** True when at least one browser driver plugin is enabled and available for `ownerLogin`. */
    hasActiveDriver(ownerLogin: string | undefined): boolean {
        return this.resolveForOwner(ownerLogin) !== undefined;
    }

    /** True when the active browser driver uses Qaaq's built-in `preview_snapshot`/`preview_interact` tools. */
    usesBuiltinPreviewBrowserTools(ownerLogin: string | undefined): boolean {
        const active = this.resolveForOwner(ownerLogin);
        return active !== undefined && active.usesExternalMcpTools !== true;
    }

    /** True when the active browser driver supports instant zero-turn `preview_flow` chains (QaaqDive). */
    supportsFlow(ownerLogin: string | undefined): boolean {
        return this.resolveForOwner(ownerLogin)?.supportsFlow === true;
    }

    /** Returns the external MCP server of the active browser driver, if any. */
    resolveExternalMcpServer(ownerLogin: string | undefined): QaapBrowserDriverMcpServer | undefined {
        const active = this.resolveForOwner(ownerLogin);
        if (!active?.externalMcpServer) {
            return undefined;
        }
        return active.externalMcpServer(resolveQaapUserMcpAgentOwner(ownerLogin));
    }

    /** Returns the active driver's short id (`'qaaq-browser'`, `'qaaqdive'`, or `undefined`). */
    activeDriverId(ownerLogin: string | undefined): string | undefined {
        return this.resolveForOwner(ownerLogin)?.id;
    }

    /** Returns the built-in fallback driver regardless of plugin toggle (used for manual user-triggered checks). */
    findBuiltinDriver(): QaapBrowserDriver | undefined {
        return this.driverContributions.getContributions().find(driver => driver.pluginId === QAAP_BROWSER_PLUGIN_ID);
    }

    protected isDriverActive(ownerLogin: string | undefined, driver: QaapBrowserDriver): boolean {
        const defaultEnabled = driver.defaultEnabled ?? false;
        const resolvedOwner = resolveQaapUserMcpAgentOwner(ownerLogin);
        const pluginEnabled = this.plugins
            ? this.plugins.isPluginEnabled(resolvedOwner, driver.pluginId, defaultEnabled)
            : defaultEnabled;
        if (!pluginEnabled) {
            return false;
        }
        return driver.isAvailable ? driver.isAvailable(resolvedOwner) : true;
    }
}
