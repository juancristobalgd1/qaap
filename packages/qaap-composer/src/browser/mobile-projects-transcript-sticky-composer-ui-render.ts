import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
// Extracted from mobile-projects-transcript-sticky-composer-ui.ts

import { resolveTranscriptWorkspaceCwd } from '@theia/qaap-transcript/lib/common/qaap-transcript-workspace-cwd';
import { nls } from '@theia/core/lib/common/nls';
import URI from '@theia/core/lib/common/uri';
import { resolveWorkspaceHostFsPath } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-shell';
import { ChatModel } from '@theia/ai-chat';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { createComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { QaapLiveTaskDiff } from '@theia/qaap-shared-core/lib/common/qaap-live-task-diff';
import { resolveComposerTaskBaseline } from '../common/qaap-composer-task-baseline';
import { resolveTranscriptComposerQuickActionsMode, resolveTranscriptEffectiveStatus } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import { applyTranscriptComposerQuickActionsMode } from '@theia/qaap-transcript/lib/browser/qaap-transcript-composer-quick-actions';
import {
    MAX_TRANSCRIPT_FOLLOW_UP_QUEUE,
    type TranscriptFollowUpEntry,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    QAAP_GIT_REVIEW_API_PATH,
    type QaapGitChangedFile,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { selectComposerPillChanges } from './qaap-sticky-composer-activity-stack';
import {
    isIdleComposerFocusStealable,
    hasComposerAgentActivity as hasComposerAgentActivityHelper,
    resolveChangedFilesStats as resolveChangedFilesStatsHelper,
} from './mobile-projects-transcript-sticky-composer-helpers';
import { fetchQaapCurrentDevPreview, probeQaapDevPreviewPort, probeQaapIdentityPreview } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { extractTranscriptPreviewId } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-content-ui';
import { extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { normalizeQaapPreviewConversationId } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { resolveThreadPreviewRoot } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import { transcriptPreviewProbeBelongsToScope } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    composerPreviewProbeBackoffMs,
    isComposerPreviewStartupActive,
    openCurrentComposerPreview,
    resolveComposerFallbackPreviewUrls,
    resolveComposerPreviewCandidate,
    resolveVerifiedComposerPreviewUrl,
    type ComposerPreviewRuntime,
} from './qaap-composer-preview-action';
import { isTranscriptDocumentVisible } from '@theia/qaap-transcript/lib/common/qaap-transcript-document-visibility';
import { COMPOSER_PREVIEW_HEALTH_INTERVAL_MS } from './mobile-projects-transcript-sticky-composer-ui';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';

export function scheduleIdleComposerFocusRetentionExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, textarea: HTMLTextAreaElement): void {
        ctx.clearIdleComposerFocusRetention();
        let lastUserInteraction = 0;
        const markInteraction = (): void => { lastUserInteraction = Date.now(); };
        const onFocusOut = (): void => {
            // Let the new focus target settle before inspecting it.
            setTimeout(() => {
                if (!textarea.isConnected || textarea.disabled) {
                    ctx.clearIdleComposerFocusRetention();
                    return;
                }
                const active = document.activeElement;
                const userDriven = Date.now() - lastUserInteraction < 500;
                if (isIdleComposerFocusStealable(active, textarea) && !userDriven) {
                    textarea.focus();
                }
            }, 0);
        };
        window.addEventListener('pointerdown', markInteraction, true);
        window.addEventListener('keydown', markInteraction, true);
        textarea.addEventListener('focusout', onFocusOut);
        const expiry = setTimeout(() => ctx.clearIdleComposerFocusRetention(), 10_000);
        ctx.idleComposerFocusRetentionDispose = () => {
            clearTimeout(expiry);
            window.removeEventListener('pointerdown', markInteraction, true);
            window.removeEventListener('keydown', markInteraction, true);
            textarea.removeEventListener('focusout', onFocusOut);
        };
}

export function resolveComposerPreviewRuntimeExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry): ComposerPreviewRuntime {
        const bootstrap = ctx.host.projectBootstrap;
        const descriptor = bootstrap?.descriptor;
        // The transcript (Preview tab, agent tools) records the preview it adopted on the project
        // entry; the open conversation may also have announced one from the agent's own shell.
        const adoptedProjectPreviewUrl = ctx.host.projects?.find(candidate => candidate.id === project.id)?.previewUrl
            ?? project.previewUrl;
        return {
            projectId: project.id,
            projectCwd: ctx.host.projectsService.getProjectCwd(project),
            bootstrapRoot: descriptor ? resolveWorkspaceHostFsPath(descriptor.rootUri) : undefined,
            dependenciesInstalled: descriptor?.nodeModulesPresent === true,
            phase: bootstrap?.phase ?? 'idle',
            previewUrl: bootstrap?.previewUrl,
            fallbackPreviewUrls: resolveComposerFallbackPreviewUrls(ctx.host.transcriptLastConv, adoptedProjectPreviewUrl, window.location.origin),
        };
}

export function clearComposerPreviewHealthTimerExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
        if (ctx.composerPreviewHealthTimer !== undefined) {
            window.clearTimeout(ctx.composerPreviewHealthTimer);
            ctx.composerPreviewHealthTimer = undefined;
        }
}

export function scheduleComposerPreviewHealthCheckExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, projectId: string,
        delayMs: number = COMPOSER_PREVIEW_HEALTH_INTERVAL_MS): void {
        ctx.clearComposerPreviewHealthTimer();
        ctx.composerPreviewHealthTimer = window.setTimeout(() => {
            ctx.composerPreviewHealthTimer = undefined;
            ctx.runComposerPreviewHealthCheck(projectId);
        }, delayMs);
}

/**
 * Periodic tick: re-verifies the candidate only. It deliberately does NOT re-render the composer
 * activity stack — the probe callback refreshes it when the verified preview actually changed, so an
 * idle Work Hub no longer churns the composer DOM (which dismissed open Mode/Agent pickers).
 */
export function runComposerPreviewHealthCheckExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, projectId: string): void {
        const project = ctx.host.transcriptComposerProject;
        if (project?.id !== projectId || !ctx.host.transcriptComposerHost?.isConnected) {
            return;
        }
        if (!isTranscriptDocumentVisible()) {
            ctx.resumeComposerPreviewProbeWhenVisible(projectId);
            return;
        }
        ctx.composerPreviewLastCheckedAt = 0;
        const candidate = resolveComposerPreviewCandidate(ctx.resolveComposerPreviewRuntime(project));
        const hadVerified = ctx.verifiedComposerPreview?.projectId === projectId;
        ctx.syncComposerPreviewAvailability(project, candidate);
        if (!candidate && hadVerified) {
            ctx.refreshComposerActivityStack();
        }
}

/** Hidden tab: no probes; one `visibilitychange` listener resumes the health check when shown. */
export function resumeComposerPreviewProbeWhenVisibleExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, projectId: string): void {
        ctx.clearComposerPreviewHealthTimer();
        if (ctx.composerPreviewVisibilityDispose || typeof document === 'undefined') {
            return;
        }
        const onVisibilityChange = (): void => {
            if (!isTranscriptDocumentVisible()) {
                return;
            }
            ctx.composerPreviewVisibilityDispose?.();
            ctx.runComposerPreviewHealthCheck(projectId);
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        ctx.composerPreviewVisibilityDispose = () => {
            document.removeEventListener('visibilitychange', onVisibilityChange);
            ctx.composerPreviewVisibilityDispose = undefined;
        };
}

export function syncComposerPreviewAvailabilityExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry, candidate: string | undefined): void {
        if (!candidate) {
            ctx.clearComposerPreviewHealthTimer();
            ctx.composerPreviewVisibilityDispose?.();
            ctx.composerPreviewProbeCandidate = undefined;
            ctx.composerPreviewProbeFailures = 0;
            ctx.composerPreviewNextProbeAt = 0;
            if (ctx.verifiedComposerPreview?.projectId === project.id) {
                ctx.verifiedComposerPreview = undefined;
            }
            return;
        }
        if (ctx.composerPreviewProbeCandidate !== candidate) {
            // A new candidate (preview started, project switched) is verified right away.
            ctx.composerPreviewProbeCandidate = candidate;
            ctx.composerPreviewProbeFailures = 0;
            ctx.composerPreviewNextProbeAt = 0;
        }
        const runtime = ctx.resolveComposerPreviewRuntime(project);
        const verified = ctx.verifiedComposerPreview?.projectId === project.id
            ? resolveVerifiedComposerPreviewUrl(runtime, ctx.verifiedComposerPreview.url, undefined, ctx.verifiedComposerPreview.candidate)
            : undefined;
        if (verified && Date.now() - ctx.composerPreviewLastCheckedAt < COMPOSER_PREVIEW_HEALTH_INTERVAL_MS) {
            if (ctx.composerPreviewHealthTimer === undefined) {
                ctx.scheduleComposerPreviewHealthCheck(project.id);
            }
            return;
        }
        if (ctx.composerPreviewProbeInFlight) {
            return;
        }
        // Failed-probe backoff gates EVERY caller: activity refreshes, mounts and SSE ticks all land
        // here, and previously each re-probed an unverified (dead) port immediately.
        if (Date.now() < ctx.composerPreviewNextProbeAt) {
            return;
        }
        if (!isTranscriptDocumentVisible()) {
            ctx.resumeComposerPreviewProbeWhenVisible(project.id);
            return;
        }
        // Identity preview URLs (`/qaap-preview/<id>/`) carry no port — verify them through the
        // identity probe instead of silently bailing, or the "Open preview" pill can never appear
        // for identity-proxied apps (the "started the app but nothing to click" failure).
        const port = extractDevPreviewPortFromUrl(candidate);
        const identityId = port === undefined
            ? extractTranscriptPreviewId(candidate, window.location.origin)
            : undefined;
        if (port === undefined && !identityId) {
            return;
        }
        const probePromise = port !== undefined
            ? probeQaapDevPreviewPort(port)
            : probeQaapIdentityPreview(identityId!);
        ctx.composerPreviewProbeInFlight = probePromise.then(async probe => {
            ctx.composerPreviewLastCheckedAt = Date.now();
            const currentProject = ctx.host.transcriptComposerProject;
            const stillCurrent = currentProject?.id === project.id
                && resolveComposerPreviewCandidate(ctx.resolveComposerPreviewRuntime(currentProject));
            const summary = ctx.host.transcriptComposerSummary;
            const projectCwd = ctx.host.projectsService?.getProjectCwd?.(project) ?? summary?.cwd;
            const threadRoot = resolveThreadPreviewRoot(summary, projectCwd);
            // A bare-port probe (e.g. from "port 8080" in agent text) can answer ready for another
            // project or worktree on the same port. Verify the claim belongs to this scope so we
            // never adopt a foreign preview or poll it every 5 s.
            const probeReady = probe.ready
                && (port === undefined || transcriptPreviewProbeBelongsToScope(probe, {
                    conversationId: summary?.id,
                    root: threadRoot,
                }));
            let adopted = false;
            if (!probeReady && stillCurrent) {
                // The candidate claim may have been superseded by a newer run (retry, second
                // tab, backend restart) — its identity probe then 403s although the project has
                // a live preview. Adopting the successor refreshes `bootstrap.previewUrl`, so
                // the re-sync below verifies the live claim instead of dropping the pill.
                adopted = await ctx.host.projectBootstrap?.reconcileSupersededPreviewClaim()
                    .catch(() => false) === true;
                if (adopted && ctx.host.transcriptComposerProject?.id === project.id) {
                    ctx.composerPreviewLastCheckedAt = 0;
                    window.setTimeout(() => {
                        if (ctx.host.transcriptComposerProject?.id === project.id) {
                            ctx.refreshComposerActivityStack();
                        }
                    }, 0);
                }
            }
            const next = probeReady && stillCurrent
                ? { projectId: project.id, url: probe.previewUrl, candidate, verifiedAt: Date.now() }
                : undefined;
            const turnSince = ctx.composerPreviewFreshAfter ?? ctx.composerAgentWorkingSince;
            // A verification taken after the current turn began flips "View Preview" on even when
            // the URL is unchanged, so it must re-render.
            const becameFreshForTurn = !!next && turnSince !== undefined
                && next.verifiedAt >= turnSince
                && (ctx.verifiedComposerPreview?.verifiedAt ?? 0) < turnSince;
            const shouldWriteVerified = stillCurrent || ctx.verifiedComposerPreview?.projectId === project.id;
            const changed = shouldWriteVerified && (ctx.verifiedComposerPreview?.projectId !== next?.projectId
                || ctx.verifiedComposerPreview?.url !== next?.url
                || becameFreshForTurn);
            if (shouldWriteVerified) {
                ctx.verifiedComposerPreview = next;
            }
            if (ctx.composerPreviewProbeCandidate === candidate) {
                if (probeReady || adopted) {
                    // An adopted successor claim is re-verified immediately by the refresh above.
                    ctx.composerPreviewProbeFailures = 0;
                    ctx.composerPreviewNextProbeAt = 0;
                } else if (stillCurrent) {
                    ctx.composerPreviewProbeFailures += 1;
                    ctx.composerPreviewNextProbeAt = Date.now() + composerPreviewProbeBackoffMs(ctx.composerPreviewProbeFailures);
                }
            }
            const latestProject = ctx.host.transcriptComposerProject;
            const startupActive = !!latestProject && latestProject.id === project.id && isComposerPreviewStartupActive(
                ctx.resolveComposerPreviewRuntime(latestProject),
                {
                    previewRequestActive: !!ctx.host.transcriptPreviewRequestRunning || !!ctx.host.transcriptPreviewRequestPending,
                    agentWorking: ctx.isTranscriptStickyComposerAgentWorking(),
                },
            );
            if (stillCurrent && probeReady) {
                ctx.scheduleComposerPreviewHealthCheck(project.id);
            } else if (stillCurrent && startupActive) {
                // A preview is coming up: keep checking, backing off 2 s → 30 s while it is not ready.
                ctx.scheduleComposerPreviewHealthCheck(project.id, composerPreviewProbeBackoffMs(ctx.composerPreviewProbeFailures));
            } else {
                // Nothing is starting (e.g. a port announced in an old turn): no periodic probe.
                // Later activity refreshes re-verify, still gated by the backoff above.
                ctx.clearComposerPreviewHealthTimer();
            }
            if (changed) {
                ctx.refreshComposerActivityStack();
            }
        }).finally(() => {
            ctx.composerPreviewProbeInFlight = undefined;
            // If the user switched tasks or projects while this probe was in flight, verify the
            // newly mounted project right away instead of leaving it stuck on "Starting preview…".
            const activeProject = ctx.host.transcriptComposerProject;
            if (activeProject && (activeProject.id !== project.id || !ctx.verifiedComposerPreview)) {
                const activeCandidate = resolveComposerPreviewCandidate(ctx.resolveComposerPreviewRuntime(activeProject));
                if (activeCandidate && activeCandidate !== candidate) {
                    ctx.syncComposerPreviewAvailability(activeProject, activeCandidate);
                }
            }
        });
}

export async function openComposerPreviewExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, projectId: string): Promise<void> {
        // The "View Preview" chip only renders after a backend probe verified this exact project's URL.
        // Open the Preview drawer and mount the iframe synchronously in frame 0 while the live claim
        // re-verifies in the background (swapping seamlessly if rotated, or falling back if stopped).
        const optimisticUrl = ctx.verifiedComposerPreview?.projectId === projectId
            ? ctx.verifiedComposerPreview.url
            : undefined;
        const openProject = ctx.host.transcriptOpenProject;
        const summary = ctx.host.transcriptComposerSummary ?? ctx.host.transcriptOpenSummary;
        let optimisticallyOpened = false;
        if (optimisticUrl && openProject?.id === projectId && summary) {
            const latestProject = { ...openProject, previewUrl: optimisticUrl };
            ctx.host.transcriptPreviewSuppressedByUser = false;
            ctx.host.transcriptPreviewRequestPending = false;
            ctx.host.transcriptPreviewRequestRunning = false;
            ctx.host.transcriptOpenProject = latestProject;
            ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === latestProject.id
                ? { ...candidate, previewUrl: optimisticUrl }
                : candidate);
            ctx.host.transcriptSurfacesUi?.stageTranscriptPreviewReadyUrl?.(
                normalizeQaapPreviewConversationId(summary.id),
                optimisticUrl,
            );
            ctx.host.executionSurfaceTabsUi.selectTranscriptTab('preview', latestProject, summary);
            optimisticallyOpened = true;
        }
        const opened = await openCurrentComposerPreview(
            projectId,
            () => {
                const current = ctx.host.transcriptComposerProject;
                return current ? ctx.resolveComposerPreviewRuntime(current) : undefined;
            },
            target => target.previewId !== undefined
                ? probeQaapIdentityPreview(target.previewId)
                : probeQaapDevPreviewPort(target.port!),
            url => ctx.host.transcriptOpenProject?.id === projectId
                ? ctx.host.transcriptMessagesUi.openTranscriptPreviewUrlFromLink(url, {
                    preverified: true,
                    alreadyRevealed: optimisticallyOpened && url === optimisticUrl,
                })
                : Promise.resolve(false),
            undefined,
            () => fetchQaapCurrentDevPreview(
                [projectId],
                (ctx.host.transcriptComposerSummary ?? ctx.host.transcriptOpenSummary)?.id,
            ),
        );
        if (!opened) {
            // A URL the backend just verified as ready must not dead-end in a silent no-op (the
            // transcript surface can lack an open summary right after a reload). Route through the
            // bootstrap opener: its qaap-bootstrap-preview-opened event surfaces the hub Preview
            // tab, and the IDE surface gets the mini-browser widget as before. Keep the pill.
            //
            // ONLY when the active bootstrap actually belongs to this project: the bootstrap is
            // scoped to the active workspace, so falling back while another project's transcript
            // is open would surface (and record) the WRONG app's preview — observed live as an
            // empty repo getting another project's previewUrl persisted onto its hub session.
            const bootstrap = ctx.host.projectBootstrap;
            const project = ctx.host.transcriptComposerProject;
            const ownsBootstrap = !!project
                && project.id === projectId
                && !!resolveComposerPreviewCandidate(ctx.resolveComposerPreviewRuntime(project));
            const snapshot = bootstrap?.getStateSnapshot();
            // Only a real preview URL may be focused: without one the mini-browser opens blank on
            // "Enter a URL". A project Qaap cannot run gets the explanation instead.
            if (bootstrap && ownsBootstrap && snapshot?.previewUrl) {
                await bootstrap.focusPreview();
                return;
            }
            if (snapshot && !snapshot.descriptor && snapshot.missingDescriptorHint) {
                MobileSnackbar.show(snapshot.missingDescriptorHint, { kind: 'warning', duration: 8000 });
                return;
            }
            ctx.verifiedComposerPreview = undefined;
            ctx.composerPreviewLastCheckedAt = 0;
            ctx.refreshComposerActivityStack();
        }
}

export function syncTranscriptComposerQuickActionsVisibilityExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, host: HTMLElement,
        summary: QaapAgentConversationSummaryDTO,): void {
        const current = ctx.host.transcriptLastConv?.id === summary.id
            ? ctx.host.transcriptLastConv
            : ctx.host.transcriptLiveUi.peekCachedOpenTranscript(summary.id);
        const conv = current ?? {
            id: summary.id,
            cwd: summary.cwd,
            agentId: summary.agentId,
            title: summary.title,
            status: summary.status,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            messages: [],
            ...(summary.origin ? { origin: summary.origin } : {}),
        };
        // Once this project's preview is verified the composer offers View Preview: the quick-action
        // "Starting preview…" chip must go with it, even while the request flags are still set (they
        // are only cleared when the Preview surface mounts, which left both chips side by side).
        const project = ctx.host.transcriptComposerProject;
        const previewVerified = !!project && ctx.verifiedComposerPreview?.projectId === project.id;
        applyTranscriptComposerQuickActionsMode(host, resolveTranscriptComposerQuickActionsMode(
            conv,
            current,
            (!!ctx.host.transcriptPreviewRequestRunning || !!ctx.host.transcriptPreviewRequestPending) && !previewVerified,
        ));
}

export async function onTranscriptComposerAttachExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
        anchor: HTMLElement,): Promise<void> {
        if (!ctx.host.pickContextVariable) {
            return;
        }
        const uploadTargetDir = ctx.resolveComposerUploadTargetDir(project);
        const variables = await ctx.host.pickContextVariable(
            anchor,
            ctx.host.stickyComposerContextUi.createTranscriptComposerAttachHandlers(uploadTargetDir),
        );
        if (variables.length === 0) {
            return;
        }
        for (const request of variables) {
            ctx.host.transcriptComposerContext.push(createComposerContextEntry(request));
        }
        ctx.remountTranscriptStickyComposer();
}

export function resolveComposerUploadTargetDirExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry): URI | undefined {
        if (project.uri) {
            return project.uri;
        }
        const cwd = ctx.host.projectsService.getProjectCwd(project);
        return cwd ? new URI().withScheme('file').withPath(cwd) : undefined;
}

export function resolveTranscriptContextUsageTargetExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,): {
        readonly summary?: QaapAgentConversationSummaryDTO;
        readonly chatModel?: ChatModel;
        readonly full?: QaapAgentConversationDTO;
    } {
        if (summary.source === 'theia-chat') {
            const chatModel = ctx.resolveTranscriptTheiaChatModel(summary);
            return chatModel ? { chatModel } : {};
        }
        const live = ctx.host.conversations?.findSummaryById(summary.id) ?? summary;
        if (ctx.host.transcriptLastConv?.id === summary.id) {
            const effectiveStatus = resolveTranscriptEffectiveStatus(ctx.host.transcriptLastConv);
            return {
                summary: { ...live, status: effectiveStatus },
                full: ctx.host.transcriptLastConv,
            };
        }
        return { summary: live };
}

export function resolveTranscriptTheiaChatModelExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO): ChatModel | undefined {
        if (summary.source !== 'theia-chat' || !summary.sessionId || !ctx.host.chatService) {
            return undefined;
        }
        return ctx.host.chatService.getSession(summary.sessionId)?.model;
}

export function enqueueTranscriptFollowUpExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, conversationId: string,
        entry: TranscriptFollowUpEntry,): boolean {
        const ok =ctx.host.transcriptFollowUpQueue.enqueue(conversationId, entry);
        if (!ok) {
            MobileSnackbar.show(
                nls.localize(
                    'qaap/mobileProjects/transcriptFollowUpQueueFull',
                    'Queue is full ({0} messages). Wait for the agent to finish.',
                    String(MAX_TRANSCRIPT_FOLLOW_UP_QUEUE),
                ),
                { kind: 'warning', duration: 2800 },
            );
            return false;
        }
        // A queued message is shown in the transcript only: no snackbar above the composer.
        return true;
}

export function resolveComposerActivityFilesForStackExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, _project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        conv: QaapAgentConversationDTO | undefined,): {
        readonly files: StickyComposerChangedFileView[];
        readonly stats?: { readonly added: number; readonly removed: number };
        readonly statsScope?: 'turn' | 'task';
        readonly statsBaselineCommit?: string;
    } {
        const activityFiles = ctx.host.transcriptMessagesUi.resolveComposerActivityFiles(conv, summary);
        if (!ctx.hasComposerFileActivity(conv)) {
            return { files: [] };
        }
        const gitFiles = ctx.composerActivityGitFilesByConversationId.get(summary.id);
        const selection = selectComposerPillChanges(
            gitFiles,
            ctx.composerChangesResolvedByConversationId.has(summary.id),
            ctx.composerCleanTreeByConversationId.has(summary.id),
        );
        // Persist clean/resolved only when the git snapshot confirms there is nothing left. The
        // transcript permanently records agent edits, so a later snapshot invalidation would
        // otherwise fall through to transcript-derived stats and resurrect stale controls.
        if (selection.resolved) {
            ctx.composerChangesResolvedByConversationId.add(summary.id);
        } else {
            ctx.composerChangesResolvedByConversationId.delete(summary.id);
        }
        if (selection.clean) {
            ctx.composerCleanTreeByConversationId.add(summary.id);
        } else {
            ctx.composerCleanTreeByConversationId.delete(summary.id);
        }
        if (selection.hidden) {
            return { files: [] };
        }
        if (selection.files) {
            // Stats summed from the files are the task total when the list is measured against the baseline;
            // otherwise they describe the whole worktree and carry no turn or task label.
            const fromFiles = selection.files.length > 0;
            const taskTotal = fromFiles && !!summary.baselineCommit;
            return {
                files: selection.files,
                stats: ctx.resolveChangedFilesStats(selection.files, activityFiles.stats),
                statsScope: fromFiles ? (taskTotal ? 'task' : undefined) : activityFiles.statsScope,
                statsBaselineCommit: taskTotal ? summary.baselineCommit : activityFiles.statsBaselineCommit,
            };
        }
        return activityFiles;
}

export function hasComposerFileActivityExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, conv: QaapAgentConversationDTO | undefined): boolean {
        const transcriptEvidence = ctx.host.transcriptMessagesUi.resolveComposerActivityFiles(conv, undefined, { allTurns: true });
        return ctx.hasComposerAgentActivity(transcriptEvidence)
            || ctx.host.transcriptMessagesUi.hasComposerFileChangeToolCalls(conv);
}

export function shouldRefetchComposerGitSnapshotExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summaryId: string,
        conv: QaapAgentConversationDTO | undefined,): boolean {
        if (!ctx.composerActivityGitFilesByConversationId.has(summaryId)) {
            return true;
        }
        const cached = ctx.composerActivityGitFilesByConversationId.get(summaryId);
        if (!cached || cached.length > 0) {
            return false;
        }
        // Empty snapshot: if the resolved or clean latch is set the tree was intentionally
        // cleared by an explicit user action (Accept staged all / Discard cleaned the tree).
        // Do NOT delete + re-fetch here — that creates a gap where the snapshot is undefined
        // while clearStaleComposerGitLatches is still wiping the latches, which lets
        // transcript-derived evidence resurface the Changes pill until the fetch resolves.
        if (ctx.composerChangesResolvedByConversationId.has(summaryId)
            || ctx.composerCleanTreeByConversationId.has(summaryId)) {
            return false;
        }
        return ctx.hasComposerFileActivity(conv);
}

export function hasComposerCommittableChangesFromGitExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO): boolean {
        const gitFiles = ctx.composerActivityGitFilesByConversationId.get(summary.id);
        if (gitFiles) {
            return gitFiles.length > 0;
        }
        return !ctx.composerCleanTreeByConversationId.has(summary.id);
}

export function hasComposerAgentActivityExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, activityFiles: {
        readonly files: readonly StickyComposerChangedFileView[];
        readonly stats?: { readonly added: number; readonly removed: number };
    }): boolean {
        return hasComposerAgentActivityHelper(activityFiles);
}

export function resolveChangedFilesStatsExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, files: readonly StickyComposerChangedFileView[],
        fallback?: { readonly added: number; readonly removed: number },): { readonly added: number; readonly removed: number } | undefined {
        return resolveChangedFilesStatsHelper(files, fallback);
}

/**
 * Repository root the composer's Changes pill, Keep/Undo and Approve & Commit act on. A backend task's own
 * `cwd` wins over the project card: a task isolated in a git worktree is listed under its source project's
 * card, so the card's root is the main checkout. Using it committed the main checkout's unrelated dirt
 * instead of the task's changes (prod, 1 Dec 2026).
 */
export function resolveComposerWorkspaceRootExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,): string | undefined {
        const projectCwd = ctx.host.projectsService.getProjectCwd(project);
        return resolveTranscriptWorkspaceCwd({ summary, projectCwd }) ?? projectCwd ?? summary.cwd;
}

export async function fetchWorkspaceChangedFilesExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,): Promise<StickyComposerChangedFileView[]> {
        const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
        if (!cwd) {
            return [];
        }
        const fetchChanges = (base: string | undefined) => fetch(
            `${QAAP_GIT_REVIEW_API_PATH}/changes?root=${encodeURIComponent(cwd)}${base ? `&baseCommit=${encodeURIComponent(base)}` : ''}`,
            { credentials: 'include' },
        );
        // Always check the real HEAD-relative working tree first so already-committed changes
        // (clean working tree after Approve & Commit) never keep the Changes or Commit pills alive,
        // and staged flags remain accurate after Accept.
        const workingResponse = await fetchChanges(undefined);
        if (!workingResponse.ok) {
            throw new Error(`git changes request failed (${workingResponse.status})`);
        }
        const workingBody = await workingResponse.json() as { files?: QaapGitChangedFile[] };
        const workingFiles = workingBody.files ?? [];
        if (workingFiles.length === 0) {
            return [];
        }
        // Advanced by every composer task commit, so already committed work stops listing as task changes.
        const baseCommit = resolveComposerTaskBaseline(summary, ctx.host.transcriptLastConv);
        if (!baseCommit) {
            return workingFiles.map(file => ctx.mapGitChangedFileToComposerView(file));
        }
        // When a task baseline exists and uncommitted changes are present, scope to files this task
        // touched (excluding pre-task dirt), keep live task totals in sync, and preserve each file's
        // real working-tree `staged` flag.
        const baselineResponse = await fetchChanges(baseCommit);
        if (!baselineResponse.ok) {
            return workingFiles.map(file => ctx.mapGitChangedFileToComposerView(file));
        }
        const baselineBody = await baselineResponse.json() as { files?: QaapGitChangedFile[] };
        const taskFiles = baselineBody.files ?? [];
        QaapLiveTaskDiff.publish(baseCommit, QaapLiveTaskDiff.sum(taskFiles));
        const workingByPath = new Map(workingFiles.map(file => [file.path, file]));
        const pendingTaskFiles: QaapGitChangedFile[] = [];
        for (const file of taskFiles) {
            const working = workingByPath.get(file.path);
            if (working) {
                pendingTaskFiles.push({ ...file, staged: working.staged });
            }
        }
        return pendingTaskFiles.map(file => ctx.mapGitChangedFileToComposerView(file));
}
