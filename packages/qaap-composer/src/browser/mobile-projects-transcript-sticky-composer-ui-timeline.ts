import { QaapComposerInlineTokens } from '../common/qaap-composer-inline-tokens';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
// Extracted from mobile-projects-transcript-sticky-composer-ui.ts

import {
    conversationToSummary,
    isLastTurnCancelled,
    recordConversationGitAction,
    respondTaskPullRequestConsent,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
    type QaapMessageDeliveryMode,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { resolveTaskPullRequestConsentAction, type TaskPullRequestConsentAction } from './qaap-task-pr-consent';
import { applyQaapCloudHandoffComposerReadOnly, syncQaapCloudHandoffBanner, type QaapRemoteStatusView } from './qaap-cloud-handoff-banner';
import { isQaapTranscriptRemotePending, resolveQaapTranscriptRemoteStatus, returnTextToTranscriptComposer } from './mobile-projects-transcript-sticky-composer-ui-remote';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import {
    isQaapCloudHandoffComposerReadOnly,
    resolveQaapCloudWebHandoffUiState,
    type QaapCloudHandoffUiState,
    resolveQaapMoveToCloudChip,
    pickFreshestQaapHandoffLease,
    resolveQaapMoveToDevicePill,
} from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { qaapStopAck } from '@theia/qaap-shared-core/lib/browser/qaap-stop-ack';
import type { QaapGitCommitActionFacts } from '@theia/qaap-shared-core/lib/common/qaap-git-commit-action-record';
import { createComposerGitActionDisplayMarker } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import { requestTaskComposerFocusOnOpen } from './qaap-task-open-composer-focus';
import { isTranscriptAgentExecutionBusy } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import {
    type TranscriptFollowUpEntry,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { attachComposerPlugin, createComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { QaapPendingUserMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapQueuedMessageAction } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-render-ui-context';
import {
    type QaapGitCommitWorkflowAction,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import {
    buildStickyComposerChangesPillFingerprint,
    patchStickyComposerChangesPillHost,
    renderStickyComposerChangesPill,
    syncStickyComposerRunAppOwner,
    type StickyComposerActivityStackOptions,
    type StickyComposerCloudMoveAction,
} from './qaap-sticky-composer-activity-stack';
import {
    parkWorkingControlFromAncestor,
    transferWorkingControlToHost,
} from './qaap-sticky-composer-working-agents-popover';
import { ensureStickyComposerPillRow, transferGoalLoopPillToHost, transferStepPillToHost } from './qaap-sticky-composer-step-pill';
import { TRANSCRIPT_BG_JOBS_CONTROL_CLASS, transferTranscriptBackgroundJobsPillToHost } from '@theia/qaap-transcript/lib/browser/qaap-transcript-background-jobs-row';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';

export function appendRunningGitActionToTranscriptExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    action: QaapGitCommitWorkflowAction,): string | undefined {
    const messageId = `pending-git-action-${Date.now()}`;
    const metadata = ctx.buildGitActionMetadata(action, 'running');
    const message: QaapAgentMessageDTO = {
        id: messageId,
        role: 'user',
        content: createComposerGitActionDisplayMarker(metadata),
        createdAt: Date.now(),
    };
    ctx.pendingGitActionMessageId = messageId;
    const base = ctx.host.transcriptLastConv?.id === summary.id
        ? ctx.host.transcriptLastConv
        : undefined;
    if (!base) {
        return messageId;
    }
    const next: QaapAgentConversationDTO = {
        ...base,
        updatedAt: Date.now(),
        messages: [...base.messages, message],
    };
    ctx.applyGitActionTranscriptConversation(summary, next);
    return messageId;
}

export function markPendingGitActionFailedExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    action: QaapGitCommitWorkflowAction, error?: string,): void {
    const pendingId = ctx.pendingGitActionMessageId;
    const base = ctx.host.transcriptLastConv?.id === summary.id
        ? ctx.host.transcriptLastConv
        : undefined;
    if (!pendingId || !base) {
        return;
    }
    const metadata = ctx.buildGitActionMetadata(action, 'failed', { error });
    const next: QaapAgentConversationDTO = {
        ...base,
        updatedAt: Date.now(),
        messages: base.messages.map(message => message.id === pendingId
            ? { ...message, content: createComposerGitActionDisplayMarker(metadata) }
            : message),
    };
    ctx.applyGitActionTranscriptConversation(summary, next);
}

export function applyGitActionTranscriptConversationExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    conv: QaapAgentConversationDTO,): void {
    if (ctx.host.transcriptOpenSummary?.id !== summary.id) {
        return;
    }
    ctx.host.transcriptLastConv = conv;
    ctx.host.conversations?.cacheDocument(conv);
    const updatedSummary = conversationToSummary(conv);
    ctx.host.transcriptOpenSummary = updatedSummary;
    if (ctx.host.transcriptComposerSummary?.id === summary.id) {
        ctx.host.transcriptComposerSummary = updatedSummary;
    }
    ctx.host.conversations?.recordSnapshot(updatedSummary);
    const chatHost = ctx.host.resolveActiveTranscriptChatHost() ?? ctx.host.transcriptChatHost;
    if (chatHost) {
        ctx.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, conv);
    }
}

export interface ComposerGitActionRecordOptions extends QaapGitCommitActionFacts {
    readonly status: 'completed' | 'failed';
    readonly replaceMessageId?: string;
    /** Task baseline the commit answered; the conversation keeps it for the next commit and the Changes list. */
    readonly baselineCommit?: string;
}

export async function recordComposerGitActionInTranscriptExtracted(
    ctx: MobileProjectsTranscriptStickyComposerUiContext,
    summary: QaapAgentConversationSummaryDTO,
    action: QaapGitCommitWorkflowAction,
    options: ComposerGitActionRecordOptions,
): Promise<void> {
    try {
        const updated = await recordConversationGitAction(summary.id, ctx.buildGitActionMetadata(action, options.status, options), {
            replaceMessageId: options.replaceMessageId,
            baselineCommit: options.baselineCommit,
        });
        if (!updated || ctx.host.transcriptOpenSummary?.id !== summary.id) {
            if (options.status === 'completed' && ctx.host.transcriptLastConv?.id === summary.id && options.replaceMessageId) {
                const metadata = ctx.buildGitActionMetadata(action, 'completed', options);
                const next: QaapAgentConversationDTO = {
                    ...ctx.host.transcriptLastConv,
                    updatedAt: Date.now(),
                    messages: ctx.host.transcriptLastConv.messages.map(message => message.id === options.replaceMessageId
                        ? { ...message, content: createComposerGitActionDisplayMarker(metadata) }
                        : message),
                };
                ctx.applyGitActionTranscriptConversation(summary, next);
            }
            return;
        }
        ctx.applyGitActionTranscriptConversation(summary, updated);
    } catch {
        if (options.status === 'completed' && ctx.host.transcriptLastConv?.id === summary.id && options.replaceMessageId) {
            const metadata = ctx.buildGitActionMetadata(action, 'completed', options);
            const next: QaapAgentConversationDTO = {
                ...ctx.host.transcriptLastConv,
                updatedAt: Date.now(),
                messages: ctx.host.transcriptLastConv.messages.map(message => message.id === options.replaceMessageId
                    ? { ...message, content: createComposerGitActionDisplayMarker(metadata) }
                    : message),
            };
            ctx.applyGitActionTranscriptConversation(summary, next);
        }
    }
}

export function buildComposerActivityFingerprintExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    activityOptions: StickyComposerActivityStackOptions,
    activityFiles: {
        readonly files: readonly StickyComposerChangedFileView[];
        readonly stats?: { readonly added: number; readonly removed: number };
        readonly statsScope?: 'turn' | 'task';
        readonly statsBaselineCommit?: string;
    },): string {
    const pathsKey = activityFiles.files.map(file => file.path).sort().join('\n');
    return [
        pathsKey,
        activityFiles.stats?.added ?? 0,
        activityFiles.stats?.removed ?? 0,
        activityOptions.agentWorking ? 1 : 0,
    ].join('|');
}

export function syncComposerActivityFingerprintExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    project?: MobileProjectEntry,
    activityOptions?: StickyComposerActivityStackOptions,): void {
    const conv = ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined;
    const resolvedProject = project ?? ctx.host.transcriptComposerProject;
    const activityFiles = resolvedProject
        ? ctx.resolveComposerActivityFilesForStack(resolvedProject, summary, conv)
        : ctx.host.transcriptMessagesUi.resolveComposerActivityFiles(conv, summary);
    const options = activityOptions
        ?? ctx.buildTranscriptComposerActivityOptions(resolvedProject ?? ctx.host.transcriptComposerProject!, summary);
    ctx.lastComposerActivityFingerprint = ctx.buildComposerActivityFingerprint(summary, options, activityFiles);
    ctx.lastComposerChangesPillFingerprint = buildStickyComposerChangesPillFingerprint(options);
}

type TranscriptTaskPrState = Pick<QaapAgentConversationDTO, 'id' | 'taskPullRequest' | 'taskPullRequestEnabled' | 'linkedPullRequest'>;

/** Newest task-PR state seen per composer context (a live update can land before the transcript stores it). */
const latestTaskPrStateByContext = new WeakMap<object, TranscriptTaskPrState>();
/** Last `<conversation>#<consent key>` the activity stack was refreshed for. */
const lastTaskPrConsentKeyByContext = new WeakMap<object, string>();

/**
 * "Create PR & watch CI" for the Changes menu while the task pull request waits for the owner's consent
 * (see {@link resolveTaskPullRequestConsentAction}); `undefined` once answered or when there is nothing to ask.
 */
export function resolveTranscriptTaskPrConsentExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    latest?: TranscriptTaskPrState,): TaskPullRequestConsentAction | undefined {
    const mounted = ctx.host.transcriptComposerSummary;
    if (!mounted) {
        return undefined;
    }
    if (latest?.id === mounted.id) {
        latestTaskPrStateByContext.set(ctx, latest);
    }
    const remembered = latestTaskPrStateByContext.get(ctx);
    const lastConv = ctx.host.transcriptLastConv;
    // A live conversation update or the open summary are newer than the copy the composer was mounted with.
    const state: TranscriptTaskPrState = remembered?.id === mounted.id
        ? remembered
        : lastConv?.id === mounted.id
            ? lastConv
            : ctx.host.transcriptOpenSummary?.id === mounted.id ? ctx.host.transcriptOpenSummary : mounted;
    const linked = state.linkedPullRequest;
    const proposal = linked?.number && linked.state === 'open' ? undefined : state.taskPullRequest;
    return resolveTaskPullRequestConsentAction({
        summary: { id: mounted.id, taskPullRequest: proposal, taskPullRequestEnabled: state.taskPullRequestEnabled },
        allow: async scope => {
            try {
                const full = await respondTaskPullRequestConsent(mounted.id, true, scope === 'task' ? `${proposal!.owner}/${proposal!.repo}` : undefined);
                const summary = ctx.host.transcriptOpenSummary?.id === mounted.id ? ctx.host.transcriptOpenSummary : mounted;
                latestTaskPrStateByContext.set(ctx, full);
                ctx.host.conversations?.recordSnapshot(conversationToSummary(full));
                ctx.applyGitActionTranscriptConversation(summary, full);
                MobileSnackbar.show(nls.localize('qaap/mobileProjects/taskPrOpening', 'Opening the pull request…'),
                    { kind: 'success', duration: 2200 });
            } catch (error) {
                ctx.host.messageService?.error(nls.localize(
                    'qaap/mobileProjects/taskPrConsentFailed',
                    'Could not answer the pull request question: {0}',
                    error instanceof Error ? error.message : String(error),
                ));
                throw error;
            } finally {
                syncTranscriptTaskPrConsentBannerExtracted(ctx);
            }
        },
    });
}

/**
 * Keeps "Create PR" of the composer in step with the task pull request: re-renders the activity
 * stack when the question appears, changes repository or is answered (here or from the task card menu).
 */
/** Live `updated` subscription per composer, bound to the conversations service it listens to. */
const taskPrConsentLiveSubscriptions = new WeakMap<object, { readonly conversations: MobileProjectsConversations; readonly dispose: () => void }>();

/**
 * Re-evaluates "Create PR & watch CI" when a live summary update changes the open conversation's task pull request.
 * The task PR is recorded after the turn settled, so no streaming tick or message refreshes the composer for it: the
 * summary's own `updated` event is the only signal. The summary passed on is the newest one, ahead of the transcript.
 */
export function bindTranscriptTaskPrConsentLiveExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
    const conversations = ctx.host.conversations;
    if (!conversations || taskPrConsentLiveSubscriptions.get(ctx)?.conversations === conversations) {
        return;
    }
    taskPrConsentLiveSubscriptions.get(ctx)?.dispose();
    const subscription = conversations.onDidChangeDetail(change => {
        const conversationId = change.conversationId;
        if (change.kind !== 'updated' || !conversationId || ctx.host.transcriptComposerSummary?.id !== conversationId) {
            return;
        }
        if (!change.changedFields?.some(field => field === 'taskPullRequest' || field === 'taskPullRequestEnabled')) {
            return;
        }
        const latest = conversations.findSummaryById(conversationId);
        if (latest) {
            syncTranscriptTaskPrConsentBannerExtracted(ctx, latest);
        }
    });
    taskPrConsentLiveSubscriptions.set(ctx, { conversations, dispose: () => subscription.dispose() });
}

export function syncTranscriptTaskPrConsentBannerExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    latest?: TranscriptTaskPrState,): void {
    const mounted = ctx.host.transcriptComposerSummary;
    if (!ctx.host.transcriptComposerHost?.isConnected || !mounted) {
        return;
    }
    const current = `${mounted.id}#${resolveTranscriptTaskPrConsentExtracted(ctx, latest)?.key ?? ''}`;
    const previous = lastTaskPrConsentKeyByContext.get(ctx);
    lastTaskPrConsentKeyByContext.set(ctx, current);
    if (previous !== undefined && previous !== current) {
        ctx.refreshComposerActivityStack();
    }
}

/** What the "Move to <device>" pill showed at the last handoff sync, per composer context. */
const lastDeviceMovePillKeyByContext = new WeakMap<object, string>();

/** The newest lease a live update delivered per transcript host (see {@link resolveTranscriptHandoffLease}). */
const latestLeaseByHost = new WeakMap<object, { readonly id: string; readonly handoff: QaapAgentConversationSummaryDTO['handoff'] }>();

/**
 * The lease of the mounted conversation from every copy the transcript holds (live update, open document, open summary,
 * mounted copy): the freshest by epoch, so a finished move to a device never shows as "Moving…" from a stale copy.
 */
function resolveTranscriptHandoffLease(ctx: MobileProjectsTranscriptStickyComposerUiContext, mounted: { readonly id: string; readonly handoff?: QaapAgentConversationSummaryDTO['handoff'] },
    latest?: Pick<QaapAgentConversationDTO, 'id' | 'handoff'>): QaapAgentConversationSummaryDTO['handoff'] {
    const host = ctx.host;
    if (latest?.id === mounted.id) {
        // A live update is the newest word there is; it is remembered, because the Move-to-device pill is built from the
        // same lease later, without it, and must not fall back to a stale copy that still says "moving".
        latestLeaseByHost.set(host, { id: latest.id, handoff: latest.handoff });
        return latest.handoff;
    }
    const remembered = latestLeaseByHost.get(host);
    return pickFreshestQaapHandoffLease<NonNullable<QaapAgentConversationSummaryDTO['handoff']>>([
        remembered?.id === mounted.id ? remembered.handoff : undefined,
        host.transcriptLastConv?.id === mounted.id ? host.transcriptLastConv.handoff : undefined,
        host.transcriptOpenSummary?.id === mounted.id ? host.transcriptOpenSummary.handoff : undefined,
        mounted.handoff,
    ]);
}

/**
 * Desktop ↔ cloud handoff state of the conversation the composer shows (`doc/qaap-cloud-handoff.md`): `undefined` when
 * the handoff UI is unavailable (not the desktop app, flag off) or the composer starts a new task.
 */
export function resolveTranscriptCloudHandoffStateExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    latest?: Pick<QaapAgentConversationDTO, 'id' | 'handoff'>,): QaapCloudHandoffUiState | undefined {
    const service = ctx.host.cloudHandoff;
    const mounted = ctx.host.transcriptComposerSummary;
    if (!mounted || isAgentsHubIdleConversationSummary(mounted)) {
        return undefined;
    }
    // Newest first: a live update, the open document, the open summary, the copy the composer was mounted with.
    const handoff = resolveTranscriptHandoffLease(ctx, mounted, latest);
    if (service?.isAvailable()) {
        return service.stateOf({ id: mounted.id, handoff });
    }
    // Web/mobile side on qaaq.dev: "Back on your computer" when the desktop took the lease back. The desktop app
    // with the handoff flag off renders nothing (a returned conversation is local there).
    if (service?.isCloudSide()) {
        service.noteConversation?.({ id: mounted.id, handoff });
        // A task that moved to a computer is not "back on your computer": its remote view (see
        // resolveTranscriptRemoteComposerExtracted) decides what the phone shows and whether it may send.
        if (handoff?.state === 'local' && handoff.movedToDevice) {
            return { phase: 'local', inFlight: false };
        }
        return resolveQaapCloudWebHandoffUiState(handoff, service.listDevices?.());
    }
    return undefined;
}

/**
 * The composer row's "Move to cloud" chip: only on the desktop app, for a conversation that lives here (not returned,
 * not moving). A running turn keeps it visible but disabled. Agents Chat sessions (`theia-chat`) never move.
 */
export function resolveTranscriptComposerCloudMoveExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    agentWorking: boolean,): StickyComposerCloudMoveAction | undefined {
    const service = ctx.host.cloudHandoff;
    const mounted = ctx.host.transcriptComposerSummary;
    if (service?.isCloudSide() && mounted && mounted.source !== 'theia-chat') {
        return resolveTranscriptComposerDeviceMoveExtracted(ctx);
    }
    if (!service?.isAvailable() || !mounted || mounted.source === 'theia-chat') {
        return undefined;
    }
    const chip = resolveQaapMoveToCloudChip(resolveTranscriptCloudHandoffStateExtracted(ctx), {
        agentWorking,
        preparing: service.isPreparing(mounted.id),
    });
    if (!chip) {
        return undefined;
    }
    return {
        disabled: chip.disabled,
        busy: chip.busy,
        title: chip.reason === 'preparing'
            ? nls.localize('qaap/handoff/header/movePreparingTitle', 'Preparing the move to Qaaq cloud…')
            : chip.reason === 'turn-running'
                ? nls.localize('qaap/handoff/menu/moveWaitTitle', 'Wait for the current turn to finish, then move the conversation.')
                : nls.localize('qaap/handoff/header/moveToCloudTitle', 'Move this conversation to Qaaq cloud to continue on your phone.'),
        onMove: () => {
            service.moveToCloud({ conversationId: mounted.id, projectKey: mounted.parallelBaseCwd ?? mounted.cwd, cwd: mounted.cwd })
                .catch(error => console.error('[qaap-cloud-handoff] Move to cloud failed unexpectedly', error));
        },
    };
}

/**
 * The phone's "Move to <device>" chip (`doc/qaap-move-to-device-handoff.md`): shown only while a linked desktop is online
 * and the conversation runs in the cloud. One online desktop: the chip moves there; several: the chip names the one seen
 * last and its click offers every online desktop.
 */
export function resolveTranscriptComposerDeviceMoveExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): StickyComposerCloudMoveAction | undefined {
    const service = ctx.host.cloudHandoff;
    const mounted = ctx.host.transcriptComposerSummary;
    if (!service || !mounted || isAgentsHubIdleConversationSummary(mounted)) {
        return undefined;
    }
    const handoff = resolveTranscriptHandoffLease(ctx, mounted);
    const pill = resolveQaapMoveToDevicePill(handoff, service.listDevices());
    if (!pill) {
        return undefined;
    }
    const move = (deviceId: string): void => {
        service.moveToDevice(mounted.id, deviceId).catch(error => console.error('[qaap-cloud-handoff] Move to device failed unexpectedly', error));
    };
    const choices = [pill.primary, ...pill.others];
    return {
        disabled: pill.busy,
        busy: pill.busy,
        iconClass: 'codicon-device-desktop',
        label: pill.busy
            ? nls.localize('qaap/handoff/device/pillMoving', 'Moving to {0}…', pill.primary.deviceName)
            : nls.localize('qaap/handoff/device/pill', 'Move to {0}', pill.primary.deviceName),
        title: pill.busy
            ? nls.localize('qaap/handoff/device/pillMovingTitle', 'Waiting for {0} to take this task…', pill.primary.deviceName)
            : nls.localize('qaap/handoff/device/pillTitle', 'Continue this task on {0}. A turn that is running stops here and continues there.', pill.primary.deviceName),
        onMove: () => move(pill.primary.id),
        ...(choices.length > 1 ? { menu: choices.map(device => ({
            label: nls.localize('qaap/handoff/device/menuItem', 'Move to {0}', device.deviceName), onSelect: () => move(device.id),
        })) } : {}),
    };
}

/** {@link isTranscriptComposerHandoffReadOnlyExtracted} for a task conversation (never the new-task composer). */
export function isTranscriptComposerHandoffLockedExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    summary: QaapAgentConversationSummaryDTO): boolean {
    return !isAgentsHubIdleConversationSummary(summary) && isTranscriptComposerHandoffReadOnlyExtracted(ctx);
}

/** True while the composer must not send (the conversation lives on the other side or is moving). */
export function isTranscriptComposerHandoffReadOnlyExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): boolean {
    const state = resolveTranscriptCloudHandoffStateExtracted(ctx);
    if (state && isQaapCloudHandoffComposerReadOnly(state)) {
        return true;
    }
    // A task on a computer: only a live computer takes follow-ups from here.
    const remote = resolveTranscriptRemoteComposerExtracted(ctx);
    return remote.pending || (remote.status !== undefined && remote.status.control.mode !== 'live');
}

/**
 * True while the open task runs on a linked computer (or its device list is still pending): the cloud harness is not the one
 * that runs it, so the composer shows no harness status. Read at build time and re-checked on every handoff sync.
 */
export function isTranscriptComposerRemoteControlledExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): boolean {
    const remote = resolveTranscriptRemoteComposerExtracted(ctx);
    return remote.status !== undefined || remote.pending;
}

/**
 * The remote state of the open conversation: the computer's view (`status`), or `pending` while the device list is not in
 * yet. Both are `undefined`/`false` for an ordinary conversation.
 */
export function resolveTranscriptRemoteComposerExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    latest?: Pick<QaapAgentConversationDTO, 'id' | 'handoff'>,): { readonly status?: QaapRemoteStatusView; readonly pending: boolean } {
    const mounted = ctx.host.transcriptComposerSummary;
    if (!mounted || isAgentsHubIdleConversationSummary(mounted)) {
        return { pending: false };
    }
    const service = ctx.host.cloudHandoff;
    const handoff = resolveTranscriptHandoffLease(ctx, mounted, latest);
    return { status: resolveQaapTranscriptRemoteStatus(service, handoff), pending: isQaapTranscriptRemotePending(service, handoff) };
}

/**
 * The remote state of the conversation a send or a queue belongs to. The newest lease decides, not the one `summary` was
 * captured with: a composer built before the move to the computer was known would send to the cloud, which refuses it.
 */
export function resolveSubmitRemoteStateExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    summary: QaapAgentConversationSummaryDTO,): { readonly status?: QaapRemoteStatusView; readonly pending: boolean } {
    if (isAgentsHubIdleConversationSummary(summary)) {
        return { pending: false };
    }
    if (ctx.host.transcriptComposerSummary?.id === summary.id) {
        return resolveTranscriptRemoteComposerExtracted(ctx);
    }
    const service = ctx.host.cloudHandoff;
    return { status: resolveQaapTranscriptRemoteStatus(service, summary.handoff), pending: isQaapTranscriptRemotePending(service, summary.handoff) };
}

/** Puts the attachments and plugins of a queued follow-up back into the composer. True when it had any. */
function restoreFollowUpContext(ctx: MobileProjectsTranscriptStickyComposerUiContext, entry: TranscriptFollowUpEntry): boolean {
    const existingRequests = new Set(ctx.host.transcriptComposerContext.map(item => item.request));
    const restored = (entry.variables ?? [])
        .filter(request => !existingRequests.has(request))
        .map(request => createComposerContextEntry(request));
    ctx.host.transcriptComposerContext = [...restored, ...ctx.host.transcriptComposerContext];
    for (const plugin of entry.plugins ?? []) {
        attachComposerPlugin(ctx.host.transcriptComposerContext, plugin);
    }
    return restored.length > 0 || !!entry.plugins?.length;
}

/**
 * The composer's own queue means nothing for a task on a linked computer: the cloud refuses its messages, and no delivered
 * message ever matches its rows. It is emptied; a message the server never took returns to the composer with its attachments. True for
 * such a task.
 */
export function releaseLocalQueueOfRemoteTaskExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO): boolean {
    const remote = resolveSubmitRemoteStateExtracted(ctx, summary);
    if (!remote.status && !remote.pending) {
        return false;
    }
    const unsent = ctx.host.transcriptFollowUpQueue.peek(summary.id).filter(entry => !entry.serverSynced);
    ctx.host.transcriptFollowUpQueue.clear(summary.id);
    if (unsent.length > 0) {
        returnTextToTranscriptComposer(ctx, unsent.map(entry => entry.draft).join('\n\n'));
        // Last one first: each entry goes in front of what is there, so they end up in the order they were written.
        const restored = [...unsent].reverse().map(entry => restoreFollowUpContext(ctx, entry));
        if (restored.includes(true)) {
            // The queue is already empty, so painting the attachments does not come back here.
            ctx.remountTranscriptStickyComposer();
        }
    }
    return true;
}

/**
 * Syncs the handoff banner at the top of the transcript and the composer's read-only state with the conversation's
 * lease (and with a transfer this window runs).
 */
export function syncTranscriptCloudHandoffExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    latest?: Pick<QaapAgentConversationDTO, 'id' | 'handoff'>,): void {
    const mounted = ctx.host.transcriptComposerSummary;
    const state = resolveTranscriptCloudHandoffStateExtracted(ctx, latest);
    const remote = resolveTranscriptRemoteComposerExtracted(ctx, latest);
    const chatHost = ctx.host.transcriptChatHost;
    const service = ctx.host.cloudHandoff;
    const column = ctx.host.transcriptComposerHost?.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-column');
    // Text typed before the lock (or a send the lock refused) stays in the composer as a draft: offer to copy it.
    const draft = readTranscriptComposerHandoffDraft(ctx, column);
    const offerDraft = state?.phase === 'cloud' && !state.inFlight && !state.returnedToDesktop && !!draft.trim();
    if (chatHost?.isConnected && mounted) {
        syncQaapCloudHandoffBanner({
            anchor: chatHost,
            conversationId: mounted.id,
            state,
            remote: remote.status,
            onBringBack: () => { void service?.bringBack(mounted.id); },
            onRetryMove: () => {
                void service?.moveToCloud({ conversationId: mounted.id, projectKey: mounted.parallelBaseCwd ?? mounted.cwd, cwd: mounted.cwd });
            },
            onOpenWeb: () => service?.openOnWeb(mounted.id),
            onContinueOnPhone: service?.isAvailable() ? () => service.showContinueOnPhone(mounted.id) : undefined,
            onCopyDraft: offerDraft ? () => { void copyQaapCloudHandoffDraft(readTranscriptComposerHandoffDraft(ctx, column)); } : undefined,
        });
    }
    if (column) {
        applyQaapCloudHandoffComposerReadOnly(column, state, remote.status, remote.pending);
        // The harness hint and the agent badge are built with the composer: a move to or from a computer rebuilds it.
        const remoteControlled = remote.status !== undefined || remote.pending;
        if ((column.dataset.qaapRemoteControlled === 'true') !== remoteControlled) {
            ctx.remountTranscriptStickyComposer();
        }
    }
    // The "Move to <device>" pill lives in the composer's activity stack, which rebuilds on its own cadence: when the lease
    // this sync saw changes what the pill shows ("Moving to…" → gone), rebuild it now, together with the banner.
    if (mounted && service?.isCloudSide()) {
        const move = resolveTranscriptComposerDeviceMoveExtracted(ctx);
        const pillKey = `${mounted.id}#${move ? `${move.busy ? 'busy' : 'idle'}:${move.label ?? ''}` : ''}`;
        const previousPillKey = lastDeviceMovePillKeyByContext.get(ctx);
        lastDeviceMovePillKeyByContext.set(ctx, pillKey);
        if (previousPillKey !== undefined && previousPillKey !== pillKey) {
            ctx.refreshComposerActivityStack();
        }
    }
    // A conversation that left (or is leaving) this side cannot be stopped from here any more: a Stop still waiting for
    // its acknowledgement would keep the control on "Stopping…" for good, so the block is released.
    // A task that moved to a computer is no longer run from the cloud copy either: its Stop goes to the computer now.
    const lease = mounted ? resolveTranscriptHandoffLease(ctx, mounted, latest) : undefined;
    const leftCloud = (!!state && isQaapCloudHandoffComposerReadOnly(state)) || (lease?.state === 'local' && !!lease.movedToDevice);
    if (mounted && leftCloud && qaapStopAck.reportServerIdle(mounted.id)) {
        ctx.host.transcriptComposerSendRefresh?.();
    }
}

/** The composer's unsent text: what the input shows, else the draft state (the input may not be rebuilt yet). */
export function readTranscriptComposerHandoffDraft(ctx: MobileProjectsTranscriptStickyComposerUiContext, column: HTMLElement | null | undefined): string {
    const input = column?.querySelector<HTMLTextAreaElement>('textarea.theia-mobile-projects-sticky-composer-input');
    return input?.value.trim() ? input.value : (ctx.host.transcriptComposerDraft ?? '');
}

/** "Copy your draft": the clipboard gets the text, and a toast says whether it worked. Never sends it anywhere. */
export async function copyQaapCloudHandoffDraft(draft: string,
    clipboard: Pick<Clipboard, 'writeText'> | undefined = typeof navigator !== 'undefined' ? navigator.clipboard : undefined): Promise<boolean> {
    try {
        if (!clipboard || !draft.trim()) {
            throw new Error('clipboard unavailable');
        }
        await clipboard.writeText(draft);
        MobileSnackbar.show(nls.localize('qaap/handoff/draftCopied', 'Draft copied. Paste it in the cloud conversation.'), { kind: 'success', duration: 2400 });
        return true;
    } catch (error) {
        console.warn('[qaap-cloud-handoff] could not copy the draft', error);
        MobileSnackbar.show(nls.localize('qaap/handoff/draftCopyFailed',
            'Could not copy the draft. It stays in the composer and is there again when you bring the conversation back.'), { kind: 'warning', duration: 5000 });
        return false;
    }
}

export function refreshComposerActivityStackExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext): void {
    const host = ctx.host.transcriptComposerHost;
    const project = ctx.host.transcriptComposerProject;
    const summary = ctx.host.transcriptComposerSummary;
    if (!host?.isConnected || !project || !summary) {
        return;
    }
    syncTranscriptCloudHandoffExtracted(ctx);
    const wrap = host.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-inner');
    const card = wrap?.querySelector('.theia-mobile-projects-sticky-composer-card.theia-mod-codex');
    if (!wrap || !card) {
        ctx.remountTranscriptStickyComposer();
        return;
    }
    const activityOptions = ctx.buildTranscriptComposerActivityOptions(project, summary);
    const pillFingerprint = buildStickyComposerChangesPillFingerprint(activityOptions);
    const changesPill = renderStickyComposerChangesPill(activityOptions);
    // Run app / Starting preview… / View Preview live in the changes pill row (next to Working).
    // While that row carries one, the quick-actions strip drops its own "Run app" chip: ONE owner.
    syncStickyComposerRunAppOwner(host, activityOptions);
    // Activity row vs Working/Step-only strip share the same host class — never tear down
    // `theia-mod-working-only` during streaming ticks or Step/Working flicker every SSE.
    const pillHosts = Array.from(
        wrap.querySelectorAll(':scope > .theia-mobile-sticky-composer-changes-pill-host'),
    );
    const existingActivityPill = pillHosts.find(
        host => !host.classList.contains('theia-mod-working-only'),
    );
    const pillsOnlyHost = pillHosts.find(
        host => host.classList.contains('theia-mod-working-only'),
    );
    if (!changesPill) {
        if (existingActivityPill instanceof HTMLElement) {
            parkWorkingControlFromAncestor(existingActivityPill);
            const backgroundJobsPill = existingActivityPill.querySelector(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}`);
            existingActivityPill.remove();
            if (backgroundJobsPill) {
                // The jobs pill outlives the Changes row: move it to the pills-only strip.
                ensureStickyComposerPillRow(wrap, card as HTMLElement)?.append(backgroundJobsPill);
            }
        }
        ctx.lastComposerChangesPillFingerprint = '';
    } else if (existingActivityPill instanceof HTMLElement) {
        if (pillFingerprint === ctx.lastComposerChangesPillFingerprint
            || patchStickyComposerChangesPillHost(existingActivityPill, activityOptions)) {
            ctx.lastComposerChangesPillFingerprint = pillFingerprint;
        } else {
            if (changesPill instanceof HTMLElement) {
                transferWorkingControlToHost(existingActivityPill, changesPill);
                transferStepPillToHost(existingActivityPill, changesPill);
                transferGoalLoopPillToHost(existingActivityPill, changesPill);
                transferTranscriptBackgroundJobsPillToHost(existingActivityPill, changesPill);
            } else {
                parkWorkingControlFromAncestor(existingActivityPill);
            }
            existingActivityPill.replaceWith(changesPill);
            ctx.lastComposerChangesPillFingerprint = pillFingerprint;
        }
    } else if (pillsOnlyHost instanceof HTMLElement && changesPill instanceof HTMLElement) {
        transferWorkingControlToHost(pillsOnlyHost, changesPill);
        transferStepPillToHost(pillsOnlyHost, changesPill);
        transferGoalLoopPillToHost(pillsOnlyHost, changesPill);
        transferTranscriptBackgroundJobsPillToHost(pillsOnlyHost, changesPill);
        wrap.insertBefore(changesPill, card);
        pillsOnlyHost.remove();
        ctx.lastComposerChangesPillFingerprint = pillFingerprint;
    } else {
        wrap.insertBefore(changesPill, card);
        ctx.lastComposerChangesPillFingerprint = pillFingerprint;
    }
    card.classList.remove('theia-mod-has-activity');
    card.querySelector(':scope > .theia-mobile-sticky-composer-activity-section.theia-mod-streaming')?.remove();
    // Ensure every pill host is above the card.
    const orderedPillHosts = Array.from(
        wrap.querySelectorAll<HTMLElement>('.theia-mobile-sticky-composer-changes-pill-host'),
    );
    for (const pillEl of orderedPillHosts) {
        if (card && pillEl.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_PRECEDING) {
            wrap.insertBefore(pillEl, card);
        }
    }
    syncTranscriptTaskPrConsentBannerExtracted(ctx);
    ctx.syncComposerActivityFingerprint(summary, project, activityOptions);
    ctx.syncTranscriptQueuedFollowUpBubbles(summary);
    ctx.host.updateWorkingPillChrome();
    ctx.host.composerHeaderUi.updateStickyComposerFabLift();
}

export function refreshTranscriptComposerActivityIfNeededExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, conv: QaapAgentConversationDTO): void {
    const summary = ctx.host.transcriptComposerSummary;
    const project = ctx.host.transcriptComposerProject;
    if (!summary || summary.id !== conv.id || !project || !ctx.host.transcriptComposerHost?.isConnected) {
        return;
    }
    // The cloud lock is cheap (keyed DOM) and must follow the lease even while the window is in the background: a user
    // coming back to it must never type into a composer whose conversation already lives in the cloud.
    syncTranscriptCloudHandoffExtracted(ctx, conv);
    if (!ctx.isComposerBackgroundWorkAllowed()) {
        return;
    }
    syncTranscriptTaskPrConsentBannerExtracted(ctx, conv);
    const turnSettled = conv.status !== 'streaming';
    if (turnSettled && ctx.hasComposerFileActivity(conv)) {
        if (ctx.shouldRefetchComposerGitSnapshot(conv.id, conv)) {
            void ctx.syncComposerGitSnapshot(project, summary)
                .then(() => ctx.refreshComposerActivityStack())
                .catch(() => undefined);
        }
    }
    const activityOptions = ctx.buildTranscriptComposerActivityOptions(project, summary);
    const activityFiles = project
        ? ctx.resolveComposerActivityFilesForStack(project, summary, conv)
        : ctx.host.transcriptMessagesUi.resolveComposerActivityFiles(conv, summary);
    const fingerprint = ctx.buildComposerActivityFingerprint(summary, activityOptions, activityFiles);
    const pillFingerprint = buildStickyComposerChangesPillFingerprint(activityOptions);
    if (fingerprint === ctx.lastComposerActivityFingerprint
        && pillFingerprint === ctx.lastComposerChangesPillFingerprint) {
        ctx.host.transcriptComposerSendRefresh?.();
        return;
    }
    const previousFingerprint = ctx.lastComposerActivityFingerprint;
    ctx.lastComposerActivityFingerprint = fingerprint;
    ctx.lastComposerChangesPillFingerprint = pillFingerprint;
    const previousPaths = previousFingerprint.split('|')[1] ?? '';
    const nextPaths = fingerprint.split('|')[1] ?? '';
    if (nextPaths !== previousPaths) {
        // New file paths only — invalidate git snapshot so counts stay accurate.
        ctx.composerActivityGitFilesByConversationId.delete(conv.id);
        ctx.clearStaleComposerGitLatches(conv.id);
    }
    ctx.refreshComposerActivityStack();
    ctx.host.transcriptComposerSendRefresh?.();
}

export function isTranscriptFollowUpReadyExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO): boolean {
    if (ctx.host.transcriptFollowUpFlushInFlight) {
        return false;
    }
    if (ctx.host.transcriptLastConv?.id === summary.id) {
        return !isTranscriptAgentExecutionBusy(summary, ctx.host.transcriptLastConv);
    }
    return !isTranscriptAgentExecutionBusy(summary, undefined);
}

export async function flushTranscriptFollowUpQueueExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,): Promise<void> {
    if (releaseLocalQueueOfRemoteTaskExtracted(ctx, summary)) {
        ctx.syncTranscriptQueuedFollowUpBubbles(summary);
        return;
    }
    if (!ctx.isTranscriptFollowUpReady(summary)) {
        return;
    }
    // A Stop pauses the queued follow-ups: nothing is auto-delivered until the user sends or discards them.
    const lastConv = ctx.host.transcriptLastConv?.id === summary.id ? ctx.host.transcriptLastConv : undefined;
    // The optimistic Stop repaints the summary before this flush runs; the store snapshot it records is the
    // authoritative "cancelled" signal even when the summary handed in here was built before the Stop.
    if (summary.lastTurnCancelled === true
        || ctx.host.conversations?.findSummaryById(summary.id)?.lastTurnCancelled === true
        || (lastConv && (isLastTurnCancelled(lastConv) || lastConv.pendingUserMessagesPaused))) {
        return;
    }
    // Drop leading entries already mirrored to the server — the backend drain owns them.
    while (ctx.host.transcriptFollowUpQueue.peek(summary.id)[0]?.serverSynced) {
        ctx.host.transcriptFollowUpQueue.shift(summary.id);
    }
    ctx.refreshComposerActivityStack();
    const next = ctx.host.transcriptFollowUpQueue.shift(summary.id);
    if (!next) {
        return;
    }
    if (next.serverSynced) {
        return;
    }
    await ctx.submitQueuedFollowUpEntry(project, summary, next);
}

function resolveServerPendingIdForEntry(
    ctx: MobileProjectsTranscriptStickyComposerUiContext,
    conversationId: string,
    entry: TranscriptFollowUpEntry,
    fallbackPendingId?: string,
): string | undefined {
    if (entry.serverPendingId) {
        return entry.serverPendingId;
    }
    if (entry.clientMessageId && ctx.host.transcriptLastConv?.id === conversationId) {
        const matched = ctx.host.transcriptLastConv.pendingUserMessages?.find(
            item => item.clientMessageId === entry.clientMessageId,
        );
        if (matched?.id && !matched.id.startsWith('local-queue-')) {
            return matched.id;
        }
    }
    if (fallbackPendingId && !fallbackPendingId.startsWith('local-queue-')) {
        return fallbackPendingId;
    }
    return undefined;
}

export async function sendQueuedFollowUpNowExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    index: number,
    fallbackPending?: QaapPendingUserMessageDTO,): Promise<void> {
    const entry = ctx.host.transcriptFollowUpQueue.takeAt(summary.id, index);
    if (!entry) {
        return;
    }
    ctx.refreshComposerActivityStack();
    // A mirror still in flight leaves no serverPendingId yet, but its row carries the same clientMessageId:
    // dispatch that row instead of re-posting (a re-post with the same id would be a server no-op).
    const serverPendingId = resolveServerPendingIdForEntry(ctx, summary.id, entry, fallbackPending?.id);
    if (serverPendingId && ctx.host.transcriptMessagesUi?.dispatchQueuedMessage) {
        const clientMessageId = entry.clientMessageId ?? fallbackPending?.clientMessageId;
        await ctx.host.transcriptMessagesUi.dispatchQueuedMessage(
            summary.id,
            {
                id: serverPendingId,
                content: entry.draft,
                createdAt: Date.now(),
                ...(clientMessageId ? { clientMessageId } : {}),
            },
            'parallel',
        );
        return;
    }
    if (ctx.isTranscriptStickyComposerAgentWorking()) {
        await ctx.dispatchQueuedFollowUpInParallel(project, summary, entry);
        return;
    }
    await ctx.submitQueuedFollowUpEntry(project, summary, entry);
}

/**
 * Interrupt the running agent and process a queued message immediately.
 * Cancels the current agent turn, then submits the queued entry with deliveryMode 'interrupt'.
 */
export async function interruptQueuedFollowUpExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    index: number,): Promise<void> {
    const entry = ctx.host.transcriptFollowUpQueue.takeAt(summary.id, index);
    if (!entry) {
        return;
    }
    ctx.refreshComposerActivityStack();
    try {
        await ctx.stopOpenComposerAgentLikeComposerStop();
        await ctx.submitQueuedFollowUpEntry(project, summary, entry, { deliveryMode: 'interrupt' });
    } catch (error) {
        // Put it back in the queue if the interrupt failed.
        ctx.host.transcriptFollowUpQueue.unshift(summary.id, entry);
        ctx.refreshComposerActivityStack();
        throw error;
    }
}

export async function dispatchQueuedFollowUpInParallelExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    entry: TranscriptFollowUpEntry,): Promise<void> {
    ctx.refreshComposerActivityStack();
    (entry as TranscriptFollowUpEntry & { deliveryMode?: QaapMessageDeliveryMode }).deliveryMode = 'parallel';
    const ok = await ctx.startPeerRunOrQueue(project, summary, entry);
    if (!ok) {
        ctx.host.transcriptFollowUpQueue.unshift(summary.id, entry);
        ctx.refreshComposerActivityStack();
    }
}

/**
 * Edit a queued follow-up: its text, attachments and context return to the composer, and the entry
 * leaves the queue (its server copy is cancelled).
 */
export function editQueuedFollowUpExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext, summary: QaapAgentConversationSummaryDTO,
    index: number,
    fallbackPendingId?: string,): void {
    const entry = ctx.host.transcriptFollowUpQueue.peek(summary.id)[index];
    if (!entry) {
        return;
    }
    ctx.host.transcriptComposerDraft = QaapComposerInlineTokens.fromSent(entry.draft);
    restoreFollowUpContext(ctx, entry);
    ctx.host.transcriptFollowUpQueue.removeAt(summary.id, index);
    const serverPendingId = resolveServerPendingIdForEntry(ctx, summary.id, entry, fallbackPendingId);
    if (serverPendingId && ctx.host.transcriptMessagesUi?.cancelQueuedMessage) {
        void ctx.host.transcriptMessagesUi.cancelQueuedMessage(summary.id, serverPendingId);
    }
    ctx.syncTranscriptQueuedFollowUpBubbles(summary);
    requestTaskComposerFocusOnOpen(summary.id, undefined, { caretToEnd: true });
    ctx.remountTranscriptStickyComposer();
}

/** Whether a local queue entry is the one a queued transcript row paints. */
function isQueueEntryForPendingMessage(entry: TranscriptFollowUpEntry, pending: QaapPendingUserMessageDTO): boolean {
    if (entry.serverPendingId) {
        return entry.serverPendingId === pending.id;
    }
    return entry.draft === pending.content
        || (!!pending.clientMessageId && entry.clientMessageId === pending.clientMessageId);
}

/**
 * Runs Send now / Edit / Remove picked on a queued transcript row. The local queue owns the entry
 * while it still has one; a server-only row (for example after a reload) is acted on through the
 * durable queue, as before.
 */
export async function handleTranscriptQueuedMessageActionExtracted(ctx: MobileProjectsTranscriptStickyComposerUiContext,
    conversationId: string,
    pending: QaapPendingUserMessageDTO,
    action: QaapQueuedMessageAction,): Promise<void> {
    const messagesUi = ctx.host.transcriptMessagesUi;
    const summary = ctx.host.transcriptComposerSummary?.id === conversationId ? ctx.host.transcriptComposerSummary : undefined;
    const project = ctx.host.transcriptComposerProject;
    const index = ctx.host.transcriptFollowUpQueue.peek(conversationId)
        .findIndex(entry => isQueueEntryForPendingMessage(entry, pending));
    if (summary && project && index >= 0) {
        if (action === 'edit') {
            editQueuedFollowUpExtracted(ctx, summary, index, pending.id);
            return;
        }
        if (action === 'send') {
            await sendQueuedFollowUpNowExtracted(ctx, project, summary, index, pending);
            return;
        }
        const removed = ctx.host.transcriptFollowUpQueue.takeAt(conversationId, index);
        const serverPendingId = removed
            ? resolveServerPendingIdForEntry(ctx, conversationId, removed, pending.id)
            : (!pending.id.startsWith('local-queue-') ? pending.id : undefined);
        if (serverPendingId) {
            await messagesUi?.cancelQueuedMessage(conversationId, serverPendingId);
        }
        ctx.syncTranscriptQueuedFollowUpBubbles(summary);
        ctx.refreshComposerActivityStack();
        return;
    }
    if (action === 'send') {
        await messagesUi?.dispatchQueuedMessage(conversationId, pending, 'parallel');
        return;
    }
    if (action === 'remove') {
        await messagesUi?.cancelQueuedMessage(conversationId, pending.id);
        return;
    }
    ctx.host.transcriptComposerDraft = QaapComposerInlineTokens.fromSent(pending.content);
    for (const id of pending.pluginIds ?? []) {
        const name = id.split('@')[0].replace(/[-_]+/g, ' ');
        attachComposerPlugin(ctx.host.transcriptComposerContext, { id, name });
    }
    await messagesUi?.cancelQueuedMessage(conversationId, pending.id);
    requestTaskComposerFocusOnOpen(conversationId, undefined, { caretToEnd: true });
    ctx.remountTranscriptStickyComposer();
}
