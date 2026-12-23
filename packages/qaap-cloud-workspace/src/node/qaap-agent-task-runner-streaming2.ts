import { QAAP_HARNESS_ADAPTER_REGISTRY } from './harness/qaap-harness-adapter-registry';
import { lazyPreferenceReader } from './qaap-agent-task-runner-utils2';
import { formatTaskStartLog } from './qaap-agent-conversation-persist-policy';
import { AGENT_STOP_GRACE_TIMEOUT_MS, AGENT_STOP_SLOT_RELEASE_TIMEOUT_MS, SHELL_AGENT_ID, QAIQ_AGENT_ID, REPO_MAP_CACHE_TTL_MS, REPO_MAP_MAX_CHARS, USER_REQUEST_MAX_CHARS } from './qaap-agent-task-runner-constants';
import type { QaapAgentCommandBuildResult, QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { QaapAgentQueuePolicy } from './qaap-agent-queue-policy';
import { QaapTaskWorktreeContainment } from './qaap-task-worktree-containment';
import { QaapDesktopTaskSandbox } from './qaap-desktop-task-sandbox';
import { overOwnerOrRepoCapExtracted, sharedWorkingTreeBusyExtracted } from './qaap-agent-task-runner-render2';
import { QaapAgentStorageUnavailableError } from './qaap-agent-storage-unavailable-error';
import { QaapPlanLimit } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';
import { qaapMissingCwdError } from './qaap-missing-cwd-error';
import { QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG, QaapClaudePromptSuggestionSupport } from './qaap-claude-prompt-suggestions';
// Extracted from qaap-agent-task-runner.ts

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import type { ChildProcess } from 'child_process';
import {
    isQaapAgentTaskFinished,
    type QaapCreateAgentTaskQaiqModel,
    type QaapAgentTask,
    type QaapAgentTaskWait,
    type QaapCreateAgentTaskRequest,
} from '../common/qaap-agent-task';
import { isQaapWorkspaceContainerPath, QAAP_CONTAINER_CWD_ERROR } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import {
    QAAP_BUILTIN_AGENT_IDS,
    resolveQaapBuiltinAgentMentionId,
} from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { isQaiqAgent, resolveQaapAgentMentionToken } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { localizeMissingCodingAgentMessage, localizeProviderKeyUnreadableMessage, localizeQaiqProviderKeyMissingMessage, type QaapAgentTurnTimeoutCause } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { mustWithholdOperatorProviderCredentials } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    checkQaiqProviderCredential,
    logQaiqProviderOperatorHintOnce,
    QaapQaiqProviderKeyMissingError,
    type QaapQaiqProviderPreflightFailure,
} from './qaap-qaiq-provider-preflight';
import { resolveBackendInteractionModeSystemInstruction } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';
import { assertAgentAllowedOnHostedRuntime } from '@theia/qaap-shared-core/lib/common/qaap-hosted-agent-auth-policy';
import {
    formatQaiqInteractionFlags,
    type QaapQaiqInteractionFlagOptions,
} from '@theia/qaap-shared-core/lib/common/qaap-qaiq-interaction-flags';
import type { QaapAgentApprovalPolicyId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import { agentUsesSettingsModelCatalog } from '../common/qaap-agent-native-model-catalog';
import { findQaiqByokProvider, listByokVendorCredentialEnv } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import { canEnforceReadOnlyWorkspace } from '../common/qaap-agent-readonly-workspace';
import { antigravityBinFor, listNativeAgentModels } from './qaap-agent-native-models';
import {
    shouldUseQaiqStdioApprovals,
} from '../common/qaap-agent-approval-flags';
import {
    QAIQ_STDIO_APPROVAL_FLAGS,
} from '../common/qaap-qaiq-stdio-approvals';
import {
    resolveTaskAutoApproveFromPolicy,
} from '../common/qaap-agent-auto-approve';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { QAAP_PROJECT_TRUST_FLAGS_TEMPLATE_VAR, resolveAgentProjectTrustFlags } from '@theia/qaap-shared-core/lib/common/qaap-project-folder-trust';
import { resolveQaapHarnessCapabilities } from '@theia/qaap-shared-core/lib/common/qaap-harness-capabilities';
import {
    bindingFromQaiqModelSelection,
    formatQaiqProviderFlags,
    normalizeQaiqModelBinding,
    resolveQaapQaiqModelBinding,
    type QaapQaiqModelBinding,
} from '../common/qaap-qaiq-model-binding';
import { resolveTaskAgentModel } from '../common/qaap-agent-task';
import { agentModelFitsAgent, coerceRunnableAgentModel, resolveEffectiveRequestAgentModel } from '../common/qaap-agent-task-model-routing';
import {
    parseQaapNativeModelRoutingTable,
    QAAP_AGENT_TASK_MODELS_ENV,
    type QaapNativeModelRoutingTable,
} from '../common/qaap-agent-native-model-routing';
import { appendAgentDefaultWorkflowToPrompt, buildAgentPreviewToolsPromptBlock, buildAgentTerminalToolsPromptBlock } from '../common/qaap-agent-default-workflow';
import { isQaapAgentToolCategoryHot, type QaapAgentToolPlan } from '../common/qaap-agent-tool-plan';
import { isConversationalTurn } from '../common/qaap-agent-conversational-turn';
import { prependAgentTaskContextToPrompt, type QaapAgentRepoContext } from '../common/qaap-agent-task-context';
import { buildQaapAgentRepoProfile } from './qaap-agent-repo-profile';
import { resolveQaapHarnessInstanceRoute } from './qaap-harness-launch-overrides';
import {
    applyTemplateForPromptTransport as applyTemplateForPromptTransportHelper,
    resolveAgentPromptTransport as resolveAgentPromptTransportHelper,
    writeAgentPromptFile as writeAgentPromptFileHelper,
    planArgvPrompt as planArgvPromptHelper,
    quoteShellArg as quoteShellArgHelper,
    resolveQaiqEnvFallbackModel as resolveQaiqEnvFallbackModelHelper,
} from './qaap-agent-task-runner-utils';

export function resolveAgentModelForRequestExtracted(ctx: QaapAgentTaskRunnerContext, request: QaapCreateAgentTaskRequest,
        prompt: string, ownerLogin?: string,): QaapCreateAgentTaskQaiqModel | undefined {
        const agentId = ctx.resolveAgentId(prompt, request.agent, ownerLogin);
        // The task owner's AI settings: in hosted mode BYOK keys, model lists and aliases are stored
        // per user, so the global preference service alone would report e.g. OpenRouter as having no
        // credential and `coerceRunnableAgentModel` would swap the user's pick for the env fallback.
        // No preference guard here: only QAIQ's alias routing needs preferences, and the native-CLI
        // branch (claude & co.) must still route when none is available — the reader simply yields
        // undefined and the QAIQ path resolves to no binding, as before.
        const readPref = ctx.preferenceReaderForOwner(ownerLogin);
        const resolved = resolveEffectiveRequestAgentModel(
            request,
            readPref,
            agentId,
            {
                listNativeModels: id => listNativeAgentModels(id, ownerLogin, antigravityBinFor(ctx, id)),
                nativeTable: ctx.nativeModelRoutingTable(),
            },
        );
        if (!agentUsesSettingsModelCatalog(agentId)) {
            return resolved;
        }
        const env = ctx.previewProviderEnv(ownerLogin);
        return coerceRunnableAgentModel(
            resolved,
            readPref,
            key => env[key],
            resolveQaiqEnvFallbackModelHelper(env),
        );
}

export function nativeModelRoutingTableExtracted(ctx: QaapAgentTaskRunnerContext): QaapNativeModelRoutingTable {
        if (!ctx.cachedNativeModelRoutingTable) {
            ctx.cachedNativeModelRoutingTable = parseQaapNativeModelRoutingTable(
                process.env[QAAP_AGENT_TASK_MODELS_ENV],
            );
        }
        return ctx.cachedNativeModelRoutingTable;
}

export function createExtracted(ctx: QaapAgentTaskRunnerContext, request: QaapCreateAgentTaskRequest, ownerLogin?: string): QaapAgentTask {
        if (ctx.recoveryState === 'loading' || ctx.recoveryState === 'failed' || ctx.storageWriteFailed) {
            throw new QaapAgentStorageUnavailableError();
        }
        const prompt = (request.prompt ?? '').trim();
        const rawCommand = (request.command ?? '').trim();
        const planMode = request.interactionModeId?.trim().toLowerCase() === 'plan';
        if (!prompt && !rawCommand) {
            throw new Error('A non-empty "command" or "prompt" is required.');
        }
        if (planMode && rawCommand) {
            throw new Error(nls.localize(
                'qaap/agentTasks/planModeShellDisabled',
                'Plan mode does not allow shell tasks.',
            ));
        }
        const cwd = path.resolve(request.cwd ?? '');
        if (!path.isAbsolute(cwd) || !ctx.isDirectory(cwd)) {
            throw qaapMissingCwdError(request.cwd);
        }
        // Last line of defence, shared by every caller (endpoints, routine runner, retries): a
        // container cwd would spawn the agent over EVERY repository the user owns at once — wrong
        // scope, and an enormous LLM context billed to them. Endpoints normally reject it earlier.
        if (isQaapWorkspaceContainerPath(cwd)) {
            throw new Error(QAAP_CONTAINER_CWD_ERROR);
        }
        const clientRequestId = typeof request.clientRequestId === 'string'
            ? request.clientRequestId.trim()
            : '';
        if (clientRequestId) {
            const dedupKey = `${ownerLogin?.trim() || '_'}:${clientRequestId}`;
            const priorId = ctx.clientRequestTaskIds?.get(dedupKey);
            const prior = priorId ? ctx.tasks.get(priorId) : undefined;
            if (prior) {
                return prior;
            }
            if (priorId) {
                ctx.clientRequestTaskIds.delete(dedupKey);
            }
        }
        const resolvedAgentId = prompt ? ctx.resolveAgentId(prompt, request.agent, ownerLogin) : SHELL_AGENT_ID;
        if (planMode && resolvedAgentId === SHELL_AGENT_ID) {
            throw new Error(nls.localize(
                'qaap/agentTasks/planModeAgentRequired',
                'Choose an agent with read-only support to use Plan mode.',
            ));
        }
        if (planMode && !canEnforceReadOnlyWorkspace(resolvedAgentId)) {
            throw new Error(nls.localize(
                'qaap/agentTasks/planModeAgentUnsupported',
                'The selected agent cannot be restricted to read-only access in Plan mode.',
            ));
        }
        if (
            resolvedAgentId === SHELL_AGENT_ID
            && prompt
            && ctx.normalizeAgentId(request.agent) !== SHELL_AGENT_ID
            && ctx.extractLastAgentMention(prompt) !== SHELL_AGENT_ID
        ) {
            throw new Error(localizeMissingCodingAgentMessage());
        }
        assertAgentAllowedOnHostedRuntime(resolvedAgentId);
        const id = randomUUID();
        console.warn(formatTaskStartLog('create', id, request.clientRequestId)); // [qaap-task-start] origin of every create
        const parentId = request.parentId && ctx.tasks.has(request.parentId) ? request.parentId : undefined;
        const parentTask = parentId ? ctx.tasks.get(parentId) : undefined;
        // "Request approval" is authoritative: a stale/omitted autoApprove must never turn it into
        // auto-allowed writes plus shell calls silently auto-denied after the grace timeout.
        const autoApprove = resolveTaskAutoApproveFromPolicy(
            request.approvalPolicyId,
            request.autoApprove ?? (parentTask?.autoApprove !== false ? undefined : false),
        );
        // A task without its own worktree edits the repository's shared working tree: while the same owner has
        // another such task running in this cwd it queues (visible as `queued`) instead of racing on the same files.
        // A full workspace (over the plan's storage) runs no new turn until the owner frees space or upgrades.
        if (ctx.tenantStorageQuota?.peekOverStorageLimit(ownerLogin)) {
            throw new Error(QaapPlanLimit.tagged('storage_limit', QaapPlanLimit.describe('storage_limit')));
        }
        // A read-only delegated child shares its parent's tree on purpose and never writes it. Queuing it behind
        // the parent (which holds the shared tree while it waits for the child) would deadlock the pair.
        const readOnlyDelegatedChild = request.delegationRole === 'child' && (request.readOnlyWorkspace === true || planMode);
        const sharedWorkingTree = request.ownWorkingTree !== true && !readOnlyDelegatedChild;
        const sharedWorkingTreeQueued = sharedWorkingTree && sharedWorkingTreeBusyExtracted(ctx, ownerLogin, cwd);
        const atCapacity = ctx.isDrainingForDeploy?.() === true
            || ctx.countRunningTasks() >= ctx.maxConcurrentAgents()
            // A delegated child gets a bounded headroom above the per-user / per-repo caps (its parent holds a slot
            // while it waits for it); see overOwnerOrRepoCapExtracted. The global cap still applies.
            || overOwnerOrRepoCapExtracted(ctx, { ownerLogin, cwd, ...(request.delegationRole ? { delegationRole: request.delegationRole } : {}) })
            || sharedWorkingTreeQueued;
        if (atCapacity) {
            new QaapAgentQueuePolicy().assertCapacity(ctx.tasks.values(), ownerLogin);
        }
        const nextQueuePosition = atCapacity
            ? Math.max(0, ...[...ctx.tasks.values()]
                .filter((task: QaapAgentTask) => task.state === 'queued')
                .map((task: QaapAgentTask) => task.queuePosition)
                .filter((position: unknown): position is number => typeof position === 'number' && Number.isFinite(position))) + 1
            : undefined;
        if (ownerLogin && ctx.billingStore) {
            void ctx.billingStore.getOrCreateAccount(ownerLogin).catch(() => undefined);
        }
        const createdAt = Date.now();
        const harnessInstanceId = prompt && resolvedAgentId !== SHELL_AGENT_ID
            ? resolveQaapHarnessInstanceRoute(request.agent, lazyPreferenceReader(() => ctx.preferenceReaderForOwner(ownerLogin)))?.instanceId
            : undefined;
        const task: QaapAgentTask = {
            id,
            agentId: resolvedAgentId,
            ...(harnessInstanceId ? { harnessInstanceId } : {}),
            title: (request.title ?? '').trim() || prompt || rawCommand,
            command: rawCommand || prompt,
            cwd,
            state: atCapacity ? 'queued' : 'running',
            createdAt,
            ...(atCapacity ? {} : { startedAt: createdAt }),
            ...(nextQueuePosition !== undefined ? { queuePosition: nextQueuePosition } : {}),
            ...(atCapacity ? { waitingFor: resolveTaskWait(ctx, ownerLogin, cwd, sharedWorkingTreeQueued) } : {}),
            parentId,
            autoApprove,
            ...(request.readOnlyWorkspace || planMode ? { readOnlyWorkspace: true } : {}),
            ...(request.externalReview ? { externalReview: true } : {}),
            ...(request.interactiveQuestions ? { interactiveQuestions: true, startedByPerson: true } : {}),
            ...(request.effort ? { effort: request.effort } : {}),
            ...(ownerLogin ? { ownerLogin: ownerLogin.trim() } : {}),
            ...((request.userQuery?.trim() || prompt)
                ? { userRequest: (request.userQuery?.trim() || prompt).slice(0, USER_REQUEST_MAX_CHARS) }
                : {}),
            ...(clientRequestId ? { clientRequestId } : {}),
            sharedWorkingTree,
            ...(request.delegationRole ? { delegationRole: request.delegationRole } : {}),
            ...(request.secretAttendedViaParentTaskId ? { secretAttendedViaParentTaskId: request.secretAttendedViaParentTaskId } : {}),
            ...(request.resumedFromTaskId ? { resumedFromTaskId: request.resumedFromTaskId } : {}),
            ...(request.fallbackFromTaskId ? { fallbackFromTaskId: request.fallbackFromTaskId } : {}),
            ...(request.latencyMarks ? { latencyMarks: request.latencyMarks } : {}),
            ...(() => {
                const agentModel = ctx.resolveAgentModelForRequest(request, prompt || rawCommand, ownerLogin);
                return agentModel ? { agentModel, qaiqModel: agentModel } : {};
            })(),
        };
        ctx.tasks.set(id, task);
        if (clientRequestId) {
            const dedupKey = `${ownerLogin?.trim() || '_'}:${clientRequestId}`;
            ctx.clientRequestTaskIds ??= new Map();
            ctx.clientRequestTaskIds.set(dedupKey, id);
            while (ctx.clientRequestTaskIds.size > 512) {
                const oldest = ctx.clientRequestTaskIds.keys().next().value;
                if (oldest === undefined) {
                    break;
                }
                ctx.clientRequestTaskIds.delete(oldest);
            }
        }
        if (atCapacity) {
            ctx.queuedCreateRequests.set(id, request);
            announceQueuedTask(ctx, id);
        } else {
            void ctx.spawnProcessWhenReady(task, request);
        }
        void ctx.persist();
        ctx.onDidChangeTaskEmitter.fire({ type: 'created', task });
        return task;
}

/** The caller links the task to its conversation after `create` returns; a wait shorter than this is not worth showing. */
const QUEUED_ANNOUNCE_DELAYS_MS: readonly number[] = [400, 3000];

function announceQueuedTask(ctx: QaapAgentTaskRunnerContext, id: string): void {
        for (const delay of QUEUED_ANNOUNCE_DELAYS_MS) {
            setTimeout(() => {
                const task = ctx.tasks.get(id);
                if (task?.state === 'queued') {
                    ctx.onDidChangeTaskEmitter.fire({ type: 'updated', task });
                }
            }, delay).unref?.();
        }
}

/** The project first: with its files busy, a larger plan would not start the task any sooner. */
function resolveTaskWait(ctx: QaapAgentTaskRunnerContext, ownerLogin: string | undefined, cwd: string, workingTreeBusy: boolean): QaapAgentTaskWait {
        if (workingTreeBusy || ctx.repoAtConcurrencyCap(cwd)) {
            return { reason: 'project' };
        }
        if (ctx.ownerAtConcurrencyCap(ownerLogin)) {
            const limit = ctx.billingStore?.maxConcurrentAgentsForOwner?.(ownerLogin) ?? ctx.maxConcurrentAgentsPerUser();
            return { reason: 'plan', limit };
        }
        return { reason: 'server' };
}

/**
 * Rebuild a standalone task from its durable, already-authorized task record. The persisted
 * command is the original prompt for coding agents and the original shell command for `shell`;
 * retrying from the browser must never depend on a truncated WebSocket payload.
 */
export function retryExtracted(ctx: QaapAgentTaskRunnerContext, id: string, ownerLogin?: string): QaapAgentTask | undefined {
        const task = ctx.tasks.get(id) as QaapAgentTask | undefined;
        if (!task || (task.state !== 'failed' && task.state !== 'interrupted')) {
            return undefined;
        }
        const agentId = ctx.resolveTaskAgentId(task);
        const request: QaapCreateAgentTaskRequest = agentId === SHELL_AGENT_ID
            ? {
                title: task.title,
                command: task.command,
                cwd: task.cwd,
                parentId: task.parentId,
                autoApprove: task.autoApprove,
                readOnlyWorkspace: task.readOnlyWorkspace,
                externalReview: task.externalReview,
                // A person's turn stays one on retry and resume, even when its harness could not show questions.
                interactiveQuestions: task.interactiveQuestions || task.startedByPerson,
                effort: task.effort,
            }
            : {
                title: task.title,
                prompt: task.command,
                agent: task.harnessInstanceId ?? agentId,
                cwd: task.cwd,
                agentModel: resolveTaskAgentModel(task),
                qaiqModel: resolveTaskAgentModel(task),
                parentId: task.parentId,
                autoApprove: task.autoApprove,
                readOnlyWorkspace: task.readOnlyWorkspace,
                externalReview: task.externalReview,
                // A person's turn stays one on retry and resume, even when its harness could not show questions.
                interactiveQuestions: task.interactiveQuestions || task.startedByPerson,
                effort: task.effort,
            };
        return ctx.create(request, task.ownerLogin ?? ownerLogin);
}

/** Continue an interrupted task once, rebuilding it from the durable original request. */
export function resumeExtracted(ctx: QaapAgentTaskRunnerContext, id: string, ownerLogin?: string): QaapAgentTask | undefined {
        const task = ctx.tasks.get(id) as QaapAgentTask | undefined;
        if (!task || task.state !== 'interrupted') {
            return undefined;
        }
        const persistedReplacement = [...ctx.tasks.values()].find((candidate: QaapAgentTask) =>
            candidate.resumedFromTaskId === id && !isQaapAgentTaskFinished(candidate.state));
        if (persistedReplacement) {
            return persistedReplacement;
        }
        const priorId = ctx.resumingTaskIds?.get(id);
        const prior = priorId ? ctx.tasks.get(priorId) : undefined;
        if (prior && !isQaapAgentTaskFinished(prior.state)) {
            return prior;
        }
        if (priorId) {
            ctx.resumingTaskIds.delete(id);
        }
        const agentId = ctx.resolveTaskAgentId(task);
        const request: QaapCreateAgentTaskRequest = agentId === SHELL_AGENT_ID
            ? {
                title: task.title,
                command: task.command,
                cwd: task.cwd,
                parentId: task.parentId,
                autoApprove: task.autoApprove,
                readOnlyWorkspace: task.readOnlyWorkspace,
                externalReview: task.externalReview,
                // A person's turn stays one on retry and resume, even when its harness could not show questions.
                interactiveQuestions: task.interactiveQuestions || task.startedByPerson,
                effort: task.effort,
                resumedFromTaskId: id,
            }
            : {
                title: task.title,
                prompt: task.command,
                agent: task.harnessInstanceId ?? agentId,
                cwd: task.cwd,
                agentModel: resolveTaskAgentModel(task),
                qaiqModel: resolveTaskAgentModel(task),
                parentId: task.parentId,
                autoApprove: task.autoApprove,
                readOnlyWorkspace: task.readOnlyWorkspace,
                externalReview: task.externalReview,
                // A person's turn stays one on retry and resume, even when its harness could not show questions.
                interactiveQuestions: task.interactiveQuestions || task.startedByPerson,
                effort: task.effort,
                resumedFromTaskId: id,
            };
        const resumed = ctx.create(request, task.ownerLogin ?? ownerLogin);
        ctx.resumingTaskIds ??= new Map();
        ctx.resumingTaskIds.set(id, resumed.id);
        return resumed;
}

/** Appends the harness effort flags to the `{model_flags}` placeholder; both build branches use it. */
export function withEffortFlags(vars: Record<string, string>, effortFlags: string): Record<string, string> {
    if (!effortFlags) {
        return vars;
    }
    return { ...vars, model_flags: [vars.model_flags, effortFlags].filter(Boolean).join(' ') };
}

/**
 * Claude Code predicts the next prompt after a turn (`--prompt-suggestions`): only on a turn a person started from the
 * composer (nobody reads a suggestion of an unattended run, and each one costs a model call), never on a read-only
 * explorer or judge, and only when the installed CLI has the flag (an unknown flag fails the whole turn).
 */
export function shouldRequestPromptSuggestions(agentId: string, interactiveQuestions: boolean | undefined, readOnlyWorkspace: boolean | undefined,
        support: Pick<QaapClaudePromptSuggestionSupport, 'supports'> = QaapClaudePromptSuggestionSupport.shared): boolean {
    return agentId === 'claude' && interactiveQuestions === true && readOnlyWorkspace !== true && support.supports(process.env);
}

/** Appends {@link QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG} to the `{model_flags}` placeholder when requested. */
export function withPromptSuggestionFlag(vars: Record<string, string>, requested: boolean): Record<string, string> {
    if (!requested) {
        return vars;
    }
    return { ...vars, model_flags: [vars.model_flags, QAAP_CLAUDE_PROMPT_SUGGESTIONS_FLAG].filter(Boolean).join(' ') };
}

export function buildAgentCommandExtracted(ctx: QaapAgentTaskRunnerContext, prompt: string,
        agentId: string | undefined,
        autoApprove: boolean,
        agentModel?: QaapCreateAgentTaskQaiqModel,
        cwd?: string,
        contextPreamble?: string,
        interactionModeId?: string,
        approvalPolicyId?: string,
        toolApprovalRules?: QaapCreateAgentTaskRequest['toolApprovalRules'],
        userQuery?: string,
        readOnlyWorkspace?: boolean,
        ownerLogin?: string,
        effort?: QaapAgentEffortLevel,
        interactiveQuestions?: boolean,
        precomputedGitStatus?: string,
        toolPlan?: QaapAgentToolPlan,
        taskPullRequestFlow?: boolean,): QaapAgentCommandBuildResult {
        const id = ctx.resolveAgentId(prompt, agentId, ownerLogin);
        const turnPrompt = ctx.stripLeadingAgentMention(prompt);
        // Fail the turn rather than send a blank message: workflow and repo context added below
        // would otherwise wrap it into a non-empty prompt with no user request in it.
        if (!turnPrompt.trim()) {
            throw new Error(nls.localize(
                'theia/qaap/agentTask/emptyTurnPrompt',
                'The message for this turn is empty, so nothing was sent to {0}. Write the request again and resend it.',
                id,
            ));
        }
        const adapter = QAAP_HARNESS_ADAPTER_REGISTRY.get(id);
        const runnerPrompt = adapter.preparePrompt(id, turnPrompt, interactionModeId);
        if (id === SHELL_AGENT_ID) {
            return { command: runnerPrompt, agentId: id };
        }
        const gitAvailable = cwd ? isInsideGitCheckout(cwd) : true;
        // Questions reach the user only through Claude Code's stdio permission channel on an attended
        // turn; everywhere else the prompt keeps forbidding them and the gate denies the call.
        const agentQuestions = interactiveQuestions === true
            && id === 'claude'
            && !readOnlyWorkspace
            && !!ctx.detectedAgents.get(id)
            && resolveQaapHarnessCapabilities(id).gate === 'native-stdio'
            && approvalPolicyId !== 'full-access';
        const previewTransport = ctx.agentPreviewToolsTransport?.(id)
            ?? (ctx.agentPreviewToolsAvailable?.(id) ? 'mcp' : 'none');
        const previewBrowserTools = ctx.agentBrowserDriverEnabled?.(ownerLogin) ?? true;
        const previewFlowTools = previewBrowserTools && (ctx.agentBrowserFlowEnabled?.(ownerLogin) ?? false);
        const terminalTransport = ctx.agentTerminalToolsTransport?.(id) ?? 'none';
        // On-demand tools: a cold MCP toolset gets a one-line stub (same marker), and a workspace with no web signal
        // drops the web-only blocks. Without a plan every block is as before.
        const previewOnDemand = toolPlan && previewTransport === 'mcp' && !isQaapAgentToolCategoryHot(toolPlan, 'preview') ? toolPlan.access : undefined;
        const terminalOnDemand = toolPlan && terminalTransport === 'mcp' && !isQaapAgentToolCategoryHot(toolPlan, 'terminal') ? toolPlan.access : undefined;
        const memory = ctx.ownerMemorySettings?.(ownerLogin);
        const workflowPrompt = appendAgentDefaultWorkflowToPrompt(
            runnerPrompt,
            id,
            {
                ...(memory?.learn === false ? { learnProjectMemory: false } : {}),
                gitAvailable,
                userQuery,
                ...(taskPullRequestFlow ? { taskPullRequestFlow: true } : {}),
                ...(agentQuestions ? { agentQuestions: true } : {}),
                ...(previewTransport !== 'none' ? { previewTools: previewTransport } : {}),
                ...(!previewBrowserTools ? { previewBrowserTools: false } : {}),
                ...(previewFlowTools ? { previewFlowTools: true } : {}),
                ...(terminalTransport !== 'none' ? { terminalTools: terminalTransport } : {}),
                ...(ctx.agentGitCliAvailable?.() ? { gitCli: true } : {}),
                ...(ctx.agentBgCliAvailable?.(cwd) ? { bgCli: true } : {}),
                ...(previewOnDemand ? { previewToolsOnDemand: previewOnDemand } : {}),
                ...(terminalOnDemand ? { terminalToolsOnDemand: terminalOnDemand } : {}),
                ...(toolPlan && !isQaapAgentToolCategoryHot(toolPlan, 'preview') ? { webProject: false } : {}),
            },
        );
        // Which full MCP tool blocks the prompt really carries (a conversational turn carries none), so the system-prompt
        // guidance of the same toolset is not sent twice.
        const promptPreviewVariant = previewFlowTools ? 'flow' as const : previewBrowserTools ? 'browser' as const : 'server' as const;
        const resolvedToolPlan: QaapAgentToolPlan | undefined = toolPlan ? {
            ...toolPlan,
            ...(previewTransport === 'mcp' && workflowPrompt.includes(buildAgentPreviewToolsPromptBlock('mcp', previewBrowserTools, previewFlowTools))
                ? { promptPreviewBlock: promptPreviewVariant } : {}),
            ...(terminalTransport === 'mcp' && workflowPrompt.includes(buildAgentTerminalToolsPromptBlock('mcp')) ? { promptTerminalBlock: true } : {}),
        } : undefined;
        // Inject important project context for every agent: cross-project context from the request
        // body, the per-project info artifact, the repo's own agent instructions (CLAUDE.md /
        // AGENTS.md), and a shallow repo map — so a stateless CLI starts warm instead of cold.
        const resolvedCwd = cwd ? path.resolve(cwd) : undefined;
        // A greeting or thanks needs no workspace context: skip it so the reply cannot echo the repo.
        const conversationalTurn = isConversationalTurn(runnerPrompt, userQuery);
        // In a trusted folder Claude Code loads CLAUDE.md natively from disk; injecting it again
        // into the prompt duplicates up to 6 KB of instructions and slows TTFT. Untrusted folders
        // pass `--setting-sources user`, and repos with only AGENTS.md/.cursorrules still inject.
        const claudeReadsClaudeMdNatively = id === 'claude'
            && !!resolvedCwd
            && ctx.isProjectFolderTrusted?.(ownerLogin, resolvedCwd) === true
            && hasNonEmptyClaudeMd(resolvedCwd);
        const repoContext: QaapAgentRepoContext | undefined = resolvedCwd && !conversationalTurn
            ? {
                agentInstructions: claudeReadsClaudeMdNatively ? undefined : ctx.readAgentInstructions(resolvedCwd),
                repoMap: ctx.readRepoMap(resolvedCwd),
                relevantFiles: ctx.readRelevantFiles(resolvedCwd, userQuery),
                gitStatus: ctx.readGitStatusSnapshot(resolvedCwd, precomputedGitStatus),
                repoMemory: memory?.use === false ? undefined : ctx.readRepoMemory(resolvedCwd),
                researchLedger: ctx.readResearchLedger(resolvedCwd),
                isolatedWorktree: QaapTaskWorktreeContainment.shared.isIsolatedWorktree(resolvedCwd),
                writeSandboxed: QaapDesktopTaskSandbox.shared.appliesTo(resolvedCwd),
            }
            : undefined;
        const promptWithTaskContext = prependAgentTaskContextToPrompt(
            workflowPrompt,
            [
                memory?.instructions ? `# The user's own instructions, for all their projects\n\n${memory.instructions}` : undefined,
                conversationalTurn ? undefined : contextPreamble,
            ].filter(Boolean).join('\n\n') || undefined,
            resolvedCwd && !conversationalTurn ? ctx.readProjectInfo(resolvedCwd) : undefined,
            repoContext,
        );
        const modeInstruction = resolveBackendInteractionModeSystemInstruction(interactionModeId, { shell: id === 'codex' });
        const agentPrompt = modeInstruction
            ? `[Qaap interaction-mode system instruction]\n${modeInstruction}\n\n---\n\n${promptWithTaskContext}`
            : promptWithTaskContext;
        ctx.assertQaiqConfigured(id, ownerLogin, agentModel);
        ctx.assertAgentModelAccess(id, ownerLogin, agentModel);
        const detected = ctx.detectedAgents.get(id);
        let command: string;
        const effortFlags = adapter.formatEffortFlags(id, agentModel?.modelId, effort);
        const interaction: QaapQaiqInteractionFlagOptions = {
            interactionModeId,
            approvalPolicyId: approvalPolicyId === 'approve-for-me'
                ? undefined
                : approvalPolicyId as QaapAgentApprovalPolicyId | undefined,
            autoApprove: autoApprove ? true : false,
        };
        const approvalOptions = {
            agentId: id,
            approvalPolicyId: approvalPolicyId as QaapAgentApprovalPolicyId | undefined,
            autoApprove,
            interactionModeId,
            toolApprovalRules,
            readOnlyWorkspace,
            codexSupportsApproveForMe: detected?.codexSupportsApproveForMe,
            // Seatbelt cannot nest: under the desktop task sandbox Codex runs without its own sandbox-exec.
            codexOwnSandboxOff: ctx.runsInTaskSandbox?.() === true || QaapDesktopTaskSandbox.shared.appliesTo(resolvedCwd),
            codexGated: ctx.toolGateWired?.() === true,
        };
        // A read-only turn is never routed through the interactive stdio approval flow: that flow
        // exists so a human can say yes to a write, and on a read-only turn there is no write to say
        // yes to. Letting it through would also append QAIQ_STDIO_APPROVAL_FLAGS after the read-only
        // flags and hand the permission decision back to the model's own prompt.
        const envTemplate = detected ? undefined : process.env.QAAP_AGENT_COMMAND?.trim();
        const usesQaiqProtocol = !!detected
            ? id === QAIQ_AGENT_ID || detected.bin === 'qaiq' || detected.bin === 'openclaude'
            : !!envTemplate && ctx.isQaiqRunner(id, envTemplate);
        // Claude Code speaks the same control protocol (QAIQ is a fork of it); the adapter says which
        // harnesses take the stdio gate, so the flag set and the answer loop are shared with QAIQ.
        const usesNativeStdioGate = !!detected && adapter.gateWiring === 'stdio-control';
        const useStdioApprovals = (usesQaiqProtocol || usesNativeStdioGate)
            && !readOnlyWorkspace
            && shouldUseQaiqStdioApprovals(approvalOptions);
        const promptTransport = resolveAgentPromptTransportHelper(id, detected ?? (envTemplate
            ? { id, template: envTemplate }
            : undefined));
        const usesOffArgvPrompt = promptTransport.kind === 'plain-stdin' || promptTransport.kind === 'prompt-file';
        // argv-prompt harnesses (agy) carry the prompt in argv: over the size limit it moves to a private file.
        let argvPromptPlan: ReturnType<typeof planArgvPromptHelper> | undefined;
        if (promptTransport.kind === 'argv-prompt') {
            const spawnIdentity = ctx.resolveAgentSpawnIdentity(resolvedCwd ?? process.cwd());
            argvPromptPlan = planArgvPromptHelper(agentPrompt, spawnIdentity.uid === undefined ? undefined : { uid: spawnIdentity.uid, gid: spawnIdentity.gid });
        }
        const argvPrompt = argvPromptPlan?.prompt ?? agentPrompt;
        if (detected) {
            const vars = withPromptSuggestionFlag(
                withEffortFlags(ctx.buildTemplateVars(id, agentModel, interaction, ownerLogin, resolvedCwd), effortFlags),
                shouldRequestPromptSuggestions(id, interactiveQuestions, readOnlyWorkspace),
            );
            command = useStdioApprovals
                ? ctx.applyTemplateWithoutPrompt(detected.template, vars)
                : usesOffArgvPrompt
                    ? applyTemplateForPromptTransportHelper(detected.template, promptTransport, vars)
                    : ctx.applyTemplate(detected.template, argvPrompt, vars);
        } else if (envTemplate) {
            const vars = withEffortFlags(ctx.buildTemplateVars(id, agentModel, interaction, ownerLogin, resolvedCwd), effortFlags);
            command = useStdioApprovals || usesOffArgvPrompt
                ? applyTemplateForPromptTransportHelper(envTemplate, useStdioApprovals
                    ? { kind: 'plain-stdin', placeholder: 'omit' }
                    : promptTransport, vars)
                : ctx.applyTemplate(envTemplate, argvPrompt, vars);
        } else {
            command = agentPrompt;
        }
        let promptTempDir: string | undefined = argvPromptPlan?.promptTempDir;
        if (promptTransport.kind === 'prompt-file' && !useStdioApprovals) {
            const spawnIdentity = ctx.resolveAgentSpawnIdentity(resolvedCwd ?? process.cwd());
            const written = writeAgentPromptFileHelper(agentPrompt, spawnIdentity.uid === undefined ? undefined : { uid: spawnIdentity.uid, gid: spawnIdentity.gid });
            promptTempDir = written.dir;
            command = `${command} ${promptTransport.flag} ${quoteShellArgHelper(written.file)}`;
        }
        command = adapter.applyApprovalPolicy(command, useStdioApprovals ? { ...approvalOptions, stdioGated: true } : approvalOptions);
        const planField = resolvedToolPlan ? { toolPlan: resolvedToolPlan } : {};
        if (useStdioApprovals) {
            return {
                command: `${command} ${QAIQ_STDIO_APPROVAL_FLAGS}`,
                stdinPrompt: agentPrompt,
                stdinPromptMode: 'qaiq-stdio',
                agentId: id,
                promptTempDir,
                ...(agentQuestions ? { agentQuestions: true } : {}),
                ...planField,
            };
        }
        if (promptTransport.kind === 'plain-stdin') {
            return { command, stdinPrompt: agentPrompt, stdinPromptMode: 'plain', agentId: id, promptTempDir, ...planField };
        }
        return { command, agentId: id, promptTempDir, ...planField };
}

function hasNonEmptyClaudeMd(cwd: string): boolean {
    try {
        return fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8').trim().length > 0;
    } catch {
        return false;
    }
}

function isInsideGitCheckout(cwd: string): boolean {
    let directory = path.resolve(cwd);
    while (true) {
        if (fs.existsSync(path.join(directory, '.git'))) {
            return true;
        }
        const parent = path.dirname(directory);
        if (parent === directory) {
            return false;
        }
        directory = parent;
    }
}

export function readProjectInfoExtracted(ctx: QaapAgentTaskRunnerContext, cwd: string): string | undefined {
        const resolved = path.resolve(cwd);
        if (ctx.projectInfoCache.has(resolved)) {
            return ctx.projectInfoCache.get(resolved);
        }
        const info = ctx.loadProjectInfoFromDisk(resolved);
        ctx.projectInfoCache.set(resolved, info);
        return info;
}

export function readAgentInstructionsExtracted(ctx: QaapAgentTaskRunnerContext, cwd: string): string | undefined {
        const resolved = path.resolve(cwd);
        if (ctx.agentInstructionsCache.has(resolved)) {
            return ctx.agentInstructionsCache.get(resolved);
        }
        const info = ctx.loadAgentInstructionsFromDisk(resolved);
        ctx.agentInstructionsCache.set(resolved, info);
        return info;
}

export function readRepoMapExtracted(ctx: QaapAgentTaskRunnerContext, cwd: string): string | undefined {
        const resolved = path.resolve(cwd);
        const cached = ctx.repoMapCache.get(resolved);
        if (cached && Date.now() - cached.at < REPO_MAP_CACHE_TTL_MS) {
            return cached.text;
        }
        const text = ctx.buildRepoMap(resolved);
        ctx.repoMapCache.set(resolved, { text, at: Date.now() });
        return text;
}

export function buildRepoMapExtracted(ctx: QaapAgentTaskRunnerContext, cwd: string): string | undefined {
        const sections: string[] = [];
        const profile = buildQaapAgentRepoProfile(cwd);
        if (profile) {
            sections.push(profile);
        }
        const tree = ctx.buildRepoTree(cwd);
        if (tree) {
            sections.push(tree);
        }
        const changed = ctx.buildRecentlyChangedFiles(cwd);
        if (changed) {
            sections.push(changed);
        }
        if (sections.length === 0) {
            return undefined;
        }
        const text = sections.join('\n\n');
        return text.length > REPO_MAP_MAX_CHARS
            ? `${text.slice(0, REPO_MAP_MAX_CHARS - 1).trimEnd()}…`
            : text;
}

export function resolveAgentIdExtracted(ctx: QaapAgentTaskRunnerContext, prompt: string, agentId: string | undefined, ownerLogin?: string): string {
        const ensureEnabled = (resolved: string): string => {
            assertAgentAllowedOnHostedRuntime(resolved);
            if (ctx.isAgentEnabled && !ctx.isAgentEnabled(resolved, ownerLogin)) {
                throw new Error(`Agent "${resolved}" is disabled in Harness configuration.`);
            }
            return resolved;
        };
        // QAIQ is retired: an explicit, mentioned or stored `qaiq` (old API calls, @qaiq, routines,
        // conversations) runs on the owner's default harness instead of the QAIQ executable.
        const useDefaultHarness = (): string => {
            console.info('[qaap-agent-tasks] QAIQ is retired; this turn runs on the default harness.');
            const fallback = ctx.defaultAgent(ownerLogin);
            assertAgentAllowedOnHostedRuntime(fallback);
            return fallback;
        };
        const requested = agentId?.trim().toLowerCase();
        if (requested === QAIQ_AGENT_ID) {
            return useDefaultHarness();
        }
        // A harness instance from Settings → Harness ("Add harness", e.g. `codex#2`) runs as its base
        // harness; its own switch decides, the base harness may be switched off.
        const instanceRoute = resolveQaapHarnessInstanceRoute(agentId, lazyPreferenceReader(() => ctx.preferenceReaderForOwner(ownerLogin)));
        if (instanceRoute) {
            assertAgentAllowedOnHostedRuntime(instanceRoute.baseId);
            if (!instanceRoute.configured || !ctx.detectedAgents.has(instanceRoute.baseId)) {
                throw new Error(`Agent "${instanceRoute.instanceId}" is not available on this server.`);
            }
            if (!instanceRoute.enabled) {
                throw new Error(`Agent "${instanceRoute.instanceId}" is disabled in Harness configuration.`);
            }
            return instanceRoute.baseId;
        }
        const explicit = ctx.normalizeAgentId(agentId);
        if (explicit) {
            return ensureEnabled(explicit);
        }
        if (agentId?.trim()) {
            assertAgentAllowedOnHostedRuntime(agentId);
            throw new Error(`Agent "${agentId.trim()}" is not available on this server.`);
        }
        const mentioned = ctx.extractLastAgentMention(prompt);
        if (mentioned === QAIQ_AGENT_ID) {
            return useDefaultHarness();
        }
        if (mentioned) {
            return ensureEnabled(mentioned);
        }
        const unavailableMention = ctx.extractLastAgentMentionToken(prompt);
        if (unavailableMention === QAIQ_AGENT_ID) {
            return useDefaultHarness();
        }
        if (unavailableMention) {
            assertAgentAllowedOnHostedRuntime(unavailableMention);
            throw new Error(`Agent "@${unavailableMention}" is not available on this server.`);
        }
        const fallback = ctx.defaultAgent(ownerLogin);
        assertAgentAllowedOnHostedRuntime(fallback);
        return fallback;
}

export function extractLastAgentMentionExtracted(ctx: QaapAgentTaskRunnerContext, prompt: string): string | undefined {
        const regex = /@([a-z][\w-]*)/gi;
        let last: string | undefined;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(prompt)) !== null) {
            const normalized = ctx.normalizeMentionToken(match[1]);
            if (normalized) {
                last = normalized;
            }
        }
        return last;
}

export function extractLastAgentMentionTokenExtracted(ctx: QaapAgentTaskRunnerContext, prompt: string): string | undefined {
        const regex = /@([a-z][\w-]*)/gi;
        let last: string | undefined;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(prompt)) !== null) {
            const token = resolveQaapAgentMentionToken(match[1]);
            if (
                token === QAIQ_AGENT_ID
                || token === SHELL_AGENT_ID
                || QAAP_BUILTIN_AGENT_IDS.has(token)
                || resolveQaapBuiltinAgentMentionId(token)
                || ctx.detectedAgents.has(token)
            ) {
                last = resolveQaapBuiltinAgentMentionId(token) ?? token;
            }
        }
        return last;
}

export function stripLeadingAgentMentionExtracted(ctx: QaapAgentTaskRunnerContext, prompt: string): string {
        const match = /^@([a-z][\w-]*)\b\s*/i.exec(prompt);
        if (match && ctx.normalizeMentionToken(match[1])) {
            return prompt.slice(match[0].length).trim() || prompt.trim();
        }
        return prompt.trim();
}

export function buildTemplateVarsExtracted(ctx: QaapAgentTaskRunnerContext, agentId: string,
        agentModel?: QaapCreateAgentTaskQaiqModel,
        interaction?: QaapQaiqInteractionFlagOptions,
        ownerLogin?: string,
        cwd?: string,): Record<string, string> {
        const vars = buildBaseTemplateVars(ctx, agentId, agentModel, interaction, ownerLogin, cwd);
        return QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).extendTemplateVars(agentId, vars);
}

function buildBaseTemplateVars(ctx: QaapAgentTaskRunnerContext, agentId: string,
        agentModel?: QaapCreateAgentTaskQaiqModel,
        interaction?: QaapQaiqInteractionFlagOptions,
        ownerLogin?: string,
        cwd?: string,): Record<string, string> {
        // Always present, even for an unknown project: a `{trust_flags}` placeholder must never reach argv.
        // No cwd (e.g. prompt improvement without a folder) counts as untrusted.
        const trustFlags = resolveAgentProjectTrustFlags(agentId, cwd ? ctx.isProjectFolderTrusted(ownerLogin, cwd) : false);
        const empty = { qaiq_flags: '', model_flags: '', [QAAP_PROJECT_TRUST_FLAGS_TEMPLATE_VAR]: trustFlags };
        // QAIQ and OpenClaude share the stream-json/approval protocol, but only QAIQ owns the
        // Settings → AI Features model catalog. Reusing isQaiqAgent here would make OpenClaude
        // silently inherit QAIQ's configured model whenever no explicit OpenClaude model was sent.
        const usesQaiqSettingsCatalog = agentUsesSettingsModelCatalog(agentId);
        const qaiqInteractionFlags = isQaiqAgent(agentId)
            ? formatQaiqInteractionFlags(interaction ?? {})
            : '';
        const joinQaiqFlags = (...parts: string[]): string => parts.map(part => part.trim()).filter(Boolean).join(' ');
        // Last gate before argv: callers that hand a model straight in (prompt improve, reviewer)
        // skip the request resolution, and a foreign model here is `--model <id>` → model_not_found.
        if (agentModel?.provider && agentModel.modelId?.trim()
            && agentModelFitsAgent(agentId, agentModel, () => listNativeAgentModels(agentId, ownerLogin, antigravityBinFor(ctx, agentId)))) {
            const binding = ctx.normalizeAgentBinding(bindingFromQaiqModelSelection(agentModel), ownerLogin);
            const flags = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).formatModelFlags(agentId, binding, antigravityBinFor(ctx, agentId));
            if (isQaiqAgent(agentId)) {
                return { qaiq_flags: joinQaiqFlags(qaiqInteractionFlags, flags), model_flags: '', [QAAP_PROJECT_TRUST_FLAGS_TEMPLATE_VAR]: trustFlags };
            }
            return { qaiq_flags: '', model_flags: flags, [QAAP_PROJECT_TRUST_FLAGS_TEMPLATE_VAR]: trustFlags };
        }
        if (usesQaiqSettingsCatalog) {
            return {
                qaiq_flags: joinQaiqFlags(qaiqInteractionFlags, ctx.resolveQaiqProviderFlags(ownerLogin)),
                model_flags: '',
                [QAAP_PROJECT_TRUST_FLAGS_TEMPLATE_VAR]: trustFlags,
            };
        }
        return empty;
}

export function resolveQaiqProviderFlagsExtracted(ctx: QaapAgentTaskRunnerContext, ownerLogin?: string): string {
        // Same binding as the spawn env (resolveAgentBindingForTaskExtracted) and the key preflight
        // (checkQaiqProviderCredentialForOwner): the Settings alias whether or not its vendor has a key.
        // Falling back to another vendor's flags here while the env is built for the alias vendor sent
        // the CLI to a provider it had no key for; a keyless alias is refused before spawn instead.
        const binding = ctx.resolveQaapQaiqBinding(ownerLogin);
        if (binding) {
            return formatQaiqProviderFlags(binding);
        }
        return ctx.resolveQaiqProviderFlagsFromEnv(ctx.previewProviderEnv(ownerLogin));
}

export function resolveQaapQaiqBindingExtracted(ctx: QaapAgentTaskRunnerContext, ownerLogin?: string): QaapQaiqModelBinding | undefined {
        return resolveQaapQaiqModelBinding(ctx.preferenceReaderForOwner(ownerLogin));
}

export function resolveAgentBindingForTaskExtracted(ctx: QaapAgentTaskRunnerContext, task: QaapAgentTask): QaapQaiqModelBinding | undefined {
        const selected = resolveTaskAgentModel(task);
        if (selected?.provider && selected.modelId?.trim()) {
            return ctx.normalizeAgentBinding(bindingFromQaiqModelSelection(selected), task.ownerLogin);
        }
        // OpenClaude is a QAIQ-protocol runner, not a QAIQ Settings runner. Without this guard a
        // task with no explicit OpenClaude model would receive QAIQ's alias/provider binding.
        if (agentUsesSettingsModelCatalog(task.agentId)
            || (!task.agentId && /\bqaiq\b/.test(task.command) && !/\bopenclaude\b/.test(task.command))) {
            const binding = ctx.resolveQaapQaiqBinding(task.ownerLogin);
            return binding ? ctx.normalizeAgentBinding(binding, task.ownerLogin) : undefined;
        }
        return undefined;
}

export function normalizeAgentBindingExtracted(ctx: QaapAgentTaskRunnerContext, binding: QaapQaiqModelBinding, ownerLogin?: string): QaapQaiqModelBinding {
        return normalizeQaiqModelBinding(binding, ctx.preferenceReaderForOwner(ownerLogin));
}

export function previewProviderEnvExtracted(ctx: QaapAgentTaskRunnerContext, ownerLogin?: string): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = { ...process.env };
        // Same credential policy as the real spawn env (buildChildEnv): what the owner's agent would actually get.
        ctx.stripSharedProviderEnv(env, ownerLogin);
        ctx.applyProviderPreferenceEnv(env, ownerLogin);
        return env;
}

export function assertQaiqConfiguredExtracted(ctx: QaapAgentTaskRunnerContext, agentId: string, ownerLogin?: string,
        agentModel?: QaapCreateAgentTaskQaiqModel): void {
        assertProviderKeyReadableExtracted(ctx, agentId, ownerLogin, agentModel);
        // OpenClaude has its own model/auth configuration. The shared stream protocol does not
        // make QAIQ's Settings catalog a prerequisite for running it.
        if (!agentUsesSettingsModelCatalog(agentId)) {
            return;
        }
        const failure = checkQaiqProviderCredentialForOwner(ctx, ownerLogin, agentModel);
        if (!failure) {
            return;
        }
        // Refuse before spawning: a keyless provider call dies in the CLI as a misleading
        // "issue with the selected model" 404. The thrown copy becomes the failed turn's reason.
        logQaiqProviderOperatorHintOnce(failure, mustWithholdOperatorProviderCredentials(ownerLogin));
        throw new QaapQaiqProviderKeyMissingError(localizeQaiqProviderKeyMissingMessage(failure.providerLabel), failure);
}

/**
 * Refuses a QAIQ turn whose provider key is saved but cannot be opened on this backend (no or another
 * `QAAP_SECRETS_KEYS`). Without it the key is dropped silently, the provider answers 401 and every
 * fallback model fails the same way.
 */
export function assertProviderKeyReadableExtracted(ctx: QaapAgentTaskRunnerContext, agentId: string, ownerLogin?: string,
        agentModel?: QaapCreateAgentTaskQaiqModel): void {
        // Product rule: only QAIQ runs on a Settings key. Sign-in harnesses (Pi included: its own `/login`
        // wins over any key) never need it, and their refused sign-in leads to the composer's sign-in instead.
        if (!agentUsesSettingsModelCatalog(agentId)) {
            return;
        }
        const vendor = agentModel?.vendor ?? ctx.resolveQaapQaiqBinding(ownerLogin)?.vendor;
        const descriptor = findQaiqByokProvider(vendor);
        if (!descriptor || !ctx.listUnreadableSealedSettings?.(ownerLogin).includes(descriptor.credentialPref)) {
            return;
        }
        const credentialEnv = listByokVendorCredentialEnv(descriptor)[0];
        if (credentialEnv && ctx.previewProviderEnv(ownerLogin)[credentialEnv]?.trim()) {
            return;
        }
        console.warn(`[qaap-agent-tasks] turn refused before spawn: the saved ${descriptor.label} key (${descriptor.credentialPref}) cannot be opened `
            + 'on this backend. Check that QAAP_SECRETS_KEYS holds the key it was sealed with (doc/qaap-secrets-at-rest.md), or ask the user to enter it again.');
        throw new QaapQaiqProviderKeyMissingError(localizeProviderKeyUnreadableMessage(descriptor.label), {
            vendor, providerLabel: descriptor.label, credentialEnv, credentialPref: descriptor.credentialPref,
        });
}

/**
 * Whether QAIQ can authenticate for `ownerLogin`'s turn: that owner's Settings keys and provider env
 * only (another owner's key never counts), with the turn's model pick when there is one.
 */
export function checkQaiqProviderCredentialForOwner(ctx: QaapAgentTaskRunnerContext, ownerLogin?: string,
        agentModel?: QaapCreateAgentTaskQaiqModel): QaapQaiqProviderPreflightFailure | undefined {
        return checkQaiqProviderCredential({
            readPref: ctx.preferenceReaderForOwner(ownerLogin),
            env: ctx.previewProviderEnv(ownerLogin),
            selectedBinding: agentModel?.provider && agentModel.modelId?.trim()
                ? ctx.normalizeAgentBinding(bindingFromQaiqModelSelection(agentModel), ownerLogin)
                : undefined,
            settingsBinding: ctx.resolveQaapQaiqBinding(ownerLogin),
        });
}

/** Why a run was paused (ended `interrupted`), for cause-specific completion copy. */
export interface QaapAgentTaskPauseCause {
    readonly cause: QaapAgentTurnTimeoutCause;
    /** The limit (minutes) the run hit. */
    readonly limitMinutes: number;
}

/** How {@link cancelExtracted} stops a run: a user cancel, or a pause the user can Continue. */
export interface QaapAgentTaskCancelOptions {
    /** End the task `interrupted` instead of `cancelled` (turn watchdog pause), so it offers Continue. */
    readonly interrupt?: boolean;
    /** Why the run is paused; only read with {@link interrupt}. */
    readonly pauseCause?: QaapAgentTaskPauseCause;
}

/** Settle a task while its pause cause is visible to the synchronous completion notification. */
export function finishTaskWithPauseCause(
    ctx: Pick<QaapAgentTaskRunnerContext, 'finishTask'> & Partial<Pick<QaapAgentTaskRunnerContext, 'taskPauseCauses'>>,
    id: string,
    pauseCause: QaapAgentTaskPauseCause | undefined,
): QaapAgentTask | undefined {
    if (!pauseCause || !ctx.taskPauseCauses) {
        return ctx.finishTask(id, 'interrupted', undefined);
    }
    ctx.taskPauseCauses.set(id, pauseCause);
    try {
        return ctx.finishTask(id, 'interrupted', undefined);
    } finally {
        ctx.taskPauseCauses.delete(id);
    }
}

/**
 * Logs the first `[qaap-stop]` line of a cancel: how long the task took to settle, and whether a
 * child process is still running (its `exit` logs the second line via {@link logCancelExitExtracted}).
 */
function logCancelSettledExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'conversationIdForTask'>, taskId: string, settledMs: number, hasChild: boolean): void {
        const conversationId = ctx.conversationIdForTask?.(taskId) ?? '-';
        console.warn(`[qaap-stop] conv=${conversationId} task=${taskId} settledMs=${settledMs} exitMs=${hasChild ? 'pending' : 'none'}`);
}

/** Logs `exitMs` (cancel to child exit) for a stopped task; called from the child's `exit` handler after `process_exit` is recorded. */
export function logCancelExitExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'tasks' | 'conversationIdForTask'>, taskId: string): void {
        const receivedAt = ctx.tasks.get(taskId)?.latencyMarks?.cancel_received;
        if (receivedAt === undefined) {
            return;
        }
        const exitedAt = ctx.tasks.get(taskId)?.latencyMarks?.process_exit ?? Date.now();
        const conversationId = ctx.conversationIdForTask?.(taskId) ?? '-';
        console.warn(`[qaap-stop] conv=${conversationId} task=${taskId} exitMs=${exitedAt - receivedAt}`);
}

export function cancelExtracted(ctx: QaapAgentTaskRunnerContext, id: string, options?: QaapAgentTaskCancelOptions): QaapAgentTask | undefined {
        const child = ctx.processes.get(id);
        ctx.queuedCreateRequests.delete(id);
        const task = ctx.tasks.get(id);
        if (task && (task.state === 'running' || task.state === 'queued')) {
            const receivedAt = Date.now();
            ctx.recordTaskLatencyMark(id, 'cancel_received', receivedAt);
            if (child) {
                ctx.stoppingTaskIds.add(id);
            }
            const finished = options?.interrupt
                ? finishTaskWithPauseCause(ctx, id, options.pauseCause)
                : ctx.finishTask(id, 'cancelled', undefined);
            const settledAt = Date.now();
            ctx.recordTaskLatencyMark(id, 'cancel_settled', settledAt);
            logCancelSettledExtracted(ctx, id, settledAt - receivedAt, child !== undefined);
            if (child) {
                // Cancellation is visible immediately, but retain the concurrency slot until the
                // process group has had time to finish an in-flight workspace write safely.
                ctx.killAgentProcessTree(child, {
                    escalateAfterMs: AGENT_STOP_GRACE_TIMEOUT_MS,
                    onGracePeriodElapsed: () => releaseStoppingTaskSlotExtracted(ctx, id, child),
                    onSignalFailed: () => markTaskStopFailedExtracted(ctx, id),
                });
            } else {
                ctx.drainQueuedTasks();
            }
            return finished;
        }
        if (child) {
            ctx.killAgentProcessTree(child, {
                escalateAfterMs: AGENT_STOP_GRACE_TIMEOUT_MS,
                onGracePeriodElapsed: () => releaseStoppingTaskSlotExtracted(ctx, id, child),
                onSignalFailed: () => markTaskStopFailedExtracted(ctx, id),
            });
        }
        return task;
}

/** Visible state of a task whose agent could not be signalled: it is not stopped, and it keeps its slot. */
export const STOP_FAILED_MESSAGE_KEY = 'theia/qaap-cloud-workspace/agentTaskStopFailed';

/** Pending forced slot releases, keyed by task id. An `exit` that arrives in time clears its entry. */
const stopSlotForceReleaseTimers = new Map<string, NodeJS.Timeout>();

/**
 * Releases the concurrency slot a cancelled task holds, once its process has really exited. A
 * SIGKILL that was sent but whose `exit` has not fired yet keeps the slot for at most
 * {@link AGENT_STOP_SLOT_RELEASE_TIMEOUT_MS}; then the slot is freed without the `exit`.
 */
export function releaseStoppingTaskSlotExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'stoppingTaskIds' | 'drainQueuedTasks'>, taskId: string, child: ChildProcess): void {
        const exited = typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
        if (exited) {
            releaseStoppingTaskSlotOnExitExtracted(ctx, taskId);
            return;
        }
        if (!ctx.stoppingTaskIds.has(taskId) || stopSlotForceReleaseTimers.has(taskId)) {
            return;
        }
        const armedAt = Date.now();
        const timer = setTimeout(() => {
            stopSlotForceReleaseTimers.delete(taskId);
            if (!ctx.stoppingTaskIds.has(taskId)) {
                return;
            }
            console.warn(`[qaap-stop] slot-released-without-exit task=${taskId} pid=${child.pid} waitedMs=${Date.now() - armedAt}`);
            releaseStoppingTaskSlotOnExitExtracted(ctx, taskId);
        }, AGENT_STOP_SLOT_RELEASE_TIMEOUT_MS);
        // The timer must never keep the backend alive on its own.
        timer.unref?.();
        stopSlotForceReleaseTimers.set(taskId, timer);
}

/**
 * Called from the child's `exit` handler, and by the forced release: frees the slot of a cancelled
 * task whose process is gone. Idempotent, so an `exit` arriving after a forced release drains nothing.
 */
export function releaseStoppingTaskSlotOnExitExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'stoppingTaskIds' | 'drainQueuedTasks'>, taskId: string): void {
        const pending = stopSlotForceReleaseTimers.get(taskId);
        if (pending) {
            clearTimeout(pending);
            stopSlotForceReleaseTimers.delete(taskId);
        }
        if (ctx.stoppingTaskIds.delete(taskId)) {
            ctx.drainQueuedTasks();
        }
}

/**
 * Stop could not signal the agent: the task leaves the `cancelled` state (it did not stop) and
 * shows an error. The stopping entry stays, so the slot is held until the process exits.
 */
export function markTaskStopFailedExtracted(ctx: Pick<QaapAgentTaskRunnerContext, 'tasks' | 'persist'>, taskId: string): void {
        const task = ctx.tasks.get(taskId);
        if (!task) {
            return;
        }
        const message = nls.localize(STOP_FAILED_MESSAGE_KEY, 'Could not stop the agent; it may still be running.');
        console.error(`[qaap-stop] stop-failed task=${taskId} the agent may still be running`);
        ctx.tasks.set(taskId, { ...task, state: 'failed', exitCode: undefined, stopFailure: message });
        void ctx.persist();
}

/**
 * Remove one task record and its live handles from memory (cancelling it first when it is still
 * running or queued). Returns `false` for an unknown id. Callers persist once after removing.
 */
function removeTaskRecordExtracted(ctx: QaapAgentTaskRunnerContext, id: string): boolean {
        const task = ctx.tasks.get(id);
        if (!task) {
            return false;
        }
        const hadProcess = ctx.processes.has(id);
        if (task.state === 'running' || task.state === 'queued') {
            ctx.cancel(id);
        }
        if (hadProcess) {
            ctx.deletedTaskIds.add(id);
        }
        ctx.tasks.delete(id);
        ctx.queuedCreateRequests.delete(id);
        ctx.processes.delete(id);
        ctx.stdinInteractiveTasks.delete(id);
        ctx.stdinPrompts.delete(id);
        ctx.pendingQaiqControlRequests.delete(id);
        ctx.clearQueuedApprovalTimers(id);
        ctx.qaiqStdioTasks.delete(id);
        void fsp.rm(ctx.logPath(id), { force: true }).catch(() => undefined);
        ctx.onDidChangeTaskEmitter.fire({ type: 'deleted', task });
        if (!hadProcess) {
            ctx.deletedTaskIds.delete(id);
        }
        return true;
}

/** Remove one persisted task by id; `false` when no such task exists. Used by `DELETE /:id`. */
export function deleteTaskExtracted(ctx: QaapAgentTaskRunnerContext, id: string): boolean {
        const removed = removeTaskRecordExtracted(ctx, id);
        if (removed) {
            void ctx.persist();
        }
        return removed;
}

/** Remove every persisted task rooted in a project after the user confirms project deletion. */
export function deleteForCwdExtracted(ctx: QaapAgentTaskRunnerContext, cwd: string): number {
        // Task cwds are POSIX paths matched on `${root}/`, so strip trailing `/` (and `\`) separators.
        const root = cwd.trim().replace(/[\\/]+$/, '');
        if (!root) {
            return 0;
        }
        const ids = [...ctx.tasks.values()]
            .filter(task => task.cwd === root || task.cwd.startsWith(`${root}/`))
            .map(task => task.id);
        for (const id of ids) {
            removeTaskRecordExtracted(ctx, id);
        }
        for (const cache of [ctx.projectNameCache, ctx.projectInfoCache, ctx.agentInstructionsCache, ctx.repoMapCache]) {
            for (const key of cache.keys()) {
                if (key === root || key.startsWith(`${root}/`)) {
                    cache.delete(key);
                }
            }
        }
        if (ids.length > 0) {
            void ctx.persist();
        }
        return ids.length;
}
