// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QAAP_BROWSER_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import {
    QaapAgentPreviewError,
    describeQaapAgentPreviewAction,
    type QaapAgentPreviewConsoleResult,
    type QaapAgentPreviewEvaluateResult,
    type QaapAgentPreviewFlowResult,
    type QaapAgentPreviewLiveBrowserOperation,
    type QaapAgentPreviewOperation,
    type QaapAgentPreviewSnapshotResult,
    type QaapPreviewConsoleRequest,
    type QaapPreviewEvaluateRequest,
    type QaapPreviewFlowRequest,
    type QaapPreviewInteractRequest,
    type QaapPreviewNavigateRequest,
    type QaapPreviewSnapshotRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { QaapAgentPreviewLiveBroker } from './qaap-agent-preview-live-broker';
import type { QaapBrowserDriver, QaapBrowserDriverTarget } from './qaap-browser-driver';
import { QaapPreviewPageInspector } from './qaap-preview-page-inspector';

/**
 * Qaaq's built-in integrated browser controller (`qaaq-browser@qaaq-builtin`): drives the live Preview
 * iframe over {@link QaapAgentPreviewLiveBroker} when a browser tab is attached, and falls back to
 * headless Chromium via {@link QaapPreviewPageInspector} (`playwright-core`) otherwise.
 */
@injectable()
export class QaapBuiltinBrowserDriver implements QaapBrowserDriver {

    readonly id: string = 'qaaq-browser';
    readonly pluginId: string = QAAP_BROWSER_PLUGIN_ID;
    readonly defaultEnabled: boolean = true;
    readonly priority: number = 0;
    readonly supportsFlow: boolean = false;

    @inject(QaapPreviewPageInspector)
    protected readonly inspector: QaapPreviewPageInspector;

    @inject(QaapAgentPreviewLiveBroker) @optional()
    protected readonly liveBroker?: QaapAgentPreviewLiveBroker;

    async snapshot(target: QaapBrowserDriverTarget, request: QaapPreviewSnapshotRequest): Promise<QaapAgentPreviewSnapshotResult> {
        const live = await this.tryLiveBrowserCommand<QaapAgentPreviewSnapshotResult>(target, 'snapshot', request);
        if (live) {
            return live;
        }
        if (target.ownership === 'agent') {
            this.notifyLiveEnsureOpen(target, 'snapshot', request, request.path);
        }
        const url = `${target.baseUrl.replace(/\/+$/, '')}${request.path ?? '/'}`;
        try {
            return await this.inspector.snapshot(url, request, target.httpStatus, target.signal);
        } catch (error) {
            throw new QaapAgentPreviewError('internal',
                `Qaap could not load the page in its headless browser: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
    }

    async navigate(target: QaapBrowserDriverTarget, request: QaapPreviewNavigateRequest): Promise<QaapAgentPreviewSnapshotResult> {
        const live = await this.tryLiveBrowserCommand<QaapAgentPreviewSnapshotResult>(target, 'navigate', request);
        if (live) {
            return live;
        }
        if (target.ownership === 'agent') {
            this.notifyLiveEnsureOpen(target, 'navigate', request, request.path);
        }
        try {
            return await this.inspector.navigate(target.entryKey, target.baseUrl, request, target.httpStatus, target.signal);
        } catch (error) {
            throw new QaapAgentPreviewError('internal',
                `Qaap could not navigate the preview browser: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
    }

    async interact(target: QaapBrowserDriverTarget, request: QaapPreviewInteractRequest): Promise<QaapAgentPreviewSnapshotResult> {
        const live = await this.tryLiveBrowserCommand<QaapAgentPreviewSnapshotResult>(target, 'interact', request);
        if (live) {
            return live;
        }
        if (target.ownership === 'agent') {
            this.notifyLiveEnsureOpen(target, 'interact', request);
        }
        try {
            return await this.inspector.interact(target.entryKey, target.baseUrl, request, target.httpStatus, target.signal);
        } catch (error) {
            throw new QaapAgentPreviewError('internal',
                `Qaap could not perform browser interaction (${request.action}): ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
    }

    async flow(target: QaapBrowserDriverTarget, request: QaapPreviewFlowRequest): Promise<QaapAgentPreviewFlowResult> {
        // Include mounting, each auto-wait, explicit delays and cursor motion. The protocol bounds all three.
        const liveTimeout = request.steps.reduce((budget, step) =>
            budget + (step.timeoutMs ?? (step.op === 'goto' ? 8000 : 2500)) + (step.waitMs ?? 300) + 1000, 15_000);
        const live = await this.tryLiveBrowserCommand<QaapAgentPreviewFlowResult>(target, 'flow', request, liveTimeout);
        if (live) {
            return live;
        }
        const initialGotoPath = request.steps[0]?.op === 'goto' ? request.steps[0].path : undefined;
        if (target.ownership === 'agent') {
            this.notifyLiveEnsureOpen(target, 'flow', request, initialGotoPath);
        }
        try {
            return await this.inspector.flow(target.entryKey, target.baseUrl, request, target.httpStatus, target.signal);
        } catch (error) {
            throw new QaapAgentPreviewError('internal',
                `Qaap could not run preview flow: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
    }

    async evaluate(target: QaapBrowserDriverTarget, request: QaapPreviewEvaluateRequest): Promise<QaapAgentPreviewEvaluateResult> {
        const liveTimeout = Math.min((request.timeoutMs ?? 5000) + 6000, 22_000);
        const live = await this.tryLiveBrowserCommand<QaapAgentPreviewEvaluateResult>(target, 'evaluate', request, liveTimeout);
        if (live) {
            return live;
        }
        try {
            return await this.inspector.evaluate(target.entryKey, target.baseUrl, request, target.signal);
        } catch (error) {
            throw new QaapAgentPreviewError('internal',
                `Qaap could not evaluate JavaScript in the preview browser: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
        }
    }

    async console(
        target: QaapBrowserDriverTarget | undefined,
        entryKey: string,
        request: QaapPreviewConsoleRequest,
    ): Promise<QaapAgentPreviewConsoleResult> {
        if (target) {
            const live = await this.tryLiveBrowserCommand<QaapAgentPreviewConsoleResult>(target, 'console', request, 4000);
            if (live) {
                return live;
            }
        }
        return this.inspector.console(entryKey, request);
    }

    protected notifyLiveEnsureOpen(
        target: QaapBrowserDriverTarget,
        operation: QaapAgentPreviewOperation,
        request?: unknown,
        subPath?: string,
    ): void {
        target.signal?.throwIfAborted();
        if (!this.liveBroker?.hasClients(target.ownerLogin)) {
            return;
        }
        this.liveBroker.notifyEnsureOpen(target.ownerLogin, {
            conversationId: target.conversationId,
            previewId: target.previewId,
            previewPath: target.previewPath,
            ...(target.publicUrl ? { url: target.publicUrl } : {}),
            ...(subPath ? { path: subPath } : {}),
            operation,
            actionLabel: describeQaapAgentPreviewAction(operation, request),
        });
    }

    protected async tryLiveBrowserCommand<T>(
        target: QaapBrowserDriverTarget,
        operation: QaapAgentPreviewLiveBrowserOperation,
        request:
            | QaapPreviewSnapshotRequest
            | QaapPreviewNavigateRequest
            | QaapPreviewInteractRequest
            | QaapPreviewFlowRequest
            | QaapPreviewEvaluateRequest
            | QaapPreviewConsoleRequest,
        timeoutMs?: number,
    ): Promise<T | undefined> {
        target.signal?.throwIfAborted();
        if (!this.liveBroker?.hasClients(target.ownerLogin)) {
            return undefined;
        }
        const outcome = await this.liveBroker.dispatchCommand(
            target.ownerLogin,
            {
                conversationId: target.conversationId,
                previewId: target.previewId,
                previewPath: target.previewPath,
                ...(target.publicUrl ? { url: target.publicUrl } : {}),
                operation,
                request,
                ...(target.httpStatus !== undefined ? { httpStatus: target.httpStatus } : {}),
                actionLabel: describeQaapAgentPreviewAction(operation, request),
            },
            timeoutMs,
            target.signal,
        );
        target.signal?.throwIfAborted();
        if (!outcome) {
            return undefined;
        }
        if (!outcome.ok) {
            throw new QaapAgentPreviewError('internal', outcome.error);
        }
        return outcome.result as T;
    }
}
