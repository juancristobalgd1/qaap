import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
// Extracted from mobile-projects-transcript-sticky-composer-ui.ts

import { readComposerGitChanges } from './qaap-composer-git-changes';
import { isTaskPullRequestFinished } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { resolveComposerModelAfterFallback } from './qaap-composer-model-after-fallback';
import { qaapPreviewNewVersionNotices } from '@theia/qaap-transcript/lib/browser/qaap-preview-new-version';
import { nls } from '@theia/core/lib/common/nls';
import { evaluateVerifyCommitReadiness, invalidateVerifyWorkspaceSnapshots } from '@theia/qaap-diff-review/lib/common/qaap-verify-commit-readiness';
import { confirmVerifyCommitReadiness } from '@theia/qaap-diff-review/lib/browser/qaap-verify-commit-confirm';
import { pushAndCreateQaapPullRequest, pushToQaapTaskPullRequest, type QaapPublishCommittedWork } from '@theia/qaap-diff-review/lib/browser/qaap-git-push-pull-request';
import { ensureTranscriptDevPreview } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { ConfirmDialog } from '@theia/core/lib/browser';
import {
    hasPendingTaskPullRequestCommits,
    isLastTurnCancelled,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { type ComposerGitActionDisplayMetadata } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import { buildGitCommitActionDisplayMetadata, type QaapGitCommitActionFacts } from '@theia/qaap-shared-core/lib/common/qaap-git-commit-action-record';
import { resolveThreadPreviewRoot, resolveThreadPreviewWorktree } from '@theia/qaap-shared-core/lib/common/qaap-thread-preview-root';
import { formatCommitFeedback } from '@theia/qaap-diff-review/lib/common/qaap-commit-feedback';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { showWorkHubInputDialog } from '@theia/qaap-mobile-shell/lib/browser/qaap-work-hub-dialog';
import {
    QAAP_GIT_REVIEW_API_PATH,
    type QaapGitChangesResponse, type QaapGitPrReadiness,
    type QaapGitCommitWorkflowAction,
    type QaapGitPushDestination,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { conversationEverRequestedDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { buildStickyComposerChangesPillFingerprint, type StickyComposerActivityStackOptions } from './qaap-sticky-composer-activity-stack';
import {
    isStickyComposerPushCreatePrOffered,
    isStickyComposerPushCreatePrStateStale,
    readStickyComposerPushCreatePrState,
    type StickyComposerPushCreatePrState,
} from './qaap-sticky-composer-push-create-pr';
import { resolveTranscriptComposerCloudMoveExtracted, resolveTranscriptTaskPrConsentExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import {
    composerConversationInvolvesPreview,
    resolveComposerPreviewCandidate,
    resolveComposerPreviewChipVisibility,
    isComposerPreviewBootingForProject,
    resolveVerifiedComposerPreviewUrl,
} from './qaap-composer-preview-action';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';
import { clearQaapPreviewDismissedByUser } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';
import { isLastAgentTurnReviewRejected } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { rememberComposerTaskBaseline, resolveComposerTaskBaseline } from '../common/qaap-composer-task-baseline';

export async function runComposerGitFileActionExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    endpoint: 'stage' | 'discard',
    files: readonly StickyComposerChangedFileView[],): Promise<void> {
    const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
    if (!cwd || files.length === 0) {
        return;
    }
    for (const file of files) {
        const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ root: cwd, file: file.path }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `${endpoint} failed (${response.status})`);
        }
    }
}

export async function syncComposerGitSnapshotExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<StickyComposerChangedFileView[]> {
    const files = await ctx.fetchWorkspaceChangedFiles(project, summary);
    ctx.composerActivityGitFilesByConversationId.set(summary.id, files);
    return files;
}

export async function undoAllComposerChangedFilesExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    if (ctx.composerChangedFilesBulkBusy) {
        return;
    }
    const confirmed = await new ConfirmDialog({
        title: nls.localize('qaap/mobileProjects/stickyComposerDiscardAllTitle', 'Discard changes'),
        msg: nls.localize(
            'qaap/mobileProjects/stickyComposerDiscardAllMsg',
            'Discard all pending changes? This cannot be undone.',
        ),
        ok: nls.localize('qaap/mobileProjects/stickyComposerDiscardAllConfirm', 'Discard'),
        cancel: nls.localize('qaap/mobileProjects/parallelCancel', 'Back'),
    }).open();
    if (!confirmed) {
        return;
    }
    ctx.composerChangedFilesBulkBusy = true;
    ctx.refreshComposerActivityStack();
    try {
        const files = await ctx.fetchWorkspaceChangedFiles(project, summary);
        if (files.length === 0) {
            return;
        }
        await ctx.runComposerGitFileAction(project, summary, 'discard', files);
        await ctx.syncComposerGitSnapshot(project, summary);
        ctx.refreshComposerActivityStack();
        MobileSnackbar.show(
            nls.localize('qaap/mobileProjects/stickyComposerUndoAllDone', 'All changes discarded'),
            { kind: 'success', duration: 1800 },
        );
    } catch {
        MobileSnackbar.show(
            nls.localize('qaap/mobileProjects/stickyComposerUndoAllFailed', 'Could not discard all changes'),
            { kind: 'warning', duration: 2800 },
        );
    } finally {
        ctx.composerChangedFilesBulkBusy = false;
        ctx.refreshComposerActivityStack();
    }
}

export async function refreshComposerActivityGitFilesIfNeededExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    conv: QaapAgentConversationDTO | undefined,
    activityFiles: {
        readonly files: readonly StickyComposerChangedFileView[];
        readonly stats?: { readonly added: number; readonly removed: number };
        readonly statsScope?: 'turn' | 'task';
        readonly statsBaselineCommit?: string;
    },): Promise<void> {
    if (!ctx.isComposerBackgroundWorkAllowed()) {
        return;
    }
    if (!ctx.shouldRefetchComposerGitSnapshot(summary.id, conv)) {
        return;
    }
    if (ctx.composerActivityGitFilesByConversationId.has(summary.id)) {
        ctx.composerActivityGitFilesByConversationId.delete(summary.id);
    }
    // Skip the repo-wide git snapshot until the agent has actually edited files here.
    // Tool-call evidence alone must count: some agent CLIs (e.g. opencode/QAIQ) report
    // Edit/Write tool calls without parseable paths or diff stats, leaving activityFiles
    // empty even though the agent did change files — same gate as the pill itself.
    if (!ctx.hasComposerAgentActivity(activityFiles)
        && !ctx.host.transcriptMessagesUi.hasComposerFileChangeToolCalls(conv)) {
        return;
    }
    const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
    if (!cwd) {
        return;
    }
    try {
        const response = await readComposerGitChanges(`${QAAP_GIT_REVIEW_API_PATH}/changes?root=${encodeURIComponent(cwd)}`);
        if (!response.ok) {
            return;
        }
        const files = response.files.map(file => ctx.mapGitChangedFileToComposerView(file));
        // While the agent is still running, an empty snapshot usually means the edit hasn't
        // landed on disk yet — don't latch a false "clean tree" for the Changes row.
        if (files.length === 0 && conv?.status === 'streaming') {
            return;
        }
        ctx.composerActivityGitFilesByConversationId.set(summary.id, files);
        if (ctx.host.transcriptComposerSummary?.id !== summary.id) {
            return;
        }
        if (buildStickyComposerChangesPillFingerprint(ctx.buildTranscriptComposerActivityOptions(project, summary))
            === ctx.lastComposerChangesPillFingerprint) {
            return;
        }
        ctx.refreshComposerActivityStack();
    } catch {
        // Git review is optional — composer still shows aggregate diff stats.
    }
}

/** Contexts already repainting their activity row when a preview gets (or loses) a newer version. */
const previewNewVersionSubscribers = new WeakSet<MobileProjectsTranscriptStickyComposerUiContext>();

function subscribeToPreviewNewVersion(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
    if (previewNewVersionSubscribers.has(ctx)) {
        return;
    }
    previewNewVersionSubscribers.add(ctx);
    qaapPreviewNewVersionNotices.onDidChange(() => ctx.refreshComposerActivityStack());
}

/** Contexts already listening for the tab being shown again (one listener each, as for the preview). */
const tabVisibleSubscribers = new WeakSet<MobileProjectsTranscriptStickyComposerUiContext>();

function subscribeToTabVisible(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
    if (tabVisibleSubscribers.has(ctx) || typeof document === 'undefined') {
        return;
    }
    tabVisibleSubscribers.add(ctx);
    document.addEventListener('visibilitychange', () => {
        const summary = ctx.host.transcriptComposerSummary;
        if (!summary || document.visibilityState !== 'visible') {
            return;
        }
        // Commits, pushes or PRs made while the tab was away: read again, keeping the button meanwhile so it does not flash.
        const shown = ctx.composerPushCreatePrStateByConversationId.get(summary.id);
        invalidateComposerPushCreatePrState(ctx, summary.id);
        if (shown) {
            ctx.composerPushCreatePrStateByConversationId.set(summary.id, { ...shown, readAt: undefined });
        }
        ctx.refreshComposerActivityStack();
    });
}

/** Bumped by every invalidation: a `/changes` read started before it must not store its answer. */
const composerPushCreatePrGenerationByConversationId = new Map<string, number>();

function composerPushCreatePrGeneration(conversationId: string): number {
    return composerPushCreatePrGenerationByConversationId.get(conversationId) ?? 0;
}

/** Forgets what was read for a conversation's publish action; a read still in flight is discarded when it lands. */
function invalidateComposerPushCreatePrState(ctx: MobileProjectsTranscriptStickyComposerUiContext, conversationId: string): void {
    composerPushCreatePrGenerationByConversationId.set(conversationId, composerPushCreatePrGeneration(conversationId) + 1);
    ctx.composerPushCreatePrStateByConversationId.delete(conversationId);
}

export function buildTranscriptComposerActivityOptionsExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): StickyComposerActivityStackOptions {
    subscribeToPreviewNewVersion(ctx);
    subscribeToTabVisible(ctx);
    const conv = ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined;
    const modelAfterFallback = resolveComposerModelAfterFallback(conv?.messages, ctx.host.transcriptComposerAgentModel);
    if (modelAfterFallback) {
        // The turn now runs on the fallback model; show it. Remount outside this options pass.
        ctx.host.transcriptComposerAgentModel = modelAfterFallback;
        window.setTimeout(() => ctx.remountTranscriptStickyComposer(), 0);
    }
    const activityFiles = ctx.resolveComposerActivityFilesForStack(project, summary, conv);
    void ctx.refreshComposerActivityGitFilesIfNeeded(project, summary, conv, activityFiles);
    const latestProject = resolveLatestComposerProject(ctx, project);
    const agentWorking = ctx.isTranscriptStickyComposerAgentWorking();
    if (agentWorking) {
        ctx.composerAgentWorkingSince ??= Date.now();
        ctx.composerAgentTurnEndedAt = undefined;
    } else {
        if (ctx.composerAgentWorkingSince !== undefined) {
            // The turn just ended: whatever the preview did meanwhile (crashed, was stopped with the
            // turn), re-verify now instead of trusting the probe cached while it ran.
            ctx.composerAgentTurnEndedAt = Date.now();
            ctx.composerPreviewLastCheckedAt = 0;
            ctx.composerPreviewNextProbeAt = 0;
            // The turn may have committed or pushed: read the publish state again in this same pass.
            invalidateComposerPushCreatePrState(ctx, summary.id);
        }
        ctx.composerAgentWorkingSince = undefined;
    }
    void ctx.refreshComposerPushCreatePrStateIfNeeded(latestProject, summary);
    // After a cancelled or failed turn only a verification taken once it ended may offer the preview.
    const turnEndedBadly = !agentWorking && !!conv && (conv.status === 'failed' || isLastTurnCancelled(conv));
    ctx.composerPreviewFreshAfter = agentWorking
        ? ctx.composerAgentWorkingSince
        : turnEndedBadly ? (ctx.composerAgentTurnEndedAt ?? conv?.updatedAt) : undefined;
    // Everything below is gated on the agent having actually edited files in THIS conversation.
    // A fresh/idle conversation has no activity and no git snapshot, so the whole row stays gone.
    const hasFileActivity = ctx.hasComposerFileActivity(conv);
    const hasCommittableChanges = hasFileActivity && ctx.hasComposerCommittableChangesFromGit(summary);
    const interactionModeId = ctx.host.transcriptComposerModeId
        ?? conv?.interactionModeId
        ?? summary.interactionModeId;
    const previewRuntime = ctx.resolveComposerPreviewRuntime(project);
    const previewCandidate = resolveComposerPreviewCandidate(previewRuntime);
    ctx.syncComposerPreviewAvailability(project, previewCandidate);
    const verifiedPreviewUrl = ctx.verifiedComposerPreview?.projectId === project.id
        ? resolveVerifiedComposerPreviewUrl(previewRuntime, ctx.verifiedComposerPreview.url, undefined, ctx.verifiedComposerPreview.candidate)
        : undefined;
    // Once the live preview URL is verified, stale request flags (which only clear when the Preview
    // surface mounts) must not trap the composer pill on "Starting preview…".
    const previewRequestActive = (!!ctx.host.transcriptPreviewRequestRunning || !!ctx.host.transcriptPreviewRequestPending)
        && !verifiedPreviewUrl;
    const previewStarting = previewRequestActive
        || isComposerPreviewBootingForProject(previewRuntime, !!verifiedPreviewUrl);
    const previewChips = resolveComposerPreviewChipVisibility({
        previewStarting,
        previewVerified: !!verifiedPreviewUrl,
        agentWorking,
        agentWorkingSince: ctx.composerAgentWorkingSince,
        requireVerifiedAfter: ctx.composerPreviewFreshAfter,
        verifiedAt: ctx.verifiedComposerPreview?.verifiedAt,
    });
    return {
        changedFiles: activityFiles.files,
        diffStats: activityFiles.stats,
        diffStatsScope: activityFiles.statsScope,
        diffStatsBaselineCommit: activityFiles.statsBaselineCommit,
        hasFileActivity,
        previewInConversation: composerConversationInvolvesPreview(conv, window.location.origin),
        previewRequested: !agentWorking && !!conv && conversationEverRequestedDevPreview(conv),
        hasCommittableChanges,
        hideApproveCommit: interactionModeId === 'plan',
        filesExpanded: ctx.peekTranscriptComposerChangedFilesExpanded(summary.id),
        onFilesExpandedChange: expanded => { ctx.setTranscriptComposerChangedFilesExpanded(summary.id, expanded); },
        agentWorking,
        onReview: () => {
            ctx.host.executionSurfaceTabsUi.selectTranscriptTab('review', project, summary);
        },
        onRunApp: () => {
            void ctx.launchComposerDevPreview(project, summary);
        },
        previewStarting,
        onStopPreview: previewStarting && ctx.host.transcriptSurfacesUi?.stopTranscriptPreview
            ? () => ctx.host.transcriptSurfacesUi?.stopTranscriptPreview?.(project, summary)
            : undefined,
        onOpenPreview: previewChips.showViewPreview
            ? () => {
                if (qaapPreviewNewVersionNotices.has(summary.id)) {
                    qaapPreviewNewVersionNotices.reloadNow(summary.id);
                }
                void ctx.openComposerPreview(project.id);
            }
            : undefined,
        previewHasNewVersion: previewChips.showViewPreview && qaapPreviewNewVersionNotices.has(summary.id),
        onUndoAll: () => { void ctx.undoAllComposerChangedFiles(project, summary); },
        changedFilesBulkBusy: ctx.composerChangedFilesBulkBusy,
        onCommitAction: (ctx.host.commitMessageAi || ctx.host.quickInputService)
            ? action => { void ctx.runComposerCommitAction(project, summary, action); }
            : undefined,
        commitBusy: ctx.composerCommitBusy || ctx.composerChangedFilesBulkBusy,
        cloudMove: resolveTranscriptComposerCloudMoveExtracted(ctx, agentWorking),
        pushCreatePr: resolveComposerPushCreatePrHandlerExtracted(ctx, latestProject, summary, agentWorking),
        onCreatePullRequest: resolveComposerCreatePullRequestExtracted(ctx, latestProject, summary),
    };
}

/** The composer keeps the project card it was mounted with, often from before the project list loaded; this is its current one. */
export function resolveLatestComposerProject(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry): MobileProjectEntry {
    const uri = project.uri?.toString();
    return ctx.host.projects?.find(candidate => candidate.id === project.id || (!!uri && candidate.uri?.toString() === uri)) ?? project;
}

/**
 * "Create PR" in the Changes menu, or `undefined` where there is nothing to open: a local project, or work whose pull
 * request is open already (its later commits go to the same one). A finished task publishes through its own flow,
 * which writes the evidence and is watched; anything else is committed, pushed and opened from here.
 */
export function resolveComposerCreatePullRequestExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO): (() => void) | undefined {
    const latest = ctx.host.conversations?.findSummaryById(summary.id) ?? summary;
    if (!project.github || latest.linkedPullRequest?.state === 'open' || latest.taskPullRequest?.number && !isTaskPullRequestFinished(latest.taskPullRequest)) {
        return undefined;
    }
    const consent = resolveTranscriptTaskPrConsentExtracted(ctx);
    return consent
        ? () => { consent.allow('task').catch(() => undefined); }
        : () => { void ctx.runComposerCommitAction(project, summary, 'commit-create-pr'); };
}

/**
 * The publish action of the activity row ("Create PR", or "Push to #12"), or `undefined` while it must stay hidden: a
 * running turn may still commit, and a dirty tree or a non-GitHub project keeps the existing commit menu.
 */
export function resolveComposerPushCreatePrHandlerExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO, agentWorking: boolean,): QaapPublishCommittedWork | undefined {
    const state = ctx.composerPushCreatePrStateByConversationId.get(summary.id);
    return state?.clean ? resolvePublishCommittedWorkExtracted(ctx, project, summary, agentWorking, state) : undefined;
}

/**
 * What publishes the task's committed work, or `undefined` where there is nothing to publish: a running turn, a local
 * project, or a branch without new commits. With a pull request open, only commits it does not have yet are offered: for one
 * the task opened by itself, what the user committed between turns. Shared by the composer row and Changes.
 */
export function resolvePublishCommittedWorkExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO, agentWorking: boolean, readiness: Pick<QaapGitPrReadiness, 'canCreatePr' | 'pushed'>,): QaapPublishCommittedWork | undefined {
    const taskPullNumber = summary.taskPullRequest?.number;
    if (!agentWorking && project.github && taskPullNumber && !isTaskPullRequestFinished(summary.taskPullRequest)) {
        return ctx.composerPushCreatePrStateByConversationId.get(summary.id)?.taskCommitsPending ? publishCommittedWork(ctx, summary.id,
            nls.localize('qaap/mobileProjects/pushToPullRequest', 'Push to #{0}', String(taskPullNumber)), () => pushToQaapTaskPullRequest(summary.id, taskPullNumber)) : undefined;
    }
    if (agentWorking || !isStickyComposerPushCreatePrOffered(!!project.github, { clean: true, canCreatePr: readiness.canCreatePr }) || taskPullNumber
        || (summary.taskPullRequestEnabled !== false && summary.taskPullRequest?.state === 'awaiting-consent')) {
        return undefined;
    }
    const linked = summary.linkedPullRequest;
    const open = linked?.state === 'open' ? linked : undefined;
    if (open && (!open.number || open.branch !== readiness.pushed?.branch || !readiness.pushed?.unpushedCount)) {
        return undefined;
    }
    const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
    return cwd ? publishCommittedWork(ctx, summary.id, open ? nls.localize('qaap/mobileProjects/pushToPullRequest', 'Push to #{0}', String(open.number))
        : nls.localize('qaap/mobileProjects/createPullRequest', 'Create PR'), () => pushAndCreateQaapPullRequest(cwd, summary.id),
        open ? undefined : () => pushAndCreateQaapPullRequest(cwd, summary.id, undefined, { draft: true })) : undefined;
}

function publishCommittedWork(ctx: MobileProjectsTranscriptStickyComposerUiContext, conversationId: string, label: string, push: () => Promise<unknown>,
    pushDraft?: () => Promise<unknown>): QaapPublishCommittedWork {
    const settle = (): void => {
        // What was read before the push would keep offering it for a minute.
        invalidateComposerPushCreatePrState(ctx, conversationId);
        ctx.refreshComposerActivityStack();
    };
    return {
        label,
        run: async () => {
            await push();
            settle();
        },
        ...(pushDraft ? {
            runDraft: async () => {
                await pushDraft();
                settle();
            },
        } : {}),
    };
}

/**
 * The Changes panel read the readiness of the task on screen. When it differs from what the composer holds (the branch
 * moved ahead or was pushed), the composer reads it again; an identical answer does nothing, so nothing loops.
 */
export function reconcileComposerPublishReadinessExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO, readiness: QaapGitPrReadiness | undefined,): void {
    const stored = ctx.composerPushCreatePrStateByConversationId.get(summary.id);
    if (!stored) {
        return;
    }
    const differs = stored.canCreatePr !== (readiness?.canCreatePr === true)
        || stored.pushed?.branch !== readiness?.pushed?.branch
        || stored.pushed?.unpushedCount !== readiness?.pushed?.unpushedCount;
    if (!differs) {
        return;
    }
    invalidateComposerPushCreatePrState(ctx, summary.id);
    void refreshComposerPushCreatePrStateIfNeededExtracted(ctx, project, summary);
    if (ctx.host.transcriptComposerSummary?.id === summary.id) {
        ctx.refreshComposerActivityStack();
    }
}

/**
 * A `/changes` read per conversation of a GitHub project, reused for a minute, so "Push & create PR" can show for
 * a clean branch that is ahead of the default branch even when the agent edited no files in this conversation.
 * A failed read caches a hidden state for the same minute instead of retrying on every render.
 */
export async function refreshComposerPushCreatePrStateIfNeededExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO, rereadIfInvalidated = true,): Promise<void> {
    if (!project.github || !ctx.isComposerBackgroundWorkAllowed()) {
        return;
    }
    const now = Date.now();
    if (!isStickyComposerPushCreatePrStateStale(ctx.composerPushCreatePrStateByConversationId.get(summary.id), now)
        || ctx.composerPushCreatePrRequestsInFlight.has(summary.id)) {
        return;
    }
    const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
    if (!cwd) {
        return;
    }
    const generation = composerPushCreatePrGeneration(summary.id);
    let discarded = false;
    ctx.composerPushCreatePrRequestsInFlight.add(summary.id);
    try {
        const response = await fetch(
            `${QAAP_GIT_REVIEW_API_PATH}/changes?root=${encodeURIComponent(cwd)}`,
            { credentials: 'include' },
        );
        let state: StickyComposerPushCreatePrState = response.ok
            ? readStickyComposerPushCreatePrState(await response.json() as QaapGitChangesResponse, now)
            : { clean: false, canCreatePr: false, readAt: now };
        const taskPullRequest = (ctx.host.conversations?.findSummaryById(summary.id) ?? summary).taskPullRequest;
        if (state.clean && taskPullRequest?.number && !isTaskPullRequestFinished(taskPullRequest)) {
            state = { ...state, taskCommitsPending: await hasPendingTaskPullRequestCommits(summary.id) };
        }
        if (generation !== composerPushCreatePrGeneration(summary.id)) {
            // Invalidated while reading (turn ended, commit, tab shown): this answer may predate it.
            discarded = true;
        } else {
            ctx.composerPushCreatePrStateByConversationId.set(summary.id, state);
            if (ctx.host.transcriptComposerSummary?.id === summary.id) {
                ctx.refreshComposerActivityStack();
                if (state.taskCommitsPending) {
                    // The Changes panel offers it too, and read its own list before this answer.
                    ctx.host.diffReviewWidget?.update();
                }
            }
        }
    } catch {
        if (generation === composerPushCreatePrGeneration(summary.id)) {
            ctx.composerPushCreatePrStateByConversationId.set(summary.id, { clean: false, canCreatePr: false, readAt: now });
        }
    } finally {
        ctx.composerPushCreatePrRequestsInFlight.delete(summary.id);
    }
    if (discarded && rereadIfInvalidated) {
        // One more read, now that the request slot is free; it does not chain again.
        await refreshComposerPushCreatePrStateIfNeededExtracted(ctx, project, summary, false);
    }
}

export async function launchComposerDevPreviewExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary?: QaapAgentConversationSummaryDTO,): Promise<void> {
    if (!summary) {
        const projectRoot = ctx.host.projectsService.getProjectCwd(project)
            ?? ctx.host.preparedCwdByProjectId.get(project.id);
        const bootstrap = ctx.host.projectBootstrap;
        if (!projectRoot || !bootstrap) {
            MobileSnackbar.show(nls.localize(
                'qaap/mobileProjects/previewRootUnresolved',
                'Could not resolve this project\'s folder — open the project and retry.',
            ), { kind: 'warning' });
            return;
        }
        ctx.host.transcriptPreviewSuppressedByUser = false;
        clearQaapPreviewDismissedByUser(projectRoot);
        MobileSnackbar.show(nls.localize('qaap/mobileProjects/previewStarting', 'Starting preview…'), { duration: 2200 });
        try {
            await bootstrap.refreshFromProjectRoot(projectRoot, project.id);
            const readyUrl = await ensureTranscriptDevPreview(bootstrap, {
                projectId: project.id,
                workspaceRoot: projectRoot,
                skipConversationPortProbe: true,
                userInitiated: true,
            });
            if (!readyUrl) {
                const state = bootstrap.getStateSnapshot();
                // No runnable app: explain it in full (the snackbar would clip a long hint).
                const noRunnableHint = !state.descriptor ? state.missingDescriptorHint : undefined;
                MobileSnackbar.show(
                    noRunnableHint
                        ?? state.error
                        ?? nls.localize('qaap/mobileProjects/previewDidNotStart', 'Preview did not start. Check the Dev terminal and retry.'),
                    { kind: 'warning', duration: noRunnableHint ? 8000 : undefined },
                );
                return;
            }
            await bootstrap.openPreview(readyUrl, true);
        } catch (error) {
            MobileSnackbar.show(error instanceof Error ? error.message : String(error), { kind: 'warning' });
        }
        return;
    }
    if (typeof ctx.host.requestTranscriptPreview === 'function') {
        // Same launcher as header Play: managed bootstrap, nested identity URL, Stop latch.
        // Never fall through to an LLM prompt from Run app.
        await ctx.host.requestTranscriptPreview(project, summary, {
            revealPreviewTab: true,
            allowAgentFallback: false,
        });
        return;
    }
    const bootstrap = ctx.host.projectBootstrap;
    if (!bootstrap) {
        return;
    }
    const projectRoot = resolveThreadPreviewRoot(summary, ctx.host.projectsService.getProjectCwd(project)
        ?? ctx.host.preparedCwdByProjectId?.get?.(project.id)
        ?? summary.cwd);
    if (!projectRoot) {
        MobileSnackbar.show(nls.localize(
            'qaap/mobileProjects/previewRootUnresolved',
            'Could not resolve this project\'s folder — open the project and retry.',
        ), { kind: 'warning' });
        return;
    }
    ctx.host.transcriptPreviewSuppressedByUser = false;
    clearQaapPreviewDismissedByUser(projectRoot);
    ctx.host.beginTranscriptDevPreviewRequest(project, summary);
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('preview', project, summary);
    const worktreeRoot = resolveThreadPreviewWorktree(summary);
    const previewProjectId = worktreeRoot ?? project.id;
    await bootstrap.refreshFromProjectRoot(projectRoot, previewProjectId);
    const readyUrl = await ensureTranscriptDevPreview(bootstrap, {
        conversationId: summary.id,
        projectId: previewProjectId,
        workspaceRoot: projectRoot,
        skipConversationPortProbe: true,
        userInitiated: true,
    });
    if (!readyUrl) {
        void ctx.host.transcriptSurfacesUi?.discoverAndMountTranscriptPreviewIfReady?.(project, summary);
        return;
    }
    if (typeof ctx.host.transcriptSurfacesUi?.adoptReadyTranscriptPreview === 'function') {
        ctx.host.transcriptSurfacesUi.adoptReadyTranscriptPreview(project, summary, readyUrl);
        return;
    }
    const refreshed = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
    const readyProject = worktreeRoot ? refreshed : { ...refreshed, previewUrl: readyUrl };
    if (!worktreeRoot) {
        ctx.host.projects = ctx.host.projects.map(candidate => candidate.id === refreshed.id
            ? readyProject
            : candidate);
        if (ctx.host.transcriptOpenProject?.id === project.id) {
            ctx.host.transcriptOpenProject = readyProject;
        }
        void ctx.host.projectsService.recordProjectPreviewUrl(readyProject, readyUrl);
    }
    ctx.host.executionSurfaceTabsUi.selectTranscriptTab('preview', readyProject, summary);
}

export async function runComposerCommitActionExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    action: QaapGitCommitWorkflowAction,): Promise<void> {
    // The task's own root (its worktree when isolated), never the project card's main checkout.
    const cwd = ctx.resolveComposerWorkspaceRoot(project, summary);
    if (!cwd || ctx.composerCommitBusy) {
        return;
    }
    const readiness = evaluateVerifyCommitReadiness({
        checksLoading: !!ctx.host.verifyChecksLoading,
        running: !!ctx.host.verifyRunning,
        results: ctx.host.verifyResults ?? [],
    });
    const allowed = await confirmVerifyCommitReadiness(readiness, {
        onBlocked: message => MobileSnackbar.show(message, { kind: 'warning', duration: 2800 }),
    });
    if (!allowed) {
        return;
    }
    const activeConv = ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined;
    if (action === 'commit-create-pr' && isLastAgentTurnReviewRejected(activeConv)) {
        const proceed = await new ConfirmDialog({
            title: nls.localize('qaap/mobileProjects/createPrRejectedReviewTitle', 'Create PR despite rejected review?'),
            msg: nls.localize(
                'qaap/mobileProjects/createPrRejectedReviewMessage',
                'The independent review rejected this change. Fix the flagged issues before opening a pull request, or create it anyway?',
            ),
            ok: nls.localize('qaap/mobileProjects/createPrAnyway', 'Create PR anyway'),
            cancel: nls.localize('qaap/mobileProjects/parallelCancel', 'Back'),
        }).open();
        if (!proceed) {
            return;
        }
    }
    ctx.composerCommitBusy = true;
    ctx.refreshComposerActivityStack();
    try {
        // The AI writes the commit message automatically from the diff (Cursor-agents style).
        const generated = await ctx.host.commitMessageAi?.generate(cwd);
        let message = generated?.message;
        if (!message) {
            message = (await showWorkHubInputDialog({
                title: nls.localize('qaap/mobileProjects/commitMessageTitle', 'Commit message'),
                placeholder: nls.localize('qaap/mobileProjects/commitMessagePlaceholder', 'Describe your changes'),
                prompt: nls.localize('qaap/mobileProjects/commitMessagePrompt', 'Message for this commit'),
                confirmLabel: nls.localize('qaap/mobileProjects/commitConfirm', 'Commit'),
            }))?.trim();
        }
        if (!message) {
            return;
        }
        // On the default branch the server puts the commit on this new one; on any other it stays where it is.
        const branchOffDefault = generated?.branchName?.trim() || `qaap/${summary.id.slice(0, 8)}`;
        const pendingGitActionId = ctx.appendRunningGitActionToTranscript(summary, action);
        // Not the mount-time summary's baseline: an earlier commit of this task may have moved it forward.
        const taskBaseCommit = resolveComposerTaskBaseline(summary, ctx.host.transcriptLastConv);
        const postCommitWorkflow = (baseCommit: string | undefined): Promise<Response> => fetch(`${QAAP_GIT_REVIEW_API_PATH}/commit-workflow`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            // The task baseline makes the server commit only the task's changes: pre-task dirt and what the
            // user already staged stay out. Without it the server commits the whole working tree.
            body: JSON.stringify({ root: cwd, action, branchOffDefault, message, ...(baseCommit ? { baseCommit } : {}) }),
        });
        let response = await postCommitWorkflow(taskBaseCommit);
        if (response.status === 409 && taskBaseCommit) {
            // A file had uncommitted changes before the task and the task changed it too: a task-only commit cannot
            // split it. Nothing was committed. Say why and offer to commit the whole working tree instead.
            const conflict = await QaapUserFacingErrors.fromResponse(response, 'commit workflow conflict (409)');
            const commitAll = await new ConfirmDialog({
                title: nls.localize('qaap/mobileProjects/commitTaskConflictTitle', 'Commit all changes?'),
                msg: nls.localize(
                    'qaap/mobileProjects/commitTaskConflictMessage',
                    '{0}\n\nCommit every change in the working tree instead, including the changes that were there before this task?',
                    conflict.message,
                ),
                ok: nls.localize('qaap/mobileProjects/commitTaskConflictCommitAll', 'Commit all changes'),
                cancel: nls.localize('qaap/mobileProjects/parallelCancel', 'Back'),
            }).open();
            if (!commitAll) {
                throw conflict;
            }
            response = await postCommitWorkflow(undefined);
        }
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `commit workflow failed (${response.status})`);
        }
        const result = await response.json().catch(() => ({})) as {
            branch?: string;
            stat?: { files: number; insertions: number; deletions: number };
            commitHash?: string;
            commitMessage?: string;
            pushedTo?: QaapGitPushDestination;
            baseCommit?: string;
        };
        rememberComposerTaskBaseline(
            summary.id,
            result.baseCommit,
            ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv.taskBaselineCommit : undefined,
        );
        // `git add -A && git commit` leaves the tree clean — hide the Changes pill and the
        // commit buttons right away, then re-verify against the real working tree.
        invalidateVerifyWorkspaceSnapshots(ctx.host.verifyResults ?? []);
        ctx.host.diffReviewWidget?.update();
        ctx.composerActivityGitFilesByConversationId.set(summary.id, []);
        ctx.composerChangesResolvedByConversationId.add(summary.id);
        ctx.composerCleanTreeByConversationId.add(summary.id);
        // The branch moved (committed, maybe ahead of the default branch now): re-read Push & create PR state.
        invalidateComposerPushCreatePrState(ctx, summary.id);
        void ctx.syncComposerGitSnapshot(project, summary)
            .then(() => ctx.refreshComposerActivityStack())
            .catch(() => undefined);
        // "Commit" stays on this machine: say so, and offer the push + PR
        // right there (a QA round looked for the commit on GitHub and reported it missing).
        const localOnly = action === 'commit' && !result.pushedTo;
        // Pushing and opening the pull request needs the project's GitHub repository; a local project's toast has no action.
        const canPushToGithub = !!project.github;
        const createPr = action === 'commit-create-pr';
        MobileSnackbar.show(
            formatCommitFeedback(
                nls.localize('qaap/mobileProjects/stickyComposerCommitDone', 'Changes committed'),
                result.branch,
                result.stat,
                result.pushedTo,
                { localOnly },
            ),
            localOnly && canPushToGithub
                ? {
                    kind: 'success',
                    duration: 8000,
                    actionLabel: nls.localize('qaap/mobileProjects/createPullRequest', 'Create PR'),
                    onAction: () => {
                        void pushAndCreateQaapPullRequest(cwd, summary.id);
                    },
                }
                : { kind: 'success', duration: localOnly ? 5000 : 2400 },
        );
        void ctx.recordComposerGitActionInTranscript(summary, action, {
            branch: result.branch,
            stat: result.stat,
            commitHash: result.commitHash,
            commitMessage: result.commitMessage,
            status: 'completed',
            replaceMessageId: pendingGitActionId,
            baselineCommit: result.baseCommit,
        });
        if (createPr) {
            // The commit is done; the pull request reports its own progress and outcome (it never fails the commit).
            await pushAndCreateQaapPullRequest(cwd, summary.id);
        }
    } catch (error) {
        const reason = error instanceof Error && error.message
            ? error.message
            : nls.localize('qaap/mobileProjects/stickyComposerCommitFailed', 'Commit failed');
        ctx.markPendingGitActionFailed(summary, action, reason);
        void ctx.recordComposerGitActionInTranscript(summary, action, {
            status: 'failed',
            error: reason,
            replaceMessageId: ctx.pendingGitActionMessageId,
        });
        // Long enough to read: the reason is also kept on the failed card in the transcript.
        MobileSnackbar.show(reason, { kind: 'warning', duration: 8000 });
    } finally {
        ctx.pendingGitActionMessageId = undefined;
        ctx.composerCommitBusy = false;
        ctx.refreshComposerActivityStack();
    }
}

export function buildGitActionMetadataExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, action: QaapGitCommitWorkflowAction,
    status: ComposerGitActionDisplayMetadata['status'],
    options: QaapGitCommitActionFacts = {},
): ComposerGitActionDisplayMetadata {
    return buildGitCommitActionDisplayMetadata(action, status, options);
}
