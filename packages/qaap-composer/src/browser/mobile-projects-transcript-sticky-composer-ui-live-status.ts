import { QAAP_COMPOSER_SUBMIT_MODE_ID } from '../common/qaap-composer-until-done';
import { QaapComposerFailedSend } from '../common/qaap-composer-failed-send';
import { resolveComposerEffortLevel } from '../common/qaap-composer-effort';
import type { QaapComposerSentDraft } from '../common/qaap-composer-inline-tokens';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { returnTextToTranscriptComposer, sendQaapRemoteFollowUp } from './mobile-projects-transcript-sticky-composer-ui-remote';
import { releaseLocalQueueOfRemoteTaskExtracted, resolveSubmitRemoteStateExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import { describeQaapRemoteStatus } from './qaap-cloud-handoff-banner';
// Extracted from mobile-projects-transcript-sticky-composer-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import {
    isDirtyWorkspaceCancelled,
    isMaxConcurrentRunsError,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    resolveExplicitAgentForSubmit,
    writeStoredAgent,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    clearConversationComposerDraft,
    writeConversationComposerDraft,
} from '../common/qaap-conversation-composer-state';
import {
    reconcileAgentApprovalPolicyId,
    resolveComposerAutoApprove,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    type TranscriptFollowUpEntry,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import {
    resolveBusyFollowUpDeliveryMode,
    shouldBypassLocalFollowUpQueue,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-composer-delivery-mode';
import { isQaapAttachmentNotFoundError, qaapAttachmentNotFoundMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-errors';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { writeProjectComposerDraft } from '../common/qaap-project-composer-draft';
import { clearComposerDraftRestored, markComposerDraftRestored, resolveComposerRestoredDraftKey } from '../common/qaap-composer-restored-draft';
import { collectComposerImagePreviews } from './qaap-sticky-composer-context-ui';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { confirmPaidModelSend, resolveSendAgentModel, sendModelBelongsToAgent, warnBlockedSend, warnChooseSendModel } from './qaap-paid-model-send-confirm';
import {
    agentSupportsModelPicker,
    readStoredAgentModel,
    writeStoredAgentModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-model-selection';
import {
    composerContextRequests,
    composerPluginIds,
    disposeComposerContextEntries,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapTranscriptUserImagePreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview';
import { isQaapAgentNotInstalledInCatalog } from './mobile-projects-sticky-composer-agents-ui';
import {
    mergeFailedComposerDraft,
    showRestoredComposerDraft,
} from './mobile-projects-transcript-sticky-composer-helpers';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

/**
 * Sends the text to the task's computer when the task runs on one. True when it did, or when the text went back to the
 * composer because the computer cannot take it now; false for an ordinary conversation.
 */
function submitDraftToComputer(ctx: MobileProjectsTranscriptStickyComposerUiContext, draft: string, summary: QaapAgentConversationSummaryDTO): boolean {
    const remote = resolveSubmitRemoteStateExtracted(ctx, summary);
    if (!remote.status && !remote.pending) {
        return false;
    }
    let problem: string | undefined;
    if (!remote.status) {
        problem = nls.localize('qaap/handoff/remote/checkingComputer', 'Still looking for your computer. Your message stays here: send it again in a moment.');
    } else if (remote.status.control.mode !== 'live') {
        problem = describeQaapRemoteStatus(remote.status);
    } else if (ctx.host.transcriptComposerContext.length > 0) {
        problem = nls.localize('qaap/handoff/remote/attachments', 'Files cannot be sent to a computer yet.');
    }
    if (problem !== undefined) {
        returnTextToTranscriptComposer(ctx, draft);
        MobileSnackbar.show(problem, { kind: 'warning', duration: 5000 });
        return true;
    }
    sendQaapRemoteFollowUp(ctx, summary.id, draft);
    return true;
}

export async function submitTranscriptComposerDraftExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, draft: string,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    chatHost: HTMLElement,
    options: {
        readonly resolvedPinnedId: string;
        readonly showApprovalPolicy: boolean;
        readonly isLegacyTheiaChat: boolean;
        /** When set, bypass the queue and dispatch directly with this delivery mode. */
        readonly forceDeliveryMode?: 'queue' | 'parallel' | 'interrupt';
        /** The draft before its mentions were resolved, and the harness and model the last `@` mention chose. */
        readonly sent?: QaapComposerSentDraft;
    },): Promise<void> {
    // A task on a linked computer takes the follow-up there: the phone's catalog and model choice say nothing about the
    // computer, so this comes before the model and installed-agent checks below.
    if (submitDraftToComputer(ctx, draft, summary)) {
        return;
    }
    const mention = options.sent?.mention;
    const contextSnapshot = [...ctx.host.transcriptComposerContext];
    const selectedAgentId = mention?.agentId ?? resolveExplicitAgentForSubmit(draft, {
        pinnedChatAgentId: options.resolvedPinnedId,
    }) ?? options.resolvedPinnedId;
    const requests = composerContextRequests(contextSnapshot);
    const pluginIds = composerPluginIds(contextSnapshot);
    const variables = requests.length > 0 ? requests : undefined;
    let imagePreviews: QaapTranscriptUserImagePreview[] = [];
    try {
        imagePreviews = await collectComposerImagePreviews(
            contextSnapshot,
            ctx.host.resolveAttachmentPreview,
        );
    } catch (error) {
        // A preview is cosmetic; a failed device/file preview must never abort the actual
        // prompt submission after the composer has already accepted it.
        console.warn('[qaap] failed to collect composer image previews', error);
    }
    // Legacy Theia chat keeps the mode it always sent; task submits run in the fixed agent mode.
    const modeId = options.isLegacyTheiaChat ? ctx.host.transcriptComposerModeId : QAAP_COMPOSER_SUBMIT_MODE_ID;
    const autoApprove = resolveComposerAutoApprove(
        options.showApprovalPolicy,
        ctx.host.transcriptComposerApprovalPolicyId,
        summary.cwd,
    );
    const sentMessage = QaapComposerFailedSend.describe(draft, selectedAgentId, variables, pluginIds);
    ctx.host.transcriptComposerContext = [];
    const commitComposerSubmission = (): void => {
        disposeComposerContextEntries(contextSnapshot);
    };
    const restoredDraftKey = resolveComposerRestoredDraftKey(project.id, summary.id, isAgentsHubIdleConversationSummary(summary));
    const restoreComposerSubmission = (): void => {
        markComposerDraftRestored(restoredDraftKey);
        const existingIds = new Set(ctx.host.transcriptComposerContext.map(entry => entry.id));
        ctx.host.transcriptComposerContext = [
            ...contextSnapshot.filter(entry => !existingIds.has(entry.id)),
            ...ctx.host.transcriptComposerContext,
        ];
        ctx.host.transcriptComposerDraft = mergeFailedComposerDraft(
            options.sent?.source ?? draft,
            ctx.host.transcriptComposerDraft,
        );
        if (isAgentsHubIdleConversationSummary(summary)) {
            writeProjectComposerDraft(project.id, ctx.host.transcriptComposerDraft);
        } else {
            writeConversationComposerDraft(summary.id, ctx.host.transcriptComposerDraft);
        }
        // Put the draft back immediately when the textarea is still live, and again after any
        // remount/render on the next tick so a modal opening right after never leaves the box empty.
        const restoredDraft = ctx.host.transcriptComposerDraft;
        const restoreVisibleInput = (): void => {
            const host = ctx.host.transcriptComposerHost;
            showRestoredComposerDraft(host?.isConnected ? host : MobileSnackbar.findVisibleStickyComposer(), restoredDraft);
        };
        restoreVisibleInput();
        window.setTimeout(restoreVisibleInput, 0);
    };
    const clearComposerDraft = (): void => {
        clearComposerDraftRestored(restoredDraftKey);
        if (ctx.host.transcriptComposerDraftPersistTimer !== undefined) {
            window.clearTimeout(ctx.host.transcriptComposerDraftPersistTimer);
            ctx.host.transcriptComposerDraftPersistTimer = undefined;
        }
        if (isAgentsHubIdleConversationSummary(summary)) {
            // Shared idle summary id — clear the project-scoped draft instead of the (unrelated) per-conversation one.
            writeProjectComposerDraft(project.id, '');
        } else {
            clearConversationComposerDraft(summary.id);
        }
        ctx.host.transcriptComposerDraft = '';
    };
    // A paid model asks once per project per browser session before anything is sent; cancelling keeps the draft.
    const sendCwd = summary.cwd;
    const openModelPicker = (): void => { ctx.host.transcriptComposerUi.openTranscriptComposerAgentSheet(project, summary); };
    // A new task carries the model the chip shows for the chip's agent (same resolution as the toolbar);
    // an @mention of another agent carries that agent's stored pick, never the chip agent's model.
    const isNewTask = isAgentsHubIdleConversationSummary(summary);
    const chipCwd = isNewTask ? ctx.host.projectsService?.getProjectCwd(project) ?? summary.cwd : undefined;
    const newTaskAgentModel = !isNewTask
        ? undefined
        : mention?.model ?? (selectedAgentId === options.resolvedPinnedId
            ? ctx.host.transcriptComposerUi.resolveTranscriptComposerAgentModel(selectedAgentId, chipCwd)
            : readStoredAgentModel(chipCwd, selectedAgentId) ?? mention?.firstModel);
    // The composer's model belongs to the chip's agent; an @mention of another agent carries that agent's stored pick.
    const composerModel = isNewTask
        ? newTaskAgentModel
        : mention?.model ?? (selectedAgentId === options.resolvedPinnedId
            ? ctx.host.transcriptComposerAgentModel
            : readStoredAgentModel(sendCwd, selectedAgentId) ?? mention?.firstModel);
    // A harness whose CLI is not installed on this workspace cannot run even a Free model:
    // hold the send, keep the draft in the composer, and open Connect (Install) right away.
    const openSignIn = selectedAgentId ? () => { void ctx.host.openAgentSignInTerminal?.(selectedAgentId); } : undefined;
    const statusCatalog = ctx.host.transcriptComposerBackendAgents?.length
        ? ctx.host.transcriptComposerBackendAgents
        : ctx.host.stickyComposerBackendAgents;
    if (selectedAgentId && isQaapAgentNotInstalledInCatalog(selectedAgentId, statusCatalog)) {
        restoreComposerSubmission();
        ctx.remountTranscriptStickyComposer();
        if (ctx.host.openAgentSignInTerminal) {
            void ctx.host.openAgentSignInTerminal(selectedAgentId);
        } else {
            MobileSnackbar.show(
                nls.localize(
                    'qaap/composer/installToUseHarness',
                    'Install {0} or choose another model to send.',
                    resolveAgentDisplayLabel(selectedAgentId),
                ),
                { kind: 'warning' },
            );
        }
        return;
    }
    const modelResolution = await resolveSendAgentModel(
        selectedAgentId,
        sendCwd,
        composerModel,
    );
    if (!modelResolution.ok) {
        // Fail closed: no model chosen for a picker agent, so nothing is sent on the CLI default.
        restoreComposerSubmission();
        ctx.remountTranscriptStickyComposer();
        warnBlockedSend(modelResolution, selectedAgentId ? resolveAgentDisplayLabel(selectedAgentId) : '', {
            openSignIn,
            openModelPicker,
        });
        return;
    }
    const sendModel = modelResolution.model;
    if (!sendModelBelongsToAgent(selectedAgentId, sendModel, selectedAgentId)) {
        // The model belongs to another harness: sending it would badge the turn with a model that never ran.
        // Hold the send and let the user pick (same as a new task).
        restoreComposerSubmission();
        ctx.remountTranscriptStickyComposer();
        warnChooseSendModel(selectedAgentId ? resolveAgentDisplayLabel(selectedAgentId) : '', openModelPicker);
        return;
    }
    const projectCwd = ctx.host.projectsService?.getProjectCwd(project) ?? summary.cwd;
    const paidGateCwd = projectCwd || sendCwd;
    if (!await confirmPaidModelSend(paidGateCwd, sendModel, selectedAgentId)) {
        restoreComposerSubmission();
        ctx.remountTranscriptStickyComposer();
        return;
    }
    // The checks above can take seconds (a dialog, a model list): the task may have moved to a computer meanwhile.
    if (contextSnapshot.length > 0) {
        ctx.host.transcriptComposerContext = [...contextSnapshot, ...ctx.host.transcriptComposerContext];
    }
    if (submitDraftToComputer(ctx, draft, summary)) {
        return;
    }
    ctx.host.transcriptComposerContext = ctx.host.transcriptComposerContext.filter(entry => !contextSnapshot.includes(entry));
    // Persist the user's confirmed harness + model on the project root (even when sending from an
    // ephemeral worktree) so fresh tabs / "New chat" open onto their active Codex/Claude choice.
    if (projectCwd && selectedAgentId && selectedAgentId === options.resolvedPinnedId && !mention?.model) {
        writeStoredAgent(projectCwd, selectedAgentId);
        if (sendModel?.modelId && agentSupportsModelPicker(selectedAgentId)) {
            writeStoredAgentModel(projectCwd, selectedAgentId, sendModel);
        }
    }
    if ((ctx.isTranscriptStickyComposerAgentWorking() || summary.status === 'streaming' || summary.status === 'settled') && !isAgentsHubIdleConversationSummary(summary)) {
        // Busy follow-up: Queue stays in the composer popover (Edit / Send now / wait).
        // Parallel / Interrupt bypass that UI and POST immediately. Queue is also mirrored
        // to durable server pendingUserMessages so F5 does not drop the follow-up.
        //
        // The draft is kept in the composer until the follow-up is actually captured —
        // locally queued or accepted by the peer-run POST. If either fails, the user still
        // has their text and attachments in the box instead of losing them to a toast.
        const deliveryMode = resolveBusyFollowUpDeliveryMode({
            forceDeliveryMode: options.forceDeliveryMode,
        });
        const entry: TranscriptFollowUpEntry = {
            clientMessageId: QaapComposerFailedSend.clientMessageId(summary.id, sentMessage),
            draft,
            selectedAgentId,
            modeId,
            autoApprove,
            approvalPolicyId: reconcileAgentApprovalPolicyId(
                ctx.host.transcriptComposerApprovalPolicyId,
                summary.cwd,
            ),
            variables,
            plugins: contextSnapshot.flatMap(item => item.plugin ? [item.plugin] : []),
            imagePreviews,
            deliveryMode,
            // A mentioned harness or model stays with the follow-up while it waits; otherwise it runs with the chip's model of then.
            ...(mention?.model || selectedAgentId !== options.resolvedPinnedId ? { agentModel: sendModel } : {}),
        };
        const refreshComposerAfterCapture = (): void => {
            clearComposerDraft();
            const input = ctx.host.transcriptComposerHost?.querySelector('.theia-mobile-projects-sticky-composer-input');
            input?.dispatchEvent(new Event('input', { bubbles: true }));
            ctx.host.transcriptComposerSendRefresh?.();
        };
        if (shouldBypassLocalFollowUpQueue(deliveryMode)) {
            const ok = await ctx.startPeerRunOrQueue(project, summary, entry);
            if (!ok) {
                QaapComposerFailedSend.remember(summary.id, sentMessage, entry.clientMessageId!);
                restoreComposerSubmission();
                ctx.host.messageService?.warn(nls.localize(
                    'qaap/mobileProjects/followUpSendFailedRestored',
                    'Could not send the follow-up. Your draft and attachments were restored.',
                ));
                ctx.remountTranscriptStickyComposer();
                return;
            }
            QaapComposerFailedSend.forget(summary.id);
            refreshComposerAfterCapture();
            ctx.remountTranscriptStickyComposer();
            return;
        }
        const queued = ctx.queuePeerRunMessage(summary, entry);
        if (!queued) {
            // queuePeerRunMessage already surfaced the "queue full" error.
            restoreComposerSubmission();
            ctx.remountTranscriptStickyComposer();
            return;
        }
        refreshComposerAfterCapture();
        const mirrored = await ctx.mirrorFollowUpToServerQueue(project, summary, entry);
        if (mirrored === false && releaseLocalQueueOfRemoteTaskExtracted(ctx, summary)) {
            // Refused because the task moved to a computer meanwhile: the text is back in the composer.
            ctx.syncTranscriptQueuedFollowUpBubbles(summary);
            MobileSnackbar.show(nls.localize('qaap/handoff/remote/movedWhileSending',
                'This task runs on your computer now. Your message was not sent: send it again.'), { kind: 'warning', duration: 6000 });
            return;
        }
        if (mirrored === false) {
            // Only this tab's memory holds it, and a restarting backend reloads the tab: unless a settled turn is
            // already sending it, take it off the queue and put the draft back, which is saved.
            const waiting = ctx.host.transcriptFollowUpQueue?.peek(summary.id).findIndex(item => item.clientMessageId === entry.clientMessageId) ?? -1;
            if (waiting >= 0) {
                QaapComposerFailedSend.remember(summary.id, sentMessage, entry.clientMessageId!);
                ctx.host.transcriptFollowUpQueue!.removeAt(summary.id, waiting);
                ctx.syncTranscriptQueuedFollowUpBubbles?.(summary);
                ctx.refreshComposerActivityStack();
                restoreComposerSubmission();
                ctx.host.messageService?.warn(nls.localize(
                    'qaap/mobileProjects/followUpSendFailedRestored',
                    'Could not send the follow-up. Your draft and attachments were restored.',
                ));
                ctx.remountTranscriptStickyComposer();
                return;
            }
        }
        QaapComposerFailedSend.forget(summary.id);
        if (mirrored === false) {
            ctx.host.messageService?.warn(nls.localize(
                'qaap/mobileProjects/followUpMirrorFailed',
                'Queued locally; could not sync to server. It may not survive reload.',
            ));
        }
        ctx.remountTranscriptStickyComposer();
        return;
    }
    // "Run in <computer>": a computer that went away is never replaced by another place silently; the draft stays.
    const takenDevice = isAgentsHubIdleConversationSummary(summary)
        ? ctx.host.stickyComposerWorkspaceUi.takeComposerWorkspaceDeviceForSubmit(project)
        : undefined;
    if (takenDevice === 'lost') {
        MobileSnackbar.show(nls.localize('qaap/handoff/device/lostAtSubmit',
            'That computer is no longer online, so the task did not start. Choose where to run it and send again.'), { kind: 'warning', duration: 8000 });
        return;
    }
    clearComposerDraft();
    if (isAgentsHubIdleConversationSummary(summary)) {
        // "Run in → Cloud" (desktop + QAAP_CLOUD_HANDOFF): no local turn starts, so no optimistic
        // "Starting the agent…" row or stall watchdog; the move shows its own progress and opens the conversation.
        const destination = ctx.host.stickyComposerWorkspaceUi.resolveComposerWorkspaceDestination(project);
        const runInCloud = destination === 'cloud' || ctx.host.cloudHandoff?.newTaskTarget(project.id) === 'cloud';
        const runOnDeviceId = takenDevice;
        try {
            const activeChatHost = runInCloud ? undefined : ctx.resolveComposerTranscriptChatHost(chatHost);
            if (activeChatHost) {
                ctx.workHub.renderIdleSubmitOptimistic(activeChatHost, summary, draft, selectedAgentId, imagePreviews, undefined, pluginIds);
            }
        } catch (error) {
            // The optimistic row must not be allowed to block the real create request. This can
            // happen while the Work Hub is replacing a detached inline transcript host; the
            // conversation open path below will paint the live transcript once it exists.
            console.warn('[qaap] failed to render optimistic transcript submit', error);
        }
        ctx.host.transcriptComposerSendRefresh?.();
        try {
            const started = await ctx.host.submitBackgroundAgentTask(project, draft, {
                openConversation: true,
                forceVps: true,
                selectedAgentId,
                modeId,
                variables,
                pluginIds,
                autoApprove,
                isolation: runOnDeviceId || (!runInCloud && destination === 'worktree') ? 'worktree' : 'auto',
                approvalPolicyId: reconcileAgentApprovalPolicyId(
                    ctx.host.transcriptComposerApprovalPolicyId,
                    summary.cwd,
                ),
                agentModel: newTaskAgentModel,
                agentModelAgentId: selectedAgentId,
                openModelPicker,
                openSignIn,
                imagePreviews,
                effort: resolveComposerEffortLevel(chipCwd ?? summary.cwd, selectedAgentId, newTaskAgentModel?.modelId),
                // "Run in → Cloud" (desktop + QAAP_CLOUD_HANDOFF): create here, then move with the first message.
                ...(runInCloud ? { runInCloud: true } : {}),
                ...(runOnDeviceId ? { runOnDeviceId } : {}),
            });
            // Background submission reports preflight/create failures as `undefined` after
            // surfacing the actionable error (for example when QAIQ is missing). Keep the
            // prompt recoverable instead of treating that failure as a successful send.
            if (started) {
                commitComposerSubmission();
                // A task sent to a computer is watched at once: the open transcript's handoff is known from now on.
                ctx.host.cloudHandoff?.refreshWatch();
            } else {
                restoreComposerSubmission();
            }
        } catch {
            restoreComposerSubmission();
            /* submitBackgroundAgentTask surfaces errors */
        } finally {
            if (ctx.host.transcriptComposerHost?.isConnected) {
                ctx.remountTranscriptStickyComposer();
            } else {
                ctx.host.stickyComposerRenderUi.renderStickyComposer();
            }
        }
        return;
    }
    // Existing backend conversations render their optimistic row inside
    // submitTranscriptViaBackendConversation. Painting it here as well races with that
    // submission and can leave the follow-up visible twice.
    const clientMessageId = QaapComposerFailedSend.clientMessageId(summary.id, sentMessage);
    try {
        if (options.isLegacyTheiaChat) {
            const started = await ctx.host.submitBackgroundAgentTask(project, draft, {
                openConversation: true,
                forceVps: true,
                selectedAgentId: undefined,
                modeId,
                variables,
                pluginIds,
                autoApprove,
                approvalPolicyId: reconcileAgentApprovalPolicyId(
                    ctx.host.transcriptComposerApprovalPolicyId,
                    summary.cwd,
                ),
                imagePreviews,
            });
            if (started) {
                commitComposerSubmission();
            } else {
                restoreComposerSubmission();
            }
        } else {
            const submitted = await ctx.host.submitTranscriptViaBackendConversation(project, summary, draft, {
                selectedAgentId,
                modeId,
                variables,
                pluginIds,
                autoApprove,
                approvalPolicyId: reconcileAgentApprovalPolicyId(
                    ctx.host.transcriptComposerApprovalPolicyId,
                    summary.cwd,
                ),
                agentModel: sendModel,
                imagePreviews,
                effort: resolveComposerEffortLevel(summary.cwd, selectedAgentId, sendModel?.modelId),
                clientMessageId,
            });
            if (!submitted) {
                restoreComposerSubmission();
                ctx.host.messageService?.warn(nls.localize(
                    'qaap/mobileProjects/transcriptSendInFlight',
                    'Another message is still being sent. Your draft and attachments were restored.',
                ));
                return;
            }
            QaapComposerFailedSend.forget(summary.id);
            commitComposerSubmission();
        }
    } catch (error) {
        if (!options.isLegacyTheiaChat) {
            QaapComposerFailedSend.remember(summary.id, sentMessage, clientMessageId);
        }
        restoreComposerSubmission();
        if (isDirtyWorkspaceCancelled(error)) {
            // Cancelled on the dirty-workspace dialog: nothing was sent and the draft is back.
            return;
        }
        if (isMaxConcurrentRunsError(error)) {
            // The conversation already has the maximum number of concurrent agent runs.
            // Show a friendly message instead of a generic error — the user can wait for
            // one of the running tasks to finish and then resend.
            ctx.host.messageService?.warn(nls.localize(
                'qaap/mobileProjects/maxConcurrentRuns',
                'This task already has the maximum number of agents running. Wait for one to finish, then resend.',
            ));
        } else if (isQaapAttachmentNotFoundError(error)) {
            // A draft attachment vanished from the store: the chips stay so the user can remove and re-attach.
            ctx.host.messageService?.error(qaapAttachmentNotFoundMessage());
        } else {
            const detail = error instanceof Error ? error.message : String(error);
            ctx.host.messageService?.error(nls.localize(
                'qaap/mobileProjects/transcriptSendFailed', 'Could not send: {0}', detail
            ));
        }
    } finally {
        ctx.remountTranscriptStickyComposer();
    }
}

export function remountTranscriptStickyComposerExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
    const host = ctx.host.transcriptComposerHost;
    const project = ctx.host.transcriptComposerProject;
    const summary = ctx.host.transcriptComposerSummary;
    const chatHost = ctx.resolveComposerTranscriptChatHost(ctx.host.transcriptChatHost);
    if (!host?.isConnected || !project || !summary) {
        return;
    }
    // A remount detaches the anchor of an open Mode/Agent/Approval picker, which then dismisses
    // itself. Background remounts wait until the picker closes (user picks or clicks outside).
    if (ctx.host.stickyComposerRenderUi?.deferComposerRenderWhileSheetOpen?.('remount')) {
        return;
    }
    ctx.host.transcriptComposerMountKey = undefined;
    ctx.mountTranscriptStickyComposer(host, project, summary, chatHost ?? host);
}
