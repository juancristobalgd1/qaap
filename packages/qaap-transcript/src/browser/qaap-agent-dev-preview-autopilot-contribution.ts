// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    getConversation,
    QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { conversationEverRequestedDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { resolveAgentMessageSegments } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { resolveThreadPreviewRoot } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { ensureTranscriptDevPreview } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { buildTranscriptPreviewBootstrapFailureReason, toTranscriptPreviewBootstrapSnapshot } from '../common/qaap-transcript-preview-bootstrap-failure';
import { reportPreviewBootstrapFailure } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    finalizeVisualFlowVerification,
    reportPreviewVisualVerificationFailure,
    uploadVisualEvidenceImage,
    type QaapVisualFlowStepReport,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { deriveVisualFlowSteps } from '@theia/qaap-shared-core/lib/common/qaap-visual-flow-plan';
import { QaapPreviewSurfaceHandle, QaapPreviewSurfaceRegistry } from '@theia/qaap-adapters/lib/browser/qaap-preview-surface-registry';
import { captureSameOriginPreview } from '@theia/qaap-adapters/lib/browser/qaap-preview-overflow-actions';
import {
    qaapPreviewDocumentIsProxyFailure,
    validateQaapPreviewDocument,
} from '@theia/qaap-shared-core/lib/browser/qaap-preview-visual-validation';
import { conversationLikelyNeedsVisualVerification, parseQaapCaptureDirective } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { nls } from '@theia/core/lib/common/nls';
import {
    resumeQaapMiniBrowserPreview,
    syncQaapMiniBrowserPreviewSuspension,
} from '@theia/qaap-adapters/lib/browser/qaap-mini-browser-preview-frame';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { shouldCaptureSettledVisualTurn } from '@theia/qaap-shared-core/lib/common/qaap-visual-settlement';
import { isPreviewRootBootingInBootstrap } from './qaap-autopilot-boot-guard';
import URI from '@theia/core/lib/common/uri';
import { QaapPreviewReloadAfterTurnTracker } from '../common/qaap-preview-reload-after-turn';
import { forceReloadPreviewSurface, reloadPreviewSurfaceAfterTurn, resolvePreviewSurfacesToReloadAfterTurn } from './qaap-preview-live-reload-detect';
import { qaapPreviewNewVersionNotices } from './qaap-preview-new-version';

// A cold dev server can spend well over 10s compiling its first page on a loaded VPS, so give
// the first reload → readyState poll a 30s budget rather than the original 10s.
const VISUAL_CAPTURE_ATTEMPTS = 120;
/** Later steps hit a warm server — a shorter 15s budget keeps the whole walk bounded. */
const VISUAL_CAPTURE_STEP_ATTEMPTS = 60;
const VISUAL_CAPTURE_INTERVAL_MS = 250;
/** Capture attempts per settled turn before the failure note settles the evidence slot. */
const VISUAL_CAPTURE_TURN_BUDGET = 2;

/**
 * When a background agent turn settles after a preview-related request, refresh project bootstrap
 * and open the dev preview without requiring the user to open the transcript or tap Run app.
 */
@injectable()
export class QaapAgentDevPreviewAutopilotContribution implements FrontendApplicationContribution {

    @inject(MobileProjectsConversations)
    protected readonly conversations: MobileProjectsConversations;

    @inject(QaapProjectBootstrapService)
    protected readonly bootstrap: QaapProjectBootstrapService;

    @inject(QaapPreviewSurfaceRegistry)
    protected readonly previewSurfaces: QaapPreviewSurfaceRegistry;

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    protected readonly pendingVisualTurns = new Set<string>();
    protected readonly autopilotInFlight = new Set<string>();
    /** Capture attempts per settled turn (`conversationId:messageCount`) — bounds retry loops. */
    protected readonly captureAttemptsByTurn = new Map<string, number>();
    /**
     * Pending turns whose document showed there is nothing to do in this tab: conversation id to the turn's
     * {@link skippedTurnStamp}. Without it every status change of any conversation downloads them again.
     */
    protected readonly skippedTurns = new Map<string, string>();
    /** Turns that ended having edited files: the project's open preview is reloaded once for each. */
    protected readonly reloadAfterTurn = new QaapPreviewReloadAfterTurnTracker();

    onStart(): void {
        this.conversations.start();
        qaapPreviewNewVersionNotices.setForceReloadHandler(conversationId => {
            void this.forceReloadProjectPreview(conversationId).catch(() => undefined);
        });
        this.conversations.onDidChangeDetail(event => {
            if (event.kind === 'snapshot' || event.kind === 'created' || event.kind === 'deleted') {
                this.scanTurnsForPreviewReload();
                void this.scanConversationSettlements();
                return;
            }
            if (event.changedFields?.includes('status') || event.changedFields?.includes('linesChanged')) {
                this.scanTurnsForPreviewReload();
            }
            if (event.changedFields?.includes('status') || event.changedFields?.includes('visualVerificationPending')) {
                void this.scanConversationSettlements();
            }
        });
    }

    protected scanTurnsForPreviewReload(): void {
        for (const summary of this.conversations.listAllSummaries()) {
            if (this.reloadAfterTurn.observe(summary)) {
                void this.reloadProjectPreviewAfterTurn(summary).catch(() => undefined);
            }
        }
    }

    /**
     * After a turn that edited files, reload the open preview of that project so it shows the new
     * version. Skipped for a page that already updates itself (HMR / live reload), a suspended
     * frame (it reloads when shown again) or a preview of another project.
     *
     * The preview is either the one the bootstrap runs for this thread's root, or — when the agent
     * started the app itself and the bootstrap never adopted it — the preview the user is looking
     * at. A preview on an isolated (cross-origin) host, the default locally and on desktop, is
     * reloaded through the preview bridge, which also checks for HMR inside the page.
     */
    protected async reloadProjectPreviewAfterTurn(summary: QaapAgentConversationSummaryDTO): Promise<void> {
        const candidates = [summary.cwd, summary.parallelBaseCwd].filter((value): value is string => !!value);
        if (!await this.isAnyPathInCurrentWorkspace(candidates)) {
            return;
        }
        const previewRoot = resolveThreadPreviewRoot(summary);
        if (!previewRoot) {
            return;
        }
        for (const surface of this.resolveSurfacesToReloadAfterTurn(URI.fromFilePath(previewRoot).toString())) {
            this.reloadPreviewSurfaceAfterTurn(surface, summary.id);
        }
    }

    /** "View Preview" with the new-version dot: reload the thread's preview even if it has HMR. */
    protected async forceReloadProjectPreview(conversationId: string): Promise<void> {
        const thread = this.conversations.findSummaryById(conversationId) ?? await this.readRecentConversation(conversationId);
        const previewRoot = resolveThreadPreviewRoot(thread);
        if (!previewRoot) {
            return;
        }
        for (const surface of this.resolveSurfacesToReloadAfterTurn(URI.fromFilePath(previewRoot).toString())) {
            forceReloadPreviewSurface(surface, window.location.href);
        }
    }

    protected resolveSurfacesToReloadAfterTurn(threadRootUri: string): readonly QaapPreviewSurfaceHandle[] {
        return resolvePreviewSurfacesToReloadAfterTurn({
            threadRootUri,
            bootstrapRootUri: this.bootstrap.descriptor?.rootUri.toString(),
            bootstrapPreviewUrl: this.bootstrap.previewUrl,
            surfacesForPreviewUrl: url => this.previewSurfaces.getSurfacesForPreviewUrl(url),
            activeSurface: () => this.previewSurfaces.getActiveSurface(),
        });
    }

    /**
     * Asks one preview to reload. Until it loads again (or says HMR already applied the edit), the
     * composer's "View Preview" chip carries a dot: if the reload never happens — the page hangs,
     * the bridge is gone — the user still sees there is a newer version and can reload from there.
     */
    protected reloadPreviewSurfaceAfterTurn(surface: QaapPreviewSurfaceHandle, conversationId: string): void {
        const frame = surface.frame;
        const onLoad = (): void => {
            frame.removeEventListener('load', onLoad);
            qaapPreviewNewVersionNotices.clear(conversationId);
        };
        frame.addEventListener('load', onLoad);
        const outcome = reloadPreviewSurfaceAfterTurn(surface, window.location.href, () => {
            frame.removeEventListener('load', onLoad);
            qaapPreviewNewVersionNotices.clear(conversationId);
        });
        if (outcome === 'current') {
            frame.removeEventListener('load', onLoad);
            return;
        }
        qaapPreviewNewVersionNotices.mark(conversationId);
    }

    /**
     * The newest messages, read like the open transcript reads them (same ETag entry), not the whole document:
     * this runs after every turn of every thread. A compact reply leaves `segments` to the client.
     */
    protected async readRecentConversation(conversationId: string): Promise<QaapAgentConversationDTO> {
        const tail = await getConversation(conversationId, { limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT, compact: true, trimText: true });
        return {
            ...tail,
            messages: tail.messages.map(message => message.role === 'agent' ? { ...message, segments: [...resolveAgentMessageSegments(message)] } : message),
        };
    }

    /** A request older than the page is known by the backend; an older backend does not say, so read it all. */
    protected async everRequestedDevPreview(recent: QaapAgentConversationDTO): Promise<boolean> {
        if (recent.devPreviewRequested !== undefined) {
            return recent.devPreviewRequested;
        }
        return conversationEverRequestedDevPreview(recent)
            || (!!recent.hasOlderMessages && conversationEverRequestedDevPreview(await getConversation(recent.id)));
    }

    /** The routes of a walk come from every edit up to the captured reply, so a capture reads what the page lacks. */
    protected async readWholeTurnHistory(recent: QaapAgentConversationDTO, targetAgentMessageId: string): Promise<QaapAgentConversationDTO> {
        if (!recent.hasOlderMessages) {
            return recent;
        }
        const whole = await getConversation(recent.id);
        const target = whole.messages.findIndex(message => message.id === targetAgentMessageId);
        return target < 0 ? whole : { ...whole, messages: whole.messages.slice(0, target + 1) };
    }

    protected async scanConversationSettlements(): Promise<void> {
        for (const summary of this.conversations.listAllSummaries()) {
            if (!shouldCaptureSettledVisualTurn(this.pendingVisualTurns, summary)) {
                // Streaming again, or no longer pending: whatever was decided about the last turn is over.
                this.skippedTurns.delete(summary.id);
                continue;
            }
            if (this.skippedTurns.get(summary.id) === this.skippedTurnStamp(summary)) {
                continue;
            }
            if (this.autopilotInFlight.has(summary.id)) {
                continue;
            }
            const turnKey = `${summary.id}:${summary.messageCount}`;
            if ((this.captureAttemptsByTurn.get(turnKey) ?? 0) >= VISUAL_CAPTURE_TURN_BUDGET) {
                continue;
            }
            this.autopilotInFlight.add(summary.id);
            try {
                await this.maybeAutopilotPreview(summary, turnKey);
            } finally {
                this.autopilotInFlight.delete(summary.id);
            }
        }
    }

    /** A new message, or anything else that rewrites the conversation (a rewind), changes it. */
    protected skippedTurnStamp(summary: QaapAgentConversationSummaryDTO): string {
        return `${summary.messageCount}:${summary.updatedAt}`;
    }

    protected async maybeAutopilotPreview(summary: QaapAgentConversationSummaryDTO, turnKey: string): Promise<void> {
        // The summary already says where the thread runs: another project's thread is left alone without
        // downloading it. Checked on every scan, so a workspace folder added later is picked up.
        if (!await this.isAnyPathInCurrentWorkspace(
            [summary.cwd, summary.parallelBaseCwd].filter((value): value is string => !!value))) {
            return;
        }
        let conversation: QaapAgentConversationDTO;
        let explicitlyRequestedPreview: boolean;
        try {
            conversation = await this.readRecentConversation(summary.id);
            explicitlyRequestedPreview = await this.everRequestedDevPreview(conversation);
        } catch {
            return;
        }
        const needsVisualVerification = summary.visualVerificationPending === true
            || conversationLikelyNeedsVisualVerification(conversation);
        if (!explicitlyRequestedPreview && !needsVisualVerification) {
            return;
        }
        const lastAgentMessage = [...conversation.messages ?? []]
            .reverse()
            .find(message => message.role === 'agent');
        // `[QAAP record]` is headless-only (Playwright webm). Screenshotting here would silently
        // downgrade a video request into the image flow ("Walked N pages" + PNG).
        if (needsVisualVerification && parseQaapCaptureDirective(lastAgentMessage).mode === 'video') {
            this.skippedTurns.set(summary.id, this.skippedTurnStamp(summary));
            return;
        }
        // A thread isolated in its own worktree is verified from that worktree; Run variants and
        // shared-tree threads from the base workspace.
        const previewRoot = resolveThreadPreviewRoot(conversation);
        // Re-entering the preview bootstrap refreshes the root and releases the run in flight. While
        // that root is already starting or installing, wait for the run instead of interrupting it;
        // nothing is counted against the turn's capture budget, so a later poll retries.
        if (isPreviewRootBootingInBootstrap(this.bootstrap.getStateSnapshot().phase, this.bootstrap.descriptor?.rootUri.toString(), previewRoot)) {
            return;
        }
        // The evidence target is the reply the user is looking at *now*. Captures are attached
        // by message id so a slow dev-server boot can no longer race the next turn's status.
        const targetAgentMessageId = lastAgentMessage?.id;
        const attempt = (this.captureAttemptsByTurn.get(turnKey) ?? 0) + 1;
        if (needsVisualVerification) {
            this.captureAttemptsByTurn.set(turnKey, attempt);
        }
        const outOfBudget = attempt >= VISUAL_CAPTURE_TURN_BUDGET;
        const readyUrl = await ensureTranscriptDevPreview(this.bootstrap, {
            conversation,
            skipConversationPortProbe: true,
            projectId: previewRoot,
            workspaceRoot: previewRoot,
        });
        if (readyUrl) {
            // Mount the preview widget for headless capture without yanking the Work Hub surface
            // to Browser/Preview — the user opens that tab only via an explicit affordance.
            await this.bootstrap.openPreview(readyUrl, true, { silent: true }).catch(() => undefined);
            const capturePreviewUrl = this.bootstrap.previewUrl ?? readyUrl;
            if (this.isCrossOriginPreview(capturePreviewUrl)) {
                // An isolated-origin preview cannot be read from here (`contentDocument` is
                // cross-origin). The backend headless capture renders it on localhost on its own,
                // so skip without reporting a failure or spending the in-frame polling budget.
                return;
            }
            // Work Hub normally suspends preview iframes to avoid background HMR traffic. Resume
            // them only for this bounded capture, then restore the normal shell policy.
            resumeQaapMiniBrowserPreview(this.shell);
            try {
                await this.captureVisualVerification(summary.id, capturePreviewUrl, targetAgentMessageId, conversation);
            } catch (error) {
                console.warn('[qaap-visual-verification] automatic capture failed:', error);
                if (needsVisualVerification && outOfBudget && targetAgentMessageId) {
                    const message = error instanceof Error ? error.message : String(error);
                    // The capture tooling failed, not the project: reported as a Qaap repair, no repair turn.
                    await reportPreviewVisualVerificationFailure(
                        summary.id,
                        `Automatic capture failed: ${message}`,
                        targetAgentMessageId,
                        false,
                    ).catch(() => undefined);
                }
            } finally {
                syncQaapMiniBrowserPreviewSuspension(this.shell, peekPreferDesktopIde());
            }
            return;
        }
        const reason = buildTranscriptPreviewBootstrapFailureReason(
            toTranscriptPreviewBootstrapSnapshot(this.bootstrap.getStateSnapshot()),
        );
        if (reason && explicitlyRequestedPreview) {
            await reportPreviewBootstrapFailure(summary.id, reason).catch(() => undefined);
            return;
        }
        if (needsVisualVerification && outOfBudget && targetAgentMessageId) {
            await reportPreviewVisualVerificationFailure(
                summary.id,
                reason ?? 'The dev preview did not become ready, so no screenshot could be captured.',
                targetAgentMessageId,
                false,
            ).catch(() => undefined);
        }
    }

    /**
     * Walks the affected flow: every derived route is loaded in the same-origin preview frame,
     * smoke-checked, screenshotted, and uploaded; the finalize attaches one evidence block with
     * all captured steps. Steps that fail to load are reported as findings instead of aborting —
     * only a walk with zero captured steps throws (feeding the failure-note path).
     */
    protected async captureVisualVerification(
        conversationId: string,
        expectedPreviewUrl: string,
        targetAgentMessageId: string | undefined,
        conversation: QaapAgentConversationDTO,
    ): Promise<void> {
        if (!targetAgentMessageId) {
            throw new Error('The settled turn has no agent reply to attach evidence to.');
        }
        const steps = deriveVisualFlowSteps(await this.readWholeTurnHistory(conversation, targetAgentMessageId));
        const captured: QaapVisualFlowStepReport[] = [];
        const skipped: string[] = [];
        for (const [index, step] of steps.entries()) {
            try {
                const { frame, doc } = await this.loadPreviewStep(expectedPreviewUrl, step, index === 0);
                // Let the final layout/image paint settle after the load event before serializing the DOM.
                await new Promise(resolve => setTimeout(resolve, 300));
                const result = validateQaapPreviewDocument(doc, frame);
                const screenshot = await captureSameOriginPreview(doc, frame, { maxWidth: 1600, maxHeight: 2400 });
                if (!screenshot) {
                    throw new Error('the preview canvas did not produce a PNG');
                }
                const evidenceId = await uploadVisualEvidenceImage(conversationId, screenshot);
                if (!evidenceId) {
                    throw new Error('the evidence upload was rejected');
                }
                captured.push({ label: step, evidenceId, result });
            } catch (error) {
                skipped.push(`\`${step}\`: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (captured.length === 0) {
            throw new Error(`No step of the flow could be captured — ${skipped.join('; ')}`);
        }
        if (skipped.length > 0) {
            // Surface unreachable steps as findings on the walk itself instead of dropping them.
            const first = captured[0];
            captured[0] = {
                ...first,
                result: {
                    ...first.result,
                    status: 'failed',
                    readiness: 'failed',
                    issues: [...first.result.issues, ...skipped.map(reason => `Could not capture ${reason}.`)],
                },
            };
        }
        await finalizeVisualFlowVerification(conversationId, captured, targetAgentMessageId, expectedPreviewUrl);
        // Leave the user's preview back on the root route instead of the last walked step.
        if (steps.length > 1) {
            try {
                this.previewSurfaces.getSurfaceForPreviewUrl(expectedPreviewUrl)?.frame
                    .contentWindow?.location.replace(this.buildStepUrl(expectedPreviewUrl, '/'));
            } catch {
                /* best effort */
            }
        }
    }

    /** True when the preview is served from another origin than Qaap (isolated-origin mode). */
    protected isCrossOriginPreview(previewUrl: string): boolean {
        try {
            return new URL(previewUrl, window.location.href).origin !== window.location.origin;
        } catch {
            return false;
        }
    }

    /** Resolves a walked route against the (possibly proxied) preview base URL. */
    protected buildStepUrl(previewUrl: string, step: string): string {
        const base = new URL(previewUrl, window.location.href);
        if (!base.pathname.endsWith('/')) {
            base.pathname += '/';
        }
        return step === '/' ? base.toString() : new URL(step.replace(/^\//, ''), base).toString();
    }

    /** Navigates the preview frame to one step and waits until that document finished loading. */
    protected async loadPreviewStep(
        previewUrl: string,
        step: string,
        coldStart: boolean,
    ): Promise<{ frame: HTMLIFrameElement; doc: Document }> {
        const targetUrl = this.buildStepUrl(previewUrl, step);
        const normalizePath = (value: string | undefined): string => (value ?? '').replace(/\/+$/, '') || '/';
        const targetPath = normalizePath(new URL(targetUrl).pathname);
        const attempts = coldStart ? VISUAL_CAPTURE_ATTEMPTS : VISUAL_CAPTURE_STEP_ATTEMPTS;
        let frame: HTMLIFrameElement | undefined;
        let doc: Document | undefined;
        let navigationRequested = false;
        for (let attempt = 0; attempt < attempts; attempt++) {
            // The Work Hub suspension policy parks preview iframes at about:blank, which the
            // port-based match rejects — fall back to the active surface and navigate it directly.
            // Fail closed: an active surface may belong to another project. Only a surface whose
            // registered URL matches this execution may be navigated, inspected, or captured.
            frame = this.previewSurfaces.getSurfaceForPreviewUrl(previewUrl)?.frame;
            if (frame) {
                let currentHref: string | undefined;
                try {
                    currentHref = frame.contentWindow?.location.href;
                } catch {
                    currentHref = undefined;
                }
                const blanked = !currentHref || currentHref === 'about:blank';
                // Re-request navigation when the suspension policy blanks the frame mid-capture.
                if (!navigationRequested || (blanked && attempt % 8 === 0)) {
                    navigationRequested = true;
                    try {
                        const win = frame.contentWindow;
                        if (win && !blanked && normalizePath(win.location.pathname) === targetPath) {
                            win.location.reload();
                        } else if (win && !blanked) {
                            win.location.replace(targetUrl);
                        } else {
                            // Suspended/blank frame: setting src revives it AND restores the
                            // port match for subsequent polls.
                            frame.src = targetUrl;
                        }
                    } catch {
                        frame.src = targetUrl;
                    }
                    await new Promise(resolve => setTimeout(resolve, VISUAL_CAPTURE_INTERVAL_MS));
                    continue;
                }
            }
            try {
                doc = frame?.contentDocument ?? undefined;
            } catch {
                doc = undefined;
            }
            let atTarget = false;
            try {
                atTarget = normalizePath(frame?.contentWindow?.location.pathname) === targetPath;
            } catch {
                atTarget = false;
            }
            if (frame && doc?.body && doc.readyState === 'complete' && atTarget) {
                if (qaapPreviewDocumentIsProxyFailure(doc)) {
                    throw new Error(nls.localize(
                        'qaap/visualVerification/previewExecutionMismatch',
                        'Qaap refused to capture a preview that belongs to another execution.',
                    ));
                }
                return { frame, doc };
            }
            await new Promise(resolve => setTimeout(resolve, VISUAL_CAPTURE_INTERVAL_MS));
        }
        throw new Error('the preview surface did not finish loading this route');
    }

    protected async isAnyPathInCurrentWorkspace(paths: readonly string[]): Promise<boolean> {
        const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/$/, '');
        const roots = await this.workspaceService.roots;
        // Agents may run in a subdirectory of the opened project (monorepo app folder), so accept
        // any cwd nested under a workspace root — not only an exact root match.
        return paths.some(candidate => {
            const expected = normalize(candidate);
            return roots.some(root => {
                const rootPath = normalize(root.resource.path.toString());
                return expected === rootPath || expected.startsWith(`${rootPath}/`);
            });
        });
    }
}
