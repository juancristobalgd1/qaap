// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_AGENT_PREVIEW_PROCESS_ID, QaapAgentPreviewState,
} from '../common/qaap-agent-preview-protocol';
import { QAAP_DEFAULT_PREVIEW_CONVERSATION_ID } from '../common/qaap-preview-identity';
import {
    fetchQaapPreviewConfig, fetchQaapUserPreviewStatus, startQaapUserPreview, stopQaapUserPreview,
} from './qaap-agent-preview-client';
import { probeQaapDevPreviewPort } from './qaap-dev-preview-client';
import { resolveWorkspaceHostFsPath } from './qaap-project-bootstrap-shell';
import type { QaapProjectBootstrapServiceContext } from './qaap-project-bootstrap-service-context';

/**
 * Previews whose launch the backend holds (the agent's `preview_start`, or the Run button that calls it).
 * The Work Hub only shows them: it never restarts one with the command it detected by itself.
 */

/**
 * Why a dev server is being started:
 * - `auto`: nobody asked (autopilot, warmup, prompt kickoff). Never replaces a backend-held preview.
 * - `retry`: recovery of a run this frontend started. Yields only to a backend preview that is alive.
 * - `user`: Run / Retry. On a backend-held preview it runs that preview's command again.
 * - `explicit`: the user picked a specific command (another app, "Build and start").
 */
export type QaapDevRunIntent = 'auto' | 'retry' | 'user' | 'explicit';

export const AGENT_PREVIEW_POLL_MS = 2_500;
export const AGENT_PREVIEW_STOPPED_POLL_MS = 10_000;
/** One "dead" answer can be the gap between the old process and the new one of a restart. */
const DEAD_ANSWERS_TO_STOP = 2;
const MISSING_ANSWERS_TO_GIVE_UP = 4;

/** Backend calls; replaced by specs. */
export const qaapAgentPreviewDeps = {
    config: fetchQaapPreviewConfig,
    status: fetchQaapUserPreviewStatus,
    start: startQaapUserPreview,
    stop: stopQaapUserPreview,
    probe: probeQaapDevPreviewPort,
    delay: (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms)),
};

function agentPreviewRoot(ctx: QaapProjectBootstrapServiceContext): string | undefined {
    const uri = ctx.activeWorkspaceRoot ?? ctx._descriptor?.rootUri;
    try {
        return uri ? resolveWorkspaceHostFsPath(uri) : undefined;
    } catch {
        return undefined;
    }
}

/** Backend previews belong to a conversation: without one there is nothing to ask about. */
export function mayHaveQaapAgentPreview(ctx: QaapProjectBootstrapServiceContext): boolean {
    return !!ctx.activePreviewConversationId && ctx.activePreviewConversationId !== QAAP_DEFAULT_PREVIEW_CONVERSATION_ID
        && !!agentPreviewRoot(ctx);
}

/** The preview on screen is the agent's and this frontend runs no process for it. */
export function isAdoptedQaapAgentPreview(ctx: QaapProjectBootstrapServiceContext): boolean {
    return ctx.activePreviewRunId === QAAP_AGENT_PREVIEW_PROCESS_ID && !(ctx.devTerminal && !ctx.devTerminal.isDisposed);
}

/** The preview of this conversation whose command the backend holds; undefined when there is none or it cannot say. */
export async function readQaapAgentPreview(ctx: QaapProjectBootstrapServiceContext): Promise<QaapAgentPreviewState | undefined> {
    const root = agentPreviewRoot(ctx);
    if (!root || !mayHaveQaapAgentPreview(ctx)) {
        return undefined;
    }
    try {
        if (!(await qaapAgentPreviewDeps.config()).previewService) {
            return undefined;
        }
        const state = await qaapAgentPreviewDeps.status(root, ctx.activePreviewConversationId);
        return state.command ? state : undefined;
    } catch {
        return undefined;
    }
}

export function isQaapAgentPreviewAlive(state: QaapAgentPreviewState): boolean {
    return state.status === 'starting' || state.status === 'ready';
}

/** True when the backend-held preview takes this start over, so no dev server must be spawned here. */
export async function yieldToQaapAgentPreview(ctx: QaapProjectBootstrapServiceContext, intent: QaapDevRunIntent): Promise<boolean> {
    if (intent === 'explicit') {
        return false;
    }
    const generation = ctx.devRunGeneration;
    const wasCancelled = ctx.devRunCancelledByUser;
    const conversationId = ctx.activePreviewConversationId;
    await ctx.agentPreviewStop;
    const state = await readQaapAgentPreview(ctx);
    if (generation !== ctx.devRunGeneration
        || (!wasCancelled && ctx.devRunCancelledByUser)
        || conversationId !== ctx.activePreviewConversationId) {
        return true;
    }
    if (!state || (intent === 'retry' && !isQaapAgentPreviewAlive(state))) {
        return false;
    }
    if (intent === 'user') {
        followQaapAgentPreview(ctx, { userAsked: true, restart: !isQaapAgentPreviewAlive(state) });
    } else if (isQaapAgentPreviewAlive(state)) {
        followQaapAgentPreview(ctx);
    } else if (state.status !== 'stopped' && ctx._phase !== 'run-failed') {
        // Known to be dead: say so at once, instead of "starting" again on every automatic trigger.
        followQaapAgentPreview(ctx, { dead: state });
    }
    return true;
}

/** Asks the backend to stop the preview on screen when it is the agent's: releasing the claim alone lets it restart. */
export function stopQaapAgentPreview(ctx: QaapProjectBootstrapServiceContext): void {
    const root = agentPreviewRoot(ctx);
    if (!root || !mayHaveQaapAgentPreview(ctx) || ctx.activePreviewRunId !== QAAP_AGENT_PREVIEW_PROCESS_ID) {
        return;
    }
    ctx.agentPreviewStop = qaapAgentPreviewDeps.stop(root, ctx.activePreviewConversationId)
        .then(() => undefined, () => undefined);
}

/**
 * Shows the backend preview's progress until another run, a stop or a project switch takes over: waits while it
 * starts, publishes it when it answers, and reports it stopped (with Retry) when its process is gone.
 */
export function followQaapAgentPreview(
    ctx: QaapProjectBootstrapServiceContext,
    options: { readonly userAsked?: boolean; readonly restart?: boolean; readonly dead?: QaapAgentPreviewState } = {},
): void {
    ctx.devRunCancelledByUser = false;
    const runId = ++ctx.devRunGeneration;
    ctx.cancelDevPreviewFallbacks();
    ctx.cancelDevPreviewHealthMonitor();
    if (ctx.previewAutoRetryTimer !== undefined) {
        window.clearTimeout(ctx.previewAutoRetryTimer);
        ctx.previewAutoRetryTimer = undefined;
    }
    if (ctx.devTerminal) {
        ctx.cleanupDevTerminal();
    }
    ctx.activePreviewRunId = QAAP_AGENT_PREVIEW_PROCESS_ID;
    ctx.previewRunIdByConversation.set(ctx.activePreviewConversationId, QAAP_AGENT_PREVIEW_PROCESS_ID);
    ctx.devRunPlanKey = undefined;
    ctx.devRunTakeover = undefined;
    ctx._previewUrl = undefined;
    ctx._previewReadiness = 'starting';
    ctx._previewWaitTimedOut = false;
    ctx._error = undefined;
    if (options.dead) {
        reportQaapAgentPreviewStopped(ctx, options.dead);
    } else {
        ctx.setPhase('starting');
    }
    void pollQaapAgentPreview(ctx, runId, options);
}

async function pollQaapAgentPreview(
    ctx: QaapProjectBootstrapServiceContext,
    runId: number,
    options: { readonly userAsked?: boolean; readonly restart?: boolean; readonly dead?: QaapAgentPreviewState },
): Promise<void> {
    const root = agentPreviewRoot(ctx);
    const conversationId = ctx.activePreviewConversationId;
    const current = (): boolean => runId === ctx.devRunGeneration && !ctx.devRunCancelledByUser;
    if (options.restart && root) {
        // No script and no argv: the backend runs the command the preview was declared with.
        await qaapAgentPreviewDeps.start(root, { conversationId }).catch(() => undefined);
    }
    let dead = 0;
    let missing = 0;
    let reportedStopped = !!options.dead;
    while (current()) {
        const state = await readQaapAgentPreview(ctx);
        if (!current()) {
            return;
        }
        if (!state) {
            if (++missing >= MISSING_ANSWERS_TO_GIVE_UP) {
                // The backend no longer knows it (restarted): a server it restored is still attachable.
                if (ctx._lastPort === undefined || !await ctx.tryAttachToExistingServer([ctx._lastPort])) {
                    if (current()) {
                        if (ctx.activePreviewRunId === QAAP_AGENT_PREVIEW_PROCESS_ID) {
                            ctx.activePreviewRunId = undefined;
                        }
                        if (ctx.previewRunIdByConversation.get(conversationId) === QAAP_AGENT_PREVIEW_PROCESS_ID) {
                            ctx.previewRunIdByConversation.delete(conversationId);
                        }
                        ctx.setPhase('ready-to-run');
                    }
                }
                return;
            }
        } else if (isQaapAgentPreviewAlive(state)) {
            missing = dead = 0;
            if (reportedStopped) {
                reportedStopped = false;
                ctx._error = undefined;
                ctx.setPhase('starting');
            }
            if (state.status === 'ready' && await publishQaapAgentPreview(ctx, state, current, options.userAsked === true)) {
                return;
            }
        } else if (++dead >= DEAD_ANSWERS_TO_STOP && !reportedStopped) {
            missing = 0;
            reportedStopped = true;
            reportQaapAgentPreviewStopped(ctx, state);
        }
        await qaapAgentPreviewDeps.delay(reportedStopped ? AGENT_PREVIEW_STOPPED_POLL_MS : AGENT_PREVIEW_POLL_MS);
    }
}

function reportQaapAgentPreviewStopped(ctx: QaapProjectBootstrapServiceContext, state: QaapAgentPreviewState): void {
    ctx._previewReadiness = 'failed';
    ctx._error = [state.failure?.message, nls.localize('qaap/projectBootstrap/agentPreviewStopped',
        'The preview the agent started is stopped. Retry to run the same command again.')].filter(Boolean).join(' ');
    ctx.setPhase('run-failed');
}

async function publishQaapAgentPreview(
    ctx: QaapProjectBootstrapServiceContext,
    state: QaapAgentPreviewState,
    current: () => boolean,
    userAsked: boolean,
): Promise<boolean> {
    const { previewId, port } = state;
    if (!previewId || port === undefined) {
        return false;
    }
    const probe = await qaapAgentPreviewDeps.probe(port);
    if (!current() || !probe.ready || !probe.previewUrl) {
        return false;
    }
    ctx.activePreviewRunId = QAAP_AGENT_PREVIEW_PROCESS_ID;
    ctx.previewRunIdByConversation.set(ctx.activePreviewConversationId, QAAP_AGENT_PREVIEW_PROCESS_ID);
    ctx.rememberActivePreviewClaim({ previewId, previewUrl: probe.previewUrl, port });
    ctx._lastPort = port;
    ctx._previewUrl = probe.previewUrl;
    ctx._error = undefined;
    ctx.setPhase('running');
    await ctx.openPreview(probe.previewUrl, true, userAsked ? undefined : { auto: true }).catch(() => undefined);
    return true;
}
