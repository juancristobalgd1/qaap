import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
// Extracted from mobile-projects-transcript-sticky-composer-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { Disposable } from '@theia/core/lib/common/disposable';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    readStoredAgentModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { isQaapMainChat } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import { warmAgentTurnPath } from '@theia/qaap-shared-core/lib/common/qaap-agent-turn-warm';
import {
    agentSupportsApprovalPolicy,
    reconcileAgentApprovalPolicyId,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    reconcileAgentToolApprovalRules,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import { buildAgentsHubIdleConversationSummary, isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { consumeTaskComposerFocusRequest, focusTaskComposerOnOpen, unclaimTaskComposerFocusRequest } from './qaap-task-open-composer-focus';
import type { QaapComposerSentDraft } from '../common/qaap-composer-inline-tokens';
import { resolveComposerSubmitTarget } from '../common/qaap-composer-submit-target';
import { resolveComposerStopTarget } from '../common/qaap-composer-stop-target';
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { writeProjectComposerDraft } from '../common/qaap-project-composer-draft';
import {
    formatComposerRunPermissionsLabel,
    resolveApprovalPolicyFromConversation,
} from '../common/qaap-conversation-composer-state';
import {
    disposeComposerContextEntries,
    hasPendingComposerContextEntries,
    revokeComposerContextPreview,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { createStickyComposerImprovePromptHandler } from './qaap-composer-prompt-improve-handler';
import { showMissingProjectFolderBanner } from './mobile-projects-transcript-missing-folder-banner';
import {
    renderStickyComposerChangesPill,
    syncStickyComposerRunAppOwner,
} from './qaap-sticky-composer-activity-stack';
import { syncComposerAgentNoticeShell } from './qaap-composer-agent-notice';
import { resolveTranscriptComposerHarnessSelection, syncTranscriptPendingHarnessSwitchRow } from '@theia/qaap-transcript/lib/browser/qaap-transcript-harness-switch-row';
import {
    isIdleComposerFocusStealable,
    showRestoredComposerDraft,
} from './mobile-projects-transcript-sticky-composer-helpers';
import {
    parkWorkingControlFromAncestor,
} from './qaap-sticky-composer-working-agents-popover';
import { restoreStickyComposerTypingState, stashStickyComposerTypingState } from './qaap-sticky-composer-typing-state';
import { isTranscriptComposerHandoffLockedExtracted, isTranscriptComposerRemoteControlledExtracted, syncTranscriptCloudHandoffExtracted, syncTranscriptTaskPrConsentBannerExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import { isQaapRemoteFollowUpInFlight, resolveQaapTranscriptRemoteStatus } from './mobile-projects-transcript-sticky-composer-ui-remote';
import { describeQaapRemoteStatus } from './qaap-cloud-handoff-banner';

export async function mountTranscriptStickyComposerAsyncExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, host: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    chatHost: HTMLElement,): Promise<void> {
    const focusEligibleBeforeMount = isIdleComposerFocusStealable(document.activeElement, undefined);
    const cwd = ctx.host.projectsService.getProjectCwd(project) ?? summary.cwd;
    warmAgentTurnPath(cwd, {
        warmLiveTransport: () => ctx.host.conversations?.warmLiveTransport(),
    });
    const mountKey = `${project.id}|${summary.id}`;
    const composerStable = ctx.host.transcriptComposerMountKey === mountKey
        && ctx.host.transcriptComposerHost === host
        && host.childElementCount > 0;
    // A harness picked for the next turn shows as "Handoff pending" at the transcript tail. Picking a
    // harness remounts the composer, so every mount re-syncs the marker.
    const syncPendingHarnessSwitch = (): void => syncTranscriptPendingHarnessSwitchRow(
        chatHost,
        ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined,
        resolveTranscriptComposerHarnessSelection(ctx.host, summary.id),
    );
    // Claimed before any await below: the prefs hydration can take seconds, which must not expire the open.
    const focusOnOpen = consumeTaskComposerFocusRequest(summary.id);
    if (composerStable) {
        syncPendingHarnessSwitch();
        ctx.syncTranscriptComposerQuickActionsVisibility(host, summary);
        ctx.host.transcriptComposerSendRefresh?.();
        ctx.refreshComposerActivityStack();
        // Re-opening the task that is already mounted still is an explicit open.
        if (focusOnOpen) {
            focusTaskComposerOnOpen(host, matchesMobileNarrowViewport, summary.id);
        }
        return;
    }
    // The rebuild below drops the textarea; keep the user's focus and caret for the new one.
    stashStickyComposerTypingState(host);
    ctx.host.transcriptComposerMountKey = mountKey;
    ctx.host.transcriptComposerHost = host;
    ctx.host.transcriptComposerProject = project;
    ctx.host.transcriptComposerSummary = summary;
    ctx.host.transcriptComposerSendRefresh = undefined;
    await ctx.ensureTranscriptComposerPrefsForMount(project, summary);
    if (ctx.host.transcriptComposerHost !== host
        || ctx.host.transcriptComposerSummary?.id !== summary.id) {
        // Superseded before it finished: the mount that replaced it still owes the user the focus.
        if (focusOnOpen) {
            unclaimTaskComposerFocusRequest(summary.id);
        }
        return;
    }
    syncPendingHarnessSwitch();
    // Conversations share the project's working tree — a git snapshot cached while another
    // session was open can be stale (e.g. committed meanwhile). Refetch per (re)mount so the
    // Changes pill + commit button reflect this conversation's current pending changes.
    // Latches (resolved/clean) are intentionally preserved across mounts: they prevent a brief
    // flash of the Changes pill between the mount and the first fresh git fetch completing.
    // The latches are updated naturally by selectComposerPillChanges once the fetch returns.
    ctx.composerActivityGitFilesByConversationId.delete(summary.id);
    // Switching tasks must verify a running preview immediately rather than waiting out an earlier
    // task's failed-probe backoff.
    ctx.composerPreviewProbeFailures = 0;
    ctx.composerPreviewNextProbeAt = 0;
    ctx.host.stickyComposerContextUsageDispose.dispose();
    // Park the Working expand shell before wipe so transcript remounts cannot destroy it.
    parkWorkingControlFromAncestor(host);
    // Refresh the capture: keys typed while the preferences loaded are in the old textarea.
    stashStickyComposerTypingState(host);
    host.replaceChildren();
    ctx.syncTranscriptComposerQuickActionsVisibility(host, summary);
    const shell = document.createElement('div');
    shell.className = 'theia-mobile-projects-sticky-composer';
    shell.append(ctx.workHub.createAgentsHubQuickActionsBlock());
    const isLegacyTheiaChat = summary.source === 'theia-chat';
    const pinnedId = ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary);
    const showApprovalPolicy = !isLegacyTheiaChat && agentSupportsApprovalPolicy(pinnedId);
    if (showApprovalPolicy) {
        ctx.host.transcriptComposerApprovalPolicyId = reconcileAgentApprovalPolicyId(
            ctx.host.transcriptComposerApprovalPolicyId,
            cwd,
        );
        ctx.host.transcriptComposerToolApprovalRules = reconcileAgentToolApprovalRules(
            ctx.host.transcriptComposerApprovalPolicyId,
            cwd,
            ctx.host.transcriptComposerToolApprovalRules,
        );
    } else {
        ctx.host.transcriptComposerApprovalPolicyId = undefined;
        ctx.host.transcriptComposerToolApprovalRules = undefined;
    }
    const activityOptions = ctx.buildTranscriptComposerActivityOptions(project, summary);
    syncStickyComposerRunAppOwner(host, activityOptions);
    const submitComposerFollowUp = (draft: string, sent?: QaapComposerSentDraft, forceDeliveryMode?: 'parallel' | 'interrupt'): void => {
        // The conversation lives in Qaaq cloud (or is moving): this computer takes no turns until it is brought back.
        if (isTranscriptComposerHandoffLockedExtracted(ctx, summary)) {
            // Reached only if the lease changed between the composer's own check and here: put the text back.
            ctx.host.transcriptComposerDraft = sent?.source ?? draft;
            showRestoredComposerDraft(host, ctx.host.transcriptComposerDraft);
            syncTranscriptCloudHandoffExtracted(ctx);
            const remoteStatus = resolveQaapTranscriptRemoteStatus(ctx.host.cloudHandoff, summary.handoff);
            MobileSnackbar.show(remoteStatus
                ? describeQaapRemoteStatus(remoteStatus)
                : nls.localize('qaap/handoff/composerInQaaqCloudKept',
                    'This conversation is in Qaaq cloud. Your message was kept as a draft: copy it from the banner, or bring the conversation back.'),
            { kind: 'warning', duration: 5000 });
            return;
        }
        if (hasPendingComposerContextEntries(ctx.host.transcriptComposerContext)) {
            ctx.host.stickyComposerContextUi.notifyPendingComposerAttachments();
            return;
        }
        // Re-resolve the idle-composer target at SUBMIT time. The mount
        // closure can hold a stale project captured during boot — e.g.
        // the ephemeral workspace-container entry fabricated before the
        // projects list loaded — and an agent turn must never inherit
        // that cwd from the closure (observed live: the chip showed the
        // real project while the created conversation targeted the
        // multi-repo container).
        let submitProject = project;
        let submitSummary = summary;
        if (isAgentsHubIdleConversationSummary(summary)) {
            const fresh = ctx.workHub.resolveShellProject();
            if (fresh && fresh.id !== project.id) {
                submitProject = fresh;
                submitSummary = ctx.workHub.resolveShellSummary(fresh) ?? summary;
            }
        } else {
            // Route by the composer's LIVE target, not only the mount closure: a cleared target
            // ("New task") starts a new task, and a target moved to another summary (isolated
            // parallel child, adopted task) receives the prompt.
            const target = resolveComposerSubmitTarget(summary, ctx.host.transcriptComposerSummary);
            if (target === 'newTask') {
                submitSummary = buildAgentsHubIdleConversationSummary(cwd ?? '');
            } else if (target === 'live' && ctx.host.transcriptComposerSummary) {
                submitSummary = ctx.host.transcriptComposerSummary;
            }
        }
        void ctx.submitTranscriptComposerDraft(draft, submitProject, submitSummary, chatHost, {
            resolvedPinnedId: ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(submitProject, submitSummary),
            showApprovalPolicy,
            isLegacyTheiaChat,
            forceDeliveryMode,
            sent,
        });
    };
    const column = ctx.host.stickyComposerColumnUi.buildStickyComposerColumn({
        project,
        composerCwd: cwd,
        surface: 'task',
        agentLocked: isLegacyTheiaChat,
        changesPill: renderStickyComposerChangesPill(activityOptions),
        getContext: () => ctx.host.transcriptComposerContext,
        clearContext: () => {
            disposeComposerContextEntries(ctx.host.transcriptComposerContext);
            ctx.host.transcriptComposerContext = [];
            ctx.remountTranscriptStickyComposer();
        },
        removeContextItem: index => {
            const entry = ctx.host.transcriptComposerContext[index];
            revokeComposerContextPreview(entry);
            ctx.host.transcriptComposerContext.splice(index, 1);
            ctx.host.handleComposerContextItemRemoved(entry);
            ctx.remountTranscriptStickyComposer();
        },
        formatContextChip: item => ctx.host.stickyComposerContextUi.formatComposerContextEntry(item),
        filesExpanded: ctx.host.transcriptComposerFilesExpanded,
        onFilesExpandedChange: expanded => { ctx.host.transcriptComposerFilesExpanded = expanded; },
        getDraft: () => ctx.host.transcriptComposerDraft,
        setDraft: value => {
            ctx.host.transcriptComposerDraft = value;
            if (isAgentsHubIdleConversationSummary(summary)) {
                // Shared idle summary id — persist per project instead of per conversation.
                writeProjectComposerDraft(project.id, value);
            } else {
                ctx.schedulePersistTranscriptComposerDraft(summary.id);
            }
        },
        resolveAgentLabel: () => ctx.host.transcriptComposerUi.resolveTranscriptComposerAgentLabel(
            ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
        ),
        resolveAgentId: () => ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
        resolveAgentModel: () => ctx.host.transcriptComposerUi.resolveTranscriptComposerAgentModel(
            ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
            cwd,
        ),
        canSubmit: true,
        // In Qaaq cloud the send is refused BEFORE the composer empties its input, so the typed text stays as a draft.
        isSubmitBlocked: () => qaapStopAck.isSendBlocked(ctx.host.transcriptLastConv?.id ?? summary.id)
            || isTranscriptComposerHandoffLockedExtracted(ctx, summary)
            || isQaapRemoteFollowUpInFlight(summary.id)
            || (ctx.host.cloudHandoff?.isRemoteStopPending(summary.id) ?? false),
        // Only an unacknowledged Stop reads "Stopping…": a conversation that moved to the other side is read-only, not stopping.
        isStopPending: () => qaapStopAck.isSendBlocked(ctx.host.transcriptLastConv?.id ?? summary.id)
            || (ctx.host.cloudHandoff?.isRemoteStopPending(summary.id) ?? false),
        // A follow-up on the computer waits for its answer (up to 20 s): Send shows a spinner.
        isSendInFlight: () => isQaapRemoteFollowUpInFlight(summary.id),
        // A task on a computer: no harness hint, no Connect badge (the cloud harness is not the one that runs it).
        isRemoteControlled: () => isTranscriptComposerRemoteControlledExtracted(ctx),
        hasPendingAttachments: () => hasPendingComposerContextEntries(ctx.host.transcriptComposerContext),
        onSubmitBlocked: () => {
            // A follow-up or a Stop waiting on the computer blocks Send on purpose: say why, instead of a tap that does nothing.
            if (isQaapRemoteFollowUpInFlight(summary.id)) {
                MobileSnackbar.show(nls.localize('qaap/handoff/remote/stillAnswering',
                    'Your last message is still waiting for your computer. Send this one when it answers.'),
                { kind: 'warning', duration: 4000 });
                return;
            }
            if (ctx.host.cloudHandoff?.isRemoteStopPending(summary.id)) {
                MobileSnackbar.show(nls.localize('qaap/handoff/remote/stillStopping',
                    'Stopping the task on your computer. Send your message when it has stopped.'),
                { kind: 'warning', duration: 4000 });
                return;
            }
            if (isTranscriptComposerHandoffLockedExtracted(ctx, summary)) {
                // The lock may not have rendered yet (the lease changed while the user typed): render it now, with the
                // banner's "Copy your draft".
                syncTranscriptCloudHandoffExtracted(ctx);
                MobileSnackbar.show(nls.localize('qaap/handoff/composerInQaaqCloudKept',
                    'This conversation is in Qaaq cloud. Your message was kept as a draft: copy it from the banner, or bring the conversation back.'),
                { kind: 'warning', duration: 5000 });
                return;
            }
            if (hasPendingComposerContextEntries(ctx.host.transcriptComposerContext)) {
                ctx.host.stickyComposerContextUi.notifyPendingComposerAttachments();
            }
        },
        isStopRetryable: () => qaapStopAck.isStopRetryable(ctx.host.transcriptLastConv?.id ?? summary.id),
        onImprovePrompt: ctx.host.composerPromptImprover
            ? createStickyComposerImprovePromptHandler({
                improver: ctx.host.composerPromptImprover,
                resolveAgentId: () => ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
                resolveAgentModel: () => readStoredAgentModel(
                    cwd,
                    ctx.host.transcriptComposerUi.resolveTranscriptComposerPinnedAgentId(project, summary),
                ),
                resolveCwd: () => cwd,
            })
            : undefined,
        isAgentWorking: () => ctx.isTranscriptStickyComposerAgentWorking(),
        resolveRunPermissionsLabel: showApprovalPolicy && !isAgentsHubIdleConversationSummary(summary)
            ? () => {
                // Permissions of the RUNNING turn come from the conversation, not from the
                // composer's next-turn selection.
                const conv = ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined;
                const policyId = resolveApprovalPolicyFromConversation({
                    approvalPolicyId: conv?.approvalPolicyId ?? summary.approvalPolicyId
                        ?? ctx.host.transcriptComposerApprovalPolicyId,
                    autoApprove: conv?.autoApprove ?? summary.autoApprove,
                    cwd,
                });
                return formatComposerRunPermissionsLabel(undefined, policyId, conv?.agentId ?? summary.agentId);
            }
            : undefined,
        isAgentBeamIdle: () => ctx.isTranscriptStickyComposerAgentBeamIdle(),
        onStop: () => {
            // Re-resolve the target when the mount closure captured the idle placeholder
            // (a freshly-delegated task, or a new-chat that replaced idle→real after mount):
            // the closure summary would be `__qaap_agents_hub_idle__`, so a bare cancel hit a
            // conversation id the backend doesn't have and the Stop button did nothing. When
            // the closure already holds a REAL conversation, keep it — never re-resolve to the
            // shell's currently-selected project and cancel a different project's stream.
            let stopProject = project;
            let stopSummary = summary;
            if (isAgentsHubIdleConversationSummary(summary)) {
                stopProject = ctx.workHub.resolveShellProject() ?? project;
                stopSummary = ctx.workHub.resolveShellSummary(stopProject) ?? summary;
            }
            console.warn(`[qaap-stop] click origin=composer summary=${stopSummary.id} open=${ctx.host.transcriptLastConv?.id ?? '-'}`);
            // The open transcript decides the target: a closure captured before a conversation switch must not cancel the older one.
            const target = resolveComposerStopTarget(
                stopSummary,
                ctx.host.transcriptLastConv?.id,
                ctx.host.transcriptOpenSummary,
                isAgentsHubIdleConversationSummary(summary),
            );
            if (!target) {
                // Fail closed: no cancel is sent to a conversation the Stop does not belong to.
                console.warn(`[qaap-stop] no target: closure=${summary.id} open=${ctx.host.transcriptLastConv?.id ?? '-'}`);
                MobileSnackbar.show(nls.localize(
                    'qaap/mobileProjects/stopNoTarget',
                    'Stop is not available yet: the run it belongs to is still being created.'
                ), { kind: 'warning', duration: 3200 });
                return;
            }
            void ctx.host.onCancelConversation(stopProject, target);
        },
        onSendControlMounted: refresh => { ctx.host.transcriptComposerSendRefresh = refresh; },
        getPromptSuggestion: () => {
            // Only the conversation this composer still sends to: a cleared or moved target offers nothing.
            if (isAgentsHubIdleConversationSummary(summary)
                || resolveComposerSubmitTarget(summary, ctx.host.transcriptComposerSummary) !== 'closure') {
                return undefined;
            }
            const suggestion = ctx.host.conversations?.threadStore.getSummary(summary.id)?.promptSuggestion;
            return suggestion ? { conversationId: summary.id, suggestion } : undefined;
        },
        subscribePromptSuggestion: listener => ctx.host.conversations
            ? ctx.host.conversations.threadStore.subscribe(
                () => listener(),
                snapshot => {
                    const suggestion = snapshot.summariesById.get(summary.id)?.promptSuggestion;
                    return suggestion ? `${suggestion.taskId}\u0000${suggestion.text}` : '';
                },
                summary.id,
            )
            : Disposable.NULL,
        onAttach: anchor => { void ctx.onTranscriptComposerAttach(project, anchor); },
        onDropFiles: files => {
            ctx.host.stickyComposerContextUi.dropTranscriptComposerFiles(
                project,
                files,
                ctx.resolveComposerUploadTargetDir(project),
            );
        },
        onOpenAgentSheet: isLegacyTheiaChat
            ? () => { /* Legacy Theia chat is not agent-switchable */ }
            : anchor => { ctx.host.transcriptComposerUi.openTranscriptComposerAgentSheet(project, summary, anchor); },
        onUseAgent: !isLegacyTheiaChat
            ? agentId => { void ctx.host.transcriptComposerUi.chooseTranscriptComposerAgent(project, summary, agentId); }
            : undefined,
        onConnectAgent: !isLegacyTheiaChat && ctx.host.openAgentSignInTerminal
            ? agentId => { void ctx.host.openAgentSignInTerminal?.(agentId); }
            : undefined,
        sendLabel: nls.localize('qaap/mobileProjects/transcriptSend', 'Send'),
        onSubmit: (draft, sent) => {
            submitComposerFollowUp(draft, sent);
        },
        onSubmitParallel: (draft, sent) => {
            submitComposerFollowUp(draft, sent, 'parallel');
        },
        onSubmitInterrupt: (draft, sent) => {
            submitComposerFollowUp(draft, sent, 'interrupt');
        },
        getMentionOptions: () => ctx.host.stickyComposerContextUi.resolveComposerMentionOptions(ctx.host.transcriptComposerBackendAgents, false),
        getMentionAgentIds: () => ctx.host.transcriptComposerBackendAgents.map(agent => agent.id),
        getVariableOptions: () => ctx.host.stickyComposerContextUi.resolveComposerPullRequestOptions(ctx.host.transcriptComposerProject),
        getPullRequestState: pullRequestNumber =>
            ctx.host.stickyComposerContextUi.resolveComposerPullRequestState(ctx.host.transcriptComposerProject, pullRequestNumber),
        onOpenPullRequest: pullRequest => ctx.host.stickyComposerContextUi.openComposerPullRequest(pullRequest),
        subscribeTokenOptionsChanged: listener => ctx.host.stickyComposerContextUi.onDidChangeTokenOptions(listener),
        getSkillOptions: ctx.host.getComposerSkills
            ? () => ctx.host.stickyComposerContextUi.resolveComposerSkillOptions()
            : undefined,
        getSlashMenuSections: () => ctx.host.stickyComposerContextUi.resolveComposerSlashMenuSections(),
        onSlashAction: (actionId, prompt) => ctx.host.stickyComposerRenderUi.handleStickyComposerSlashAction(actionId, prompt),
        getInstalledMcpServerSlugs: () => ctx.host.stickyComposerRenderUi.resolveInstalledMcpServerSlugs(),
        onInstallMcpPlugin: pluginId => ctx.host.stickyComposerRenderUi.handleInstallMcpPlugin(pluginId),
        onRemoveMcpServer: slug => ctx.host.stickyComposerRenderUi.handleRemoveMcpServer(slug),
        onBrowseMcpMarketplace: () => ctx.host.stickyComposerRenderUi.handleBrowseMcpMarketplace(),
        getSkillNames: ctx.host.getComposerSkills
            ? () => ctx.host.getComposerSkills!().map(skill => skill.name)
            : undefined,
        inputPlaceholder: isAgentsHubIdleConversationSummary(summary)
            ? nls.localize('qaap/mobileProjects/stickyComposerNewTask', 'Delegate a task…')
            : isLegacyTheiaChat
                ? nls.localize('qaap/mobileProjects/transcriptLegacyTheiaPlaceholder', 'Start a new agent session…')
                : isQaapMainChat(summary)
                    ? nls.localize('qaap/mainChat/placeholder', 'Ask, or say what you need done…')
                    : nls.localize('qaap/mobileProjects/transcriptTaskPlaceholder', 'Follow up on this task…'),
        transcriptOverlay: !ctx.host.agentsHubShellActive,
    });
    if (isLegacyTheiaChat) {
        const legacyBanner = document.createElement('div');
        legacyBanner.className = 'theia-mobile-sticky-composer-legacy-banner';
        legacyBanner.textContent = nls.localize(
            'qaap/mobileProjects/transcriptLegacyTheiaBanner',
            'Legacy local chat — replies start a new cloud session.',
        );
        shell.append(legacyBanner);
    }
    shell.append(column);
    syncComposerAgentNoticeShell(shell);
    host.append(shell);
    restoreStickyComposerTypingState(host);
    syncTranscriptTaskPrConsentBannerExtracted(ctx);
    syncTranscriptCloudHandoffExtracted(ctx);
    // Missing project folder: a banner above the composer, checked after the mount so it never delays it.
    void showMissingProjectFolderBanner({
        project,
        anchor: column,
        folderExists: target => ctx.host.projectsService.projectFolderExists(target),
        stillMounted: () => ctx.host.transcriptComposerHost === host && ctx.host.transcriptComposerMountKey === mountKey,
        removeProject: ctx.host.removeTranscriptProject
            ? target => ctx.host.removeTranscriptProject?.(target)
            : undefined,
    });
    const isIdleComposer = isAgentsHubIdleConversationSummary(summary);
    ctx.agentsHubIdleComposerMounted = isIdleComposer;
    // Autofocus deterministically AFTER the frontend reaches 'ready' — the
    // boot sequence remounts the composer and shuffles focus (xterm's
    // hidden helper textarea, shell activation) at unpredictable times, so
    // timing heuristics lose. Every idle mount during the boot window
    // re-arms this; the ready-await plus the focus check at focus time
    // ensure exactly one deliberate focus that nothing later steals back.
    if (isIdleComposer && focusEligibleBeforeMount && Date.now() < ctx.idleComposerAutofocusDeadline) {
        // Paint the composer in its focused shape from the start (context tray tucked away) rather
        // than sliding the tray out when the deferred focus lands: on a phone the Work Hub mounts
        // seconds before 'ready' while the backend wakes, and the boot replica shows it focused.
        const card = host.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-card');
        card?.classList.add('theia-mod-input-expanded');
        const releaseExpandedShape = (textarea: HTMLTextAreaElement | null): void => {
            if (card && document.activeElement !== textarea) {
                card.classList.remove('theia-mod-input-expanded');
            }
        };
        void (ctx.host.whenFrontendReady?.() ?? Promise.resolve()).then(() => {
            window.requestAnimationFrame(() => {
                const textarea = host.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
                if (!textarea || !textarea.isConnected || textarea.disabled) {
                    releaseExpandedShape(textarea);
                    return;
                }
                if (!isIdleComposerFocusStealable(document.activeElement, textarea)) {
                    releaseExpandedShape(textarea);
                    return;
                }
                textarea.focus();
                // Late boot stragglers can still steal this focus back to
                // <body> moments later — defend it for a short window.
                ctx.scheduleIdleComposerFocusRetention(textarea);
            });
        });
    }
    ctx.syncTranscriptComposerQuickActionsVisibility(host, summary);
    ctx.host.updateWorkingPillChrome();
    ctx.syncComposerActivityFingerprint(summary, project);
    if (ctx.host.transcriptLastConv?.id === summary.id) {
        ctx.host.transcriptLiveUi.syncTranscriptPendingApproval(ctx.host.transcriptLastConv);
    }
    // Only the mount right after the user opened this task focuses it (see qaap-task-open-composer-focus.ts);
    // a background remount finds no request and leaves the focus alone.
    if (focusOnOpen) {
        focusTaskComposerOnOpen(host, matchesMobileNarrowViewport, summary.id);
    }
}
