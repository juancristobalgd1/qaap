// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The shared contract between `QaapAgentTaskRunner` and the `*Extracted` free functions in the
// `qaap-agent-task-runner-{activity2,live-status2,render2,streaming2,timeline2,tool-pills2}.ts`
// cluster. Each extracted function receives `this` (the runner) typed as
// `QaapAgentTaskRunnerContext` instead of `any`. Only members actually referenced through `ctx.`
// across that cluster are listed here — see `qaap-agent-task-runner.ts`, which `implements` this
// interface, for the real implementation and documentation of each member.
//
// `import type` throughout to avoid a runtime import cycle with the extracted modules (all of which
// are imported back into `qaap-agent-task-runner.ts`).

import type { QaapDelegationWiring } from './qaap-agent-delegation-launch';
import type { QaapHarnessEnvSecretStore } from './qaap-harness-env-secret-store';
import type { QaapEnvVarInjection } from './env-vars/qaap-env-var-injection';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import type { Emitter } from '@theia/core/lib/common/event';
import type { PreferenceService } from '@theia/core/lib/common/preferences';
import type { ChildProcess } from 'child_process';
import type * as fs from 'fs';
import type {
    QaapAgentDescriptor,
    QaapAgentTask,
    QaapAgentTaskEvent,
    QaapAgentTaskPromptSuggestionEvent,
    QaapAgentTaskReview,
    QaapAgentTaskState,
    QaapAgentTaskVerification,
    QaapCreateAgentTaskQaiqModel,
    QaapCreateAgentTaskRequest,
} from '../common/qaap-agent-task';
import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentConnectionSnapshot } from './qaap-agent-access';
import type { QaapQaiqInteractionFlagOptions } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-interaction-flags';
import type { QaapPreferenceReader } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import type { QaapAgentReadOnlyEnforcement } from '../common/qaap-agent-readonly-workspace';
import type { QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';
import type { QaapEmptyAgentTurnResult } from '../common/qaap-agent-empty-turn';
import type { QaapQaiqModelBinding } from '../common/qaap-qaiq-model-binding';
import type { QaapNativeModelRoutingTable } from '../common/qaap-agent-native-model-routing';
import type { QaapWorkflowRoutingPolicy } from '../common/qaap-workflow-routing';
import type { QaapWorktreeChange } from '../common/qaap-verification-scope';
import type { QaapNarrowedVerificationScript } from '../common/qaap-verification-narrowing';
import type { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import type { QaapWebPushService } from './qaap-web-push-service';
import type { QaapBillingStore } from './qaap-billing-store';
import type { QaapTenantStorageQuotaService } from './qaap-tenant-storage-quota-service';
import type { QaapAgentHealthTracker } from './qaap-agent-health';
import type { QaapObservability } from './qaap-observability';
import type { QaapAgentHookService } from './qaap-agent-hook-service';
import type { QaapToolGateService } from './qaap-tool-gate-service';
import type { QaapAgentStdinPrompt } from './qaap-agent-task-runner-utils';
import type { QaapAgentPluginTurn } from './qaap-agent-plugin-injection';
import type { AgentCandidate, QaapGenericCommandResult } from './qaap-agent-task-runner-constants';
import type { QaapAgentTaskCancelOptions, QaapAgentTaskPauseCause } from './qaap-agent-task-runner-streaming2';

/** Result of {@link QaapAgentTaskRunnerContext.buildAgentCommand}. */
export interface QaapAgentCommandBuildResult {
    command: string;
    stdinPrompt?: string;
    stdinPromptMode?: 'qaiq-stdio' | 'plain';
    agentId: string;
    promptTempDir?: string;
    /** The prompt allows `AskUserQuestion` and the stdio gate will show it to the user (see QaapAgentTask.interactiveQuestions). */
    agentQuestions?: boolean;
    /** On-demand tools: the plan the prompt was built with, plus the full tool blocks it carries (see QaapAgentTask.agentToolPlan). */
    toolPlan?: import('../common/qaap-agent-tool-plan').QaapAgentToolPlan;
}

/** Options of {@link QaapAgentTaskRunnerContext.runGenericCommand}. */
export interface QaapGenericCommandOptions {
    readonly header?: string;
    readonly streamOutput?: boolean;
    readonly tailOutput?: boolean;
    readonly maxCaptureChars?: number;
    readonly stdinPrompt?: string;
    readonly ownerLogin?: string;
}

/** Options of {@link QaapAgentTaskRunnerContext.spawnAgentCommand}. */
export interface QaapSpawnAgentCommandOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ('pipe' | 'ignore')[];
    detached?: boolean;
}

/**
 * Members of {@link QaapAgentTaskRunner} that the `*Extracted` helper functions access via `ctx.`.
 * This interface is the seam between the class and the free functions it delegates to.
 */
export interface QaapAgentTaskRunnerContext {

    // ─── Injected services ──────────────────────────────────────────────────
    readonly webPush: QaapWebPushService;
    readonly billingStore: QaapBillingStore | undefined;
    /** Optional so bare harnesses keep the old behaviour: no storage gate without it. */
    readonly tenantStorageQuota?: QaapTenantStorageQuotaService | undefined;
    readonly preferenceService: PreferenceService | undefined;
    readonly workflowRouting: QaapWorkflowRoutingPolicy | undefined;
    readonly agentHealth: QaapAgentHealthTracker | undefined;
    readonly observability: QaapObservability | undefined;
    readonly tenantSpawn: QaapTenantSpawnService;
    /** Qaap-level lifecycle hooks; optional so bare test harnesses keep the old behaviour. */
    readonly agentHooks?: QaapAgentHookService;
    /** Decides QAIQ stdio tool calls; absent in bare test harnesses (the default instance is used). */
    readonly toolGate?: QaapToolGateService;

    /** Stall guard for pre-spawn steps (see QAAP_TASK_START_STEP_TIMEOUT_MS); tests shorten it. */
    readonly taskStartStepTimeoutMs?: number;

    // ─── State maps / sets / scalars ────────────────────────────────────────
    readonly tasks: Map<string, QaapAgentTask>;
    readonly processes: Map<string, ChildProcess>;
    readonly deletedTaskIds: Set<string>;
    readonly stoppingTaskIds: Set<string>;
    /** Why a task is being paused, set only while its `interrupted` settle runs (completion push copy). */
    readonly taskPauseCauses: Map<string, QaapAgentTaskPauseCause>;
    readonly stdinInteractiveTasks: Set<string>;
    readonly stdinPrompts: Map<string, QaapAgentStdinPrompt>;
    readonly promptTempDirs: Map<string, string>;
    readonly pendingQaiqControlRequests: Map<string, QaapQaiqPendingControlRequest[]>;
    readonly toolGateAsks?: { count(taskId: string): number };
    readonly queuedApprovalTimers: Map<string, Map<string, NodeJS.Timeout>>;
    readonly qaiqStdioTasks: Set<string>;
    readonly detectedAgents: Map<string, AgentCandidate>;
    /** Values of the Settings → Harness environment variables (desktop app); absent in tests. */
    readonly harnessEnvSecrets?: QaapHarnessEnvSecretStore;
    /** The owner's Settings → Environment variables (`all` + this project's); absent in tests. */
    readonly userEnvVars?: QaapEnvVarInjection;
    readonly helperTokens: Map<string, string>;
    readonly projectNameCache: Map<string, string>;
    readonly projectInfoCache: Map<string, string | undefined>;
    readonly agentInstructionsCache: Map<string, string | undefined>;
    readonly repoMapCache: Map<string, { readonly text: string | undefined; readonly at: number }>;
    readonly queuedCreateRequests: Map<string, QaapCreateAgentTaskRequest>;
    /** Mutable (not `readonly`) because the extracted modules lazily `??=`-initialize it for bare test hosts. */
    clientRequestTaskIds: Map<string, string>;
    /** Mutable for the same lazy `??=` initialization as {@link clientRequestTaskIds}. */
    resumingTaskIds: Map<string, string>;
    readonly onDidChangeTaskEmitter: Emitter<QaapAgentTaskEvent>;
    /** The harness's predicted next prompt, sent after the task already settled (absent on bare test hosts). */
    readonly onDidReceivePromptSuggestionEmitter?: Emitter<QaapAgentTaskPromptSuggestionEvent>;

    helperApiUrl: string;
    cachedNativeModelRoutingTable: QaapNativeModelRoutingTable | undefined;
    persistChain: Promise<void>;
    recoveryState: 'loading' | 'ready' | 'failed';
    recoveryReady: Promise<void>;
    storageWriteFailed: boolean;
    activeVerificationPasses: number;
    verificationPassWaiters: Array<() => void>;
    /** Running tasks an automation started: their outcome is notified as one. */
    readonly automationTaskIds?: Set<string>;
    conversationIdForTask?: (taskId: string) => string | undefined;
    hasBackgroundJobsForTask?: (taskId: string) => boolean;
    /** Whether the task's conversation runs a task pull request flow (Qaap commits the turn): see `isTaskPullRequestFlowActive`. */
    taskPullRequestFlowForTask?: (taskId: string) => boolean;
    suppressCompletionPushForConversation?: (conversationId: string) => boolean;
    taskAsksUser?: (taskId: string) => Promise<boolean> | undefined;
    suppressCompletionPushForTask?: (task: QaapAgentTask) => boolean | Promise<boolean>;

    // ─── Lifecycle / persistence / helper CLI ───────────────────────────────
    ensureHelperCli(): void;
    loadHelperTokens(): void;
    persistHelperTokens(): void;
    helperTokenForOwner(ownerLogin?: string): string;
    restoreFromDisk(): Promise<void>;
    restorePersistedIndex(stored: unknown): void;
    persist(): Promise<void>;
    readLog(id: string): Promise<string>;
    logPath(id: string, ownerLogin?: string): string;
    isDirectory(target: string): boolean;

    // ─── Agent detection / catalog ──────────────────────────────────────────
    detectAgents(): void;
    logDetectedAgents(): void;
    isCandidateAvailable(candidate: AgentCandidate): boolean;
    resolveAntigravityBin(): string | undefined;
    detectAntigravityAgent(): void;
    resolveCursorAgentBin(): string | undefined;
    detectCursorAgent(): void;
    resolveQaiqBin(): string | undefined;
    detectQaiqAgent(): void;
    detectCodexAgent(): void;
    /** Codex help text already probed for the current binary (`''` without a trusted codex), else `undefined`. */
    cachedCodexHelp(): string | undefined;
    /** Probes the codex help text without blocking; resolves `''` when the probe fails. */
    probeCodexHelp(): Promise<string>;
    /** Runs a boot-time CLI probe once the backend serves; absent in plain test contexts, where the probe runs at once. */
    runAfterServing?(task: () => void): void;
    isQaiqRunner(agentId: string | undefined, command: string): boolean;
    resolveTaskAgentId(task: QaapAgentTask): string;
    readCustomAgents(): AgentCandidate[];
    parseCustomAgent(entry: unknown, index: number): AgentCandidate[];
    isOnPath(bin: string, env?: NodeJS.ProcessEnv): boolean;
    isAgentConfigured(): boolean;
    isAgentConnected(agentId: string, ownerLogin?: string): boolean;
    isAgentConnectedFresh(agentId: string, ownerLogin?: string): Promise<boolean>;
    agentConnectionSnapshot(agentId: string, ownerLogin?: string): QaapAgentConnectionSnapshot;
    isAgentEnabled(agentId: string, ownerLogin?: string): boolean;
    listAgents(ownerLogin?: string): QaapAgentDescriptor[];
    defaultAgent(ownerLogin?: string): string;
    normalizeAgentId(token: string | undefined): string | undefined;
    normalizeMentionToken(token: string): string | undefined;
    probeAgentBinOnce(agentId: string, resolveBin: () => string | undefined): boolean;
    /** Whether an owner-less agent CLI may run as the backend itself (no privilege drop applies); optional for partial test doubles. */
    mayRunOwnerlessAgentCliAsBackend?(): boolean;
    resolveProjectName(cwd: string): string;

    // ─── Concurrency / queue ────────────────────────────────────────────────
    maxConcurrentAgents(): number;
    countRunningTasks(): number;
    /** True while a deploy drains this backend: new turns queue (persisted) instead of starting. */
    isDrainingForDeploy?(): boolean;
    maxConcurrentAgentsPerUser(): number;
    runningTaskCountForOwner(ownerLogin: string): number;
    ownerAtConcurrencyCap(ownerLogin: string | undefined): boolean;
    maxConcurrentAgentsPerRepo(): number;
    runningTaskCountForRepo(cwd: string): number;
    repoAtConcurrencyCap(cwd: string | undefined): boolean;
    drainQueuedTasks(): void;
    list(): QaapAgentTask[];
    create(request: QaapCreateAgentTaskRequest, ownerLogin?: string, options?: import('./qaap-agent-task-spawn-gate').QaapAgentTaskCreateOptions): QaapAgentTask;
    cancel(id: string, options?: QaapAgentTaskCancelOptions): QaapAgentTask | undefined;

    // ─── Prompt / command construction ──────────────────────────────────────
    resolveAgentModelForRequest(request: QaapCreateAgentTaskRequest, prompt: string, ownerLogin?: string): QaapCreateAgentTaskQaiqModel | undefined;
    nativeModelRoutingTable(): QaapNativeModelRoutingTable;
    buildAgentCommand(
        prompt: string,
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
        toolPlan?: import('../common/qaap-agent-tool-plan').QaapAgentToolPlan,
        taskPullRequestFlow?: boolean,
    ): QaapAgentCommandBuildResult;
    /**
     * On-demand tools: the turn's hot/cold plan, or undefined when `QAAP_AGENT_TOOLS_ON_DEMAND` is off (every granted
     * toolset listed, as before). Never throws.
     */
    planAgentTools?(
        task: QaapAgentTask,
        request: Pick<QaapCreateAgentTaskRequest, 'agent' | 'userQuery' | 'pluginIds' | 'attachmentPromptLines'>,
        prompt: string,
    ): import('../common/qaap-agent-tool-plan').QaapAgentToolPlan | undefined;
    readProjectInfo(cwd: string): string | undefined;
    loadProjectInfoFromDisk(cwd: string): string | undefined;
    readAgentInstructions(cwd: string): string | undefined;
    loadAgentInstructionsFromDisk(cwd: string): string | undefined;
    readRepoMap(cwd: string): string | undefined;
    readRelevantFiles(cwd: string, userQuery: string | undefined): string | undefined;
    buildRepoMap(cwd: string): string | undefined;
    buildRepoTree(cwd: string): string | undefined;
    buildRecentlyChangedFiles(cwd: string): string | undefined;
    readGitStatusSnapshot(cwd: string, precomputedStatus?: string): string | undefined;
    readRepoMemory(cwd: string): string | undefined;
    /** The owner's choices in Settings → Memory. */
    ownerMemorySettings?(ownerLogin: string | undefined): { readonly use: boolean; readonly learn: boolean; readonly instructions?: string };
    /** `true` too when git cannot tell: the callers then leave the file alone. */
    isTrackedByGit(checkout: string, relativePath: string): boolean;
    readResearchLedger(cwd: string): string | undefined;
    resolveAgentId(prompt: string, agentId: string | undefined, ownerLogin?: string): string;
    extractLastAgentMention(prompt: string): string | undefined;
    extractLastAgentMentionToken(prompt: string): string | undefined;
    stripLeadingAgentMention(prompt: string): string;
    buildTemplateVars(agentId: string, agentModel?: QaapCreateAgentTaskQaiqModel, interaction?: QaapQaiqInteractionFlagOptions,
        ownerLogin?: string, cwd?: string): Record<string, string>;
    /** Whether the owner chose "Trust folder" for this project folder (undecided = false). */
    isProjectFolderTrusted(ownerLogin: string | undefined, cwd: string): boolean;
    resolveQaiqProviderFlags(ownerLogin?: string): string;
    resolveQaapQaiqBinding(ownerLogin?: string): QaapQaiqModelBinding | undefined;
    resolveAgentBindingForTask(task: QaapAgentTask): QaapQaiqModelBinding | undefined;
    normalizeAgentBinding(binding: QaapQaiqModelBinding, ownerLogin?: string): QaapQaiqModelBinding;
    /** Provider env an agent spawned for `ownerLogin` would see (operator keys withheld where required). */
    previewProviderEnv(ownerLogin?: string): NodeJS.ProcessEnv;
    /** Port of the live preview claim Qaap holds under the task's cwd, when exactly one is known. */
    reservedDevPreviewPort?(task: QaapAgentTask): number | undefined;
    resolveQaiqProviderFlagsFromEnv(env: NodeJS.ProcessEnv): string;
    assertQaiqConfigured(agentId: string, ownerLogin?: string, agentModel?: QaapCreateAgentTaskQaiqModel): void;
    /** Refuses a Pro model whose harness the owner is not signed in to, before any process spawns. */
    assertAgentModelAccess(agentId: string, ownerLogin?: string, agentModel?: QaapCreateAgentTaskQaiqModel): void;
    /** Gives an in-flight sign-in probe up to `budgetMs` to answer (never rejects). */
    awaitAgentSessionSettled(agentId: string, ownerLogin?: string, budgetMs?: number): Promise<void>;
    applyTemplate(template: string, prompt: string, vars?: Record<string, string>): string;
    applyTemplateWithoutPrompt(template: string, vars?: Record<string, string>): string;
    shellQuote(value: string): string;
    truncateForPrompt(value: string, maxChars: number): string;
    truncateHead(value: string, maxChars: number): string;

    // ─── Process lifecycle / approvals ──────────────────────────────────────
    killAgentProcessTree(
        child: ChildProcess,
        options?: { readonly escalateAfterMs?: number; readonly onGracePeriodElapsed?: () => void; readonly onSignalFailed?: () => void },
    ): NodeJS.Timeout | undefined;
    reapAgentProcessGroupAfterExit(child: ChildProcess): void;
    findPendingControlRequestEntry(pending: QaapQaiqPendingControlRequest[], idFromApproval?: string): QaapQaiqPendingControlRequest | undefined;
    scheduleQueuedApprovalTimeout(taskId: string, request: QaapQaiqPendingControlRequest, logStream: fs.WriteStream): void;
    clearQueuedApprovalTimer(taskId: string, requestId: string): void;
    clearQueuedApprovalTimers(taskId: string): void;
    spawnProcessWhenReady(task: QaapAgentTask, request: QaapCreateAgentTaskRequest): Promise<void>;
    noteReadOnlyEnforcement(taskId: string, agentId: string): QaapAgentReadOnlyEnforcement;
    spawnProcess(task: QaapAgentTask): Promise<void>;
    finishTask(id: string, state: QaapAgentTaskState, exitCode: number | undefined): QaapAgentTask | undefined;
    notifyCompletion(task: QaapAgentTask): Promise<void>;
    isTaskStillRunning(taskId: string): boolean;
    recordTaskLatencyMark(taskId: string, mark: QaapTurnLatencyMark, at?: number): void;

    // ─── Verification / review ──────────────────────────────────────────────
    maxConcurrentVerificationPasses(): number;
    acquireVerificationPass(): Promise<void>;
    releaseVerificationPass(): void;
    finishSuccessfulTaskAfterVerification(task: QaapAgentTask, exitCode: number | undefined): Promise<void>;
    detectEmptyAgentTurnForTask(task: QaapAgentTask): Promise<QaapEmptyAgentTurnResult>;
    verifySuccessfulAgentTask(task: QaapAgentTask): Promise<QaapAgentTaskVerification | undefined>;
    reviewSuccessfulAgentTask(task: QaapAgentTask, verification: QaapAgentTaskVerification | undefined): Promise<QaapAgentTaskReview | undefined>;
    resolveReviewerCandidates(task: QaapAgentTask): string[];
    hasEditedFilesForVerification(task: QaapAgentTask, env: NodeJS.ProcessEnv): Promise<boolean>;
    captureWorktreeBaseline(cwd: string, precomputed?: { readonly fingerprint: string | undefined }): Pick<QaapAgentTask, 'worktreeBaselineFingerprint' | 'worktreeBaselineStatus' | 'worktreeBaselinePaths' | 'worktreeBaselineHead' | 'sensitiveBaselineHashes'>;
    /** Optional: starts the one-time tenant-backend workspace access sweep in the background during `/warm`. */
    warmTenantWorkspaceAccess?(cwd: string): void;
    /** Optional: starts the turn's git and search reads in parallel (see qaap-agent-turn-context-prefetch.ts). */
    prefetchTurnContext?(cwd: string, userQuery: string | undefined): Promise<void>;
    /** Optional: ends what {@link prefetchTurnContext} began, once the turn has started or failed to. */
    endTurnStartReads?(cwd: string): void;
    /** Optional: drops the turn's prefetched results when the turn ends before reading them (e.g. a Stop). */
    discardTurnContextPrefetch?(cwd: string, userQuery: string | undefined): void;
    listCommittedPathsSinceBaseline(task: Pick<QaapAgentTask, 'cwd' | 'worktreeBaselineHead'>): readonly string[] | undefined;
    changedSensitiveFiles(task: QaapAgentTask): string[];
    restoreBaselineSensitiveFiles(task: QaapAgentTask): string[];
    captureWorktreeStatus(cwd: string): string | undefined;
    captureWorktreeFingerprint(cwd: string, baseline?: string): string | undefined;
    captureWorktreeFingerprintAsync?(cwd: string, baseline?: string, usePrefetched?: boolean): Promise<string | undefined>;
    /** Reason when the effective git config in `cwd` could make git run a program; `undefined` when safe. */
    checkGitExecConfig(cwd: string): string | undefined;
    /** Reason when a shell path argument resolves (through symlinks) outside `cwd`; `undefined` when all stay inside. */
    checkShellPathsInsideCwd(cwd: string, paths: readonly string[]): string | undefined;
    resolveVerificationScriptsForCwd(cwd: string): Promise<string[]>;
    runVerificationScripts(
        task: QaapAgentTask,
        env: NodeJS.ProcessEnv,
        scripts: readonly string[],
        startedAt: number,
        narrowed?: ReadonlyMap<string, QaapNarrowedVerificationScript>,
    ): Promise<{ command: string; result: QaapGenericCommandResult } | undefined>;
    runAgentVerificationFixTurn(
        task: QaapAgentTask,
        env: NodeJS.ProcessEnv,
        failedCommand: string,
        failure: QaapGenericCommandResult,
        attempt: number,
        startedAt: number,
        scopePaths?: readonly string[],
    ): Promise<QaapGenericCommandResult | undefined>;
    buildAgentVerificationFixPrompt(
        failedCommand: string,
        failure: QaapGenericCommandResult,
        attempt: number,
        task?: QaapAgentTask,
        scopePaths?: readonly string[],
    ): string;
    /** `git status --porcelain -z` of `cwd` as paths; `undefined` outside a readable git checkout. */
    listWorktreeChanges(cwd: string): readonly QaapWorktreeChange[] | undefined;
    /** `git checkout HEAD -- <paths>`; true on success. */
    restoreWorktreePathsFromHead(cwd: string, paths: readonly string[]): boolean;
    summarizeVerificationFailure(command: string, result: QaapGenericCommandResult): string;

    // ─── Command execution / output ─────────────────────────────────────────
    runGenericCommand(
        command: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        taskId: string,
        timeoutMs: number,
        options?: QaapGenericCommandOptions,
    ): Promise<QaapGenericCommandResult>;
    runOneShotCommand(
        command: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        agentId?: string,
        timeoutMs?: number,
        stdinPrompt?: string,
        promptTempDir?: string,
    ): Promise<string>;
    appendBoundedCommandOutput(current: string, chunk: string, maxChars: number | undefined): string;
    appendAndFireOutput(taskId: string, chunk: string, ownerLogin?: string): void;
    fireOutput(taskId: string, chunk: unknown): void;

    // ─── Tenant isolation / environment ─────────────────────────────────────
    enforceAgentIsolationPolicy(): void;
    resolveAgentSpawnIdentity(cwd: string): { uid?: number; gid?: number };
    spawnAgentCommand(command: string, options: QaapSpawnAgentCommandOptions): ChildProcess;
    resolveAgentHome(cwd: string): string;
    resolveAgentCliPrefix(cwd: string): string;
    isTenantPrivilegeDropActive(cwd: string): boolean;
    tenantHomeEnvOverlay(cwd: string): { HOME?: string; USER?: string; LOGNAME?: string };
    ensureAgentCwdOwnership(cwd: string): void;
    ensureAgentCwdOwnershipAsync(cwd: string): Promise<void>;
    /** Start (or join) the task's per-task sandbox when QAAP_TASK_SANDBOX is on; no-op otherwise. */
    acquireTaskSandbox?(task: QaapAgentTask): Promise<void>;
    /** Release a sandbox acquired for a task that was stopped before its agent could spawn. */
    releaseTaskSandbox?(taskId: string): void;
    /** Agents of this backend run inside a per-task sandbox container (QAAP_TASK_SANDBOX on, supported, not container-per-tenant). */
    runsInTaskSandbox?(): boolean;
    /** The live task sandbox an agent started at `cwd` runs in, if any (after {@link acquireTaskSandbox}). */
    agentSandboxFor?(cwd: string): QaapTaskSandbox | undefined;
    buildChildEnv(task: QaapAgentTask): NodeJS.ProcessEnv;
    applyOpenAiVendorCompatEnv(env: NodeJS.ProcessEnv, binding: QaapQaiqModelBinding): void;
    applyQaiqProviderEnv(env: NodeJS.ProcessEnv, command: string, binding?: QaapQaiqModelBinding): void;
    applyProviderPreferenceEnv(env: NodeJS.ProcessEnv, ownerLogin?: string): void;
    stripSharedProviderEnv(env: NodeJS.ProcessEnv, ownerLogin: string | undefined): void;
    readUserSettingsFromDisk(ownerLogin?: string): Record<string, unknown>;
    /** Settings keys whose sealed value this backend cannot open (names only). */
    listUnreadableSealedSettings?(ownerLogin?: string): readonly string[];
    preferenceReaderForOwner(ownerLogin?: string): QaapPreferenceReader;
    applyOpenRouterOpenAiCompatEnv(env: NodeJS.ProcessEnv): void;
    applyNvidiaOpenAiCompatEnv(env: NodeJS.ProcessEnv): void;
    applyHuggingfaceOpenAiCompatEnv(env: NodeJS.ProcessEnv): void;
    /** `cwd` picks the address a task sandbox can reach the backend on; without it the process is taken as local. */
    applyHelperEnv(env: NodeJS.ProcessEnv, ownerLogin?: string, parentTaskId?: string, autoApprove?: boolean, cwd?: string): boolean;
    /**
     * @internal Origin an agent process started at `cwd` uses for this backend's tool gate and helper API:
     * loopback, or the backend's address on its task sandbox's network. Undefined: fail closed, send no URL.
     */
    resolveAgentReachableOrigin(cwd: string | undefined): string | undefined;
    /**
     * Seeds the gate env of a one-shot agent call (prompt improve, goal-loop evaluator) with an ephemeral
     * read-only grant. Returns the function that revokes it; call it when the process ends.
     */
    applyOneShotToolGateEnv(env: NodeJS.ProcessEnv, task: Pick<QaapAgentTask, 'ownerLogin' | 'cwd' | 'agentId' | 'command'>): () => void;
    /** Seeds `QAAP_GATE_URL` / `QAAP_GATE_TOKEN` for harnesses that reach the tool gate over HTTP. */
    isToolGateArmed(taskId: string): boolean;
    /** Whether this backend runs the tool gate at all (token service and helper URL present). */
    toolGateWired(): boolean;
    applyToolGateEnv(env: NodeJS.ProcessEnv, task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command'>, options?: { readonly acpBridge?: boolean }): void;
    /** Snapshots the user's MCP tools for the turn (attached servers, 5 s each); call before {@link applyAgentDelegationEnv}. */
    prepareUserMcpTurn?(task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'readOnlyWorkspace' | 'delegationRole' | 'startedByPerson' | 'interactiveQuestions'>): Promise<void>;
    /** The note about the user's enabled MCP servers this turn does not get, for the turn's prompt; `undefined` when there is none. */
    userMcpDetachedHintForTask?(task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'delegationRole' | 'startedByPerson' | 'interactiveQuestions'>): string | undefined;
    /** Stages the owner's enabled plugins for this turn (flag on, plugins enabled): native flags and/or a prompt preamble. */
    prepareAgentPluginsForTurn?(task: Pick<QaapAgentTask, 'id' | 'cwd' | 'ownerLogin'>, agentId: string | undefined, quote: (value: string) => string, pluginIds?: readonly string[]): Promise<QaapAgentPluginTurn | undefined>;
    /** One-line notice that a turn with attached user MCP servers starts without the `user` toolset, with the reason. */
    noteUserMcpSkipped?(taskId: string, reason: string): void;
    /** Issues a parent turn's delegation credentials; what the spawn needs to wire the delegation MCP server, or undefined. */
    applyAgentDelegationEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'delegationRole' | 'readOnlyWorkspace'>,
    ): QaapDelegationWiring | undefined;
    /** Whether turns of `agentId` get the agent preview tools (picks the preview prompt block). */
    agentPreviewToolsAvailable?(agentId: string): boolean;
    /** Whether attended turns of non-Claude `agentId` get the MCP `ask_user_question` tool. */
    agentQuestionToolsAvailable?(agentId: string, cwd?: string): boolean;
    /** Transport carrying agent preview tools (`mcp`, `cli`, or `none`). */
    agentPreviewToolsTransport?(agentId: string): import('@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol').QaapAgentPreviewTransport;
    /** Whether at least one browser-driver plugin is enabled for `ownerLogin`. */
    agentBrowserDriverEnabled?(ownerLogin: string | undefined): boolean;
    /** Whether the active browser-driver plugin supports instant `preview_flow` chains (QaaqDive). */
    agentBrowserFlowEnabled?(ownerLogin: string | undefined): boolean;
    /** Issues preview-only credentials for harnesses using the `qaaq-preview` CLI fallback. */
    applyAgentPreviewCliEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'delegationRole' | 'readOnlyWorkspace'>,
        options?: { readonly fallback?: boolean },
    ): { readonly url: string; readonly token: string } | undefined;
    /** Transport carrying integrated terminal tools (`mcp`, `cli`, or `none`). */
    agentTerminalToolsTransport?(agentId: string): import('@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol').QaapAgentTerminalTransport;
    /** Issues terminal-only credentials for harnesses using the `qaaq-terminal` CLI fallback. */
    applyAgentTerminalCliEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'delegationRole' | 'readOnlyWorkspace'>,
        options?: { readonly fallback?: boolean },
    ): { readonly url: string; readonly token: string } | undefined;
    /** Whether turns get the sealed `qaaq-git` CLI (adds `qaaq-git` guidance to the prompt). */
    agentGitCliAvailable?(): boolean;
    /** Issues sealed-git CLI credentials (`qaaq-git`) for non-read-only agent turns. */
    applyAgentGitCliEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace'>,
    ): { readonly url: string; readonly token: string } | undefined;
    /** Whether turns get the `qaaq-bg` background-job CLI (adds `qaaq-bg` guidance to the prompt). */
    agentBgCliAvailable?(cwd?: string): boolean;
    /** Issues background-job CLI credentials (`qaaq-bg`) for non-read-only agent turns (host or sandbox with `sharedRoot`). */
    applyAgentBgCliEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace'>,
    ): { readonly url: string; readonly token: string } | undefined;
    /**
     * Whether a turn whose MCP transport did not carry `secret` gets the `qaaq-secret` CLI as its `request_secret`
     * fallback (adds the CLI guidance to the prompt).
     */
    wantsAgentSecretCli?(
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace' | 'delegationRole' | 'startedByPerson' | 'secretAttendedViaParentTaskId'>,
    ): boolean;
    /**
     * Issues `qaaq-secret` CLI credentials for turns granted the `secret` toolset (consume route only), or with
     * `canRequest` for the CLI fallback, whose token may also park requests.
     */
    applyAgentSecretCliEnv?(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace' | 'delegationRole' | 'startedByPerson' | 'secretAttendedViaParentTaskId'>,
        options?: { readonly canRequest?: boolean },
    ): { readonly url: string; readonly token: string } | undefined;
}
