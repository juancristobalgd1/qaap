// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { ConfirmDialog } from '@theia/core/lib/browser';
import { SingleTextInputDialog } from '@theia/core/lib/browser/dialogs';
import { ChatRequestModel, ChatService, ChatSession } from '@theia/ai-chat';
import {
    cancelConversation,
    getConversation,
    conversationToSummary,
    deleteConversation,
    forkConversation,
    isConversationAutoApproveEnabled,
    optimisticStreamingSummary,
    postConversationMessage,
    renameConversation,
    respondTaskPullRequestConsent,
    retryConversation,
    type QaapRetryConversationOptions,
    updateConversation,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveStoredAgentModelForSubmit } from '@theia/qaap-shared-core/lib/common/qaap-agent-model-selection';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { reportQaapClientError } from '@theia/qaap-shared-core/lib/common/qaap-client-error-report';
import { buildAutoApprovePatch } from '../common/mobile-projects-auto-approve-patch';
import { qaapStopAck, type QaapStopAckDetail, type QaapStopAckOutcome } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { pickFreshestQaapHandoffLease } from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { requestStopNewTaskStartup } from '../common/qaap-new-task-startup';
import { requestTaskComposerFocusOnOpen } from '@theia/qaap-composer/lib/browser/qaap-task-open-composer-focus';
import type { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsTranscriptLiveUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-live-ui';
import type { MobileProjectsTranscriptSheetUi } from './mobile-projects-transcript-sheet-ui';
import type { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';

/** Panel surface for task card menu actions (rename, fork, pause, cancel, delete, …). */
export interface MobileProjectsConversationActionsHost {
    messageService: MessageService | undefined;
    /** Stops a task that runs on a linked computer (`doc/qaap-remote-live-control.md`): the Stop goes to the computer. */
    cloudHandoff?: QaapCloudHandoffService;
    /** Re-evaluates the composer Send control (blocked while a Stop is unacknowledged). */
    transcriptComposerSendRefresh?: () => void;
    chatService: ChatService | undefined;
    conversationFlags: MobileProjectsConversationFlags | undefined;
    conversations: MobileProjectsConversations | undefined;
    projects: MobileProjectEntry[];
    sessionsSidebar: MobileWorkHubSessionsSidebar | undefined;
    transcriptAutoApproveBusy: boolean;

    closeCardMenu(): void;
    renderList(): void;
    transcriptSheetUi: MobileProjectsTranscriptSheetUi;
    getOrRestoreProjectChatSession(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<ChatSession | undefined>;
    applyTaskStartedToProject(cwd: string, title: string, taskId: string): void;
    isWatchingOpenTranscript(conversationId: string): boolean;
    /** Moves the composer's approval chip to match a conversation whose Auto-approve switch changed, when it is open. */
    syncOpenTranscriptApprovalPolicy(conversationId: string, approvalPolicyId: 'approve-for-me' | 'request-approval'): void;
    transcriptLiveUi: MobileProjectsTranscriptLiveUi;
    resolveActiveTranscriptChatHost(): HTMLElement | undefined;
    cardMenuUi: import('./mobile-projects-card-menu-ui').MobileProjectsCardMenuUi;
    /** Frees the embedded preview iframe, terminals, and backend dev-server claim owned by a section. */
    releasePreviewForConversation?(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): void;
}

/** Task card actions invoked from project lists and the sessions sidebar. */
export class MobileProjectsConversationActionsUi {

    constructor(protected readonly host: MobileProjectsConversationActionsHost) { }

    async onForkConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        try {
            const full = await forkConversation(summary.id);
            const forked = conversationToSummary(full);
            this.host.conversations?.recordSnapshot(forked);
            this.refreshConversationLists();
            requestTaskComposerFocusOnOpen(forked.id);
            await this.host.transcriptSheetUi.openTranscriptSheet(project, forked);
        } catch (error) {
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/forkTaskFailed',
                'Could not fork task: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    /**
     * "Duplicate" from a header tab's menu: forks the conversation like "Duplicate this task" but does not open it;
     * the tab strip opens the copy right after the source tab. Undefined when the fork failed (already reported).
     */
    async duplicateConversationForTab(conversationId: string): Promise<QaapAgentConversationSummaryDTO | undefined> {
        try {
            const forked = conversationToSummary(await forkConversation(conversationId));
            this.host.conversations?.recordSnapshot(forked);
            this.refreshConversationLists();
            return forked;
        } catch (error) {
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/forkTaskFailed',
                'Could not fork task: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
            return undefined;
        }
    }

    async onRenameConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        if (summary.source === 'theia-chat' && (!summary.sessionId || !this.host.chatService)) {
            return;
        }
        const dialog = new SingleTextInputDialog({
            title: nls.localize('qaap/mobileProjects/renameTaskDialog', 'Rename task'),
            initialValue: summary.title,
            placeholder: nls.localize('qaap/mobileProjects/renameTaskPlaceholder', 'Task name'),
            validate: (value, mode) => {
                if (mode !== 'preview' && !value.trim()) {
                    return nls.localize('qaap/mobileProjects/renameTaskRequired', 'Enter a task name');
                }
                return true;
            },
        });
        const value = await dialog.open();
        const title = value?.trim();
        if (!title || title === summary.title) {
            return;
        }

        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        const optimistic = { ...before, title };
        this.host.conversations?.recordSnapshot(optimistic);
        this.refreshConversationLists();
        try {
            if (summary.source === 'theia-chat') {
                await this.host.getOrRestoreProjectChatSession(project, summary);
                await this.host.chatService!.renameSession(summary.sessionId!, title);
                await this.host.conversations?.refreshTheiaChatSessionsForProjects(this.host.projects);
            } else {
                const full = await renameConversation(summary.id, title);
                this.host.conversations?.recordSnapshot(conversationToSummary(full));
            }
            this.refreshConversationLists();
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/renameTaskFailed',
                'Could not rename task: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    async onSetConversationPriority(
        summary: QaapAgentConversationSummaryDTO,
        priority: boolean,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        const optimistic = { ...before, priority: priority || undefined };
        this.host.conversations?.recordSnapshot(optimistic);
        this.refreshConversationLists();
        try {
            if (summary.source === 'theia-chat') {
                if (!this.host.conversationFlags) {
                    this.host.conversations?.recordSnapshot(before);
                    this.refreshConversationLists();
                    return;
                }
                this.host.conversationFlags.set(summary.id, { priority });
            } else {
                const full = await updateConversation(summary.id, { priority });
                this.host.conversations?.recordSnapshot(conversationToSummary(full));
            }
            this.refreshConversationLists();
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/priorityFailed',
                'Could not update task priority: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    async onSetConversationPaused(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        paused: boolean,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        // Only the stop of a streaming turn takes the client clock; a late server "streaming" must not reopen it.
        const turnStops = paused && before.status === 'streaming';
        const optimistic = {
            ...before,
            paused: paused || undefined,
            status: turnStops ? 'idle' as const : before.status,
            updatedAt: turnStops ? Date.now() : before.updatedAt,
        };
        this.host.conversations?.recordSnapshot(optimistic);
        this.refreshConversationLists();
        try {
            if (turnStops) {
                await this.onCancelConversation(project, summary);
            }
            if (summary.source === 'theia-chat') {
                if (!this.host.conversationFlags) {
                    this.host.conversations?.recordSnapshot(before);
                    this.refreshConversationLists();
                    return;
                }
                this.host.conversationFlags.set(summary.id, { paused });
            } else {
                const full = await updateConversation(summary.id, { paused });
                this.host.conversations?.recordSnapshot(conversationToSummary(full));
            }
            this.refreshConversationLists();
        } catch (error) {
            this.host.conversations?.recordSnapshot({
                ...before,
                status: optimistic.status,
                updatedAt: turnStops ? Date.now() : before.updatedAt,
            });
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/pauseFailed',
                'Could not change task pause state: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    async toggleConversationAutoApproveById(conversationId: string): Promise<void> {
        const summary = this.host.conversations?.findSummaryById(conversationId);
        if (!summary || summary.source === 'theia-chat') {
            return;
        }
        await this.onSetConversationAutoApprove(summary, !isConversationAutoApproveEnabled(summary));
    }

    async onSetConversationAutoApprove(
        summary: QaapAgentConversationSummaryDTO,
        autoApprove: boolean,
    ): Promise<void> {
        if (this.host.transcriptAutoApproveBusy) {
            return;
        }
        this.host.cardMenuUi.closeCardMenu();
        this.host.transcriptAutoApproveBusy = true;
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        // The switch and the approval policy are one setting: apply both optimistically so the
        // chip and list update immediately on tap, and roll back cleanly on failure.
        const previousPolicyId = summary.approvalPolicyId
            ?? (isConversationAutoApproveEnabled(summary) ? 'approve-for-me' : 'request-approval');
        const { autoApprove: patchAutoApprove, approvalPolicyId } = buildAutoApprovePatch(autoApprove);
        this.host.conversations?.recordSnapshot({
            ...before,
            autoApprove: patchAutoApprove,
            approvalPolicyId,
        });
        this.host.syncOpenTranscriptApprovalPolicy(summary.id, approvalPolicyId);
        this.refreshConversationLists();
        try {
            const full = await updateConversation(summary.id, { autoApprove: patchAutoApprove, approvalPolicyId });
            const next = conversationToSummary(full);
            this.host.conversations?.recordSnapshot(next);
            this.host.syncOpenTranscriptApprovalPolicy(summary.id, approvalPolicyId);
            this.refreshConversationLists();
            MobileSnackbar.show(
                autoApprove
                    ? nls.localize('qaap/mobileProjects/taskAutoApproveEnabled', 'Auto-approve enabled for this task')
                    : nls.localize('qaap/mobileProjects/taskAutoApproveDisabled', 'Auto-approve disabled — tool calls may wait for approval'),
                { kind: 'success', duration: 2200 },
            );
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            if (previousPolicyId === 'approve-for-me' || previousPolicyId === 'request-approval') {
                this.host.syncOpenTranscriptApprovalPolicy(summary.id, previousPolicyId);
            }
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/taskAutoApproveFailed',
                'Could not update auto-approve: {0}',
                QaapUserFacingErrors.toMessageAndLog(error),
            ));
        } finally {
            this.host.transcriptAutoApproveBusy = false;
        }
    }

    async onSetConversationTaskPullRequest(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        this.host.conversations?.recordSnapshot({
            ...before,
            taskPullRequestEnabled: enabled,
        });
        this.refreshConversationLists();
        try {
            const full = await updateConversation(summary.id, { taskPullRequestEnabled: enabled });
            this.host.conversations?.recordSnapshot(conversationToSummary(full));
            this.refreshConversationLists();
            MobileSnackbar.show(
                enabled
                    ? nls.localize('qaap/mobileProjects/taskPrEnabled', 'Qaap will open a pull request when this task is done')
                    : nls.localize('qaap/mobileProjects/taskPrDisabled', 'No pull request for this task'),
                { kind: 'success', duration: 2200 },
            );
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/taskPrToggleFailed',
                'Could not change "Create PR when done": {0}',
                QaapUserFacingErrors.toMessageAndLog(error),
            ));
        }
    }

    async onSetConversationTaskPullRequestAutofix(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        this.host.conversations?.recordSnapshot({
            ...before,
            taskPullRequestAutofix: enabled ? undefined : false,
        });
        this.refreshConversationLists();
        try {
            const full = await updateConversation(summary.id, { taskPullRequestAutofix: enabled });
            this.host.conversations?.recordSnapshot(conversationToSummary(full));
            this.refreshConversationLists();
            MobileSnackbar.show(
                enabled
                    ? nls.localize('qaap/mobileProjects/taskPrAutofixEnabled', 'Qaap will fix CI failures and reviews on this pull request')
                    : nls.localize('qaap/mobileProjects/taskPrAutofixDisabled', 'Autofix is off for this pull request'),
                { kind: 'success', duration: 2200 },
            );
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/taskPrAutofixToggleFailed',
                'Could not change "Fix CI and reviews automatically": {0}',
                QaapUserFacingErrors.toMessageAndLog(error),
            ));
        }
    }

    async onRespondTaskPullRequestConsent(summary: QaapAgentConversationSummaryDTO, allow: boolean): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        const optimisticPr = allow && before.taskPullRequest
            ? { ...before.taskPullRequest, state: 'open' as const, updatedAt: Date.now() }
            : undefined;
        this.host.conversations?.recordSnapshot({
            ...before,
            taskPullRequest: optimisticPr,
            ...(allow ? {} : { taskPullRequestEnabled: false }),
        });
        this.refreshConversationLists();
        try {
            const full = await respondTaskPullRequestConsent(summary.id, allow);
            this.host.conversations?.recordSnapshot(conversationToSummary(full));
            this.refreshConversationLists();
            if (allow) {
                MobileSnackbar.show(nls.localize('qaap/mobileProjects/taskPrAllowed', 'Allowed: Qaap is opening the pull request'),
                    { kind: 'success', duration: 2200 });
            }
        } catch (error) {
            this.host.conversations?.recordSnapshot(before);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/taskPrConsentFailed',
                'Could not answer the pull request question: {0}',
                QaapUserFacingErrors.toMessageAndLog(error),
            ));
        }
    }

    /**
     * Settles a Stop request: an acknowledgement only unblocks Send. A failure or an unconfirmed expiry
     * restores the Stop state (the optimistic idle was not confirmed), with a visible error.
     */
    protected onStopAckSettled(summary: QaapAgentConversationSummaryDTO, outcome: QaapStopAckOutcome, detail: QaapStopAckDetail): void {
        if (outcome === 'acknowledged') {
            this.host.transcriptComposerSendRefresh?.();
            return;
        }
        // Expired or failed: the stopped-run overlay no longer applies, so re-read the server state.
        this.host.transcriptLiveUi.refreshOpenTranscriptAfterStop();
        if (outcome === 'failed') {
            reportQaapClientError('conversation-cancel', detail.error);
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/cancelTaskFailed',
                'Could not cancel run: {0}',
                QaapUserFacingErrors.toMessageAndLog(detail.error)
            ));
        } else {
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/cancelTaskNotConfirmed',
                'The stop is not confirmed yet. Stop again to retry. Send unlocks when the server reports the run ended.'
            ));
        }
        const latest = this.host.conversations?.findSummaryById(summary.id);
        if (outcome === 'expired' && !detail.stillStreaming) {
            this.host.transcriptComposerSendRefresh?.();
            return;
        }
        this.host.conversations?.recordSnapshot(optimisticStreamingSummary(latest ?? summary));
        this.refreshConversationLists();
        this.host.transcriptComposerSendRefresh?.();
    }

    /**
     * True when the Stop belongs to a linked computer. The freshest lease decides, not the one `summary` was captured with:
     * a composer built before the move to the computer was known would stop the cloud copy, where nothing runs. A computer
     * that is offline or not listed yet gets the Stop too: the cloud answers with the reason, and the person sees it.
     */
    protected runsOnLinkedComputer(service: QaapCloudHandoffService, summary: QaapAgentConversationSummaryDTO): boolean {
        const handoff = pickFreshestQaapHandoffLease<NonNullable<QaapAgentConversationSummaryDTO['handoff']>>([
            this.host.transcriptLiveUi.readOpenTranscriptRollbackSnapshot(summary.id)?.handoff,
            this.host.conversations?.findSummaryById(summary.id)?.handoff,
            summary.handoff,
        ]);
        return service.isCloudSide() && handoff?.state === 'local' && !!handoff.movedToDevice;
    }

    onCancelConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): void {
        this.host.cardMenuUi.closeCardMenu();

        if (isAgentsHubIdleConversationSummary(summary) && requestStopNewTaskStartup(project.id)) {
            // The task is still being created, so there is no conversation id to cancel yet (the
            // placeholder id is never on the server). The submit cancels the created conversation
            // and restores the draft once creation returns.
            return;
        }

        const remoteService = this.host.cloudHandoff;
        if (remoteService && this.runsOnLinkedComputer(remoteService, summary)) {
            // The task runs on a linked computer: the Stop goes there, and the computer's answer decides what the phone shows.
            // The composer reads "Stopping…" from the moment of the click until the computer answers.
            const answered = remoteService.stopRemoteAndReport(summary.id);
            this.host.transcriptComposerSendRefresh?.();
            void answered.then(() => this.host.transcriptComposerSendRefresh?.());
            return;
        }

        if (summary.source !== 'theia-chat') {
            // Send the cancel BEFORE the optimistic idle below: that snapshot settles the open
            // transcript, which immediately refetches the conversation and flushes the follow-up
            // queue. Issued first, the server could still answer "streaming" for the stopped run
            // (the transcript flipped back to working) and the queued follow-up raced the stop.
            // Tracked: Send for this conversation stays blocked until the server acknowledges the Stop.
            const stopId = summary.id;
            const stopRequest = new AbortController();
            void qaapStopAck.track(stopId, cancelConversation(stopId, stopRequest.signal), {
                isStillStreaming: () => getConversation(stopId, { limit: 1, compact: true, trimText: true }).then(conv => conv.status === 'streaming'),
                onSettled: (outcome, detail) => this.onStopAckSettled(summary, outcome, detail),
                onLateAnswer: () => this.host.transcriptComposerSendRefresh?.(),
                abort: () => stopRequest.abort(),
            });
            this.host.transcriptComposerSendRefresh?.();
        }
        // Start from the store's latest summary: `summary` is often the composer's mount-time
        // closure, and spreading it with a fresh `updatedAt` overwrote newer list fields.
        const latest = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        this.host.conversations?.recordSnapshot({ ...latest, status: 'idle', lastTurnCancelled: true, updatedAt: Date.now() });
        this.host.transcriptLiveUi.applyOptimisticConversationCancel(summary);
        this.refreshConversationLists();

        if (summary.source === 'theia-chat') {
            const sessionId = summary.sessionId;
            if (sessionId && this.host.chatService) {
                const session = this.host.chatService.getSession(sessionId);
                const request = [...(session?.model.getRequests() ?? [])]
                    .reverse()
                    .find(candidate => ChatRequestModel.isInProgress(candidate));
                if (session && request) {
                    this.host.chatService.cancelRequest(session.id, request.id).catch(err => {
                        this.host.messageService?.error(nls.localize(
                            'qaap/mobileProjects/cancelTaskFailed',
                            'Could not cancel run: {0}',
                            QaapUserFacingErrors.toMessageAndLog(err)
                        ));
                    });
                    return;
                }
            }
            this.host.getOrRestoreProjectChatSession(project, summary).then(session => {
                const request = [...(session?.model.getRequests() ?? [])]
                    .reverse()
                    .find(candidate => ChatRequestModel.isInProgress(candidate));
                if (session && request) {
                    this.host.chatService?.cancelRequest(session.id, request.id).catch(err => {
                        this.host.messageService?.error(nls.localize(
                            'qaap/mobileProjects/cancelTaskFailed',
                            'Could not cancel run: {0}',
                            QaapUserFacingErrors.toMessageAndLog(err)
                        ));
                    });
                }
            }).catch(() => { /* already updated local state */ });
        }
    }

    /**
     * Re-run the last turn. `force` (the stalled-stream banner's Retry) asks the server to stop a
     * turn that still reads as streaming, wait for its agent process to exit, then re-post it.
     */
    async onRetryConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        options?: QaapRetryConversationOptions,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const rollbackConv = this.host.transcriptLiveUi.readOpenTranscriptRollbackSnapshot(summary.id);
        const retriedTurnContent = rollbackConv
            ? [...rollbackConv.messages].reverse().find(message => message.role === 'user')?.content ?? summary.title
            : summary.title;

        this.host.transcriptLiveUi.applyOptimisticFailedTaskRetry(summary);
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        const optimistic = optimisticStreamingSummary(before);
        // Same time as the optimistic row: an older one would be dropped and leave the row streaming.
        const rollbackSnapshot = { ...before, updatedAt: optimistic.updatedAt };
        this.host.conversations?.recordSnapshot(optimistic);
        this.host.applyTaskStartedToProject(summary.cwd, retriedTurnContent, summary.id);
        this.refreshConversationLists();

        try {
            const retried = await retryConversation(summary.id, options);
            this.host.conversations?.recordSnapshot(conversationToSummary(retried));
            const retriedTurn = [...retried.messages].reverse().find(message => message.role === 'user');
            this.host.applyTaskStartedToProject(retried.cwd, retriedTurn?.content ?? retried.title, retried.id);
            if (this.host.isWatchingOpenTranscript(summary.id)) {
                const chatHost = this.host.resolveActiveTranscriptChatHost();
                if (chatHost) {
                    this.host.transcriptLiveUi.scheduleTranscriptConversationRefresh(project, summary, chatHost);
                }
            }
            const switchedLabel = options?.agentId?.trim()
                ? resolveAgentDisplayLabel(options.agentId.trim())
                : undefined;
            MobileSnackbar.show(
                switchedLabel
                    ? nls.localize('qaap/mobileProjects/taskContinuedWithHarness', 'Continuing with {0}', switchedLabel)
                    : nls.localize('qaap/mobileProjects/taskRetried', 'Task restarted'),
                { kind: 'success', duration: 1800 }
            );
        } catch (error) {
            this.host.conversations?.recordSnapshot(rollbackSnapshot);
            this.refreshConversationLists();
            if (rollbackConv && this.host.isWatchingOpenTranscript(summary.id)) {
                this.host.transcriptLiveUi.restoreOpenTranscriptSnapshot(rollbackConv);
            }
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/retryTaskFailed',
                'Could not retry: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    /**
     * Resume an interrupted turn (server restart, turn watchdog): its work is kept, so instead of
     * re-running the turn like Retry, send the follow-up the failure copy asks for, with the agent
     * model stored for the conversation (same as the verify report's follow-up). No approval fields
     * are sent on purpose: the server keeps the conversation's stored `autoApprove`,
     * `interactionModeId`, `approvalPolicyId` and `toolApprovalRules` when a post omits them, so
     * Continue runs under the policy the user last chose (pinned by a store spec).
     */
    async onContinueConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const prompt = nls.localize('qaap/mobileProjects/continuePrompt', 'Continue where you left off.');
        const before = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        const optimistic = optimisticStreamingSummary(before);
        // Same time as the optimistic row: an older one would be dropped and leave the row streaming.
        const rollbackSnapshot = { ...before, updatedAt: optimistic.updatedAt };
        this.host.conversations?.recordSnapshot(optimistic);
        this.host.applyTaskStartedToProject(summary.cwd, prompt, summary.id);
        this.refreshConversationLists();
        try {
            const agentModel = resolveStoredAgentModelForSubmit(summary.agentId, summary.cwd);
            const continued = await postConversationMessage(summary.id, prompt, { agentModel, replyTail: true });
            this.host.conversations?.recordSnapshot(continued.summary ?? conversationToSummary(continued));
            if (this.host.isWatchingOpenTranscript(summary.id)) {
                const chatHost = this.host.resolveActiveTranscriptChatHost();
                if (chatHost) {
                    this.host.transcriptLiveUi.scheduleTranscriptConversationRefresh(project, summary, chatHost);
                }
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/taskContinued', 'Task continued'),
                { kind: 'success', duration: 1400 }
            );
        } catch (error) {
            this.host.conversations?.recordSnapshot(rollbackSnapshot);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/continueTaskFailed',
                'Could not continue: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    async onArchiveConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const nextArchived = !summary.archived;
        // Optimistically update the snapshot so the UI hides/shows immediately.
        this.host.conversations?.recordSnapshot({ ...summary, archived: nextArchived || undefined });
        this.refreshConversationLists();

        try {
            const updated = await updateConversation(summary.id, { archived: nextArchived });
            this.host.conversations?.recordSnapshot(conversationToSummary(updated));
            this.refreshConversationLists();
            MobileSnackbar.show(
                nextArchived
                    ? nls.localize('qaap/mobileProjects/taskArchived', 'Task archived')
                    : nls.localize('qaap/mobileProjects/taskUnarchived', 'Task restored'),
                { kind: 'success', duration: 1400 },
            );
        } catch (error) {
            // Roll back on failure.
            this.host.conversations?.recordSnapshot(summary);
            this.refreshConversationLists();
            reportQaapClientError('onArchiveConversation', error);
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/archiveTaskFailed',
                'Could not archive: {0}',
                QaapUserFacingErrors.toMessageAndLog(error),
            ));
        }
    }

    async onDeleteConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        const confirmed = await new ConfirmDialog({
            title: nls.localize('qaap/mobileProjects/deleteTask', 'Delete task'),
            msg: nls.localize('qaap/mobileProjects/deleteTaskConfirm', 'Delete this task? This cannot be undone.'),
        }).open();
        if (!confirmed) {
            return;
        }

        if (summary.source === 'theia-chat' && (!summary.sessionId || !this.host.chatService)) {
            return;
        }

        // Paint the deletion before waiting for storage/backend I/O. The sessions sidebar has
        // its own DOM/fingerprint cache, so renderList() alone cannot remove the visible row.
        this.host.conversations?.removeSnapshot(summary.id, summary.cwd, summary.source);
        this.host.transcriptSheetUi.closeTranscriptSheet();
        // Free this section's embedded preview iframe, terminal slides, and backend dev-server
        // claim so closing a task does not leave parked iframes / terminals / VPS dev servers
        // running (per-section isolation).
        this.host.releasePreviewForConversation?.(project, summary);
        this.refreshConversationLists();

        try {
            if (summary.source === 'theia-chat') {
                await this.host.chatService!.deleteSession(summary.sessionId!);
                await this.host.conversations?.refreshTheiaChatSessionsForProjects(this.host.projects);
            } else {
                await deleteConversation(summary.id);
            }
            this.refreshConversationLists();
        } catch (error) {
            // Restore the exact row when persistence fails, including flags and display metadata.
            this.host.conversations?.restoreSnapshot(summary);
            this.refreshConversationLists();
            this.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/deleteTaskFailed',
                'Could not delete task: {0}',
                QaapUserFacingErrors.toMessageAndLog(error)
            ));
        }
    }

    protected refreshConversationLists(): void {
        this.host.renderList();
        if (this.host.sessionsSidebar?.isVisible()) {
            this.host.sessionsSidebar.refreshList({ force: true });
        }
    }
}
