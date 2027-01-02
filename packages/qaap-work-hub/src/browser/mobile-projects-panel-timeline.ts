import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';
import { optimisticStreamingSummary, QaapDirtyWorkspaceCancelledError } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
// Extracted from mobile-projects-panel.ts

import { nls } from '@theia/core/lib/common/nls';
import { AIVariableResolutionRequest, GenericCapabilitySelections } from '@theia/ai-core';
import { ChatSession } from '@theia/ai-chat';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import {
    MobileProjectEntry,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    isAgentsHubIdleConversationSummary,
} from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import {
    QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveAgentConnectionFlow } from '@theia/qaap-shared-core/lib/common/qaap-agent-tui-command';
import { invalidateAgentModelsCache, invalidateAgentTaskListAllCache, writeStoredAgent } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    selectFallbackHarnessForFailedTurn,
    type QaapFallbackHarnessChoice,
} from '@theia/qaap-shared-core/lib/common/qaap-harness-handoff-fallback';
import { readComposerAgentCatalogSession } from '@theia/qaap-composer/lib/browser/composer-agent-catalog-session-cache';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { openAgentLoginDialogInBackground } from './qaap-agent-login-background';
import { isConversationError } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-artifacts-helpers';
import {
    revokeComposerContextPreview,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import {
    findPreviewFeedbackEntryIndex,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import {
    type MobileWorkHubInboxItem,
} from './mobile-work-hub-inbox';

export function removeExternalPreviewFeedbackChipExtracted(ctx: MobileProjectsPanelContext, dedupeKey: string): void {
    const useTranscript = ctx.resolveActiveComposerContextTarget() === 'transcript';
    const entries = useTranscript
        ? ctx.transcriptController.state.transcriptComposerContext
        : ctx.stickyComposerContext;
    const existingIndex = findPreviewFeedbackEntryIndex(entries, dedupeKey);
    if (existingIndex < 0) {
        return;
    }
    const [removed] = entries.splice(existingIndex, 1);
    revokeComposerContextPreview(removed);
    if (useTranscript) {
        ctx.transcriptStickyComposerUi.remountTranscriptStickyComposer();
    } else {
        ctx.stickyComposerRenderUi.renderStickyComposer();
    }
}

export async function submitExternalComposerPromptExtracted(ctx: MobileProjectsPanelContext, draft: string,
    options: {
        readonly agentId?: string;
        readonly agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel;
    } = {},): Promise<boolean> {
    const text = draft.trim();
    if (!text) {
        return false;
    }
    const project = ctx.resolveExternalComposerProject();
    if (!project) {
        return false;
    }
    const selectedAgentId = options.agentId
        ?? ctx.stickyComposerAgentsUi.resolveStickyComposerPinnedAgentId(project);
    const agentModel = options.agentModel
        ?? ctx.stickyComposerAgentsUi.resolveStickyComposerAgentModel(selectedAgentId, project);
    await ctx.submitBackgroundAgentTask(project, text, {
        forceVps: true,
        openConversation: true,
        selectedAgentId,
        ...(agentModel ? { agentModel } : {}),
    });
    return true;
}

export function pickAgentAndSubmitExternalPromptExtracted(ctx: MobileProjectsPanelContext, draft: string,
    options: {
        readonly title?: string;
        readonly intro?: string;
        readonly anchor?: HTMLElement;
    } = {},): boolean {
    const text = draft.trim();
    if (!text) {
        return false;
    }
    const project = ctx.resolveExternalComposerProject();
    if (!project) {
        return false;
    }
    ctx.stickyComposerSheetsUi.openExternalAgentPickerForSubmit(project, text, options);
    return true;
}

export function resolveExternalComposerProjectExtracted(ctx: MobileProjectsPanelContext): MobileProjectEntry | undefined {
    return ctx.transcriptController.state.transcriptOpenProject
        ?? ctx.transcriptController.state.transcriptComposerProject
        ?? ctx.resolveAgentsHubShellProject()
        ?? ctx.projects.find(entry => ctx.projectsService.getProjectCwd(entry))
        ?? ctx.projects[0];
}

export async function createProjectChatSessionExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    cwd: string,
    draft: string,
    options: {
        forceVps?: boolean;
        selectedAgentId?: string;
        modeId?: string;
        autoApprove?: boolean;
        approvalPolicyId?: string;
        toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
        capabilityOverrides?: Record<string, boolean>;
        genericCapabilitySelections?: GenericCapabilitySelections;
        variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>;
        pluginIds?: readonly string[];
        agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel;
        latencyMarks?: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapPostConversationMessageOptions['latencyMarks'];
    },): Promise<import('@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts').QaapProjectChatSessionCreated> {
    // A transcript "new task" shares the same dirty-tree decision as the New task panel. A cancel throws so the
    // transcript keeps its draft and does not report a failure.
    const created = await ctx.backgroundTaskUi.createWithDirtyWorkspaceDecision(project, cwd, draft, options);
    if (!created) {
        throw new QaapDirtyWorkspaceCancelledError();
    }
    return created;
}

export function seedTranscriptOptimisticSubmitExtracted(ctx: MobileProjectsPanelContext, summary: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapAgentConversationSummaryDTO,
    outbound: string,
    agentId?: string,
    imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[], pluginIds?: readonly string[],): void {
    ctx.agentsHubInlineUi.seedTranscriptOptimisticSubmit(summary, outbound, agentId, imagePreviews, pluginIds);
}

export function shouldUseTheiaCoderExtracted(ctx: MobileProjectsPanelContext, content: string,
    selectedAgentId?: string,
    options: { forceVps?: boolean; isLegacyTheiaChat?: boolean } = {},): boolean {
    return ctx.backgroundTaskUi.shouldUseTheiaCoder(content, selectedAgentId, options);
}

export async function selectBackendConversationAgentExtracted(ctx: MobileProjectsPanelContext, cwd: string,
    prompt: string,
    selectedAgentId?: string,
    conversationAgentId?: string,): Promise<string> {
    return ctx.backgroundTaskUi.selectBackendConversationAgent(cwd, prompt, selectedAgentId, conversationAgentId);
}

export async function submitTranscriptViaBackendConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    content: string,
    options: {
        selectedAgentId?: string;
        modeId?: string;
        autoApprove?: boolean;
        approvalPolicyId?: string;
        toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
        capabilityOverrides?: Record<string, boolean>;
        genericCapabilitySelections?: GenericCapabilitySelections;
        variables?: AIVariableResolutionRequest[];
        pluginIds?: readonly string[];
        widget?: AIChatInputWidget;
        agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel;
        imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[];
        /** Run beside the open turn instead of taking the conversation over. */
        parallel?: boolean;
    } = {},): Promise<boolean> {
    return ctx.transcriptSubmitUi.submitTranscriptViaBackendConversation(project, summary, content, options);
}

export function collectAgentsHubRecentItemsExtracted(ctx: MobileProjectsPanelContext, projects: MobileProjectEntry[],
    limit?: number,
    scopeProject?: MobileProjectEntry,): Array<{ project: MobileProjectEntry; summary: QaapAgentConversationSummaryDTO }> {
    return ctx.tasksHubUi.collectAgentsHubRecentItems(projects, limit, scopeProject);
}

export async function refreshInboxPullRequestsExtracted(ctx: MobileProjectsPanelContext, projects: MobileProjectEntry[] | undefined = undefined,
    force = false,): Promise<void> {
    return ctx.inboxPrUi.refreshInboxPullRequests(
        projects ?? ctx.hubQueryUi.projectsForCurrentHubList(),
        force,
    );
}

export async function onForkConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    return ctx.conversationActionsUi.onForkConversation(project, summary);
}

export async function onRenameConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    return ctx.conversationActionsUi.onRenameConversation(project, summary);
}

export async function onSetConversationPriorityExtracted(ctx: MobileProjectsPanelContext, summary: QaapAgentConversationSummaryDTO,
    priority: boolean,): Promise<void> {
    return ctx.conversationActionsUi.onSetConversationPriority(summary, priority);
}

export async function onSetConversationPausedExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    paused: boolean,): Promise<void> {
    return ctx.conversationActionsUi.onSetConversationPaused(project, summary, paused);
}

export async function onSetConversationAutoApproveExtracted(ctx: MobileProjectsPanelContext, summary: QaapAgentConversationSummaryDTO,
    autoApprove: boolean,): Promise<void> {
    return ctx.conversationActionsUi.onSetConversationAutoApprove(summary, autoApprove);
}

export function onCancelConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): void {
    ctx.conversationActionsUi.onCancelConversation(project, summary);
}

export async function onRetryConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    return ctx.conversationActionsUi.onRetryConversation(project, summary);
}

export function cancelOpenTranscriptStreamExtracted(ctx: MobileProjectsPanelContext): void {
    let project = ctx.transcriptController.state.transcriptOpenProject;
    let summary = ctx.transcriptController.state.transcriptOpenSummary;
    if (!project || !summary) {
        // No transcript sheet is open — the conversation is showing in the
        // Agents Hub inline shell instead (the default surface). Cancel
        // that one; a bare sheet-state check silently no-ops there.
        project = ctx.resolveAgentsHubShellProject();
        summary = project ? ctx.resolveAgentsHubShellSummary(project) : undefined;
    }
    console.warn(`[qaap-stop] click origin=transcript-open summary=${summary?.id ?? '-'} open=${ctx.transcriptController.state.transcriptOpenSummary?.id ?? '-'}`);
    if (project && summary) {
        ctx.onCancelConversation(project, summary);
    }
}

export function retryOpenTranscriptConversationExtracted(ctx: MobileProjectsPanelContext): void {
    let project = ctx.transcriptController.state.transcriptOpenProject;
    let summary = ctx.transcriptController.state.transcriptOpenSummary;
    if (!project || !summary) {
        project = ctx.resolveAgentsHubShellProject();
        summary = project ? ctx.resolveAgentsHubShellSummary(project) : undefined;
    }
    if (project && summary) {
        void ctx.onRetryConversation(project, summary);
    }
}

export function retryOpenTranscriptStreamExtracted(ctx: MobileProjectsPanelContext): void {
    let project = ctx.transcriptController.state.transcriptOpenProject;
    let summary = ctx.transcriptController.state.transcriptOpenSummary;
    if (!project || !summary) {
        // Mirror cancelOpenTranscriptStream: no transcript sheet is open means the
        // conversation is showing in the Agents Hub inline shell (the default surface).
        // A bare sheet-state check silently no-ops there — which left the timeout card's
        // "Retry" dead in the inline shell.
        project = ctx.resolveAgentsHubShellProject();
        summary = project ? ctx.resolveAgentsHubShellSummary(project) : undefined;
    }
    if (!project || !summary || isAgentsHubIdleConversationSummary(summary)) {
        // Nothing real to retry (no live conversation yet, or it ended between the
        // watchdog and the click) — never seed a phantom {...idle, streaming} snapshot.
        return;
    }
    if (summary.status === 'streaming') {
        // The user pressed Retry on a stalled turn: really re-run it (the server stops the
        // stuck run and waits for its process to exit first). The silent auto-resync of the
        // stall watchdog keeps refetching on its own and is not routed through here.
        void ctx.conversationActionsUi.onRetryConversation(project, summary, { force: true });
        return;
    }
    ctx.transcriptLiveUi.applyOptimisticStreamTimeoutRetry(summary);
    const latest = ctx.conversations?.findSummaryById(summary.id);
    ctx.conversations?.recordSnapshot(optimisticStreamingSummary(latest ?? summary));
    ctx.renderList();
    void ctx.transcriptLiveUi.resyncOpenTranscriptStreamAfterTimeout(project, summary);
}

export function retryOpenFailedConversationTaskExtracted(ctx: MobileProjectsPanelContext): void {
    const project = ctx.transcriptController.state.transcriptOpenProject;
    const summary = ctx.transcriptController.state.transcriptOpenSummary;
    const conversation = ctx.transcriptController.state.transcriptLastConv;
    if (!project || !summary || (!isConversationError(conversation) && summary.status !== 'failed')) {
        return;
    }
    void ctx.onRetryConversation(project, summary);
}

export function resolveFallbackHarnessForOpenConversationExtracted(
    ctx: MobileProjectsPanelContext,
    failedAgentId?: string,
): QaapFallbackHarnessChoice | undefined {
    const loaded = ctx.stickyComposerAgentsUi.getLoadedStickyComposerAgents();
    const agents = loaded.length > 0 ? loaded : readComposerAgentCatalogSession();
    const resolvedFailedId = failedAgentId?.trim()
        || ctx.transcriptController.state.transcriptLastConv?.agentId
        || ctx.transcriptController.state.transcriptOpenSummary?.agentId;
    return selectFallbackHarnessForFailedTurn({
        failedAgentId: resolvedFailedId,
        agents,
        disabledHarnessIds: new Set(ctx.stickyComposerAgentsUi.getDisabledHarnessIds()),
    });
}

export async function continueOpenFailedConversationWithHarnessExtracted(
    ctx: MobileProjectsPanelContext,
    targetAgentId: string,
): Promise<void> {
    const normalizedAgentId = targetAgentId.trim();
    if (!normalizedAgentId) {
        return;
    }
    let project = ctx.transcriptController.state.transcriptOpenProject;
    let summary = ctx.transcriptController.state.transcriptOpenSummary;
    if (!project || !summary) {
        project = ctx.resolveAgentsHubShellProject();
        summary = project ? ctx.resolveAgentsHubShellSummary(project) : undefined;
    }
    const conversation = ctx.transcriptController.state.transcriptLastConv;
    if (!project || !summary || isAgentsHubIdleConversationSummary(summary)) {
        return;
    }
    if (!isConversationError(conversation) && summary.status !== 'failed') {
        return;
    }
    const cwd = ctx.projectsService.getProjectCwd(project)
        ?? ctx.preparedCwdByProjectId.get(project.id)
        ?? summary.cwd;
    // Resolve the target harness's stored model before pinning `stickyComposerPinnedAgentId`
    // so an unset stored model can never inherit the failed harness's `stickyComposerAgentModel`.
    const agentModel = ctx.stickyComposerAgentsUi.resolveStickyComposerAgentModel(normalizedAgentId, project, cwd);
    ctx.stickyComposerPinnedAgentId = normalizedAgentId;
    ctx.stickyComposerAgentModel = agentModel;
    writeStoredAgent(cwd, normalizedAgentId);
    if (!agentModel && cwd) {
        void ctx.stickyComposerAgentsUi.ensureStickyComposerAgentModel(normalizedAgentId, cwd).then(() => {
            ctx.stickyComposerRenderUi.renderStickyComposer();
        });
    }
    ctx.stickyComposerRenderUi.renderStickyComposer();
    // The open conversation has its own composer: without this it kept the failed agent and sent the next message to it.
    // Not awaited: the agent changes at once, and looking up its model must not delay the turn.
    ctx.transcriptComposerUi.chooseTranscriptComposerAgent(project, summary, normalizedAgentId).catch(error =>
        console.warn('[qaap-composer] could not finish switching the agent of the conversation:', error));
    await ctx.conversationActionsUi.onRetryConversation(project, summary, {
        agentId: normalizedAgentId,
        ...(agentModel ? { agentModel } : {}),
    });
}

export function openAgentSignInTerminalExtracted(ctx: MobileProjectsPanelContext, agentId?: string, requestedProject?: MobileProjectEntry): void {
    const state = ctx.transcriptController.state;
    const stateProject = state.transcriptOpenProject ?? state.transcriptComposerProject;
    const project = requestedProject ?? stateProject;
    let summary = requestedProject && stateProject?.id !== requestedProject.id
        ? undefined
        : state.transcriptOpenSummary ?? state.transcriptComposerSummary;
    const resolvedAgentId = agentId?.trim()
        || summary?.agentId
        || state.transcriptLastConv?.agentId;
    if (!resolvedAgentId) {
        return;
    }
    const connectionKind = resolveAgentConnectionFlow(resolvedAgentId).kind;
    // Pi's `/login` runs in the same hidden terminal as a CLI login (`tui-login`).
    if (connectionKind !== 'cli-login' && connectionKind !== 'tui-login') {
        // Settings, tenant-terminal and policy routes need no workspace: the dialog shows the
        // action or instructions immediately instead of a spinner.
        void openAgentLoginDialogInBackground(ctx, project, summary, resolvedAgentId, () => refreshAfterAgentSignIn(ctx, project, resolvedAgentId));
        return;
    }
    // Without a project or prepared cwd the dialog still opens and says what is missing (or
    // resolves the cwd itself): a Connect click must never do nothing.
    const cwd = project ? ctx.projectsService.getProjectCwd(project) ?? ctx.preparedCwdByProjectId.get(project.id) : undefined;
    if (!summary && project && cwd) {
        const now = Date.now();
        summary = {
            id: `qaap-agent-login:${project.id}:${resolvedAgentId}`,
            source: 'qaap-agent',
            cwd,
            agentId: resolvedAgentId,
            title: nls.localize(
                'qaap/agentLogin/connectTitle',
                'Connect {0}',
                resolveAgentDisplayLabel(resolvedAgentId),
            ),
            status: 'idle',
            createdAt: now,
            updatedAt: now,
            messageCount: 0,
        } satisfies QaapAgentConversationSummaryDTO;
    }
    void openAgentLoginDialogInBackground(
        ctx,
        project,
        summary,
        resolvedAgentId,
        () => refreshAfterAgentSignIn(ctx, project, resolvedAgentId),
    );
}

/**
 * Reloads what a finished sign-in changed: the cached agent list and models are dropped, the sticky composer and an
 * open conversation reload their catalogs. Resolves true when the harness now reads as connected. Every sign-in
 * flow (CLI terminal, Settings, tenant terminal, policy) ends here, so none of them keeps a stale Pro lock.
 */
export async function refreshAfterAgentSignIn(
    ctx: MobileProjectsPanelContext,
    project: MobileProjectEntry | undefined,
    agentId: string,
): Promise<boolean> {
    if (!project) {
        return false;
    }
    // The sign-in changed the backend's agent state: drop the cached catalogs before reloading them.
    invalidateAgentTaskListAllCache();
    invalidateAgentModelsCache();
    const refreshed = await ctx.stickyComposerAgentsUi?.refreshStickyComposerAgents?.(project, { forceRefresh: true, refreshAgent: agentId });
    // An open conversation draws its composer from its own catalog; the forced probe above
    // already refreshed the backend state, so a plain reload is enough here.
    await ctx.transcriptComposerUi?.refreshTranscriptComposerAgents?.(project);
    ctx.stickyComposerRenderUi?.renderStickyComposer?.();
    return refreshed === true && ctx.stickyComposerAgentsUi?.isAgentConnected?.(agentId) === true;
}

export async function onDeleteConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    return ctx.conversationActionsUi.onDeleteConversation(project, summary);
}

export async function onArchiveConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    return ctx.conversationActionsUi.onArchiveConversation(project, summary);
}

export function collectChatHubGroupsExtracted(ctx: MobileProjectsPanelContext, projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; summaries: QaapAgentConversationSummaryDTO[] }> {
    return ctx.workHubInboxUi.collectChatHubGroups(projects);
}

export function collectTasksInboxGroupsExtracted(ctx: MobileProjectsPanelContext, projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; items: MobileWorkHubInboxItem[] }> {
    return ctx.workHubInboxUi.collectTasksInboxGroups(projects);
}

export function collectReviewGroupsExtracted(ctx: MobileProjectsPanelContext, projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; items: MobileWorkHubInboxItem[] }> {
    return ctx.workHubInboxUi.collectReviewGroups(projects);
}

export function createInboxProjectGroupExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    items: MobileWorkHubInboxItem[],): HTMLElement {
    return ctx.workHubInboxUi.createInboxProjectGroup(project, items);
}

export async function getOrRestoreProjectChatSessionExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<ChatSession | undefined> {
    return ctx.theiaChatSessionUi.getOrRestoreProjectChatSession(project, summary);
}

export async function forkTheiaConversationExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<ChatSession | undefined> {
    return ctx.theiaChatSessionUi.forkTheiaConversation(project, summary);
}

export async function mountTranscriptChatInputExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    host: HTMLElement,
    submit: (content: string, modeId?: string, capabilityOverrides?: Record<string, boolean>,
        genericCapabilitySelections?: GenericCapabilitySelections, widget?: AIChatInputWidget) => Promise<void>,): Promise<void> {
    return ctx.theiaChatSessionUi.mountTranscriptChatInput(project, summary, host, submit);
}

export async function openInlineTranscriptExtracted(ctx: MobileProjectsPanelContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    await ctx.openAgentsHubInlineTranscript(project, summary);
}

export function refreshHubChromeExtracted(ctx: MobileProjectsPanelContext): void {
    ctx.renderHeader();
    ctx.renderSubtitle();
    ctx.renderList();
}

export function renderIdleSubmitOptimisticExtracted(ctx: MobileProjectsPanelContext, chatHost: HTMLElement,
    summary: QaapAgentConversationSummaryDTO,
    draft: string,
    selectedAgentId: string,
    imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[],
    contentOverride?: string, pluginIds?: readonly string[],): void {
    ctx.renderAgentsHubIdleSubmitOptimistic(chatHost, summary, draft, selectedAgentId, imagePreviews, contentOverride, pluginIds);
}

export function patchWorkHubConversationRowInPlaceExtracted(ctx: MobileProjectsPanelContext, conversationId: string): void {
    const summary = ctx.conversations?.threadStore.getSummary(conversationId);
    if (summary) {
        ctx.hubIncrementalUi.patchConversationRowInPlace(summary);
    }
}
