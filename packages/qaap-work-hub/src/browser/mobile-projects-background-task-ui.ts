import { isQaapAttachmentNotFoundError, qaapAttachmentNotFoundMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-errors';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES, qaapHandoffSendToDeviceBodyBytes } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapProjectChatSessionCreated as CreatedSession } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';
import { MessageService } from '@theia/core/lib/common/message-service';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { GenericCapabilitySelections } from '@theia/ai-core';
import {
    conversationToSummary,
    createConversation,
    deleteConversation,
    getConversation,
    updateConversation,
    startGoalLoop,
    type QaapAgentConversationDTO,
    type QaapAgentConversationIsolation,
    type QaapAgentConversationSummaryDTO,
    cancelConversation,
    QaapDirtyWorkspaceError,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { composerAttachmentBodyRefs } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { beginNewTaskStartup, conversationHasAgentOutput, endNewTaskStartup, QaapNewTaskStartup, resolveNewTaskStartupOutcome } from '../common/qaap-new-task-startup';
import type { QaapTranscriptUserImagePreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview';
import { messageRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    fetchAgentTaskListAll,
    mergeAgentTaskAgentOptions,
    normalizeBackendAgentId,
    readStoredAgent,
    resolveAgentModelForSubmit,
    resolveBackendAgentForTurn,
    writeStoredAgent,
    QAIQ_AGENT_ID,
    SHELL_AGENT_ID,
    type QaapAgentTaskListSnapshot,
    type QaapCreateAgentTaskQaiqModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { localizeMissingCodingAgentMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { shouldRouteSubmitToTheiaCoder } from '@theia/qaap-shared-core/lib/common/qaap-agent-submit-routing';
import { reportQaapClientError } from '@theia/qaap-shared-core/lib/common/qaap-client-error-report';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import { applyBackendInteractionModeToPrompt } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';
import { QaapDirtyWorkspaceDialog, retryAfterDirtyWorkspace, type QaapDirtyWorkspaceChoice } from './mobile-projects-workspace-dirty-dialog';
import { reconcileAgentApprovalPolicyId, type QaapAgentApprovalPolicyId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import { reconcileAgentToolApprovalRules } from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { confirmPaidModelSend, resolveSendAgentModel, sendModelBelongsToAgent, warnBlockedSend, warnChooseSendModel } from '@theia/qaap-composer/lib/browser/qaap-paid-model-send-confirm';
import { holdUnsentProjectComposerDraft } from '@theia/qaap-composer/lib/common/qaap-project-composer-draft';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { QaapBackgroundContextProvider } from '@theia/qaap-shared-core/lib/browser/qaap-background-context-provider';
import { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import type { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

/** A new task meant for the cloud whose move did not happen; the conversation was removed again. */
export class QaapCloudNewTaskNotMovedError extends Error {
    constructor(readonly outcome: string) {
        super(`cloud move ${outcome}`);
        this.name = 'QaapCloudNewTaskNotMovedError';
    }
}

export interface MobileProjectsBackgroundTaskHost {
    hasEditorEdits?: () => boolean;
    stickyComposerWorkspaceUi?: { manualBranchProjects: Set<string> };
    /** Desktop ↔ cloud handoff (new task in the cloud); unavailable off the desktop app. */
    cloudHandoff?: import('@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service').QaapCloudHandoffService;
    projects: MobileProjectEntry[];
    preparedCwdByProjectId: Map<string, string>;
    justAddedTaskId: string | undefined;
    agentsHubShellActive: boolean;
    projectsService: MobileProjectsService;
    conversations?: MobileProjectsConversations;
    backgroundContext?: QaapBackgroundContextProvider;
    messageService?: MessageService;
    activeTasks?: MobileProjectsActiveTasks;
    sessionsSidebar?: MobileWorkHubSessionsSidebar;
    delegate: { onProjectsChanged?: () => void };
    projectBootstrap?: import('@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service').QaapProjectBootstrapService;
    transcriptSheetUi: import('./mobile-projects-transcript-sheet-ui').MobileProjectsTranscriptSheetUi;
    transcriptLiveUi: import('@theia/qaap-transcript/lib/browser/mobile-projects-transcript-live-ui').MobileProjectsTranscriptLiveUi;
    expandComposerDraftForSubmit?: (draft: string) => Promise<string>;
    applyComposerAttachmentsToDraft?: (
        draft: string,
        variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>,
    ) => Promise<string>;
    shouldUseAgentsHubLanding(): boolean;
    renderSubtitle(): void;
    renderList(): void;
    seedTranscriptOptimisticSubmit(
        summary: QaapAgentConversationSummaryDTO,
        outbound: string,
        agentId?: string,
        imagePreviews?: readonly QaapTranscriptUserImagePreview[],
        pluginIds?: readonly string[],
    ): void;
    /** Roll back the pre-create idle optimistic paint when the create is rejected (e.g. 400 needs-project). */
    rollbackTranscriptOptimisticSubmit?(): void;
    syncWorkHubProjectSkillRoots(): void;
}

type QaapProjectChatSessionCreated = CreatedSession & { readonly branchNotice?: boolean };

export class MobileProjectsBackgroundTaskUi {

    /** The create that has not finished yet: a retry of the same draft in the same project reuses its key. */
    protected pendingCreate: { readonly cwd: string; readonly draft: string; readonly clientRequestId: string } | undefined;
    protected readonly backgroundSubmitInFlightByProjectId = new Set<string>();

    constructor(protected readonly host: MobileProjectsBackgroundTaskHost) { }

    /**
     * Bound a pre-create submit stage. Every await between the composer submit and the
     * `createConversation` POST is a client-side fetch/resolver with NO timeout of its own —
     * one hung stage froze the whole submit BEFORE any request reached the backend (observed
     * live: optimistic paint stuck, zero server activity, watchdog "didn't respond in time",
     * dead buttons). A bounded stage rejects instead, which the submit catch turns into a
     * visible error + optimistic rollback. The in-flight guard's `finally` also depends on the
     * inner promise settling, so an unbounded hang silently swallowed every later submit too.
     */
    protected async boundedSubmitStage<T>(
        work: Promise<T> | T,
        ms: number,
        stage: string,
        onTimeout?: () => void,
    ): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                Promise.resolve(work),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => {
                            // Abort the underlying request (if any) so a timed-out create does not keep
                            // running on a connection the UI has already abandoned.
                            onTimeout?.();
                            reject(new Error(`Timed out after ${Math.round(ms / 1000)}s while ${stage}.`));
                        },
                        ms,
                    );
                }),
            ]);
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }

    /** A unique idempotency key for one create submit (see the create call site). Overridable in tests. */
    protected newClientRequestId(): string {
        const g = globalThis as { crypto?: { randomUUID?: () => string } };
        if (typeof g.crypto?.randomUUID === 'function') {
            return g.crypto.randomUUID();
        }
        return `qaap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    /**
     * Idempotency key for a create: a retry of the same draft in the same project (after a timeout or
     * an error) gets the key of the unfinished create, so the backend answers with that conversation
     * instead of making a duplicate. A different draft or project gets a new key.
     */
    protected createRequestIdFor(cwd: string, draft: string): string {
        if (this.pendingCreate?.cwd === cwd && this.pendingCreate.draft === draft) {
            return this.pendingCreate.clientRequestId;
        }
        const clientRequestId = this.newClientRequestId();
        this.pendingCreate = { cwd, draft, clientRequestId };
        return clientRequestId;
    }

    async ensureInlineComposerCwd(project: MobileProjectEntry): Promise<string | undefined> {
        // Reuse the open workspace path ONLY when the tapped project IS that workspace. Otherwise the
        // tapped project has its own per-user repository path — falling back to the workspace root
        // (`/workspace`) here sent a container cwd the server rejects (403/400), stalling the agent.
        const workspaceCwd = this.host.projectsService.getCurrentWorkspaceCwd();
        if (
            workspaceCwd
            // Never reuse the multi-repo container root (`/workspace`) as a task cwd: the server
            // rejects it (ownership_denied → 403) and the agent stalls with "didn't respond in time"
            // and no way to recover. When the open workspace IS the container, fall through to the
            // project's own per-user repository path. (getProjectCwd already filters the container,
            // but this earlier branch bypassed that guard.)
            && !isQaapWorkspaceContainerPath(workspaceCwd)
            && this.host.projectsService.projectMatchesCurrentWorkspace(project)
        ) {
            this.host.preparedCwdByProjectId.set(project.id, workspaceCwd);
            this.host.syncWorkHubProjectSkillRoots();
            return workspaceCwd;
        }
        let cwd = this.host.projectsService.getProjectCwd(project);
        if (!cwd) {
            // Hosted hub entries carry NO usable uri (`uri: isCurrent ? current : undefined`
            // resolves to the container workspace, which getProjectCwd rightly filters), so on
            // the VPS this was ALWAYS undefined and every submit fell through to the network
            // prepare — or failed instantly. The client already KNOWS the repo's real path:
            // reuse the prepared-cwd cache, then the project's own conversations (their cwd is
            // the canonical per-user repository path).
            const prepared = this.host.preparedCwdByProjectId.get(project.id);
            if (prepared && !isQaapWorkspaceContainerPath(prepared)) {
                cwd = prepared;
            }
        }
        if (!cwd) {
            cwd = this.host.conversations?.findConversationsForProject(project)
                .map(summary => summary.cwd)
                .find(known => !!known && !isQaapWorkspaceContainerPath(known));
        }
        if (!cwd && project.github) {
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/preparingRepo', 'Preparing {0}…', project.name),
                { kind: 'loading' }
            );
            try {
                // Bounded: a hung repositories/open fetch froze the submit forever with the
                // loading snackbar up and no request ever reaching the conversation endpoint.
                cwd = await this.boundedSubmitStage(
                    this.host.projectsService.prepareProjectCwd(project),
                    90_000,
                    'preparing the repository',
                );
            } finally {
                MobileSnackbar.dismiss();
            }
        }
        if (!cwd) {
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/runTaskNoCwd', 'Open or clone this project before running a background task.'),
                { duration: 2800 }
            );
            return undefined;
        }
        this.host.preparedCwdByProjectId.set(project.id, cwd);
        this.host.syncWorkHubProjectSkillRoots();
        return cwd;
    }
    /** Overridable seam over the paid-send confirmation (see qaap-paid-model-send-confirm.ts). */
    protected confirmPaidSend(cwd: string, model: QaapCreateAgentTaskQaiqModel | undefined, agentId?: string): Promise<boolean> {
        return confirmPaidModelSend(cwd, model, agentId);
    }

    async submitBackgroundAgentTask(
        project: MobileProjectEntry,
        draft: string,
        options: {
            openConversation?: boolean;
            forceVps?: boolean;
            selectedAgentId?: string;
            /** Routing agent already chosen by submitBackgroundAgentTask (one decision per submit). */
            resolvedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
            capabilityOverrides?: Record<string, boolean>;
            genericCapabilitySelections?: GenericCapabilitySelections;
            variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>;
            pluginIds?: readonly string[];
            /** Omitted → the server's `'auto'`: a worktree only when another thread is active on the repository. */
            isolation?: QaapAgentConversationIsolation;
            /** The user chose "Continue here" on the dirty-workspace dialog: share the uncommitted tree. */
            acceptDirty?: boolean;
            agentModel?: QaapCreateAgentTaskQaiqModel;
            /** The agent `agentModel` was resolved for (the composer chip's agent); another routed agent blocks the send. */
            agentModelAgentId?: string;
            /** Opens the composer's agent/model picker when the send is held for a model choice. */
            openModelPicker?: () => void;
            /** Opens the harness sign-in when the send is held because the chosen model needs it. */
            openSignIn?: () => void;
            imagePreviews?: readonly QaapTranscriptUserImagePreview[];
            /** Create without a message, then start an "Until done" goal loop with the draft. */
            untilDone?: boolean;
            /** Create without a message, then move the conversation to Qaaq cloud and start its first turn there. */
            runInCloud?: boolean;
            /** Create without a message, then start the first turn on this linked computer ("Run in <computer>", web). */
            runOnDeviceId?: string;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
        } = {},
    ): Promise<QaapAgentConversationSummaryDTO | undefined> {
        if (this.backgroundSubmitInFlightByProjectId.has(project.id)) {
            return undefined;
        }
        // Claim the project before any await: a second submit during the paid-send confirmation must
        // be ignored, not start a second creation that overwrites this one's startup record.
        this.backgroundSubmitInFlightByProjectId.add(project.id);
        const startup = beginNewTaskStartup(project.id);
        try {
            // A paid model asks once per project per browser session before a new task starts; cancelling
            // reports no created conversation, so the caller restores the draft.
            // The repository cwd comes first: routing reads the agent stored for it, and the model and
            // paid gate are keyed by it. A cwd prepared here is handed to the send, which never routes again.
            const projectCwd = this.host.projectsService.getProjectCwd(project);
            let cwd = projectCwd;
            if (!cwd) {
                cwd = await this.prepareSubmitCwd(project);
                if (!cwd) {
                    // Not ready: nothing is sent, the caller keeps the draft.
                    this.host.rollbackTranscriptOptimisticSubmit?.();
                    return undefined;
                }
            }
            // One routing decision per submit: the agent that routes the turn is the agent the paid gate checks
            // and the agent the send carries.
            let resolvedAgentId: string;
            try {
                resolvedAgentId = await this.routeSubmitAgent(cwd, draft, options.selectedAgentId);
            } catch (error) {
                // Routing failed: abort rather than gate and send with different agents. Roll back the
                // optimistic paint so "Starting the agent…" does not linger; the draft is restored by the caller.
                this.host.rollbackTranscriptOptimisticSubmit?.();
                const reason = error instanceof Error ? error.message : String(error);
                MobileSnackbar.show(
                    nls.localize('qaap/mobileProjects/routingFailed', 'Could not choose an agent for this task: {0}', reason),
                    { kind: 'warning' },
                );
                return undefined;
            }
            if (!sendModelBelongsToAgent(resolvedAgentId, options.agentModel, options.agentModelAgentId)) {
                // The composer's model belongs to another harness: sending it would run the wrong model
                // (or the routed agent's stored one). Hold the send and let the user pick.
                this.host.rollbackTranscriptOptimisticSubmit?.();
                warnChooseSendModel(resolvedAgentId, options.openModelPicker);
                return undefined;
            }
            const modelResolution = await resolveSendAgentModel(resolvedAgentId, cwd, options.agentModel);
            if (!modelResolution.ok) {
                // Fail closed: a picker agent with no chosen model is not sent on the CLI default.
                this.host.rollbackTranscriptOptimisticSubmit?.();
                warnBlockedSend(modelResolution, resolveAgentDisplayLabel(resolvedAgentId), {
                    openSignIn: options.openSignIn,
                    openModelPicker: options.openModelPicker,
                });
                return undefined;
            }
            if (!await this.confirmPaidSend(cwd, modelResolution.model, resolvedAgentId)) {
                this.host.rollbackTranscriptOptimisticSubmit?.();
                return undefined;
            }
            return await this.submitBackgroundAgentTaskInner(project, draft, {
                ...options,
                resolvedAgentId,
                // The model the gate checked is the model the create carries, never one re-read for another harness.
                agentModel: modelResolution.model,
                ...(projectCwd ? {} : { preparedCwd: cwd }),
            }, startup);
        } finally {
            endNewTaskStartup(startup);
            this.backgroundSubmitInFlightByProjectId.delete(project.id);
        }
    }

    /**
     * Prepares the repository cwd of a project that has none yet, before anything is routed. Resolves
     * `undefined` when it cannot be prepared: the submit is then abandoned with the draft kept.
     */
    protected async prepareSubmitCwd(project: MobileProjectEntry): Promise<string | undefined> {
        const preparingMessage = nls.localize('qaap/mobileProjects/newTaskPreparing', 'Preparing the project…');
        try {
            const cwd = await this.ensureInlineComposerCwd(project);
            if (!cwd && project.github) {
                // A GitHub project that did not resolve is still being prepared; without a repository
                // the snackbar from ensureInlineComposerCwd already says to open or clone it.
                MobileSnackbar.show(preparingMessage, { kind: 'warning' });
            }
            return cwd;
        } catch (error) {
            reportQaapClientError('background-task-prepare-cwd', error);
            MobileSnackbar.show(preparingMessage, { kind: 'warning' });
            return undefined;
        }
    }

    /** Routing agent for a submit, bounded. Rejects when routing fails; the caller aborts the submit. */
    protected routeSubmitAgent(cwd: string, draft: string, selectedAgentId: string | undefined): Promise<string> {
        return this.boundedSubmitStage(
            this.selectBackendConversationAgent(cwd, draft, selectedAgentId),
            20_000,
            'selecting the agent',
        );
    }

    protected async submitBackgroundAgentTaskInner(
        project: MobileProjectEntry,
        draft: string,
        options: {
            openConversation?: boolean;
            forceVps?: boolean;
            selectedAgentId?: string;
            /** Routing agent already chosen by submitBackgroundAgentTask (one decision per submit). */
            resolvedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
            capabilityOverrides?: Record<string, boolean>;
            genericCapabilitySelections?: GenericCapabilitySelections;
            variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>;
            pluginIds?: readonly string[];
            /** Omitted → the server's `'auto'`: a worktree only when another thread is active on the repository. */
            isolation?: QaapAgentConversationIsolation;
            /** The user chose "Continue here" on the dirty-workspace dialog: share the uncommitted tree. */
            acceptDirty?: boolean;
            agentModel?: QaapCreateAgentTaskQaiqModel;
            agentModelAgentId?: string;
            openModelPicker?: () => void;
            imagePreviews?: readonly QaapTranscriptUserImagePreview[];
            /** Create without a message, then start an "Until done" goal loop with the draft. */
            untilDone?: boolean;
            /** Create without a message, then move the conversation to Qaaq cloud and start its first turn there. */
            runInCloud?: boolean;
            /** Create without a message, then start the first turn on this linked computer ("Run in <computer>", web). */
            runOnDeviceId?: string;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
            /** Repository cwd submitBackgroundAgentTask already prepared (and routed with) for this submit. */
            preparedCwd?: string;
        } = {},
        startup: QaapNewTaskStartup,
    ): Promise<QaapAgentConversationSummaryDTO | undefined> {
        try {
            const cwd = options.preparedCwd ?? await this.ensureInlineComposerCwd(project);
            if (!cwd) {
                // No usable repository path (snackbar already explained why). Roll the
                // optimistic paint back or it lingers as a phantom "streaming" conversation.
                this.host.rollbackTranscriptOptimisticSubmit?.();
                return undefined;
            }
            const created = await this.createWithDirtyWorkspaceDecision(project, cwd, draft, options, startup);
            if (!created) {
                // Cancelled on the dirty-workspace dialog: nothing was created, the caller restores the draft.
                return undefined;
            }
            const { summary, outbound } = created;
            if (resolveNewTaskStartupOutcome(startup, summary) === 'cancelAndRestore') {
                // Stop arrived while the task was being created. The create already carries the first
                // message, so the turn may be running: cancel it, then decide from what it produced.
                return this.cancelStoppedNewTask(project, summary);
            }
            if (!options.runInCloud && !options.runOnDeviceId) {
                // A task moved to the cloud or to another computer ran no local turn: no optimistic "Starting the agent…" row or stall watchdog.
                this.host.seedTranscriptOptimisticSubmit(summary, outbound, options.selectedAgentId, options.imagePreviews, options.pluginIds);
            }
            const wantsDevPreview = !options.runInCloud && !options.runOnDeviceId && messageRequestsDevPreview(draft);
            if (wantsDevPreview || (options.openConversation ?? true)) {
                await this.host.transcriptSheetUi.openTranscriptSheet(project, summary);
            }
            if (wantsDevPreview) {
                const full: QaapAgentConversationDTO = await getConversation(summary.id);
                this.host.transcriptLiveUi.onTranscriptUserMessageSubmitted(draft, full);
                this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
            }
            this.applyTaskStartedToProject(cwd, draft, summary.id);
            const startedLabel = options.runInCloud
                ? nls.localize('qaap/handoff/taskStartedInCloud', 'Task started in Qaaq cloud')
                : options.runOnDeviceId
                    ? nls.localize('qaap/handoff/device/taskSent', 'Task sent to your computer')
                    : nls.localize('qaap/mobileProjects/taskStarted', 'Task started');
            if (!created.branchNotice) {
                MobileSnackbar.show(startedLabel, { kind: 'success', duration: 1400 });
            }
            return summary;
        } catch (error) {
            // The composer painted an optimistic "streaming" conversation BEFORE this create.
            // Roll it back, or the rejected submit lingers as a phantom stream until the
            // watchdog shows "didn't respond in time" with nothing to cancel or retry.
            this.host.rollbackTranscriptOptimisticSubmit?.();
            reportQaapClientError('background-task-submit', error);
            const detail = error instanceof Error ? error.message : String(error);
            if (options.runOnDeviceId) {
                // The reason (offline, does not accept tasks…) goes where the user is looking: the hub's own toast.
                MobileSnackbar.show(detail, { kind: 'warning', duration: 8000 });
                return undefined;
            }
            this.host.messageService?.error(isQaapAttachmentNotFoundError(error)
                ? qaapAttachmentNotFoundMessage()
                : nls.localize(
                    'qaap/mobileProjects/taskStartFailed',
                    'Could not start task: {0}',
                    detail
                ));
            return undefined;
        }
    }
    /**
     * Creates the task; when the shared working tree has uncommitted changes the server answers 409
     * `dirty_workspace` and the user decides: "Start clean" retries in a worktree, "Continue here" retries
     * sharing the tree, Cancel resolves `undefined` so the caller restores the draft as not sent.
     */
    async createWithDirtyWorkspaceDecision(
        project: MobileProjectEntry,
        cwd: string,
        draft: string,
        options: Parameters<MobileProjectsBackgroundTaskUi['createProjectChatSession']>[3],
        startup?: QaapNewTaskStartup,
    ): Promise<QaapProjectChatSessionCreated | undefined> {
        try {
            return await this.createWithDirtyWorkspaceDecisionUnguarded(project, cwd, draft, options, startup);
        } catch (error) {
            if (error instanceof QaapCloudNewTaskNotMovedError) {
                // A new task for the cloud that did not move (cancelled, or the service reported why): nothing stays.
                this.host.rollbackTranscriptOptimisticSubmit?.();
                return undefined;
            }
            throw error;
        }
    }

    protected async createWithDirtyWorkspaceDecisionUnguarded(
        project: MobileProjectEntry,
        cwd: string,
        draft: string,
        options: Parameters<MobileProjectsBackgroundTaskUi['createProjectChatSession']>[3],
        startup?: QaapNewTaskStartup,
    ): Promise<QaapProjectChatSessionCreated | undefined> {
        try {
            return await this.createProjectChatSession(project, cwd, draft, options);
        } catch (error) {
            if (!(error instanceof QaapDirtyWorkspaceError)) {
                throw error;
            }
            // Until the task exists, the message lives only in this page: keep it so a reload gives it back.
            const releaseDraft = holdUnsentProjectComposerDraft(project.id, draft);
            const retried = await retryAfterDirtyWorkspace(
                error,
                async retryOptions => {
                    // Stop pressed while the dialog was open: the user asked for no task, so none is created.
                    if (startup?.stopRequested) {
                        return undefined;
                    }
                    // Reset the 90s first-output watchdog after the user confirms the modal so time spent
                    // reading the dirty-workspace prompt does not trigger a premature stream timeout.
                    this.host.transcriptLiveUi?.seedTranscriptSemanticProgressClock?.();
                    return this.createProjectChatSession(project, cwd, draft, { ...options, ...retryOptions });
                },
                (files, total, branchChoice) => this.askDirtyWorkspaceChoice(files, total, branchChoice),
                cwd,
            ).finally(releaseDraft);
            if (!retried) {
                // The server refused the create and the user cancelled (or stopped): the pre-create optimistic paint goes.
                this.host.rollbackTranscriptOptimisticSubmit?.();
            }
            return retried;
        }
    }

    /** Seam over the dirty-workspace dialog so the decision can be exercised without a DOM. */
    protected askDirtyWorkspaceChoice(files: readonly string[], total: number, branchChoice = false): Promise<QaapDirtyWorkspaceChoice | undefined> {
        return new QaapDirtyWorkspaceDialog(files, total, branchChoice).open();
    }

    /**
     * Resolves a new task whose creation was stopped. Returns the task when it stays open (the
     * prompt counts as sent: the composer commits it), or `undefined` when the task was archived
     * before any output (the composer restores the draft as not sent).
     */
    protected async cancelStoppedNewTask(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<QaapAgentConversationSummaryDTO | undefined> {
        try {
            await this.requestConversationCancel(summary.id);
        } catch (error) {
            // The stop did not reach the server, so the turn may still run: keep the task open and
            // do not restore the prompt, which may already be delivered.
            reportQaapClientError('new-task-stop', error);
            const detail = error instanceof Error ? error.message : String(error);
            this.host.messageService?.error(nls.localize('qaap/mobileProjects/cancelTaskFailed', 'Could not cancel run: {0}', detail));
            await this.host.transcriptSheetUi.openTranscriptSheet(project, summary);
            return summary;
        }
        let hasOutput = true;
        try {
            hasOutput = conversationHasAgentOutput(await this.loadConversation(summary.id));
        } catch (error) {
            // Unknown: keep the task rather than restoring a prompt that may have been delivered.
            reportQaapClientError('new-task-stop', error);
        }
        if (hasOutput) {
            // The turn produced output before the stop: it is a stopped task, not a discarded send.
            await this.host.transcriptSheetUi.openTranscriptSheet(project, summary);
            return summary;
        }
        try {
            await this.archiveConversation(summary.id);
        } catch (error) {
            reportQaapClientError('new-task-stop', error);
        }
        this.host.rollbackTranscriptOptimisticSubmit?.();
        this.host.messageService?.warn(nls.localize(
            'qaap/mobileProjects/stopBeforeTaskStartedRestored',
            'Stopped before the task started. Your draft was restored.',
        ));
        return undefined;
    }

    /** Seams over the conversation client so the stop outcome can be exercised without a backend. */
    protected requestConversationCancel(id: string): Promise<void> {
        return cancelConversation(id).then(() => undefined);
    }

    protected loadConversation(id: string): Promise<QaapAgentConversationDTO> {
        return getConversation(id);
    }

    protected async archiveConversation(id: string): Promise<void> {
        await updateConversation(id, { archived: true });
    }

    async createProjectChatSession(
        project: MobileProjectEntry,
        cwd: string,
        draft: string,
        options: {
            forceVps?: boolean;
            selectedAgentId?: string;
            /** Routing agent already chosen by submitBackgroundAgentTask (one decision per submit). */
            resolvedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
            capabilityOverrides?: Record<string, boolean>;
            genericCapabilitySelections?: GenericCapabilitySelections;
            variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>;
            pluginIds?: readonly string[];
            isolation?: QaapAgentConversationIsolation;
            autoBranch?: 'isolated';
            acceptDirty?: boolean;
            agentModel?: QaapCreateAgentTaskQaiqModel;
            latencyMarks?: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapPostConversationMessageOptions['latencyMarks'];
            untilDone?: boolean;
            /** Create without a message, then move the conversation to Qaaq cloud and start its first turn there. */
            runInCloud?: boolean;
            /** Create without a message, then start the first turn on this linked computer ("Run in <computer>", web). */
            runOnDeviceId?: string;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
        },
    ): Promise<QaapProjectChatSessionCreated> {
        const agent = options.resolvedAgentId ?? await this.boundedSubmitStage(
            this.selectBackendConversationAgent(cwd, draft, options.selectedAgentId),
            20_000,
            'selecting the agent',
        );
        const outbound = await this.boundedSubmitStage(
            this.resolveOutboundMessage(draft, options),
            30_000,
            'expanding the draft',
        );
        const agentModel = resolveAgentModelForSubmit(agent, cwd, options.agentModel);
        const approvalPolicyId = (options.approvalPolicyId
            ?? reconcileAgentApprovalPolicyId(undefined, cwd)) as QaapAgentApprovalPolicyId;
        const toolApprovalRules = options.toolApprovalRules
            ?? reconcileAgentToolApprovalRules(approvalPolicyId, cwd, undefined);
        // Optional preamble: on a hung/failed prompt-variable resolution, degrade to none
        // rather than failing the submit.
        const contextPreamble = this.host.backgroundContext
            ? await this.boundedSubmitStage(
                this.host.backgroundContext.resolve({ text: draft, variables: options.variables }),
                15_000,
                'resolving the background context',
            ).catch(() => undefined)
            : undefined;
        // Idempotency key for this submit: if the create POST is slow enough that the 60s bound below
        // fires, the backend may still create the conversation. A retry carrying the SAME key returns
        // that conversation instead of spawning a duplicate. Reused for the whole submit intent.
        const clientRequestId = this.createRequestIdFor(cwd, draft);
        // The switches of the project's composer (user MCP servers): the backend stores them as the new conversation's
        // attachments before its first turn; the local copy then moves to the conversation's scope.
        const userMcpServerIds = QaapUserMcpAttachmentStore.shared.idsFor(QaapUserMcpAttachmentStore.projectScope(project.id));
        // Uploaded attachments of the first message go by id; their paths never enter the prompt text.
        const attachments = composerAttachmentBodyRefs(options.variables);
        // The limit is the UTF-8 size of the whole request body (the backend's JSON parser stops at 100 KB), not characters.
        if (options.runOnDeviceId && qaapHandoffSendToDeviceBodyBytes(options.runOnDeviceId, outbound) > QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES) {
            throw new Error(nls.localize('qaap/handoff/device/messageTooLong',
                'This message is too long to start on your computer ({0} bytes; at most {1}). Shorten it or run the task here.',
                String(qaapHandoffSendToDeviceBodyBytes(options.runOnDeviceId, outbound)), String(QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES)));
        }
        if (options.runOnDeviceId && options.untilDone) {
            throw new Error(nls.localize('qaap/handoff/device/untilDoneNotOnComputer',
                '"Until done" cannot run on another computer yet. Turn it off, or run the task here.'));
        }
        if (attachments && options.runOnDeviceId && !options.untilDone) {
            throw new Error(nls.localize('qaap/handoff/device/attachmentsNotOnComputer',
                'Attachments cannot be sent with a task started on another computer yet. Remove them or run the task here.'));
        }
        if (attachments && options.runInCloud && !options.untilDone) {
            // The cloud side has its own attachment store: carrying stored attachments across the move is not built yet
            // (handoff phase), so refuse instead of starting the task without them.
            throw new Error(nls.localize(
                'qaap/composer/attachmentsNotInCloudYet',
                'Attachments cannot be sent with a task started in Qaaq cloud yet. Remove them or run the task here.',
            ));
        }
        const manual = this.host.stickyComposerWorkspaceUi?.manualBranchProjects;
        const automatic = (options.isolation ?? 'auto') === 'auto' && !options.runOnDeviceId && !options.runInCloud
            && !options.acceptDirty && !manual?.has(project.id);
        const createController = new AbortController();
        const conversation = await this.boundedSubmitStage(createConversation({
            cwd,
            clientRequestId,
            agent,
            title: draft,
            // "Until done": the goal loop posts the first turn itself (start requires an idle thread). In the cloud: the
            // move starts the first turn there (a move requires an idle thread too).
            ...(options.untilDone || options.runInCloud || options.runOnDeviceId ? {} : {
                message: outbound,
                pluginIds: options.pluginIds,
                ...(attachments ? { attachments } : {}),
            }),
            interactionModeId: options.modeId,
            effort: options.effort,
            approvalPolicyId,
            toolApprovalRules,
            latencyMarks: options.latencyMarks,
            ...(userMcpServerIds.length > 0 ? { userMcpServerIds } : {}),
            ...(options.runOnDeviceId ? { isolation: 'worktree' as const } : options.isolation ? { isolation: options.isolation } : {}),
            autoBranch: automatic ? (this.host.hasEditorEdits?.() === false ? 'clean' : 'editing') : options.autoBranch,
            ...(options.acceptDirty ? { acceptDirty: true } : {}),
            ...(contextPreamble ? { contextPreamble } : {}),
            ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
            ...(options.autoApprove === false
                ? { autoApprove: false }
                : options.autoApprove === true
                    ? { autoApprove: true }
                    : {}),
        }, createController.signal), 60_000, 'creating the conversation', () => createController.abort());
        if (this.pendingCreate?.clientRequestId === clientRequestId) {
            this.pendingCreate = undefined;
        }
        manual?.delete(project.id);
        QaapUserMcpAttachmentStore.shared.adoptDraft(project.id, conversation.id);
        const notices: string[] = [];
        if (conversation.startedFrom) {
            notices.push(nls.localize('qaap/chatBranch/startedFrom', 'Started from {0}', conversation.startedFrom));
        }
        if (conversation.worktreeBranch && options.isolation !== 'worktree') {
            notices.push(nls.localize('qaap/mobileProjects/autoWorktree', 'Running in an isolated worktree so agents do not conflict.'));
        }
        if (conversation.branchOffline) {
            notices.push(nls.localize('qaap/chatBranch/offline', 'Could not refresh the remote. Using the local branch.'));
        }
        const branchNotice = notices.length > 0;
        if (branchNotice) {
            const duration = conversation.startedFrom ? 6000 : conversation.branchOffline ? 8000 : 2200;
            MobileSnackbar.show(notices.join(' '), conversation.branchOffline ? { kind: 'warning', duration } : { duration });
        }
        if (options.runInCloud && !options.untilDone) {
            const moved = await this.moveCreatedConversationToCloud(conversation, cwd, outbound);
            const movedSummary = conversationToSummary(moved);
            this.host.conversations?.recordSnapshot(movedSummary);
            return { summary: movedSummary, outbound };
        }
        if (options.runOnDeviceId && !options.untilDone) {
            const started = await this.startCreatedConversationOnDevice(conversation, options.runOnDeviceId, outbound);
            const startedSummary = conversationToSummary(started);
            this.host.conversations?.recordSnapshot(startedSummary);
            return { summary: startedSummary, outbound, branchNotice };
        }
        if (options.untilDone) {
            const started = await this.startGoalLoopOnCreatedConversation(conversation.id, draft, outbound, options.pluginIds, attachments);
            const startedSummary = conversationToSummary(started);
            this.host.conversations?.recordSnapshot(startedSummary);
            return { summary: startedSummary, outbound, branchNotice };
        }
        const summary = conversationToSummary(conversation);
        this.host.conversations?.recordSnapshot(summary);
        return { summary, outbound, branchNotice };
    }

    /**
     * New task with "Cloud" picked: the conversation was created here without a message; move it to Qaaq cloud and
     * start its first turn there (`doc/qaap-cloud-handoff.md`). When the move is cancelled or fails (the service has
     * said why) the empty conversation is removed again and the draft goes back to the composer.
     */
    protected async moveCreatedConversationToCloud(conversation: QaapAgentConversationDTO, cwd: string, outbound: string): Promise<QaapAgentConversationDTO> {
        const outcome = await this.host.cloudHandoff?.moveToCloud({
            conversationId: conversation.id,
            projectKey: conversation.parallelBaseCwd ?? cwd,
            start: outbound,
        }) ?? 'unavailable';
        if (outcome !== 'moved') {
            void deleteConversation(conversation.id).catch(() => undefined);
            throw new QaapCloudNewTaskNotMovedError(outcome);
        }
        return getConversation(conversation.id).catch(() => conversation);
    }

    /**
     * "Run in <computer>" (web): the conversation was created here without a message; the cloud takes its first message and
     * hands the task to that computer. When the cloud refuses, the empty conversation is removed and the reason is thrown
     * for the toast (the draft is restored by the caller).
     */
    protected async startCreatedConversationOnDevice(conversation: QaapAgentConversationDTO, deviceId: string, outbound: string): Promise<QaapAgentConversationDTO> {
        try {
            const handoff = this.host.cloudHandoff;
            if (!handoff) {
                throw new Error(nls.localize('qaap/handoff/device/startFailed', 'Could not start this task on your computer. Try again.'));
            }
            await handoff.startOnDevice(conversation.id, deviceId, outbound);
        } catch (error) {
            void deleteConversation(conversation.id).catch(() => undefined);
            throw error;
        }
        return getConversation(conversation.id).catch(() => conversation);
    }

    /**
     * Starts the goal loop on a conversation created without a message. On a rejected start the
     * empty conversation is removed again and the backend's reason is rethrown for the toast.
     */
    protected async startGoalLoopOnCreatedConversation(
        conversationId: string,
        draft: string,
        outbound: string,
        pluginIds?: readonly string[],
        attachments?: ReadonlyArray<{ readonly id: string }>,
    ): Promise<QaapAgentConversationDTO> {
        try {
            await this.boundedSubmitStage(
                startGoalLoop(conversationId, {
                    goal: draft.trim() || outbound,
                    initialPrompt: outbound,
                    pluginIds,
                    ...(attachments?.length ? { attachments } : {}),
                }),
                30_000,
                'starting the goal loop',
            );
        } catch (error) {
            void deleteConversation(conversationId).catch(() => undefined);
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(nls.localize('theia/qaap/goalLoop/startFailed', 'Could not start Goal: {0}', detail));
        }
        return getConversation(conversationId);
    }

    protected async resolveOutboundMessage(
        draft: string,
        options: {
            modeId?: string;
            variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>;
        },
    ): Promise<string> {
        const expandedDraft = await this.host.expandComposerDraftForSubmit?.(draft) ?? draft;
        const withAttachments = await this.host.applyComposerAttachmentsToDraft?.(
            expandedDraft,
            options.variables,
        ) ?? expandedDraft;
        return applyBackendInteractionModeToPrompt(withAttachments, options.modeId);
    }
    shouldUseTheiaCoder(content: string, selectedAgentId?: string, options: { forceVps?: boolean; isLegacyTheiaChat?: boolean } = {}): boolean {
        return shouldRouteSubmitToTheiaCoder({
            draft: content,
            selectedAgentId,
            forceVps: options.forceVps,
            isLegacyTheiaChat: options.isLegacyTheiaChat,
        });
    }
    async loadBackendAgentSnapshot(options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string }): Promise<QaapAgentTaskListSnapshot> {
        this.host.activeTasks?.start();
        try {
            const snapshot = await fetchAgentTaskListAll(options);
            const agents = mergeAgentTaskAgentOptions(snapshot.agents, this.host.activeTasks?.getAgents() ?? []);
            return {
                ...snapshot,
                agents,
                agentConfigured: snapshot.agentConfigured || (this.host.activeTasks?.isAgentConfigured() ?? false),
            };
        } catch {
            const liveAgents = this.host.activeTasks?.getAgents() ?? [];
            return {
                agents: mergeAgentTaskAgentOptions(liveAgents),
                defaultAgent: this.host.activeTasks?.getDefaultAgent(),
                agentConfigured: this.host.activeTasks?.isAgentConfigured() ?? false,
                // If the backend snapshot itself is unavailable, leave the final decision to the
                // backend conversation preflight instead of misreporting a missing executable.
                qaiqInstalled: this.host.activeTasks
                    ? this.host.activeTasks.getAgents().some(agent => agent.id === QAIQ_AGENT_ID)
                    : true,
                qaiqModels: [],
            };
        }
    }
    async selectBackendConversationAgent(
        cwd: string,
        prompt: string,
        selectedAgentId?: string,
        conversationAgentId?: string,
    ): Promise<string> {
        // Shell is a local builtin and does not depend on the VPS agent catalog. In hosted mode
        // the catalog request can be delayed while the tenant backend is warming; waiting for it
        // here made an explicit @shell submit roll back after 20s even though the command runner
        // was already available. Honour the user's explicit builtin selection immediately.
        const explicitAgent = selectedAgentId?.trim().replace(/^@/, '').toLowerCase();
        if (explicitAgent === SHELL_AGENT_ID) {
            writeStoredAgent(cwd, SHELL_AGENT_ID);
            return SHELL_AGENT_ID;
        }
        // A picker selection is already an explicit user choice. Do not re-fetch the VPS
        // catalog before every submit: the catalog can still be warming even though the
        // selected harness is installed and runnable. The backend remains the authority for
        // whether the executable is usable when the conversation is created.
        const normalizedExplicitAgent = normalizeBackendAgentId(explicitAgent);
        if (normalizedExplicitAgent) {
            writeStoredAgent(cwd, normalizedExplicitAgent);
            return normalizedExplicitAgent;
        }
        const snapshot = await this.loadBackendAgentSnapshot();
        const resolved = resolveBackendAgentForTurn(prompt, snapshot.agents, {
            explicitAgentId: selectedAgentId,
            storedAgentId: readStoredAgent(cwd),
            defaultAgentId: snapshot.defaultAgent,
            conversationAgentId,
        });
        if (!resolved) {
            throw new Error(localizeMissingCodingAgentMessage());
        }
        writeStoredAgent(cwd, resolved);
        return resolved;
    }
    applyTaskStartedToProject(cwd: string, title: string, taskId: string): void {
        this.host.projects = this.host.projects.map(project => {
            const projectCwd = this.host.preparedCwdByProjectId.get(project.id)
                ?? this.host.projectsService.getProjectCwd(project);
            if (projectCwd !== cwd && !this.host.activeTasks?.findTasksForProject(project).some(task => task.id === taskId)) {
                return project;
            }
            this.host.preparedCwdByProjectId.set(project.id, cwd);
            return {
                ...project,
                status: 'working' as const,
                task: title,
                lastActive: nls.localize('qaap/mobileProjects/lastActiveNow', 'now'),
                progress: Math.max(project.progress, 0.04),
            };
        });
        this.host.justAddedTaskId = taskId;
        const preserveAgentsShell = this.host.agentsHubShellActive && this.host.shouldUseAgentsHubLanding();
        if (preserveAgentsShell) {
            this.host.renderSubtitle();
            this.host.delegate.onProjectsChanged?.();
            this.host.sessionsSidebar?.refreshList();
        } else {
            this.host.renderList();
            this.host.renderSubtitle();
            this.host.delegate.onProjectsChanged?.();
        }
        window.setTimeout(() => {
            if (this.host.justAddedTaskId === taskId) {
                this.host.justAddedTaskId = undefined;
                if (preserveAgentsShell) {
                    this.host.sessionsSidebar?.refreshList();
                } else if (typeof document !== 'undefined') {
                    // The 1400ms delay only exists to drop the one-shot "just added" flash from the
                    // new row (the `theia-mobile-projects-flash-in 1.4s` animation just ended). Strip
                    // that class in place instead of rebuilding the entire hub list — SSE/detail ticks
                    // already keep the list current through the incremental patcher.
                    document.querySelectorAll('.theia-mobile-projects-task-item.theia-mod-flash')
                        .forEach(el => el.classList.remove('theia-mod-flash'));
                }
            }
        }, 1400);
    }
}
