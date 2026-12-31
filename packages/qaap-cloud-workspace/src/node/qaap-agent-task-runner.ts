// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
import { withSelfEnforcedDeadline } from './qaap-exec-file-group';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapPluginsEnabled } from '@theia/qaap-plugins/lib/node/qaap-plugin-storage';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import {
    inject,
    injectable,
    optional,
    postConstruct,
} from '@theia/core/shared/inversify';
import { ChildProcess, execFile, ExecFileOptionsWithStringEncoding, spawnSync, SpawnSyncReturns } from 'child_process';
import {
    buildTurnGitPrefetchCalls,
    prefetchTurnContext as runTurnContextPrefetch,
    takePrefetchedOr,
    turnContextPrefetchCache,
    turnPrefetchKey,
    TURN_GIT_BASELINE_CHANGES_ARGS,
    TURN_GIT_BASELINE_HEAD_ARGS,
    TURN_PREFETCH_EXEC_TIMEOUT_MS,
    TURN_PREFETCH_GIT_MAX_BUFFER,
    TURN_PREFETCH_RG_MAX_BUFFER,
    type TurnPrefetchCall,
    type TurnPrefetchResult,
} from './qaap-agent-turn-context-prefetch';
import { buildRelevantFilesRgArgs } from './qaap-agent-task-runner-utils3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    type QaapAgentDescriptor,
    type QaapAgentHarnessStatus,
    type QaapCreateAgentTaskQaiqModel,
    type QaapQaiqModelOption,
    type QaapAgentTask,
    type QaapAgentTaskCwdGroup,
    type QaapAgentTaskDetail,
    type QaapAgentTaskEvent,
    type QaapAgentTaskPromptSuggestionEvent,
    type QaapAgentTaskKind,
    type QaapAgentTaskReview,
    type QaapAgentTaskState,
    type QaapAgentTaskVerification,
    type QaapCreateAgentTaskRequest,
    type QaapAgentWarmResult,
    isQaapAgentTaskFinished,
    resolveTaskAgentModel,
} from '../common/qaap-agent-task';
import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import { QaapDevPreviewPortRegistry } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import { type QaapQaiqInteractionFlagOptions } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-interaction-flags';
import type { QaapPreferenceReader } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import { QaapTenantSpawnService, type QaapSandboxDirectStart } from './qaap-tenant-spawn-service';
import { collectQaapShortCommand, wasExecFileStopped } from './qaap-tenant-short-command';
import { QaapTaskSandbox, QaapTaskSandboxService } from './qaap-task-sandbox';
import {
    canExposeAgentCliBinToChild,
    prependAgentCliBinToPath,
    resolveAgentCliPrefixBinDirectory,
    resolveAgentCliPrefixForEnv,
} from './qaap-agent-cli-prefix';
import { isQaapProductionRuntime } from './qaap-agent-spawn-identity';
import { QAAP_AGENT_CLI_CONTAINER_ISOLATION_REFUSAL, type QaapAgentCliInstallTarget } from './qaap-agent-cli-update-service';
import { QaapAgentHookService } from './qaap-agent-hook-service';
import { QaapToolGateService } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { QaapAgentSecretService } from './qaap-agent-secret-service';
import { QaapDeviceServiceApi } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { QAAP_BUILTIN_DEVICES_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-builtin-plugins';
import { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { applyOpencodeGateEnv, opencodeGatePluginSeeded, usesOpencodeGatePlugin } from './qaap-tool-gate-opencode-adapter';
import { resolveQaapRuntimeHarnessCapabilities } from './harness/acp/qaap-acp-bridge-launch';
import { QAAP_TOOL_GATE_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import {
    isQaapMemoryPreferenceOn, normalizeQaapPersonalInstructions, QAAP_MEMORY_LEARN_PREF, QAAP_MEMORY_USE_PREF, QAAP_PERSONAL_INSTRUCTIONS_PREF,
} from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';
import { isQaapAgentHelpersPreferenceOn, QAAP_AGENT_HELPERS_PREF } from '@theia/qaap-shared-core/lib/common/qaap-agent-helpers-preference';
import { isQaapAgentDelegationEnabled, QAAP_AGENT_DELEGATION_TOKEN_ENV, QAAP_AGENT_DELEGATION_URL_ENV } from '../common/qaap-agent-delegation-protocol';
import { isQaapAgentPreviewToolsEnabled, type QaapAgentMcpToolset, type QaapAgentPreviewTransport } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { isQaapAgentOfficeToolsEnabled } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { isQaapAgentVisualToolsEnabled } from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';
import { isQaapAgentQuestionToolsEnabled } from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';
import type { QaapAgentTerminalTransport } from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { QAAP_USER_MCP_AGENT_TOOLS_ENV } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpAgentService, resolveQaapUserMcpAgentOwner } from './user-mcp/qaap-user-mcp-agent-service';
import { isQaapAgentGitCliEnabled } from '../common/qaap-agent-git-protocol';
import { isQaapAgentBgCliEnabled } from '../common/qaap-agent-bg-protocol';
import { QAAP_DELEGATION_MCP_TOOL_TIMEOUT_MS, releaseQaapAgentPluginStages, releaseQaapDelegationMcpConfigFile, resolveQaapDelegationPlacement, type QaapDelegationWiring } from './qaap-agent-delegation-launch';
import { QaapAgentPluginInjection, type QaapAgentPluginTurn } from './qaap-agent-plugin-injection';
import { QaapBrowserDriverRegistry } from './qaap-browser-driver';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';
import { QaapAgentTerminalService } from './qaap-agent-terminal-service';

/** Task fields the delegation wiring reads. */
type QaapAgentDelegationTaskFields = Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'delegationRole' | 'readOnlyWorkspace' | 'startedByPerson' | 'agentToolPlan' | 'secretAttendedViaParentTaskId'>;
import { resolveQaapHarnessCapabilities } from '@theia/qaap-shared-core/lib/common/qaap-harness-capabilities';
import {
    hasCustomAnthropicBaseUrl,
    isQaapAgentToolsOnDemandEnabled,
    isQaapClaudeToolSearchEnabled,
    isQaapMcpServerNamePerConversationEnabled,
    QaapAgentToolPlanner,
    resolveQaapAgentHotToolsets,
    type QaapAgentToolPlan,
} from '../common/qaap-agent-tool-plan';
import { QaapProjectFolderTrustStore, resolveProjectFolderTrustRoot } from './qaap-project-folder-trust-store';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import { QaapBackendLifecycle } from '@theia/qaap-shared-core/lib/node/qaap-backend-lifecycle';
import { resolveTrustedSystemExecutable } from './qaap-trusted-executable';
import {
    antigravityBinFor, clearNativeAgentModelCache, expireNativeAgentModels, invalidateNativeAgentModels, prepareNativeAgentModels,
    setOwnerlessNativeModelDiscoveryPolicy, type NativeModelDiscoverySpawner,
} from './qaap-agent-native-models';
import { fireStopAgentHook } from './qaap-agent-task-runner-hooks';
import { type QaapAgentReadOnlyEnforcement, } from '../common/qaap-agent-readonly-workspace';
import { isQaapSecretPersonTurn, qaapSecretAttendedParentTaskId } from '../common/qaap-agent-secret-attendance';
import { type QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';
import { type QaapEmptyAgentTurnResult } from '../common/qaap-agent-empty-turn';
import { type QaapQaiqModelBinding } from '../common/qaap-qaiq-model-binding';
import type { QaapHarnessCredentialRoots } from './qaap-harness-credential-remover';
import { type QaapNativeModelRoutingTable } from '../common/qaap-agent-native-model-routing';
import { pickReservedDevPreviewPort } from '../common/qaap-agent-live-preview-port';
import { QaapWebPushService } from './qaap-web-push-service';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapTenantStorageQuotaService } from './qaap-tenant-storage-quota-service';
import { QaapWorkflowRoutingPolicy } from '../common/qaap-workflow-routing';
import { QaapAgentHealthTracker } from './qaap-agent-health';
import { classifyAgentLastTurn, QaapAgentLastTurnStore } from './qaap-agent-last-turn-store';
import { QaapAgentSessionAttestationStore } from './qaap-agent-session-attestation-store';
import { QaapAgentProbeQueue } from './qaap-agent-probe-queue';
import {
    QaapCodexHelpProbe,
    resolveQaapOwnerlessAgentRunAs,
    buildQaapOwnerlessAgentInvocation,
    type QaapOwnerlessAgentRunAs,
    isQaiqRunner as isQaiqRunnerHelper,
    isOnPath as isOnPathHelper,
    applyTemplateVars as applyTemplateVarsHelper,
    shellQuote as shellQuoteHelper,
    applyTemplate as applyTemplateHelper,
    applyTemplateWithoutPrompt as applyTemplateWithoutPromptHelper,
    truncateForPrompt as truncateForPromptHelper,
    truncateHead as truncateHeadHelper,
    loadProjectInfoFromDisk as loadProjectInfoFromDiskHelper,
    loadAgentInstructionsFromDisk as loadAgentInstructionsFromDiskHelper,
    readRepoMemory as readRepoMemoryHelper,
    readResearchLedger as readResearchLedgerHelper,
    isDirectory as isDirectoryHelper,
    type QaapAgentStdinPrompt,
    resolveQaiqProviderFlagsFromEnv as resolveQaiqProviderFlagsFromEnvHelper,
    applyOpenRouterOpenAiCompatEnv as applyOpenRouterOpenAiCompatEnvHelper,
    applyNvidiaOpenAiCompatEnv as applyNvidiaOpenAiCompatEnvHelper,
    applyHuggingfaceOpenAiCompatEnv as applyHuggingfaceOpenAiCompatEnvHelper,
    noteReadOnlyEnforcement as noteReadOnlyEnforcementHelper,
    changedSensitiveFiles as changedSensitiveFilesHelper,
} from './qaap-agent-task-runner-utils';
import { type QaapGitReadSync, parseCustomAgent as parseCustomAgentHelper, maxConcurrentAgents as maxConcurrentAgentsHelper, maxConcurrentAgentsPerUser as maxConcurrentAgentsPerUserHelper, maxConcurrentAgentsPerRepo as maxConcurrentAgentsPerRepoHelper, buildRepoTree as buildRepoTreeHelper, buildRecentlyChangedFiles as buildRecentlyChangedFilesHelper, readGitStatusSnapshot as readGitStatusSnapshotHelper, captureWorktreeStatus as captureWorktreeStatusHelper, captureWorktreeFingerprint as captureWorktreeFingerprintHelper, resolveVerificationScriptsForCwd as resolveVerificationScriptsForCwdHelper, appendBoundedCommandOutput as appendBoundedCommandOutputHelper, readUserSettingsFromDisk as readUserSettingsFromDiskHelper, listUnreadableSealedUserSettings as listUnreadableSealedUserSettingsHelper, preferenceReaderForOwner as preferenceReaderForOwnerHelper, stripSharedProviderEnv as stripSharedProviderEnvHelper, } from './qaap-agent-task-runner-utils2';
import { runWorktreeFingerprintAsync, worktreeFingerprintCache, WORKTREE_FINGERPRINT_MAX_BUFFER } from './qaap-worktree-fingerprint';
import { QaapGitExecConfigChecker, type QaapGitExecCheckOptions } from './qaap-git-exec-config-checker';
import { QaapShellPathContainmentChecker } from './qaap-shell-path-containment-checker';
import {
    readRelevantFiles as readRelevantFilesHelper,
    reapAgentProcessGroupAfterExit as reapAgentProcessGroupAfterExitHelper,
    resolveProjectName as resolveProjectNameHelper,
    listAgents as listAgentsHelper,
    probeAgentBinOnce as probeAgentBinOnceHelper,
    probeAgentConnectionState as probeAgentConnectionStateHelper,
    hasAgentSettingsCredentials as hasAgentSettingsCredentialsHelper,
    resolveAgentConnectionProbe as resolveAgentConnectionProbeHelper,
    resolveAgentConnectionProbeTimeoutMs,
    recordTaskLatencyMark as recordTaskLatencyMarkHelper,
    stripSignInOnlyAgentApiKeyEnv,
} from './qaap-agent-task-runner-utils3';
import { QaapHarnessModelAvailability } from '@theia/qaap-shared-core/lib/common/qaap-harness-model-availability';
import { assertAgentModelAccessExtracted } from './qaap-agent-sign-in-preflight';
import { countRunningTasksExtracted, defaultAgentExtracted, defaultAgentFreshExtracted, detailExtracted, detectAgentsExtracted, detectAntigravityAgentExtracted, detectCodexAgentExtracted, detectCursorAgentExtracted, detectQaiqAgentExtracted, drainQueuedTasksExtracted, ensureHelperCliExtracted, helperTokenForOwnerExtracted, initExtracted, listAllGroupedByCwdExtracted, listForCwdExtracted, listModelsForAgentExtracted, listQaiqModelsExtracted, loadHelperTokensExtracted, logDetectedAgentsExtracted, normalizeAgentIdExtracted, ownerAtConcurrencyCapExtracted, persistHelperTokensExtracted, repoAtConcurrencyCapExtracted, readCustomAgentsExtracted, reorderQueuedTaskExtracted, resolveAntigravityBinExtracted, resolveCursorAgentBinExtracted, resolveHelperTokenOwnerExtracted, resolveQaiqBinExtracted, resolveTaskAgentIdExtracted, restoreFromDiskExtracted, restorePersistedIndexExtracted, runningTaskCountForOwnerExtracted, runningTaskCountForRepoExtracted, warmForCwdExtracted } from './qaap-agent-task-runner-render2';
import { assertQaiqConfiguredExtracted, checkQaiqProviderCredentialForOwner as checkQaiqProviderCredentialForOwnerExtracted, buildAgentCommandExtracted, buildRepoMapExtracted, buildTemplateVarsExtracted, cancelExtracted, type QaapAgentTaskCancelOptions, type QaapAgentTaskPauseCause, createExtracted, deleteForCwdExtracted, deleteTaskExtracted, extractLastAgentMentionExtracted, extractLastAgentMentionTokenExtracted, nativeModelRoutingTableExtracted, normalizeAgentBindingExtracted, previewProviderEnvExtracted, readAgentInstructionsExtracted, readProjectInfoExtracted, readRepoMapExtracted, resolveAgentBindingForTaskExtracted, resolveAgentIdExtracted, resolveAgentModelForRequestExtracted, resolveQaapQaiqBindingExtracted, resolveQaiqProviderFlagsExtracted, retryExtracted, resumeExtracted, stripLeadingAgentMentionExtracted } from './qaap-agent-task-runner-streaming2';
import { acquireVerificationPassExtracted, clearQueuedApprovalTimerExtracted, clearQueuedApprovalTimersExtracted, findPendingControlRequestEntryExtracted, getApprovalChannelExtracted, killAgentProcessTreeExtracted, maxConcurrentVerificationPassesExtracted, respondToAgentQuestionExtracted, respondToApprovalPromptExtracted, scheduleQueuedApprovalTimeoutExtracted, spawnProcessExtracted, spawnProcessWhenReadyExtracted, type QaapAgentQuestionResponseResult } from './qaap-agent-task-runner-timeline2';
import { registerQaapAgentTaskSpawnGate, waitForQaapAgentTaskProcessesExit, type QaapAgentTaskCreateOptions } from './qaap-agent-task-spawn-gate';
import { injectStdioUserMessageExtracted, type QaapStdioInjectHost } from './qaap-agent-stdio-inject';
import { buildAgentVerificationFixPromptExtracted, captureWorktreeBaselineExtracted, detectEmptyAgentTurnForTaskExtracted, finishSuccessfulTaskAfterVerificationExtracted, hasEditedFilesForVerificationExtracted, releaseVerificationPassExtracted, resolveReviewerCandidatesExtracted, restoreBaselineSensitiveFilesExtracted, reviewSuccessfulAgentTaskExtracted, runAgentVerificationFixTurnExtracted, runVerificationScriptsExtracted, verifySuccessfulAgentTaskExtracted } from './qaap-agent-task-runner-activity2';
import type { QaapAgentClosingDiffSummary } from '../common/qaap-agent-closing-report';
import { parseWorktreeStatusZ, type QaapWorktreeChange } from '../common/qaap-verification-scope';
import type { QaapNarrowedVerificationScript } from '../common/qaap-verification-narrowing';
import { addAgentReachableNoProxy, agentReachableOriginFor, appendAndFireOutputExtracted, applyHelperEnvExtracted, applyOpenAiVendorCompatEnvExtracted, applyProviderPreferenceEnvExtracted, applyQaiqProviderEnvExtracted, buildChildEnvExtracted, finishTaskExtracted, fireOutputExtracted, improveComposerPromptExtracted, markTaskBlockedExtracted, recordTaskClosingDiffExtracted, runReadOnlyOneShotPromptExtracted, notifyCompletionExtracted, persistExtracted, readLogExtracted, runGenericCommandExtracted, spawnAgentCommandExtracted, summarizeVerificationFailureExtracted } from './qaap-agent-task-runner-tool-pills2';
import { runOneShotCommandExtracted } from './qaap-agent-task-runner-live-status2';
import {
    isQaapHarnessEnabled,
    QAAP_DISABLED_HARNESSES_PREF,
    readDisabledHarnessIds,
} from '@theia/qaap-shared-core/lib/common/qaap-harness-preferences';
import { QAAP_HARNESS_DEFINITIONS } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { isPiSignInRejectedFailure, localizeMissingQaiqMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import {
    resolveQaapReposRoot,
    resolveUserReposRoot,
    safeUserIdSegment,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapObservability } from './qaap-observability';
import type { QaapAgentCommandBuildResult, QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import type { QaapAgentQuestionAnswer } from '../common/qaap-agent-question';

/** Built-in coding agents the runner can auto-detect on the server's PATH. */

// Re-export constants for external consumers
export {
    AGENT_CANDIDATES,
    CUSTOM_AGENTS_ENV,
    QAAP_AGENT_VERIFY_ENABLED,
    QAAP_AGENT_VERIFY_OUTPUT_TAIL_CHARS,
    QAAP_AGENT_FIX_PROMPT_OUTPUT_CHARS,
    REPO_MAP_MAX_CHARS,
    REPO_MAP_CACHE_TTL_MS,
    DEFAULT_AGENT_PREFERENCE,
    AGENT_ENV_PREFS,
    SHELL_AGENT_ID,
    ENV_AGENT_ID,
    STORE_DIR,
    INDEX_PATH,
    STORE_DIR_MODE,
    STORE_FILE_MODE,
    MAX_LOG_BYTES,
    EMPTY_TURN_GATE_COMMAND,
    IDLE_TASK_TIMEOUT_MS,
    AGENT_STOP_GRACE_TIMEOUT_MS,
    DEFAULT_AGENT_STOP_GRACE_TIMEOUT_MS,
    MIN_AGENT_STOP_GRACE_TIMEOUT_MS,
    MAX_AGENT_STOP_GRACE_TIMEOUT_MS,
    resolveAgentStopGraceTimeoutMs,
    QUEUED_APPROVAL_GRACE_TIMEOUT_MS,
    TOKEN_PATH,
    TOKENS_PATH,
    HELPER_BIN_DIR,
    HELPER_BIN_PATH,
    HELPER_CLI_SOURCE,
    QAIQ_AGENT_ID,
    type AgentCandidate,
    type QaapGenericCommandResult,
} from './qaap-agent-task-runner-constants';

import {
    AGENT_CANDIDATES,
    CUSTOM_AGENTS_ENV,
    HOSTED_KEYLESS_DEFAULT_AGENTS,
    QAIQ_AGENT_ID,
    SHELL_AGENT_ID,
    ENV_AGENT_ID,
    STORE_DIR,
    type AgentCandidate,
    type QaapGenericCommandResult,
} from './qaap-agent-task-runner-constants';
import {
    resolveAgentAccess,
    type QaapAgentConnectionSnapshot,
} from './qaap-agent-access';
import { childProcessEnv } from './qaap-child-process-env';
import { withQaapHarnessInstanceDescriptors } from './qaap-harness-instance-descriptors';
import { type QaapHarnessLaunchEnvironment, resolveQaapHarnessLaunchEnvironment } from './qaap-harness-launch-environment';
import { QaapHarnessLaunchOverrideError, resolveQaapHarnessLaunchPlan } from './qaap-harness-launch-overrides';
import { QaapHarnessEnvSecretStore, QaapKeychainWaitingError } from './qaap-harness-env-secret-store';
import { QaapEnvVarInjection } from './env-vars/qaap-env-var-injection';
import {
    QAAP_HARNESS_INSTANCES_PREF,
    readQaapHarnessInstances,
    resolveQaapHarnessBaseId,
} from '@theia/qaap-shared-core/lib/common/qaap-harness-launch-settings';
import { QAAP_BUILTIN_AGENT_IDS } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { qaapGitReadEnv } from './qaap-child-process-env';

/**
 * Upper bound for a CLI model listing run as the agent uid (`opencode models`, `agy models`, `pi --list-models`):
 * a little above NATIVE_MODEL_LISTING_TIMEOUT_MS (40 s), enforced by `timeout` as that uid.
 */
const NATIVE_MODEL_DISCOVERY_DEADLINE_MS = 45_000;

/** How long a CLI auth probe answer is considered current before it is re-probed in the background. */
export const QAAP_AGENT_CONNECTION_STATE_TTL_MS = 15_000;
/** How long the picker catalog waits for stale auth probes before answering with last known states. */
export const QAAP_AGENT_CONNECTION_PROBE_BUDGET_MS = 1_200;
/**
 * A full catalog refresh keeps the connection states answered within this window. Clearing every state made the
 * next listing re-probe all harnesses at once (one fork each), an 8.3 s event-loop stall on staging (24 Nov 2026).
 */
export const QAAP_AGENT_CATALOG_REFRESH_KEEP_MS = 30_000;
/**
 * How long an explicit catalog refresh (`/all?refresh=1`, polled by the Connect dialog) waits for
 * the auth probes. It must outlast a probe: answering `unknown` early made the dialog guess.
 */
export const QAAP_AGENT_CONNECTION_REFRESH_BUDGET_MS = 12_000;

/** Resolved non-interactive CLI command for one harness in the owner's tenant environment. */
export interface QaapHarnessCliInvocation {
    readonly file: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
}

/**
 * Runs background tasks on the VPS as detached-from-tab child processes. A task keeps running
 * after the browser tab is closed or the phone is locked, because it lives in the backend
 * process — and on completion the backend itself sends a Web Push, so the user is notified
 * even with no tab open. This is the execution substrate the autonomous agent loop plugs into.
 */
@injectable()
export class QaapAgentTaskRunner implements QaapAgentTaskRunnerContext {

    @inject(QaapWebPushService)
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly webPush: QaapWebPushService;

    /** Values of the Settings → Harness environment variables; read at spawn on the desktop app only. */
    @inject(QaapHarnessEnvSecretStore) @optional()
    public readonly harnessEnvSecrets: QaapHarnessEnvSecretStore | undefined;

    /** The owner's Settings → Environment variables, applied to every agent CLI turn at spawn. */
    @inject(QaapEnvVarInjection) @optional()
    public readonly userEnvVars: QaapEnvVarInjection | undefined;

    /** Enabled plugins of the owner, staged per turn (absent: no plugins module, nothing is injected). */
    @inject(QaapAgentPluginInjection) @optional()
    protected readonly pluginInjection: QaapAgentPluginInjection | undefined;

    @inject(QaapBrowserDriverRegistry) @optional()
    protected readonly browserDrivers: QaapBrowserDriverRegistry | undefined;

    @inject(QaapBillingStore) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly billingStore: QaapBillingStore | undefined;

    @inject(QaapTenantStorageQuotaService) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly tenantStorageQuota: QaapTenantStorageQuotaService | undefined;

    @inject(PreferenceService) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly preferenceService: PreferenceService | undefined;

    /** Judge routing shared with workflow runs; optional so bare test harnesses keep old behavior. */
    @inject(QaapWorkflowRoutingPolicy) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly workflowRouting: QaapWorkflowRoutingPolicy | undefined;

    @inject(QaapAgentHealthTracker) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly agentHealth: QaapAgentHealthTracker | undefined;

    @inject(QaapTenantActivityTracker) @optional()
    protected readonly tenantActivity: QaapTenantActivityTracker | undefined;

    /** Live preview claims: the authoritative port Qaap reserved for a project (see reservedDevPreviewPort). */
    @inject(QaapDevPreviewPortRegistry) @optional()
    protected readonly previewPortRegistry: QaapDevPreviewPortRegistry | undefined;

    /** Per-project "trust the files in this folder" decision, filled into `{trust_flags}`. */
    @inject(QaapProjectFolderTrustStore) @optional()
    protected readonly projectFolderTrust: QaapProjectFolderTrustStore | undefined;

    /** Maps a backend-created task worktree to its project root for the trust lookup. */
    @inject(QaapHostedWorktreeRegistry) @optional()
    protected readonly hostedWorktrees: QaapHostedWorktreeRegistry | undefined;

    /** Scheduled tasks store: when present, attended human chat turns receive the `automations` MCP toolset. */
    @inject(QaapWorkHubRoutineStore) @optional()
    protected readonly routineStore: QaapWorkHubRoutineStore | undefined;

    /** Integrated terminal bridge: when present, MCP-capable harnesses receive the `terminal` toolset. */
    @inject(QaapAgentTerminalService) @optional()
    protected readonly agentTerminalService: QaapAgentTerminalService | undefined;

    /** Each user's last turn per agent, shown in the harness settings (see listHarnessStatuses). */
    @inject(QaapAgentLastTurnStore) @optional()
    protected readonly lastTurns: QaapAgentLastTurnStore | undefined;

    /** Attested sign-ins of harnesses without an auth probe (Copilot, Grok); absent, none is ever attested. */
    @inject(QaapAgentSessionAttestationStore) @optional()
    protected readonly sessionAttestations: QaapAgentSessionAttestationStore | undefined;

    /**
     * Structured agent-command audit. The extracted modules always called `ctx.observability?.…`,
     * but the runner never injected it, so every call was a silent no-op.
     */
    @inject(QaapObservability) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly observability: QaapObservability | undefined;

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public cachedNativeModelRoutingTable: QaapNativeModelRoutingTable | undefined;

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly tasks = new Map<string, QaapAgentTask>();
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly processes = new Map<string, ChildProcess>();
    /** Task ids removed with their project; late process output must not recreate their logs. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly deletedTaskIds = new Set<string>();
    /** Cancelled process groups still consuming a concurrency slot during graceful shutdown. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly stoppingTaskIds = new Set<string>();
    /** @internal See {@link QaapAgentTaskRunnerContext.taskPauseCauses}. */
    public readonly taskPauseCauses = new Map<string, QaapAgentTaskPauseCause>();
    @inject(QaapBackgroundWorkGate) @optional()
    protected readonly workGate: QaapBackgroundWorkGate | undefined;

    protected drainingForDeploy = false;
    /** Tasks spawned with stdin piped for manual approval mode. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly stdinInteractiveTasks = new Set<string>();
    /** Prompts to deliver over stdin, either as plain CLI input or QAIQ `stream-json`. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly stdinPrompts = new Map<string, QaapAgentStdinPrompt>();
    /** Temp dirs from `--prompt-file` (Grok) — deleted when the child exits. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly promptTempDirs = new Map<string, string>();
    /** Unanswered `can_use_tool` control requests per task — the pause-and-wait approval queue. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly pendingQaiqControlRequests = new Map<string, QaapQaiqPendingControlRequest[]>();
    /** Grace timers (per task, per requestId) auto-denying queued approvals of auto-approve runs. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly queuedApprovalTimers = new Map<string, Map<string, NodeJS.Timeout>>();
    /** Tasks using QAIQ stream-json stdin — never answer with legacy `y`/`n` lines. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly qaiqStdioTasks = new Set<string>();
    /** Agents whose CLI was found on PATH at startup, keyed by id. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly detectedAgents = new Map<string, AgentCandidate>();
    /**
     * Per-owner helper-CLI tokens so a spawned agent can only call back as its own user.
     * Key is the owner login (`''` for shared/anonymous/skip-auth); value is the secret token.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly helperTokens = new Map<string, string>();
    /** URL spawned agents POST sub-tasks to. Bound from the backend's listen port. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public helperApiUrl = '';
    /** Best-effort `package.json#name` per cwd; lazily populated. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly projectNameCache = new Map<string, string>();
    /** Cached `.prompts/project-info.prompttemplate` per cwd — primed by {@link warmForCwd}. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly projectInfoCache = new Map<string, string | undefined>();
    /** Cached workspace agent-instructions (CLAUDE.md / AGENTS.md) per cwd — primed by {@link warmForCwd}. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly agentInstructionsCache = new Map<string, string | undefined>();
    /** Cached shallow repo map per cwd — primed by {@link warmForCwd}, refreshed lazily on expiry. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly repoMapCache = new Map<string, { readonly text: string | undefined; readonly at: number }>();
    /** Original create requests for tasks waiting on the concurrency queue. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly queuedCreateRequests = new Map<string, QaapCreateAgentTaskRequest>();
    /** Client request id → task id, retained across restarts to make create POSTs idempotent. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly clientRequestTaskIds = new Map<string, string>();
    /** Prevents two rapid Continue clicks from starting two replacements for one interrupted task. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly resumingTaskIds = new Map<string, string>();
    /** Releases the runtime protection lease when a queued/running task finishes or is cancelled. */
    protected readonly tenantOperationReleases = new Map<string, () => void>();
    /** Serializes whole-index snapshots so an older, slower write can never overwrite a newer one. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public persistChain: Promise<void> = Promise.resolve();
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public recoveryState: 'loading' | 'ready' | 'failed' = 'ready';
    /** @internal Settles when the startup index restore leaves `'loading'` (never rejects). */
    public recoveryReady: Promise<void> = Promise.resolve();
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public storageWriteFailed = false;

    storageHealth(): { ready: boolean; recovery: 'loading' | 'ready' | 'failed'; writeFailed: boolean } {
        const recovery = this.recoveryState ?? 'ready';
        const writeFailed = this.storageWriteFailed === true;
        return { ready: recovery === 'ready' && !writeFailed, recovery, writeFailed };
    }

    async retryStorage(): Promise<ReturnType<QaapAgentTaskRunner['storageHealth']>> {
        await this.persist();
        return this.storageHealth();
    }
    /** Agent bins probed once per backend process (`qaiq --version`, etc.). */
    protected readonly probedAgentBins = new Set<string>();
    /**
     * Short-lived, per-tenant auth probe cache; Connect invalidates it through refreshAgentCatalog.
     * `probeFailed` marks a probe that errored instead of answering: the UI still shows `unknown`,
     * but default selection treats it as signed out (see {@link defaultSelectionConnectionState}).
     */
    protected readonly agentConnectionStates = new Map<string, {
        readonly state: QaapAgentDescriptor['connectionState'];
        readonly at: number;
        readonly probeFailed?: boolean;
    }>();
    /** In-flight asynchronous auth probes, keyed like {@link agentConnectionStates}. */
    protected readonly agentConnectionProbes = new Map<string, Promise<QaapAgentDescriptor['connectionState']>>();
    /** Starts auth probes one per event-loop turn, at most two at a time (see QaapAgentProbeQueue). */
    protected agentProbeQueueInstance: QaapAgentProbeQueue | undefined;

    protected get agentProbeQueue(): QaapAgentProbeQueue {
        return this.agentProbeQueueInstance ??= new QaapAgentProbeQueue();
    }
    /**
     * Sessions a turn proved unusable (the harness failed with an auth error), keyed like
     * {@link agentConnectionStates}. They read as `disconnected` whatever the probe says, because the
     * probe is what was fooled (a hollow Codex `auth.json`, a rejected Cursor token), until the owner
     * signs in again: the sign-in confirmation runs {@link refreshAgentCatalog}, which clears them.
     */
    protected readonly rejectedAgentSessions = new Set<string>();

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly onDidChangeTaskEmitter = new Emitter<QaapAgentTaskEvent>();
    /**
     * Fires every time a task is created, transitions state, or is cancelled. SSE endpoints and
     * cross-project UIs subscribe here to update their views without polling.
     */
    readonly onDidChangeTask: Event<QaapAgentTaskEvent> = this.onDidChangeTaskEmitter.event;

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly onDidReceivePromptSuggestionEmitter = new Emitter<QaapAgentTaskPromptSuggestionEvent>();
    /**
     * Fires when a harness sends its predicted next prompt (Claude Code `--prompt-suggestions`). It arrives a few
     * seconds after the task settled, while the CLI process is still finishing; see `qaap-claude-prompt-suggestions.ts`.
     */
    readonly onDidReceivePromptSuggestion: Event<QaapAgentTaskPromptSuggestionEvent> = this.onDidReceivePromptSuggestionEmitter.event;

    @postConstruct()
    protected init(): void {
        // Owner-less model listings (cold picker cache) run as the agent, or not at all, where agents drop privileges.
        setOwnerlessNativeModelDiscoveryPolicy(() => this.ownerlessNativeModelDiscoverySpawner());
        initExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public ensureHelperCli(): void {
        ensureHelperCliExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public loadHelperTokens(): void {
        loadHelperTokensExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public persistHelperTokens(): void {
        persistHelperTokensExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public helperTokenForOwner(ownerLogin?: string): string {
        return helperTokenForOwnerExtracted(this, ownerLogin);
    }

    resolveHelperTokenOwner(presented: string | undefined): { ownerLogin: string | undefined } | undefined {
        return resolveHelperTokenOwnerExtracted(this, presented);
    }

    /** True when the presented token matches any provisioned helper token. */
    verifyHelperToken(presented: string | undefined): boolean {
        return !!this.resolveHelperTokenOwner(presented);
    }

    /** Called by the backend application once the HTTP server is listening on `port`. */
    bindHelperApiUrl(port: number): void {
        this.helperApiUrl = `http://127.0.0.1:${port}/qaap/api/agent-tasks`;
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public detectAgents(): void {
        detectAgentsExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public logDetectedAgents(): void {
        logDetectedAgentsExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isCandidateAvailable(candidate: AgentCandidate): boolean {
        return !candidate.bin || this.isOnPath(candidate.bin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAntigravityBin(): string | undefined {
        return resolveAntigravityBinExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public detectAntigravityAgent(): void {
        detectAntigravityAgentExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveCursorAgentBin(): string | undefined {
        return resolveCursorAgentBinExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public detectCursorAgent(): void {
        detectCursorAgentExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveQaiqBin(): string | undefined {
        return resolveQaiqBinExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public detectQaiqAgent(): void {
        detectQaiqAgentExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public detectCodexAgent(): void {
        detectCodexAgentExtracted(this);
    }

    /**
     * Runs a boot-time CLI probe once the backend serves (see QaapBackendLifecycle.runWhenServing). Without the
     * lifecycle contribution the probe runs at once, as before.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    public runAfterServing(task: () => void): void {
        if (this.backendLifecycle) {
            this.backendLifecycle.runWhenServing(task);
        } else {
            task();
        }
    }

    @inject(QaapBackendLifecycle) @optional()
    protected readonly backendLifecycle: QaapBackendLifecycle | undefined;

    /** Help text of the trusted codex, probed off the event loop and kept per binary (see QaapCodexHelpProbe). */
    protected readonly codexHelpProbe = new QaapCodexHelpProbe();

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public cachedCodexHelp(): string | undefined {
        // Where codex must not run as a process of this backend the help is known to stay unknown: '' (no probe).
        return this.ownerlessAgentRunAs() ? this.codexHelpProbe.cached(this.agentDetectionEnv()) : '';
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public probeCodexHelp(): Promise<string> {
        const runAs = this.ownerlessAgentRunAs();
        return runAs ? this.codexHelpProbe.probe(runAs.env, runAs.identity) : Promise.resolve('');
    }

    /**
     * Env and identity of an owner-less agent CLI run (boot probes, backend-level listings and sign-in checks): the
     * agent uid whenever agents run as another uid, so no named agent CLI ever runs as the backend uid (the release
     * gate blocks it); undefined where it must not run here. See resolveQaapOwnerlessAgentRunAs.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    public ownerlessAgentRunAs(env: NodeJS.ProcessEnv = this.agentDetectionEnv()): QaapOwnerlessAgentRunAs {
        if (!this.tenantSpawn) {
            // Bare test harnesses only: production always injects the tenant spawn service.
            return { env };
        }
        const reposRoot = resolveQaapReposRoot();
        return resolveQaapOwnerlessAgentRunAs({
            env,
            containerIsolation: this.tenantSpawn.isContainerIsolationEnabled(),
            resolveIdentity: () => this.resolveAgentSpawnIdentity(reposRoot),
            homeOverlay: () => ({ ...this.tenantSpawn.tenantHomeEnvOverlay(reposRoot) }),
            currentUid: typeof process.getuid === 'function' ? process.getuid() : undefined,
        });
    }

    /** Absolute, root-owned `setpriv` an owner-less run drops with; overridable for specs, which cannot switch uid. */
    protected ownerlessSetpriv(): string | undefined {
        return resolveTrustedSystemExecutable('setpriv');
    }

    /** Whether an owner-less agent CLI may run as this very process (desktop/local: no privilege drop applies). */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public mayRunOwnerlessAgentCliAsBackend(): boolean {
        const runAs = this.ownerlessAgentRunAs();
        return !!runAs && !runAs.identity;
    }

    /**
     * Spawner for an owner-less listing that would otherwise run as this backend: undefined where no drop applies
     * (desktop/local keep running it as themselves), else {@link nativeModelDiscoverySpawner} without an owner,
     * which runs it as the agent or not at all.
     */
    protected ownerlessNativeModelDiscoverySpawner(): NativeModelDiscoverySpawner | undefined {
        return this.mayRunOwnerlessAgentCliAsBackend() ? undefined : this.nativeModelDiscoverySpawner();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isQaiqRunner(agentId: string | undefined, command: string): boolean {
        return isQaiqRunnerHelper(agentId, command);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveTaskAgentId(task: QaapAgentTask): string {
        return resolveTaskAgentIdExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readCustomAgents(): AgentCandidate[] {
        return readCustomAgentsExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public parseCustomAgent(entry: unknown, index: number): AgentCandidate[] {
        return parseCustomAgentHelper(entry, index, AGENT_CANDIDATES, SHELL_AGENT_ID, ENV_AGENT_ID, CUSTOM_AGENTS_ENV);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isOnPath(bin: string, env?: NodeJS.ProcessEnv): boolean {
        return isOnPathHelper(bin, env ?? this.agentDetectionEnv());
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async restoreFromDisk(): Promise<void> {
        return restoreFromDiskExtracted(this);
    }

    /**
     * Resolves once the startup restore has finished. `create` refuses work while recovery is
     * `'loading'`, so anything that spawns tasks during startup (restart auto-resume) waits here.
     */
    public whenRecovered(): Promise<void> {
        return this.recoveryReady ?? Promise.resolve();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public restorePersistedIndex(stored: unknown): void {
        restorePersistedIndexExtracted(this, stored);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public maxConcurrentAgents(): number {
        return maxConcurrentAgentsHelper();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public countRunningTasks(): number {
        return countRunningTasksExtracted(this);
    }

    public isDrainingForDeploy(): boolean {
        return this.drainingForDeploy;
    }

    /**
     * Deploy drain: while on, new turns are queued and persisted (the queue survives the restart)
     * instead of starting, so the in-flight count can only go down. Turning it off restarts the queue.
     */
    public setDrainingForDeploy(draining: boolean): void {
        if (this.drainingForDeploy === draining) {
            return;
        }
        this.drainingForDeploy = draining;
        // The other background loops (routines, jobs, PR watch, drainers, delegation) follow the same flag.
        this.workGate?.setDeployDraining(draining);
        console.info(`[qaap-agent] deploy drain ${draining ? 'started' : 'ended'} (${this.countRunningTasks()} running)`);
        if (!draining) {
            this.drainQueuedTasks();
        }
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public maxConcurrentAgentsPerUser(): number {
        return maxConcurrentAgentsPerUserHelper();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public runningTaskCountForOwner(ownerLogin: string): number {
        return runningTaskCountForOwnerExtracted(this, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public ownerAtConcurrencyCap(ownerLogin: string | undefined): boolean {
        return ownerAtConcurrencyCapExtracted(this, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public maxConcurrentAgentsPerRepo(): number {
        return maxConcurrentAgentsPerRepoHelper();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public runningTaskCountForRepo(cwd: string): number {
        return runningTaskCountForRepoExtracted(this, cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public repoAtConcurrencyCap(cwd: string | undefined): boolean {
        return repoAtConcurrencyCapExtracted(this, cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public drainQueuedTasks(): void {
        drainQueuedTasksExtracted(this);
    }

    /** Move one of the owner's queued tasks and persist the new order immediately. */
    reorderQueuedTask(id: string, direction: 'up' | 'down', ownerLogin?: string): QaapAgentTask | undefined {
        return reorderQueuedTaskExtracted(this, id, direction, ownerLogin);
    }

    get(id: string): QaapAgentTask | undefined {
        return this.tasks.get(id);
    }

    list(): QaapAgentTask[] {
        return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
    }

    listForCwd(cwd: string | undefined): QaapAgentTask[] {
        return listForCwdExtracted(this, cwd);
    }

    listAllGroupedByCwd(): QaapAgentTaskCwdGroup[] {
        return listAllGroupedByCwdExtracted(this);
    }

    /**
     * Best-effort display name for a cwd. Reads `package.json#name` once and caches it; falls
     * back to the directory basename when no package manifest is present or readable.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveProjectName(cwd: string): string {
        return resolveProjectNameHelper(cwd, this.projectNameCache);
    }

    /** True when at least one coding agent is available — autodetected or env-configured. */
    isAgentConfigured(): boolean {
        return this.detectedAgents.size > 0 || !!process.env.QAAP_AGENT_COMMAND?.trim();
    }

    /** True when the QAIQ executable was detected during backend startup. */
    isQaiqInstalled(): boolean {
        return this.detectedAgents.has(QAIQ_AGENT_ID) || this.isOnPath(QAIQ_AGENT_ID);
    }

    /**
     * Re-probe CLI harnesses after a local install or a sign-in from the configuration UI. Only the
     * refreshing owner's rejected sessions are lifted ({@link rejectedAgentSessions}): another user's
     * refresh must not unlock a session a failed turn of this user proved unusable.
     */
    refreshAgentCatalog(ownerLogin?: string, agentId?: string): void {
        const onlyAgent = agentId?.trim().toLowerCase();
        if (onlyAgent && this.detectedAgents.has(resolveQaapHarnessBaseId(onlyAgent))) {
            // One harness after its sign-in: drop only its state, probe and catalog for this owner. Re-detecting
            // every CLI (synchronous) and re-running every probe on each 2.5 s poll of the Connect dialog
            // saturated a small backend until the sign-in terminal could not even start.
            const cacheKey = this.agentConnectionCacheKey(onlyAgent, ownerLogin);
            this.agentConnectionStates.delete(cacheKey);
            this.agentConnectionProbes.delete(cacheKey);
            this.rejectedAgentSessions.delete(cacheKey);
            // After a sign-in: list again, but keep the last good catalog if that listing fails.
            expireNativeAgentModels(onlyAgent, ownerLogin);
            return;
        }
        // Keep what was answered within the last 30 s: those harnesses are not probed again (one fork each).
        // In-flight probes are still superseded, so a sign-in finished meanwhile is not read from an older probe.
        const keepAfter = Date.now() - QAAP_AGENT_CATALOG_REFRESH_KEEP_MS;
        for (const [key, cached] of [...this.agentConnectionStates]) {
            if (cached.at < keepAfter) {
                this.agentConnectionStates.delete(key);
            }
        }
        this.agentConnectionProbes.clear();
        // Keys are `${agentId}:${owner}` (agentConnectionCacheKey); neither part contains a colon.
        const owner = ownerLogin?.trim().toLowerCase() ?? '';
        for (const key of [...this.rejectedAgentSessions]) {
            if (key.slice(key.indexOf(':') + 1) === owner) {
                this.rejectedAgentSessions.delete(key);
                // The `disconnected` a rejection recorded is not a probe answer: probe the lifted session again.
                this.agentConnectionStates.delete(key);
            }
        }
        // Harness settings or the CLI may have changed: the next model request runs discovery again.
        clearNativeAgentModelCache();
        this.detectAgents();
    }

    /** Fail before a conversation can enter the streaming/planning state without a runnable QAIQ. */
    assertQaiqInstalled(): void {
        if (!this.isQaiqInstalled()) {
            throw new Error(localizeMissingQaiqMessage());
        }
    }

    /** Agents the UI can offer in its picker, in priority order. */
    listAgents(ownerLogin?: string): QaapAgentDescriptor[] {
        const descriptors = listAgentsHelper(this.detectedAgents);
        return withQaapHarnessInstanceDescriptors(descriptors, this.preferenceReaderForOwner(ownerLogin), this.isAgentEnabled.bind(this), ownerLogin)
            .map(agent => {
                // A harness instance (`codex#2`) has its own session state (its own cache key); access rules
                // still follow the base harness it runs as.
                const harnessId = resolveQaapHarnessBaseId(agent.id);
                const { connectionState, probeSettled } = this.agentConnectionSnapshot(agent.id, ownerLogin);
                const accessState = resolveAgentAccess({ agentId: harnessId, connectionState, probeSettled });
                const session = QaapHarnessModelAvailability.session({ connectionState, accessState, probeSettled });
                // `available` means "can run now". A signed-out enabled harness stays listed so the picker can
                // explain its lock; only OpenCode has a Free tier that runs without a session.
                const available = agent.available && (session !== 'signed-out' || harnessId === 'opencode');
                const cliBin = this.antigravityCliBinFor(harnessId);
                const limitResetAt = this.lastTurns?.get(ownerLogin, agent.id)?.limitResetAt;
                return {
                    ...agent, available, connectionState, accessState, session,
                    ...(cliBin ? { cliBin } : {}),
                    ...(limitResetAt !== undefined && limitResetAt > Date.now() ? { limitResetAt } : {}),
                };
            });
    }

    /**
     * The Antigravity CLI detection resolved at boot (the task template runs this same binary), for the
     * frontend's TUI menu and Connect. Other harnesses have no such choice and get `undefined`.
     */
    protected antigravityCliBinFor(agentId: string): string | undefined {
        return agentId === 'antigravity' ? this.detectedAgents.get('antigravity')?.bin : undefined;
    }

    /**
     * Last known auth state plus whether its probe has answered (no probe in flight). Reading it may
     * start the stale probe, so the in-flight check comes after the state read.
     */
    agentConnectionSnapshot(agentId: string, ownerLogin?: string): QaapAgentConnectionSnapshot {
        const normalized = agentId.trim().toLowerCase();
        const connectionState = this.agentConnectionState(normalized, ownerLogin) ?? 'unknown';
        const probeSettled = !this.agentConnectionProbes.has(this.agentConnectionCacheKey(normalized, ownerLogin));
        return { connectionState, probeSettled };
    }

    /**
     * {@link listAgents} after giving the auth probes up to `budgetMs` to settle. A harness that has
     * a remembered answer (even a stale one) is not waited for: its re-probe runs in the background,
     * answers the next request, and the picker is served from the snapshot at once. Only a probe with
     * no remembered answer (first request for this owner, or a catalog refresh that cleared the cache)
     * holds the response up to the budget. The probes run in parallel off the event loop.
     */
    async listAgentsFresh(ownerLogin?: string, budgetMs = QAAP_AGENT_CONNECTION_PROBE_BUDGET_MS): Promise<QaapAgentDescriptor[]> {
        const pending = listAgentsHelper(this.detectedAgents)
            .filter(agent => this.isAgentEnabled(agent.id, ownerLogin))
            .map(agent => {
                const probe = this.refreshAgentConnectionState(agent.id, ownerLogin);
                const remembered = this.agentConnectionStates.has(this.agentConnectionCacheKey(agent.id, ownerLogin));
                return remembered ? undefined : probe;
            })
            .filter((probe): probe is Promise<QaapAgentDescriptor['connectionState']> => !!probe);
        if (pending.length > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                Promise.all(pending),
                new Promise<void>(resolve => {
                    timer = setTimeout(resolve, budgetMs);
                }),
            ]);
            clearTimeout(timer);
        }
        return this.listAgents(ownerLogin);
    }

    /** Complete settings catalog; unlike listAgents this includes disabled and disconnected CLIs. */
    listHarnessStatuses(
        ownerLogin: string | undefined,
        isInstallSupported: (agentId: string) => boolean,
    ): QaapAgentHarnessStatus[] {
        const pathEnv = { ...process.env };
        const prefix = this.resolveAgentCliPrefix(this.resolveOwnerCwd(ownerLogin));
        prependAgentCliBinToPath(pathEnv, prefix);
        const cliBinDirectory = resolveAgentCliPrefixBinDirectory(prefix);
        const readPref = this.safePreferenceReaderForOwner(ownerLogin);
        const resolveLoginOverrides = (harnessId: string): Pick<QaapAgentHarnessStatus, 'loginBinaryPath' | 'loginEnv' | 'loginOverrideError'> => {
            if (!readPref) {
                return {};
            }
            try {
                const plan = resolveQaapHarnessLaunchPlan(harnessId, readPref);
                const loginEnv = plan.homeEnvVar && plan.homeDir ? { [plan.homeEnvVar]: plan.homeDir } : undefined;
                return {
                    ...(plan.binaryPath ? { loginBinaryPath: plan.binaryPath } : {}),
                    ...(loginEnv ? { loginEnv } : {}),
                };
            } catch (error) {
                if (error instanceof QaapHarnessLaunchOverrideError) {
                    return { loginOverrideError: error.message };
                }
                throw error;
            }
        };
        const baseStatuses: QaapAgentHarnessStatus[] = QAAP_HARNESS_DEFINITIONS.map(definition => {
            const candidate = this.detectedAgents.get(definition.id);
            const lastTurn = this.lastTurns?.get(ownerLogin, definition.id);
            const cliBin = this.antigravityCliBinFor(definition.id);
            const installed = candidate
                ? !candidate.bin || this.isOnPath(candidate.bin, pathEnv)
                : this.isOnPath(definition.bin, pathEnv);
            return {
                id: definition.id,
                installed,
                enabled: this.isAgentEnabled(definition.id, ownerLogin),
                connectionState: installed
                    ? this.agentConnectionState(definition.id, ownerLogin) ?? 'unknown'
                    : 'unknown',
                installSupported: isInstallSupported(definition.id),
                cliBinDirectory,
                ...(cliBin ? { cliBin } : {}),
                ...resolveLoginOverrides(definition.id),
                ...(lastTurn ? { lastTurn } : {}),
            };
        });
        if (!readPref) {
            return baseStatuses;
        }
        const instances = readQaapHarnessInstances(readPref(QAAP_HARNESS_INSTANCES_PREF), QAAP_BUILTIN_AGENT_IDS);
        if (instances.length === 0) {
            return baseStatuses;
        }
        const byBase = new Map(baseStatuses.map(status => [status.id, status]));
        const instanceStatuses: QaapAgentHarnessStatus[] = [];
        for (const instance of instances) {
            const base = byBase.get(instance.baseId);
            if (!base) {
                continue;
            }
            const overrides = resolveLoginOverrides(instance.id);
            const installed = Boolean(overrides.loginBinaryPath) || base.installed;
            const lastTurn = this.lastTurns?.get(ownerLogin, instance.id);
            instanceStatuses.push({
                id: instance.id,
                installed,
                enabled: this.isAgentEnabled(instance.id, ownerLogin),
                connectionState: installed && !overrides.loginOverrideError
                    ? this.agentConnectionState(instance.id, ownerLogin) ?? 'unknown'
                    : 'unknown',
                installSupported: base.installSupported,
                cliBinDirectory,
                ...(base.cliBin ? { cliBin: base.cliBin } : {}),
                ...overrides,
                ...(lastTurn ? { lastTurn } : {}),
            });
        }
        return [...baseStatuses, ...instanceStatuses];
    }

    /**
     * Resolves the server-validated configuration folder overrides (`CODEX_HOME` / `CLAUDE_CONFIG_DIR`)
     * for one harness or instance (`codex#2`), used by `QaapUsageEndpoint` when `?harness=` is set.
     * Outside desktop override mode this always returns `{ ok: true, overrides: {} }`.
     */
    resolveHarnessUsageHomeOverrides(
        harnessId: string,
        ownerLogin: string | undefined,
    ): { readonly ok: true; readonly overrides: Readonly<Record<string, string>> } | { readonly ok: false; readonly error: string } {
        const readPref = this.safePreferenceReaderForOwner(ownerLogin);
        if (!readPref) {
            return { ok: true, overrides: {} };
        }
        try {
            const plan = resolveQaapHarnessLaunchPlan(harnessId, readPref);
            const overrides: Record<string, string> = {};
            if (plan.homeEnvVar && plan.homeDir) {
                overrides[plan.homeEnvVar] = plan.homeDir;
            }
            return { ok: true, overrides };
        } catch (error) {
            if (error instanceof QaapHarnessLaunchOverrideError) {
                return { ok: false, error: error.message };
            }
            throw error;
        }
    }

    protected safePreferenceReaderForOwner(ownerLogin: string | undefined): ((key: string) => unknown) | undefined {
        try {
            return this.preferenceReaderForOwner(ownerLogin);
        } catch {
            return undefined;
        }
    }

    /**
     * Records that the owner completed the sign-in of a harness that has no auth probe, so it reads as
     * `connected` until the attestation expires or a turn fails with an auth error. False (nothing
     * recorded) for a harness with a real probe or a Settings credential, or without an owner. See
     * {@link QaapAgentSessionAttestationStore} for the threat model.
     */
    attestAgentSession(agentId: string, ownerLogin: string | undefined): boolean {
        const normalized = agentId.trim().toLowerCase();
        if (!this.sessionAttestations?.attest(ownerLogin, normalized)) {
            return false;
        }
        this.rejectedAgentSessions.delete(this.agentConnectionCacheKey(normalized, ownerLogin));
        // Same as a probe that turns connected: the catalog discovered while signed out is stale.
        expireNativeAgentModels(normalized, ownerLogin);
        return true;
    }

    /** Authentication state for the current tenant's CLI credentials (last known; never blocks). */
    isAgentConnected(agentId: string, ownerLogin?: string): boolean {
        return this.agentConnectionState(agentId, ownerLogin) === 'connected';
    }

    /** Like {@link isAgentConnected}, but waits for a stale auth probe to finish first. */
    async isAgentConnectedFresh(agentId: string, ownerLogin?: string): Promise<boolean> {
        await this.refreshAgentConnectionState(agentId, ownerLogin);
        return this.isAgentConnected(agentId, ownerLogin);
    }

    /**
     * Clears every cached session signal for one harness and owner after a sign-out: probe cache,
     * any in-flight probe, prior rejection marker, session attestation and native model catalog.
     */
    forgetAgentSession(agentId: string, ownerLogin?: string): void {
        const normalized = agentId.trim().toLowerCase();
        const cacheKey = this.agentConnectionCacheKey(normalized, ownerLogin);
        this.agentConnectionStates.delete(cacheKey);
        this.agentConnectionProbes.delete(cacheKey);
        this.rejectedAgentSessions.delete(cacheKey);
        this.sessionAttestations?.revoke(ownerLogin, normalized);
        invalidateNativeAgentModels(normalized, ownerLogin);
    }

    /** Re-probes the harness auth state when a probe exists and returns the refreshed connection state. */
    async agentConnectionStateFresh(
        agentId: string,
        ownerLogin?: string,
    ): Promise<QaapAgentDescriptor['connectionState']> {
        await this.refreshAgentConnectionState(agentId, ownerLogin);
        return this.agentConnectionState(agentId, ownerLogin);
    }

    /** Detected executable name for a built-in harness id (or instance's base id). */
    detectedAgentBin(agentId: string): string | undefined {
        const baseId = resolveQaapHarnessBaseId(agentId.trim().toLowerCase());
        const candidate = this.detectedAgents.get(baseId);
        return candidate ? (candidate.bin ?? baseId) : undefined;
    }

    /**
     * Builds a non-interactive CLI invocation for a harness in the exact same tenant wrapper, HOME,
     * PATH prefix and desktop launch-override environment used by auth probes and login.
     */
    async resolveHarnessCliInvocation(
        harnessKey: string,
        args: readonly string[],
        options?: {
            readonly ownerLogin?: string;
            readonly extraEnv?: Readonly<Record<string, string>>;
            readonly bin?: string;
        },
    ): Promise<QaapHarnessCliInvocation | undefined> {
        const normalizedKey = harnessKey.trim().toLowerCase();
        const agentId = resolveQaapHarnessBaseId(normalizedKey);
        const baseBin = options?.bin ?? this.detectedAgentBin(agentId);
        if (!baseBin) {
            return undefined;
        }
        const owner = options?.ownerLogin?.trim();
        let launch: QaapHarnessLaunchEnvironment;
        try {
            launch = await resolveQaapHarnessLaunchEnvironment(
                normalizedKey,
                this.preferenceReaderForOwner(owner),
                this.harnessEnvSecrets,
            );
        } catch (error) {
            // A keychain waiting for the person: no invocation now, never a hang or a crash.
            if (error instanceof QaapHarnessLaunchOverrideError || error instanceof QaapKeychainWaitingError) {
                return undefined;
            }
            throw error;
        }
        const bin = launch.plan.binaryPath ?? baseBin;
        if (!owner) {
            const env = stripSignInOnlyAgentApiKeyEnv(childProcessEnv(), agentId);
            launch.apply(env);
            if (options?.extraEnv) {
                Object.assign(env, options.extraEnv);
            }
            return { file: bin, args: [...args], env };
        }
        const tenantCwd = resolveUserReposRoot(resolveQaapReposRoot(), owner);
        if (process.env.QAAP_CLOUD_MODE === 'docker' && !fs.existsSync(tenantCwd)) {
            return undefined;
        }
        // The CLI runs as the dropped uid over its harness state: wait for the tenant access sweeps first (optional call: partial test doubles).
        await this.tenantSpawn.whenTenantAgentAccessReady?.(tenantCwd);
        const wrapped = this.tenantSpawn.wrapArgvForTenant(tenantCwd, bin, [...args]);
        const env = stripSignInOnlyAgentApiKeyEnv(childProcessEnv({
            ...process.env,
            ...this.tenantSpawn.tenantHomeEnvOverlay(tenantCwd),
        }), agentId);
        launch.apply(env);
        if (options?.extraEnv) {
            Object.assign(env, options.extraEnv);
        }
        const prefix = this.resolveAgentCliPrefix(tenantCwd);
        if (canExposeAgentCliBinToChild(prefix, () => this.isTenantPrivilegeDropActive(tenantCwd))) {
            prependAgentCliBinToPath(env, prefix);
        }
        return {
            file: wrapped.file,
            args: wrapped.args,
            cwd: existingTenantCwd(tenantCwd),
            env,
        };
    }

    /**
     * Resolves the tenant/user credential roots for file-based harness sign-out.
     * Returns `undefined` when credentials live inside an isolated worker container or no tenant
     * workspace exists yet.
     */
    resolveHarnessCredentialRoots(ownerLogin?: string): QaapHarnessCredentialRoots | undefined {
        const owner = ownerLogin?.trim();
        if (!owner) {
            return {
                home: os.homedir(),
                extraRoots: [],
                env: childProcessEnv(),
            };
        }
        const tenantCwd = resolveUserReposRoot(resolveQaapReposRoot(), owner);
        if (process.env.QAAP_CLOUD_MODE === 'docker' && !fs.existsSync(tenantCwd)) {
            return undefined;
        }
        const resolved = this.tenantSpawn.resolveHarnessCredentialRoots(tenantCwd);
        if (!resolved) {
            return undefined;
        }
        return {
            home: resolved.home,
            extraRoots: resolved.extraRoots,
            env: childProcessEnv(resolved.env ?? process.env),
        };
    }

    /**
     * Last known auth state. A missing or stale entry starts an asynchronous probe and answers with
     * the previous state (`unknown` the first time) instead of spawning the CLI synchronously.
     */
    protected agentConnectionState(agentId: string, ownerLogin?: string): QaapAgentDescriptor['connectionState'] {
        const normalized = agentId.trim().toLowerCase();
        const sources = this.agentAuthSources(normalized, ownerLogin);
        if (!sources) {
            return 'unknown';
        }
        if (typeof sources.settingsConnected === 'boolean') {
            return sources.settingsConnected ? 'connected' : 'disconnected';
        }
        if (this.rejectedAgentSessions.has(this.agentConnectionCacheKey(normalized, ownerLogin))) {
            return 'disconnected';
        }
        if (!sources.probeBin) {
            // No probe can answer (Copilot, Grok): an unexpired sign-in attestation is the only signal.
            return this.sessionAttestations?.isAttested(ownerLogin, normalized) ? 'connected' : 'unknown';
        }
        void this.refreshAgentConnectionState(normalized, ownerLogin);
        const probed = this.agentConnectionStates.get(this.agentConnectionCacheKey(normalized, ownerLogin))?.state ?? 'unknown';
        // A probe that cannot see this session (Copilot on `GH_TOKEN`) answers `unknown`: a fresh sign-in
        // attestation still counts, as it did before the harness had a probe.
        return probed === 'unknown' && this.sessionAttestations?.isAttested(ownerLogin, normalized) ? 'connected' : probed;
    }

    /**
     * Start (or join) the auth probe for a CLI-login harness whose cached state is missing or older
     * than {@link QAAP_AGENT_CONNECTION_STATE_TTL_MS}. Returns undefined when nothing needs probing.
     */
    protected refreshAgentConnectionState(
        agentId: string,
        ownerLogin?: string,
    ): Promise<QaapAgentDescriptor['connectionState']> | undefined {
        const normalized = agentId.trim().toLowerCase();
        const sources = this.agentAuthSources(normalized, ownerLogin);
        if (!sources?.probeBin || typeof sources.settingsConnected === 'boolean') {
            return undefined;
        }
        const cacheKey = this.agentConnectionCacheKey(normalized, ownerLogin);
        const cached = this.agentConnectionStates.get(cacheKey);
        if (cached && Date.now() - cached.at < QAAP_AGENT_CONNECTION_STATE_TTL_MS) {
            return undefined;
        }
        const inFlight = this.agentConnectionProbes.get(cacheKey);
        if (inFlight) {
            return inFlight;
        }
        const probeBin = sources.probeBin;
        const probe: Promise<QaapAgentDescriptor['connectionState']> = this.agentProbeQueue.run(() =>
            // A probe a catalog refresh superseded while it waited would only be discarded: do not spawn it.
            this.agentConnectionProbes.get(cacheKey) === probe
                ? this.probeAgentConnectionState(normalized, probeBin, ownerLogin)
                : Promise.resolve('unknown' as const))
            .then(
                state => ({ state, probeFailed: false }),
                // An error is not a pending answer: the chip keeps `unknown`, but default selection
                // must not treat it like a sign-in that may still resolve.
                () => ({ state: 'unknown' as const, probeFailed: true }),
            )
            .then(({ state, probeFailed }) => {
                // refreshAgentCatalog() may have dropped this probe meanwhile; never let a
                // pre-Connect answer overwrite the cache of the probe that replaced it.
                if (this.agentConnectionProbes.get(cacheKey) === probe) {
                    this.agentConnectionProbes.delete(cacheKey);
                    const previous = this.agentConnectionStates.get(cacheKey)?.state;
                    this.agentConnectionStates.set(cacheKey, { state, at: Date.now(), probeFailed });
                    if (state === 'connected' && previous !== undefined && previous !== 'connected') {
                        // A fresh sign-in unlocks the account's models (Pi `/login`, Cursor): the
                        // catalog discovered while signed out is stale. Rediscover right away so the
                        // picker the user comes back to already lists the signed-in providers. Only a
                        // transition seen by this process counts: the first probe after a restart has
                        // no previous state, and treating it as a sign-in wiped the persisted catalog,
                        // so the picker served the curated list until a cold listing finished (staging,
                        // 24 Nov 2026). Expired rather than forgotten: a failed listing keeps the last list.
                        expireNativeAgentModels(normalized, ownerLogin);
                        void this.discoverNativeModelsAfterSignIn(normalized, ownerLogin);
                    }
                }
                return state;
            });
        this.agentConnectionProbes.set(cacheKey, probe);
        return probe;
    }

    /**
     * Discovers the catalog of a harness (or instance) once it signed in. An instance uses its own binary,
     * folder and variables ({@link instanceNativeModelSpawner}); the base keeps its synchronous path.
     */
    protected async discoverNativeModelsAfterSignIn(harnessKey: string, ownerLogin?: string): Promise<void> {
        const baseId = resolveQaapHarnessBaseId(harnessKey);
        const spawner = baseId === harnessKey
            ? this.nativeModelDiscoverySpawner(ownerLogin)
            : await this.instanceNativeModelSpawner(harnessKey, ownerLogin);
        await prepareNativeAgentModels(harnessKey, {
            ownerLogin,
            spawner,
            antigravityBin: antigravityBinFor(this, baseId),
        });
    }

    /**
     * Discovery spawner for a harness instance: the base spawner (same owner HOME and tenant wrapper) with the
     * instance's binary and its configuration folder/variables applied to the child environment. Undefined when
     * the instance's override does not validate: the catalog then stays the curated list.
     */
    async instanceNativeModelSpawner(harnessKey: string, ownerLogin?: string): Promise<NativeModelDiscoverySpawner | undefined> {
        let launch: QaapHarnessLaunchEnvironment;
        try {
            launch = await resolveQaapHarnessLaunchEnvironment(
                harnessKey,
                this.preferenceReaderForOwner(ownerLogin),
                this.harnessEnvSecrets,
            );
        } catch (error) {
            // A keychain waiting for the person: the catalog stays the curated list for now.
            if (error instanceof QaapHarnessLaunchOverrideError || error instanceof QaapKeychainWaitingError) {
                return undefined;
            }
            throw error;
        }
        const base = this.nativeModelDiscoverySpawner(ownerLogin);
        return (bin, args) => {
            const spawn = base(launch.plan.binaryPath ?? bin, args);
            if (spawn?.env) {
                launch.apply(spawn.env);
            }
            return spawn;
        };
    }

    protected agentConnectionCacheKey(agentId: string, ownerLogin?: string): string {
        return `${agentId.trim().toLowerCase()}:${ownerLogin?.trim().toLowerCase() ?? ''}`;
    }

    /**
     * Probe the same tenant HOME/container that owns the interactive login. The backend process is
     * shared and its own HOME is intentionally not allowed to answer a user's auth question: on the
     * VPS that always reports the operator container as logged out even after the tenant completed
     * device authentication.
     *
     * Rejects when the tenant probe cannot run: the wrapper failed, or a docker tenant has no repos
     * root yet, which the probe needs as its tenant cwd (in tenant-backend mode HOME is
     * QAAP_TENANT_BACKEND_HOME, not under the repos root). The caller records a failed probe.
     */
    protected async probeAgentConnectionState(
        harnessKey: string,
        baseBin: string,
        ownerLogin?: string,
    ): Promise<QaapAgentDescriptor['connectionState']> {
        const agentId = resolveQaapHarnessBaseId(harnessKey);
        let bin = baseBin;
        let launch: QaapHarnessLaunchEnvironment | undefined;
        if (harnessKey !== agentId) {
            // A harness instance signs in with its own binary and configuration folder, never the base's.
            // An invalid override is a signed-out instance: it must not probe the default account instead.
            try {
                launch = await resolveQaapHarnessLaunchEnvironment(
                    harnessKey,
                    this.preferenceReaderForOwner(ownerLogin),
                    this.harnessEnvSecrets,
                );
            } catch (error) {
                if (error instanceof QaapHarnessLaunchOverrideError) {
                    return 'disconnected';
                }
                // A keychain waiting for the person: the sign-in state is unknown until it answers.
                if (error instanceof QaapKeychainWaitingError) {
                    return 'unknown';
                }
                throw error;
            }
            bin = launch.plan.binaryPath ?? baseBin;
        }
        const probe = resolveAgentConnectionProbeHelper(agentId, bin);
        if (!probe) {
            return 'unknown';
        }
        const owner = ownerLogin?.trim();
        if (!owner) {
            const runAs = this.ownerlessAgentRunAs();
            if (runAs && !runAs.identity) {
                // Desktop/local: no privilege drop applies, the probe runs as this process as before.
                const env = stripSignInOnlyAgentApiKeyEnv(childProcessEnv(), agentId);
                launch?.apply(env);
                return probeAgentConnectionStateHelper(agentId, probe.file, {
                    args: probe.args,
                    env,
                    timeoutMs: resolveAgentConnectionProbeTimeoutMs(agentId),
                });
            }
            // Agents drop privileges: the sign-in check runs as the agent uid in the agent HOME, or not at all.
            const dropped = buildQaapOwnerlessAgentInvocation(probe.file, probe.args, runAs, resolveAgentConnectionProbeTimeoutMs(agentId),
                () => this.ownerlessSetpriv());
            if (!runAs || !dropped) {
                return 'unknown';
            }
            const env = stripSignInOnlyAgentApiKeyEnv(childProcessEnv(runAs.env), agentId);
            launch?.apply(env);
            return probeAgentConnectionStateHelper(agentId, bin, {
                file: dropped.file,
                args: dropped.args,
                cwd: dropped.cwd,
                env,
                timeoutMs: resolveAgentConnectionProbeTimeoutMs(agentId),
            });
        }

        const tenantCwd = resolveUserReposRoot(resolveQaapReposRoot(), owner);
        if (process.env.QAAP_CLOUD_MODE === 'docker' && !fs.existsSync(tenantCwd)) {
            // The probe runs in the tenant cwd; without it there is nothing to run it in.
            throw new Error(`No tenant workspace for ${safeUserIdSegment(owner)} yet; the auth probe cannot run without its tenant cwd.`);
        }
        try {
            // A probe before the harness-state sweep ends could read a root-owned sign-in as signed out (optional call: partial test doubles).
            await this.tenantSpawn.whenTenantAgentAccessReady?.(tenantCwd);
            // The deadline is enforced as the agent uid: the backend cannot signal that uid (no CAP_KILL).
            const deadline = withSelfEnforcedDeadline(probe.file, probe.args, resolveAgentConnectionProbeTimeoutMs(agentId));
            const wrapped = this.tenantSpawn.wrapArgvForTenant(tenantCwd, deadline.file, deadline.args);
            // An inherited OPENAI_API_KEY makes `codex login status` report the key, not the sign-in.
            const env = stripSignInOnlyAgentApiKeyEnv(childProcessEnv({
                ...process.env,
                ...this.tenantSpawn.tenantHomeEnvOverlay(tenantCwd),
            }), agentId);
            launch?.apply(env);
            const prefix = this.resolveAgentCliPrefix(tenantCwd);
            if (canExposeAgentCliBinToChild(prefix, () => this.isTenantPrivilegeDropActive(tenantCwd))) {
                prependAgentCliBinToPath(env, prefix);
            }
            return await probeAgentConnectionStateHelper(agentId, bin, {
                file: wrapped.file,
                args: wrapped.args,
                cwd: existingTenantCwd(tenantCwd),
                env,
                timeoutMs: resolveAgentConnectionProbeTimeoutMs(agentId),
            });
        } catch (error) {
            console.warn(`[qaap] Unable to probe ${agentId} for tenant ${safeUserIdSegment(owner)}:`, error);
            throw error;
        }
    }

    /**
     * Runs a CLI model listing where the owner's auth probe runs (tenant cwd, HOME and CLI bin), so
     * an account-scoped catalog such as `pi --list-models` sees the owner's sign-in. Without an owner
     * it is the backend's own environment; undefined while a docker tenant has no workspace yet.
     */
    nativeModelDiscoverySpawner(ownerLogin?: string): NativeModelDiscoverySpawner {
        const owner = ownerLogin?.trim();
        return (bin, args) => {
            // Always an explicit stripped env: a child that gets no env inherits every backend secret.
            if (!owner) {
                const runAs = this.ownerlessAgentRunAs();
                if (runAs && !runAs.identity) {
                    const env = childProcessEnv();
                    if (typeof this.resolveAgentCliPrefix === 'function') {
                        const localCwd = typeof this.resolveOwnerCwd === 'function' ? this.resolveOwnerCwd(undefined) : resolveQaapReposRoot();
                        const prefix = this.resolveAgentCliPrefix(localCwd);
                        if (canExposeAgentCliBinToChild(prefix, () => typeof this.isTenantPrivilegeDropActive === 'function' && this.isTenantPrivilegeDropActive(localCwd))) {
                            prependAgentCliBinToPath(env, prefix);
                        }
                    }
                    return { file: bin, args, env };
                }
                // Agents drop privileges: the listing runs as the agent uid in the agent HOME, or not at all (curated list).
                const dropped = buildQaapOwnerlessAgentInvocation(bin, args, runAs, NATIVE_MODEL_DISCOVERY_DEADLINE_MS, () => this.ownerlessSetpriv());
                return runAs && dropped ? { file: dropped.file, args: dropped.args, cwd: dropped.cwd, env: childProcessEnv(runAs.env) } : undefined;
            }
            const tenantCwd = resolveUserReposRoot(resolveQaapReposRoot(), owner);
            if (process.env.QAAP_CLOUD_MODE === 'docker' && !fs.existsSync(tenantCwd)) {
                return undefined;
            }
            const env: NodeJS.ProcessEnv = childProcessEnv({ ...process.env, ...this.tenantSpawn.tenantHomeEnvOverlay(tenantCwd) });
            const prefix = this.resolveAgentCliPrefix(tenantCwd);
            if (canExposeAgentCliBinToChild(prefix, () => this.isTenantPrivilegeDropActive(tenantCwd))) {
                prependAgentCliBinToPath(env, prefix);
            }
            // Listings run as the agent uid, which the backend cannot signal: `timeout` enforces their deadline.
            const deadline = withSelfEnforcedDeadline(bin, args, NATIVE_MODEL_DISCOVERY_DEADLINE_MS);
            const wrapped = this.tenantSpawn.wrapArgvForTenant(tenantCwd, deadline.file, deadline.args, env);
            return { file: wrapped.file, args: wrapped.args, cwd: existingTenantCwd(tenantCwd), env };
        };
    }

    warmForCwd(cwd: string): QaapAgentWarmResult {
        return warmForCwdExtracted(this, cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public probeAgentBinOnce(agentId: string, resolveBin: () => string | undefined): boolean {
        if (!this.mayRunOwnerlessAgentCliAsBackend()) {
            // Diagnostic only (qaiq is no longer a Qaaq agent): never run it as the backend uid where agents drop.
            return resolveBin() !== undefined;
        }
        return probeAgentBinOnceHelper(agentId, resolveBin, this.probedAgentBins);
    }

    listQaiqModels(ownerLogin?: string): QaapQaiqModelOption[] {
        return listQaiqModelsExtracted(this, ownerLogin);
    }

    listModelsForAgent(agentId: string | undefined, ownerLogin?: string): QaapQaiqModelOption[] {
        return listModelsForAgentExtracted(this, agentId, ownerLogin);
    }

    defaultAgent(ownerLogin?: string): string {
        return defaultAgentExtracted(
            this,
            agentId => this.isAgentSelectableAsDefault(agentId, ownerLogin),
            agentId => this.isAgentUsableAsDefault(agentId, ownerLogin),
            agentId => this.hasAgentAuthSignal(agentId, ownerLogin),
        );
    }

    /**
     * Whether this harness's sign-in state can ever be known: Settings credentials (QAIQ) or an auth
     * probe. Without either it stays `unknown`, which must not make it the default.
     */
    protected hasAgentAuthSignal(agentId: string, ownerLogin?: string): boolean {
        const sources = this.agentAuthSources(agentId, ownerLogin);
        return !!sources && (sources.settingsConnected !== undefined || !!sources.probeBin);
    }

    /**
     * How a detected harness's sign-in state can be known: `settingsConnected` is whether the owner's
     * Settings hold a credential for it (undefined when the harness has no credential mapping), and
     * `probeBin` the executable its auth probe runs (undefined without a probe). Undefined when the
     * harness is not detected.
     */
    protected agentAuthSources(
        agentId: string,
        ownerLogin?: string,
    ): { readonly settingsConnected: boolean | undefined; readonly probeBin: string | undefined } | undefined {
        const harnessKey = agentId.trim().toLowerCase();
        // A harness instance is detected as its base harness (its binary and folder come with the instance plan).
        const normalized = resolveQaapHarnessBaseId(harnessKey);
        const candidate = this.detectedAgents.get(normalized);
        if (!candidate) {
            return undefined;
        }
        const bin = candidate.bin ?? normalized;
        return {
            // An instance never inherits the base harness's Settings credential: its state comes from its own probe.
            // Lazy reader: a harness without a credential mapping never reads the owner's preferences.
            settingsConnected: harnessKey !== normalized
                ? undefined
                : normalized === QAIQ_AGENT_ID
                // QAIQ is ready only when the provider its turns route to has a key for this owner (an
                // OpenAI key does not run an OpenRouter model): the same check that gates its spawn.
                ? !checkQaiqProviderCredentialForOwnerExtracted(this, ownerLogin)
                : hasAgentSettingsCredentialsHelper(normalized, this.preferenceReaderForOwner(ownerLogin)),
            probeBin: resolveAgentConnectionProbeHelper(normalized, bin) ? bin : undefined,
        };
    }

    /**
     * {@link defaultAgent} after giving the preferred agents' auth probes up to `budgetMs` to settle.
     * Right after a backend start every CLI-login probe is still `unknown`; awaiting them here keeps a
     * signed-in user on their agent instead of the keyless fallback.
     */
    defaultAgentFresh(ownerLogin?: string, budgetMs = QAAP_AGENT_CONNECTION_PROBE_BUDGET_MS): Promise<string> {
        return defaultAgentFreshExtracted(
            this,
            agentId => this.isAgentSelectableAsDefault(agentId, ownerLogin),
            agentId => this.isAgentUsableAsDefault(agentId, ownerLogin),
            // Only a never-probed agent, or one whose last probe failed, is worth waiting for: a stale
            // answer keeps its last known state while it refreshes in the background, so warm requests
            // pay no latency, but a stale failure (e.g. from before the tenant workspace existed) must
            // not pin a new conversation to the keyless fallback. A fresh failure is not re-probed.
            agentId => {
                const cached = this.agentConnectionStates.get(this.agentConnectionCacheKey(agentId, ownerLogin));
                return cached && !cached.probeFailed ? undefined : this.refreshAgentConnectionState(agentId, ownerLogin);
            },
            budgetMs,
            agentId => this.hasAgentAuthSignal(agentId, ownerLogin),
            // A failed probe makes the agent unselectable, yet a stale failure must still be re-probed.
            agentId => this.isAgentEnabled(agentId, ownerLogin),
        );
    }

    /**
     * Enabled, and not known to be disconnected unless it can still run without a sign-in (hosted
     * Codex on Pro/Team, or a keyless hosted agent). A failed auth probe counts as disconnected here.
     */
    protected isAgentSelectableAsDefault(agentId: string, ownerLogin?: string): boolean {
        return this.isAgentEnabled(agentId, ownerLogin)
            && (this.defaultSelectionConnectionState(agentId, ownerLogin) !== 'disconnected' || this.isAgentUsableAsDefault(agentId, ownerLogin));
    }

    /**
     * {@link agentConnectionState} as default selection reads it: a probe that errored (as opposed to
     * one still pending or never run) is `disconnected`, so a broken probe never wins the "unknown"
     * pass as if it might be a sign-in. The UI connection chip keeps showing `unknown` for it.
     */
    protected defaultSelectionConnectionState(agentId: string, ownerLogin?: string): QaapAgentDescriptor['connectionState'] {
        const state = this.agentConnectionState(agentId, ownerLogin);
        if (state === 'unknown' && this.agentConnectionStates.get(this.agentConnectionCacheKey(agentId, ownerLogin))?.probeFailed) {
            return 'disconnected';
        }
        return state;
    }

    /**
     * Whether `agentId` can run the owner's first task without further setup: signed in / keyed or a
     * keyless hosted agent. Every other agent needs the owner's own sign-in first.
     */
    protected isAgentUsableAsDefault(agentId: string, ownerLogin?: string): boolean {
        const normalized = agentId.trim().toLowerCase();
        if (this.agentConnectionState(normalized, ownerLogin) === 'connected') {
            return true;
        }
        if (HOSTED_KEYLESS_DEFAULT_AGENTS.includes(normalized)) {
            return this.agentConnectionState(normalized, ownerLogin) !== 'disconnected';
        }
        return false;
    }

    isAgentEnabled(agentId: string, ownerLogin?: string): boolean {
        const readPref = this.preferenceReaderForOwner(ownerLogin);
        return isQaapHarnessEnabled(agentId, readDisabledHarnessIds(readPref(QAAP_DISABLED_HARNESSES_PREF)));
    }

    normalizeAgentId(token: string | undefined): string | undefined {
        return normalizeAgentIdExtracted(this, token);
    }

    async detail(id: string): Promise<QaapAgentTaskDetail | undefined> {
        return detailExtracted(this, id);
    }

    checkTaskWorkspaceSnapshot(task: QaapAgentTask): 'current' | 'changed' | 'unknown' {
        if (!task.worktreeBaselineFingerprint || !task.worktreeFinishedFingerprint) {
            return 'unknown';
        }
        const current = this.captureWorktreeFingerprint(task.cwd, task.worktreeBaselineFingerprint);
        if (!current) {
            return 'unknown';
        }
        return current === task.worktreeFinishedFingerprint && current === task.worktreeBaselineFingerprint ? 'current' : 'changed';
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAgentModelForRequest(request: QaapCreateAgentTaskRequest, prompt: string, ownerLogin?: string): QaapCreateAgentTaskQaiqModel | undefined {
        return resolveAgentModelForRequestExtracted(this, request, prompt, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public nativeModelRoutingTable(): QaapNativeModelRoutingTable {
        return nativeModelRoutingTableExtracted(this);
    }

    create(request: QaapCreateAgentTaskRequest, ownerLogin?: string, options?: QaapAgentTaskCreateOptions): QaapAgentTask {
        registerQaapAgentTaskSpawnGate(request, options);
        const task = createExtracted(this, request, ownerLogin);
        const owner = ownerLogin ?? task.ownerLogin;
        const tenantActivity = this.tenantActivity;
        tenantActivity?.touch(owner, 'agent');
        if (tenantActivity && (task.state === 'running' || task.state === 'queued')) {
            const releases = this.tenantOperationReleases ?? new Map<string, () => void>();
            if (!this.tenantOperationReleases) {
                Object.assign(this, { tenantOperationReleases: releases });
            }
            releases.set(task.id, tenantActivity.beginOperation(owner, `agent:${task.id}`, 'agent'));
        }
        return task;
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildAgentCommand(prompt: string, agentId: string | undefined, autoApprove: boolean, agentModel?: QaapCreateAgentTaskQaiqModel, cwd?: string, contextPreamble?: string, interactionModeId?: string, approvalPolicyId?: string, toolApprovalRules?: QaapCreateAgentTaskRequest['toolApprovalRules'], userQuery?: string, readOnlyWorkspace?: boolean, ownerLogin?: string, effort?: QaapAgentEffortLevel, interactiveQuestions?: boolean, precomputedGitStatus?: string, toolPlan?: QaapAgentToolPlan, taskPullRequestFlow?: boolean,): QaapAgentCommandBuildResult {
        return buildAgentCommandExtracted(this, prompt, agentId, autoApprove, agentModel, cwd, contextPreamble, interactionModeId, approvalPolicyId, toolApprovalRules, userQuery, readOnlyWorkspace, ownerLogin, effort, interactiveQuestions, precomputedGitStatus, toolPlan, taskPullRequestFlow);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readProjectInfo(cwd: string): string | undefined {
        return readProjectInfoExtracted(this, cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public loadProjectInfoFromDisk(cwd: string): string | undefined {
        return loadProjectInfoFromDiskHelper(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readAgentInstructions(cwd: string): string | undefined {
        return readAgentInstructionsExtracted(this, cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public loadAgentInstructionsFromDisk(cwd: string): string | undefined {
        return loadAgentInstructionsFromDiskHelper(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readRepoMap(cwd: string): string | undefined {
        return readRepoMapExtracted(this, cwd);
    }

    /**
     * Query-specific "likely relevant files" hint: ripgrep the user's message keywords over the repo
     * and return the top matching file paths (repo-relative). Best-effort — returns undefined when
     * disabled, no keywords, ripgrep missing, or nothing matches. Bounded and short-timeout so it
     * never blocks a turn.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readRelevantFiles(cwd: string, userQuery: string | undefined): string | undefined {
        return readRelevantFilesHelper(cwd, userQuery, this.readProcessSync.bind(this));
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildRepoMap(cwd: string): string | undefined {
        return buildRepoMapExtracted(this, cwd);
    }

    /** Two-level directory listing, source dirs expanded one level, hygiene dirs excluded. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildRepoTree(cwd: string): string | undefined {
        return buildRepoTreeHelper(cwd);
    }

    /** Recently-changed files via git, so the agent knows where work is already in flight. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildRecentlyChangedFiles(cwd: string): string | undefined {
        return buildRecentlyChangedFilesHelper(cwd, this.readTurnStartGitSync.bind(this));
    }

    /**
     * Fresh branch + working-tree + recent-commits snapshot, so the agent starts every turn knowing
     * where it stands instead of spending its first tool call on `git status`. Never cached — the
     * working tree drifts as the agent edits between turns.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readGitStatusSnapshot(cwd: string, precomputedStatus?: string): string | undefined {
        return readGitStatusSnapshotHelper(cwd, this.readTurnStartGitSync.bind(this), precomputedStatus);
    }

    /**
     * Durable repo memory (`.qaap/memory.md`) appended by previous agent turns — user corrections,
     * lasting preferences, non-obvious repo facts. Never cached: the agent updates it between turns.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readRepoMemory(cwd: string): string | undefined {
        return readRepoMemoryHelper(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public ownerMemorySettings(ownerLogin: string | undefined): { readonly use: boolean; readonly learn: boolean; readonly instructions?: string } {
        try {
            const read = this.preferenceReaderForOwner(ownerLogin);
            return {
                use: isQaapMemoryPreferenceOn(read(QAAP_MEMORY_USE_PREF)),
                learn: isQaapMemoryPreferenceOn(read(QAAP_MEMORY_LEARN_PREF)),
                instructions: normalizeQaapPersonalInstructions(read(QAAP_PERSONAL_INSTRUCTIONS_PREF)),
            };
        } catch {
            return { use: true, learn: true };
        }
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isTrackedByGit(checkout: string, relativePath: string): boolean {
        const result = this.readGitSync(checkout, ['ls-files', '-z', '--', relativePath]);
        return result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.length > 0;
    }

    /**
     * Heads-up shown to EVERY agent turn in a repo that has an active auto-researcher ledger
     * (`.qaap/experiments.jsonl`) — not just the researcher's own propose-phase turns, which build
     * their full round prompt separately via `buildResearchRoundPrompt`. A manual chat or another
     * background task running in the same repo needs to know an autonomous loop owns this
     * repository's experiment history so it does not hand-edit the ledger or fight the researcher's
     * commits. Never cached: the runner rewrites the ledger after every phase.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readResearchLedger(cwd: string): string | undefined {
        return readResearchLedgerHelper(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAgentId(prompt: string, agentId: string | undefined, ownerLogin?: string): string {
        return resolveAgentIdExtracted(this, prompt, agentId, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public extractLastAgentMention(prompt: string): string | undefined {
        return extractLastAgentMentionExtracted(this, prompt);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public extractLastAgentMentionToken(prompt: string): string | undefined {
        return extractLastAgentMentionTokenExtracted(this, prompt);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public normalizeMentionToken(token: string): string | undefined {
        const normalized = token.toLowerCase();
        return this.normalizeAgentId(normalized);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public stripLeadingAgentMention(prompt: string): string {
        return stripLeadingAgentMentionExtracted(this, prompt);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildTemplateVars(agentId: string, agentModel?: QaapCreateAgentTaskQaiqModel, interaction?: QaapQaiqInteractionFlagOptions,
        ownerLogin?: string, cwd?: string): Record<string, string> {
        return buildTemplateVarsExtracted(this, agentId, agentModel, interaction, ownerLogin, cwd);
    }

    /**
     * @internal Used by the extracted qaap-agent-task-runner-* modules. Resolves a task worktree to its project
     * root first. Missing store, unresolvable root or missing decision = untrusted.
     */
    public isProjectFolderTrusted(ownerLogin: string | undefined, cwd: string): boolean {
        if (!this.projectFolderTrust) {
            return false;
        }
        try {
            const root = resolveProjectFolderTrustRoot(this.hostedWorktrees, ownerLogin, cwd);
            return root !== undefined && this.projectFolderTrust.isTrusted(ownerLogin, root);
        } catch {
            // Any failed lookup (store unreadable, bad path) is untrusted, never a spawn error or a trust.
            return false;
        }
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveQaiqProviderFlags(ownerLogin?: string): string {
        return resolveQaiqProviderFlagsExtracted(this, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveQaapQaiqBinding(ownerLogin?: string): QaapQaiqModelBinding | undefined {
        return resolveQaapQaiqBindingExtracted(this, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAgentBindingForTask(task: QaapAgentTask): QaapQaiqModelBinding | undefined {
        return resolveAgentBindingForTaskExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public normalizeAgentBinding(binding: QaapQaiqModelBinding, ownerLogin?: string): QaapQaiqModelBinding {
        return normalizeAgentBindingExtracted(this, binding, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public previewProviderEnv(ownerLogin?: string): NodeJS.ProcessEnv {
        return previewProviderEnvExtracted(this, ownerLogin);
    }

    /**
     * The port of the live preview claim that belongs to this task: the claim of its Work Hub section
     * (via `conversationIdForTask`), else the claim rooted exactly at its cwd. See
     * {@link pickReservedDevPreviewPort} for the order and why no "most recent" fallback exists.
     */
    public reservedDevPreviewPort(task: QaapAgentTask): number | undefined {
        if (!task.ownerLogin || !this.previewPortRegistry) {
            return undefined;
        }
        const cwd = path.resolve(task.cwd);
        const claims = this.previewPortRegistry.listForOwnerUnderRoot(task.ownerLogin, cwd).map(record => ({
            port: record.port,
            root: path.resolve(record.root),
            conversationId: 'conversationId' in record ? record.conversationId : undefined,
        }));
        return pickReservedDevPreviewPort(claims, cwd, this.conversationIdForTask?.(task.id));
    }

    /** Env-only fallback when no model alias or provider list is configured yet. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveQaiqProviderFlagsFromEnv(env: NodeJS.ProcessEnv): string {
        return resolveQaiqProviderFlagsFromEnvHelper(env);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public assertQaiqConfigured(agentId: string, ownerLogin?: string, agentModel?: QaapCreateAgentTaskQaiqModel): void {
        assertQaiqConfiguredExtracted(this, agentId, ownerLogin, agentModel);
    }

    public assertAgentModelAccess(agentId: string, ownerLogin?: string, agentModel?: QaapCreateAgentTaskQaiqModel): void {
        assertAgentModelAccessExtracted(this, agentId, ownerLogin, agentModel);
    }

    /**
     * Gives the harness's in-flight sign-in probe up to `budgetMs` to answer, so a fresh start does not
     * refuse a signed-in Pro model as `checking`. Never rejects, and returns at once when nothing is in flight.
     */
    public async awaitAgentSessionSettled(agentId: string, ownerLogin?: string, budgetMs = 10_000): Promise<void> {
        const probe = this.refreshAgentConnectionState(agentId.trim().toLowerCase(), ownerLogin);
        if (!probe) {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            probe.then(() => undefined, () => undefined),
            new Promise<void>(resolve => {
                timer = setTimeout(resolve, budgetMs);
            }),
        ]);
        clearTimeout(timer);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyTemplate(template: string, prompt: string, vars: Record<string, string> = {}): string {
        return applyTemplateHelper(template, prompt, vars);
    }

    /** Template expansion for stdio-approval runs: the prompt is delivered over stdin, not argv. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyTemplateWithoutPrompt(template: string, vars: Record<string, string> = {}): string {
        return applyTemplateWithoutPromptHelper(template, vars);
    }

    protected applyTemplateVars(template: string, vars: Record<string, string>): string {
        return applyTemplateVarsHelper(template, vars);
    }

    /** POSIX single-quote escaping so the prompt is passed as one safe argument. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public shellQuote(value: string): string {
        return shellQuoteHelper(value);
    }

    cancel(id: string, options?: QaapAgentTaskCancelOptions): QaapAgentTask | undefined {
        const task = cancelExtracted(this, id, options);
        this.releaseTenantOperation(id);
        return task;
    }

    /**
     * Resolve `true` once none of `taskIds` has a live process (the agent CLI or a verification
     * command) — e.g. after {@link cancel}, whose state flips immediately while the process tree
     * keeps a graceful-stop window — or `false` when `timeoutMs` elapses first.
     */
    waitForProcessExit(taskIds: readonly string[], timeoutMs: number): Promise<boolean> {
        return waitForQaapAgentTaskProcessesExit(taskId => this.processes.has(taskId), taskIds, timeoutMs);
    }

    /** Whether the task's process (the agent CLI or a verification command) still runs, also after {@link cancel}. */
    hasLiveProcess(taskId: string): boolean {
        return this.processes.has(taskId);
    }

    retry(id: string, ownerLogin?: string): QaapAgentTask | undefined {
        return retryExtracted(this, id, ownerLogin);
    }

    resume(id: string, ownerLogin?: string): QaapAgentTask | undefined {
        return resumeExtracted(this, id, ownerLogin);
    }

    deleteForCwd(cwd: string): number {
        return deleteForCwdExtracted(this, cwd);
    }

    /** Removes one task from memory and the persisted store; `false` when the id is unknown. */
    deleteTask(id: string): boolean {
        return deleteTaskExtracted(this, id);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public killAgentProcessTree(child: ChildProcess,
        options?: { readonly escalateAfterMs?: number; readonly onGracePeriodElapsed?: () => void; readonly onSignalFailed?: () => void },): NodeJS.Timeout | undefined {
        return killAgentProcessTreeExtracted(this, child, options);
    }

    /**
     * Remove descendants that outlive an agent which exited normally.
     *
     * A coding agent or its independent reviewer can run a shell tool that backgrounds a watcher
     * or dev server. The agent process-group leader may then exit with code 0 while that descendant
     * is re-parented to the backend init process. It is no longer attributable through the task map,
     * can occupy a project-independent port, and previously survived project switches and reloads.
     *
     * Normal exit is already the graceful shutdown boundary for the group leader, so any process
     * still in its detached group is residual task work and is killed immediately. Qaap-managed
     * Preview terminals are spawned by the terminal service in their own process groups and are not
     * descendants of the agent, so they continue running across navigation and reloads.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public reapAgentProcessGroupAfterExit(child: ChildProcess): void {
        reapAgentProcessGroupAfterExitHelper(child);
    }

    /** Pending QAIQ stdio `can_use_tool` requests for a running task. */
    listPendingQaiqControlRequests(taskId: string): readonly QaapQaiqPendingControlRequest[] {
        return this.pendingQaiqControlRequests.get(taskId) ?? [];
    }

    getApprovalChannel(taskId: string): 'qaiq-stdio' | 'stdin' | 'none' {
        return getApprovalChannelExtracted(this, taskId);
    }

    /**
     * Queue a follow-up user message on a live stream-json agent (tool-round drain).
     * No-op / false when the CLI is not reading NDJSON from stdin.
     */
    injectStdioUserMessage(taskId: string, content: string): boolean {
        return injectStdioUserMessageExtracted(this as unknown as QaapStdioInjectHost, taskId, content);
    }

    /** Answer a pending `AskUserQuestion` with the user's choices (validated against the harness's own tool input). */
    respondToAgentQuestion(taskId: string, toolUseId: string | undefined, answers: readonly QaapAgentQuestionAnswer[] | undefined): QaapAgentQuestionResponseResult {
        return respondToAgentQuestionExtracted(this, taskId, toolUseId, answers);
    }

    respondToApprovalPrompt(taskId: string, action: 'approve' | 'reject', toolUseId?: string): boolean {
        return respondToApprovalPromptExtracted(this, taskId, action, toolUseId);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public findPendingControlRequestEntry(pending: QaapQaiqPendingControlRequest[], idFromApproval?: string,): QaapQaiqPendingControlRequest | undefined {
        return findPendingControlRequestEntryExtracted(this, pending, idFromApproval);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public scheduleQueuedApprovalTimeout(taskId: string, request: QaapQaiqPendingControlRequest, logStream: fs.WriteStream,): void {
        scheduleQueuedApprovalTimeoutExtracted(this, taskId, request, logStream);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public clearQueuedApprovalTimer(taskId: string, requestId: string): void {
        clearQueuedApprovalTimerExtracted(this, taskId, requestId);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public clearQueuedApprovalTimers(taskId: string): void {
        clearQueuedApprovalTimersExtracted(this, taskId);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async spawnProcessWhenReady(task: QaapAgentTask, request: QaapCreateAgentTaskRequest): Promise<void> {
        return spawnProcessWhenReadyExtracted(this, task, request);
    }

    /**
     * Record — and, when it is not a real guarantee, say out loud — what read-only means for the
     * backend this turn actually landed on. A `'none'` backend is not refused here: refusing would
     * fail runs that work today on an installation without a restrictable CLI. It is reported instead,
     * so nobody reads "cwd-readonly" off a node and assumes the workspace was protected.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public noteReadOnlyEnforcement(taskId: string, agentId: string): QaapAgentReadOnlyEnforcement {
        return noteReadOnlyEnforcementHelper(taskId, agentId);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async spawnProcess(task: QaapAgentTask): Promise<void> {
        await spawnProcessExtracted(this, task);
    }

    /** In-flight self-verification passes. Each may spawn an extra (fix-turn) qaiq — bounded below. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public activeVerificationPasses = 0;
    /** FIFO waiters for a verification slot. A released slot is transferred directly to one waiter. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public verificationPassWaiters: Array<() => void> = [];

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public maxConcurrentVerificationPasses(): number {
        return maxConcurrentVerificationPassesExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public acquireVerificationPass(): Promise<void> {
        return acquireVerificationPassExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public releaseVerificationPass(): void {
        releaseVerificationPassExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async finishSuccessfulTaskAfterVerification(task: QaapAgentTask, exitCode: number | undefined): Promise<void> {
        return finishSuccessfulTaskAfterVerificationExtracted(this, task, exitCode);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async detectEmptyAgentTurnForTask(task: QaapAgentTask): Promise<QaapEmptyAgentTurnResult> {
        return detectEmptyAgentTurnForTaskExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async verifySuccessfulAgentTask(task: QaapAgentTask): Promise<QaapAgentTaskVerification | undefined> {
        return verifySuccessfulAgentTaskExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async reviewSuccessfulAgentTask(task: QaapAgentTask, verification: QaapAgentTaskVerification | undefined,): Promise<QaapAgentTaskReview | undefined> {
        return reviewSuccessfulAgentTaskExtracted(this, task, verification);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveReviewerCandidates(task: QaapAgentTask): string[] {
        return resolveReviewerCandidatesExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async hasEditedFilesForVerification(task: QaapAgentTask, env: NodeJS.ProcessEnv): Promise<boolean> {
        return hasEditedFilesForVerificationExtracted(this, task, env);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public captureWorktreeBaseline(cwd: string, precomputed?: { readonly fingerprint: string | undefined }): Pick<QaapAgentTask, 'worktreeBaselineFingerprint' | 'worktreeBaselineStatus' | 'worktreeBaselinePaths' | 'worktreeBaselineHead' | 'sensitiveBaselineHashes'> {
        const gitRead = this.readTurnStartGitSync.bind(this);
        const baseline = captureWorktreeBaselineExtracted({
            captureWorktreeFingerprint: () => captureWorktreeFingerprintHelper(cwd, gitRead),
            captureWorktreeStatus: () => captureWorktreeStatusHelper(cwd, gitRead),
        }, cwd, precomputed);
        const baselineChanges = this.listWorktreeChanges(cwd, gitRead);
        const head = this.readWorktreeHead(cwd, gitRead);
        return {
            ...baseline,
            ...(baselineChanges !== undefined ? { worktreeBaselinePaths: baselineChanges.map(change => change.path) } : {}),
            ...(head ? { worktreeBaselineHead: head } : {}),
        };
    }

    /** Full `HEAD` commit id of `cwd`, or `undefined` (no repository, unborn branch, git error). */
    protected readWorktreeHead(cwd: string, gitRead: QaapGitReadSync = this.readGitSync.bind(this)): string | undefined {
        if (!fs.existsSync(path.join(cwd, '.git'))) {
            return undefined;
        }
        const result = gitRead(cwd, TURN_GIT_BASELINE_HEAD_ARGS);
        const sha = result.status === 0 && typeof result.stdout === 'string' ? result.stdout.trim() : '';
        return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) ? sha : undefined;
    }

    /**
     * Repo-relative paths changed by commits made since the task started (`worktreeBaselineHead..HEAD`),
     * `[]` when HEAD did not move, or `undefined` when unknown (no baseline head, git error).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    public listCommittedPathsSinceBaseline(task: Pick<QaapAgentTask, 'cwd' | 'worktreeBaselineHead'>): readonly string[] | undefined {
        const base = task.worktreeBaselineHead;
        if (!base || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(base)) {
            return undefined;
        }
        const head = this.readWorktreeHead(task.cwd);
        if (!head) {
            return undefined;
        }
        if (head === base) {
            return [];
        }
        const result = this.readGitSync(task.cwd, ['diff', '--name-only', '-z', '--no-renames', base, head]);
        if (result.status !== 0 || result.error || typeof result.stdout !== 'string') {
            return undefined;
        }
        return result.stdout.split('\0').filter(Boolean);
    }

    /** Sensitive (gitignored) files this task changed, or `[]` when none / no baseline. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public changedSensitiveFiles(task: QaapAgentTask): string[] {
        return changedSensitiveFilesHelper(task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public restoreBaselineSensitiveFiles(task: QaapAgentTask): string[] {
        return restoreBaselineSensitiveFilesExtracted(this, task);
    }

    /**
     * Normalized porcelain status used as a path-level baseline. Line order is sorted so two
     * equivalent dirty trees compare equal even when git emits paths in different orders.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public captureWorktreeStatus(cwd: string): string | undefined {
        return captureWorktreeStatusHelper(cwd, this.readGitSync.bind(this));
    }

    /**
     * Hash the complete tracked diff plus the identity and contents of untracked files without
     * changing the index. Git streams untracked contents in bounded path batches; repositories
     * above the explicit byte budget return undefined so callers can use the porcelain baseline
     * instead of a bare "any dirty path" probe.
     */
    protected gitExecConfigChecker: QaapGitExecConfigChecker | undefined;

    /** @internal Used by the extracted qaap-agent-task-runner-* modules (read-only shell auto-approval). */
    public checkGitExecConfig(cwd: string, options?: QaapGitExecCheckOptions): string | undefined {
        this.gitExecConfigChecker ??= new QaapGitExecConfigChecker(this.readGitSync.bind(this));
        return this.gitExecConfigChecker.check(cwd, options);
    }

    protected readonly shellPathContainmentChecker = new QaapShellPathContainmentChecker();

    /** @internal Used by the extracted qaap-agent-task-runner-* modules (read-only shell auto-approval). */
    public checkShellPathsInsideCwd(cwd: string, paths: readonly string[]): string | undefined {
        return this.shellPathContainmentChecker.check(cwd, paths);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public captureWorktreeFingerprint(cwd: string, baseline?: string): string | undefined {
        return captureWorktreeFingerprintHelper(cwd, this.readGitSync.bind(this), undefined, baseline);
    }

    /**
     * {@link captureWorktreeFingerprint} without blocking the event loop. `usePrefetched` is for the pre-spawn
     * step only: it takes the results the turn-context prefetch has just stored.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    public captureWorktreeFingerprintAsync(cwd: string, baseline?: string, usePrefetched = false): Promise<string | undefined> {
        return runWorktreeFingerprintAsync(cwd, args => {
            const call: TurnPrefetchCall = { kind: 'git', cwd, file: 'git', args, maxBuffer: WORKTREE_FINGERPRINT_MAX_BUFFER };
            const prefetched = usePrefetched ? turnContextPrefetchCache.take(turnPrefetchKey(call)) : undefined;
            return prefetched ? Promise.resolve(prefetched) : this.runPrefetchCall(call);
        }, worktreeFingerprintCache, baseline);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async resolveVerificationScriptsForCwd(cwd: string): Promise<string[]> {
        return resolveVerificationScriptsForCwdHelper(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async runVerificationScripts(task: QaapAgentTask, env: NodeJS.ProcessEnv, scripts: readonly string[], startedAt: number,
        narrowed?: ReadonlyMap<string, QaapNarrowedVerificationScript>,): Promise<{ command: string; result: QaapGenericCommandResult } | undefined> {
        return runVerificationScriptsExtracted(this, task, env, scripts, startedAt, narrowed);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async runAgentVerificationFixTurn(task: QaapAgentTask, env: NodeJS.ProcessEnv, failedCommand: string, failure: QaapGenericCommandResult, attempt: number, startedAt: number, scopePaths?: readonly string[]): Promise<QaapGenericCommandResult | undefined> {
        return runAgentVerificationFixTurnExtracted(this, task, env, failedCommand, failure, attempt, startedAt, scopePaths);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildAgentVerificationFixPrompt(failedCommand: string, failure: QaapGenericCommandResult, attempt: number, task?: QaapAgentTask, scopePaths?: readonly string[]): string {
        return buildAgentVerificationFixPromptExtracted(this, failedCommand, failure, attempt, task, scopePaths);
    }

    public listWorktreeChanges(cwd: string, gitRead: QaapGitReadSync = this.readGitSync.bind(this)): readonly QaapWorktreeChange[] | undefined {
        if (!fs.existsSync(path.join(cwd, '.git'))) {
            return undefined;
        }
        const result = gitRead(cwd, TURN_GIT_BASELINE_CHANGES_ARGS);
        if (result.status !== 0 || result.error || typeof result.stdout !== 'string') {
            return undefined;
        }
        return parseWorktreeStatusZ(result.stdout);
    }

    public restoreWorktreePathsFromHead(cwd: string, paths: readonly string[]): boolean {
        const result = this.readGitSync(cwd, ['checkout', 'HEAD', '--', ...paths]);
        return result.status === 0 && !result.error;
    }

    runGenericCommand(command: string, cwd: string, env: NodeJS.ProcessEnv, taskId: string, timeoutMs: number, options: { readonly header?: string; readonly streamOutput?: boolean; readonly tailOutput?: boolean; readonly maxCaptureChars?: number; readonly stdinPrompt?: string; readonly ownerLogin?: string; } = {},): Promise<QaapGenericCommandResult> {
        return runGenericCommandExtracted(this, command, cwd, env, taskId, timeoutMs, options);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public appendBoundedCommandOutput(current: string, chunk: string, maxChars: number | undefined): string {
        return appendBoundedCommandOutputHelper(current, chunk, maxChars);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public appendAndFireOutput(taskId: string, chunk: string, ownerLogin?: string): void {
        appendAndFireOutputExtracted(this, taskId, chunk, ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isTaskStillRunning(taskId: string): boolean {
        return this.tasks.get(taskId)?.state === 'running';
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public summarizeVerificationFailure(command: string, result: QaapGenericCommandResult): string {
        return summarizeVerificationFailureExtracted(this, command, result);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public truncateForPrompt(value: string, maxChars: number): string {
        return truncateForPromptHelper(value, maxChars);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public truncateHead(value: string, maxChars: number): string {
        return truncateHeadHelper(value, maxChars);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public fireOutput(taskId: string, chunk: unknown): void {
        fireOutputExtracted(this, taskId, chunk);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public recordTaskLatencyMark(taskId: string, mark: QaapTurnLatencyMark, at = Date.now()): void {
        recordTaskLatencyMarkHelper(taskId, mark, this.tasks, at);
    }

    /**
     * All multi-tenant isolation (identity resolution, fail-closed policy, tenant provisioning, and the
     * `setpriv --clear-groups` privilege drop) lives in {@link QaapTenantSpawnService} so it is shared
     * verbatim with the preview dev server and the terminal shell — one uid registry, one drop. The
     * methods below are thin delegators kept for readable call sites and test override points.
     */
    @inject(QaapTenantSpawnService)
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly tenantSpawn: QaapTenantSpawnService;

    @inject(QaapTaskSandboxService) @optional()
    protected readonly taskSandbox?: QaapTaskSandboxService;

    /** Qaap-level lifecycle hooks (doc/qaap-agent-hooks.md); optional for bare test harnesses. */
    @inject(QaapAgentHookService) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly agentHooks: QaapAgentHookService | undefined;

    /** Single decision point for tool calls (doc: qaap-tool-gate-design.md); optional for bare test harnesses. */
    @inject(QaapToolGateService) @optional()
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readonly toolGate: QaapToolGateService | undefined;

    /** Per-task credentials for the HTTP tool gate; optional for bare test harnesses. */
    @inject(QaapToolGateTokenService) @optional()
    public readonly toolGateTokens: QaapToolGateTokenService | undefined;

    /** Private secret requests of a task; released with the task's gate token. Optional for bare test harnesses. */
    @inject(QaapAgentSecretService) @optional()
    public readonly secretService: QaapAgentSecretService | undefined;

    /** Simulator / emulator sessions (toolset `device`); optional: absent on hosts without device support. */
    @inject(QaapDeviceServiceApi) @optional()
    public readonly devices: QaapDeviceServiceApi | undefined;

    /** The owner's plugin records: the device tools need the built-in devices plugin on for the task's owner. */
    @inject(QaapInstalledPluginsReader) @optional()
    public readonly plugins: QaapInstalledPluginsReader | undefined;

    /** Pending gate asks, denied when their task ends; optional for bare test harnesses. */
    @inject(QaapToolGateAskBroker) @optional()
    public readonly toolGateAsks: QaapToolGateAskBroker | undefined;

    /** The user's own MCP servers for a turn (toolset `user`); optional for bare test harnesses. */
    @inject(QaapUserMcpAgentService) @optional()
    public readonly userMcpAgent: QaapUserMcpAgentService | undefined;

    /** @see QaapTenantSpawnService.enforceIsolationPolicy — throws to fail the spawn when refused. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public enforceAgentIsolationPolicy(): void {
        this.tenantSpawn.enforceIsolationPolicy();
    }

    /** @see QaapTenantSpawnService.resolveSpawnIdentity */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAgentSpawnIdentity(cwd: string): { uid?: number; gid?: number } {
        return this.tenantSpawn.resolveSpawnIdentity(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public spawnAgentCommand(command: string, options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ('pipe' | 'ignore')[]; detached?: boolean; }): ChildProcess {
        return spawnAgentCommandExtracted(this, command, options);
    }

    /** @see QaapTenantSpawnService.resolveTenantHome */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public resolveAgentHome(cwd: string): string {
        return this.tenantSpawn.resolveTenantHome(cwd);
    }

    protected resolveOwnerCwd(ownerLogin?: string): string {
        const reposRoot = resolveQaapReposRoot();
        return ownerLogin?.trim() ? resolveUserReposRoot(reposRoot, ownerLogin) : reposRoot;
    }

    /**
     * HOME that owns the per-user harness CLI prefix. A local single-user backend that does not
     * drop privileges installs under the backend user's own home (the shared agent home may not
     * exist there); every hosted/dropped-uid case uses the tenant agent home.
     */
    protected resolveAgentCliHome(cwd: string): string {
        if (!isQaapProductionRuntime(process.env)) {
            let identity: { uid?: number };
            try {
                identity = this.resolveAgentSpawnIdentity(cwd);
            } catch {
                identity = {};
            }
            if (identity.uid === undefined) {
                return os.homedir();
            }
        }
        return this.resolveAgentHome(cwd);
    }

    /** @internal npm prefix of the harness CLIs installed for the tenant that owns `cwd`. */
    public resolveAgentCliPrefix(cwd: string): string {
        return resolveAgentCliPrefixForEnv(process.env, this.resolveAgentCliHome(cwd));
    }

    /**
     * PATH used only for in-process harness detection: the backend PATH plus the default CLI prefix
     * when it exists. `process.env` itself is never changed, so the root backend, IDE terminals and
     * every privileged helper keep resolving binaries from the image PATH only.
     */
    protected agentDetectionEnv(): NodeJS.ProcessEnv {
        const env = { ...process.env };
        const prefix = this.resolveAgentCliPrefix(resolveQaapReposRoot());
        if (fs.existsSync(resolveAgentCliPrefixBinDirectory(prefix))) {
            prependAgentCliBinToPath(env, prefix);
        }
        return env;
    }

    /** Whether processes spawned for `cwd` run as the tenant (uid drop or tenant container), never as the backend uid. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isTenantPrivilegeDropActive(cwd: string): boolean {
        return this.tenantSpawn.isContainerIsolationEnabled() || this.resolveAgentSpawnIdentity(cwd).uid !== undefined;
    }

    /** HOME, npm prefix, uid/gid and cache env used by this caller's tenant-scoped npm install. */
    resolveAgentCliInstallTarget(ownerLogin?: string): QaapAgentCliInstallTarget {
        const cwd = this.resolveOwnerCwd(ownerLogin);
        if (this.tenantSpawn.isContainerIsolationEnabled()) {
            // Agents run in the tenant worker (`docker exec`), whose only persistent disk is the
            // tenant's repos mount. A prefix resolved here is a path of this backend that the worker
            // never sees, and npm would run with this backend's uid: refuse instead of installing.
            return {
                home: this.resolveAgentCliHome(cwd),
                prefix: this.resolveAgentCliPrefix(cwd),
                unavailableReason: QAAP_AGENT_CLI_CONTAINER_ISOLATION_REFUSAL,
            };
        }
        let identity: { uid?: number; gid?: number };
        try {
            identity = this.resolveAgentSpawnIdentity(cwd);
        } catch {
            // Misconfigured hosted identity: report no uid so the install service refuses honestly.
            return { home: this.resolveAgentCliHome(cwd), prefix: this.resolveAgentCliPrefix(cwd), uid: 0 };
        }
        const { HOME, USER, LOGNAME, ...storageEnv } = this.tenantHomeEnvOverlay(cwd) as Record<string, string | undefined>;
        return {
            home: HOME || this.resolveAgentCliHome(cwd),
            prefix: this.resolveAgentCliPrefix(cwd),
            ...identity,
            user: USER || LOGNAME,
            env: storageEnv,
        };
    }

    /** @see QaapTenantSpawnService.tenantHomeEnvOverlay */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public tenantHomeEnvOverlay(cwd: string): { HOME?: string; USER?: string; LOGNAME?: string } {
        return this.tenantSpawn.tenantHomeEnvOverlay(cwd);
    }

    /** @see QaapTenantSpawnService.prepareTenantIsolation */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public ensureAgentCwdOwnership(cwd: string): void {
        this.tenantSpawn.prepareTenantIsolation(cwd);
    }

    /** Turns being started, by resolved cwd, and whether a synchronous git read of theirs timed out. */
    protected readonly turnStartReads = new Map<string, { timedOut: boolean }>();

    /** The turn at `cwd` started, or will not: from now on its git reads are made again. */
    public endTurnStartReads(cwd: string): void {
        this.turnStartReads?.delete(path.resolve(cwd));
    }

    /**
     * {@link readGitSync} for what a starting turn reads. Each read blocks the backend until its timeout when git does not
     * answer, so after the first timeout the others of that turn are answered as timed out, without running.
     */
    protected readTurnStartGitSync(cwd: string, args: readonly string[], maxBuffer = TURN_PREFETCH_GIT_MAX_BUFFER): SpawnSyncReturns<string> {
        const turn = this.turnStartReads?.get(path.resolve(cwd));
        if (turn?.timedOut) {
            return takePrefetchedOr({ kind: 'git', cwd, file: 'git', args, maxBuffer }, () => ({
                pid: 0, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM', // eslint-disable-line no-null/no-null
                error: Object.assign(new Error('git did not answer an earlier read of this turn'), { code: 'ETIMEDOUT' }),
            }));
        }
        const result = this.readGitSync(cwd, args, maxBuffer);
        // Not a prefetched timeout: those cost no time here, and a busy event loop alone can cause them.
        if (turn && (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
            turn.timedOut = true;
        }
        return result;
    }

    /** Read Git metadata through the tenant worker whenever container/uid isolation is active. */
    protected readGitSync(cwd: string, args: readonly string[], maxBuffer = TURN_PREFETCH_GIT_MAX_BUFFER): SpawnSyncReturns<string> {
        // A turn's prefetched result for this exact call wins; every other caller gets the synchronous read.
        return takePrefetchedOr({ kind: 'git', cwd, file: 'git', args, maxBuffer }, () => {
            const wrapped = this.tenantSpawn.wrapGitForTenant(cwd, args);
            return spawnSync(wrapped.file, wrapped.args, {
                cwd,
                encoding: 'utf8',
                timeout: 4000,
                maxBuffer,
                env: qaapGitReadEnv(),
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        });
    }

    /** Run bounded repository search through the same validated tenant boundary as Git. */
    protected readProcessSync(cwd: string, file: string, args: readonly string[], maxBuffer: number): SpawnSyncReturns<string> {
        return takePrefetchedOr({ kind: 'process', cwd, file, args, maxBuffer }, () => {
            const wrapped = this.tenantSpawn.wrapArgvForTenant(cwd, file, args);
            return spawnSync(wrapped.file, wrapped.args, {
                cwd,
                encoding: 'utf8',
                timeout: 4000,
                maxBuffer,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        });
    }

    /**
     * Async twin of {@link readGitSync} / {@link readProcessSync} for the turn-context prefetch: the same
     * tenant wrapping, environment (git only), timeout and buffer limit. Never rejects.
     */
    protected async runPrefetchCall(call: TurnPrefetchCall): Promise<TurnPrefetchResult> {
        // Searches do not run in the task sandbox (see wrapArgvForTenant), git does.
        const direct = call.kind === 'git' ? this.tenantSpawn.startGitInSandboxDirectly?.(call.cwd, call.args) : undefined;
        return direct ? this.runPrefetchGitDirectly(call, direct) : this.runPrefetchProcess(call);
    }

    /** {@link runPrefetchProcess} for a git call being started in the task sandbox without a local process. */
    protected async runPrefetchGitDirectly(call: TurnPrefetchCall, direct: Promise<QaapSandboxDirectStart>): Promise<TurnPrefetchResult> {
        const { child, wrapped } = await direct;
        if (!child) {
            return this.runPrefetchProcess(call, wrapped);
        }
        const { error, stdout, stderr } = await collectQaapShortCommand(child, ['git', ...call.args].join(' '), {
            timeoutMs: TURN_PREFETCH_EXEC_TIMEOUT_MS, maxBuffer: call.maxBuffer,
        });
        return {
            status: error ? typeof error.code === 'number' ? error.code : null : 0,
            stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), ...(error ? { error } : {}),
        };
    }

    protected runPrefetchProcess(call: TurnPrefetchCall, invocation?: { readonly file: string; readonly args: string[] }): Promise<TurnPrefetchResult> {
        return new Promise<TurnPrefetchResult>(resolve => {
            const isGit = call.kind === 'git';
            const wrapped = invocation ?? (isGit
                ? this.tenantSpawn.wrapGitForTenant(call.cwd, call.args)
                : this.tenantSpawn.wrapArgvForTenant(call.cwd, call.file, call.args));
            const options: ExecFileOptionsWithStringEncoding = {
                cwd: call.cwd,
                encoding: 'utf8',
                timeout: TURN_PREFETCH_EXEC_TIMEOUT_MS,
                maxBuffer: call.maxBuffer,
                ...(isGit ? { env: qaapGitReadEnv() } : {}),
            };
            const child = execFile(wrapped.file, wrapped.args, options, (error, stdout, stderr) => {
                if (!error && wasExecFileStopped(child)) {
                    resolve({ status: null, stdout, stderr, error: Object.assign(new Error('Command timed out'), { killed: true }) }); // eslint-disable-line no-null/no-null
                    return;
                }
                if (!error) {
                    resolve({ status: 0, stdout, stderr });
                    return;
                }
                // Same mapping as spawnSync: a non-zero exit keeps its code; a spawn failure or timeout has no status.
                const code = (error as NodeJS.ErrnoException).code;
                resolve({ status: typeof code === 'number' ? code : null, stdout: stdout ?? '', stderr: stderr ?? '', error });
            });
            // spawnSync ran with stdin ignored; close it so a read from stdin cannot wait for the timeout.
            child.stdin?.end();
        });
    }

    /**
     * Starts the turn's git and search reads in parallel before the agent spawns, so the synchronous readers
     * the turn runs afterwards find their results ready. Calls match the synchronous ones exactly (see
     * qaap-agent-turn-context-prefetch.ts). Git calls are skipped outside a repository, as their readers skip.
     * Never rejects.
     */
    public async prefetchTurnContext(cwd: string, userQuery: string | undefined): Promise<void> {
        this.turnStartReads.set(path.resolve(cwd), { timedOut: false });
        const calls = this.turnPrefetchCalls(cwd, userQuery);
        if (calls.length === 0) {
            return;
        }
        await runTurnContextPrefetch({ calls, run: call => this.runPrefetchCall(call) });
    }

    /**
     * Drops the turn's prefetched results when the turn ends before its synchronous readers take them (a Stop
     * during the prefetch). Removes exactly the keys {@link prefetchTurnContext} stored.
     */
    public discardTurnContextPrefetch(cwd: string, userQuery: string | undefined): void {
        for (const call of this.turnPrefetchCalls(cwd, userQuery)) {
            turnContextPrefetchCache.delete(turnPrefetchKey(call));
        }
    }

    /** The calls the turn's synchronous readers make for `cwd` and `userQuery`; the prefetch and its discard share this list. */
    protected turnPrefetchCalls(cwd: string, userQuery: string | undefined): TurnPrefetchCall[] {
        const resolved = path.resolve(cwd);
        // `readGitStatusSnapshot` reuses the baseline's `worktreeBaselineStatus` (captured from
        // `status --porcelain --untracked-files=all`), so skip the redundant `status --porcelain` scan.
        const calls: TurnPrefetchCall[] = fs.existsSync(path.join(resolved, '.git'))
            ? buildTurnGitPrefetchCalls(resolved, { includeStatus: false })
            : [];
        const rgArgs = buildRelevantFilesRgArgs(userQuery);
        if (rgArgs) {
            calls.push({ kind: 'process', cwd: resolved, file: 'rg', args: rgArgs, maxBuffer: TURN_PREFETCH_RG_MAX_BUFFER });
        }
        return calls;
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public warmTenantWorkspaceAccess(cwd: string): void {
        this.tenantSpawn.warmTenantBackendWorkspaceAccess(cwd);
    }

    /** Async lifecycle gate: Docker tenant creation/inspection must complete before any child spawn. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async ensureAgentCwdOwnershipAsync(cwd: string): Promise<void> {
        await this.tenantSpawn.prepareTenantIsolationAsync(cwd);
    }

    /**
     * Per-task sandbox (doc/qaap-task-sandbox.md): before the agent spawns, start or join the
     * container that owns the task's worktree, so every process of the task (agent, dev servers,
     * npm scripts) runs in its own PID/network namespace. Released in {@link finishTask}.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    public async acquireTaskSandbox(task: QaapAgentTask): Promise<void> {
        if (!this.taskSandbox?.isEnabled() || this.tenantSpawn.isContainerIsolationEnabled()) {
            return;
        }
        const identity = this.resolveAgentSpawnIdentity(task.cwd);
        const sandbox = await this.taskSandbox.acquire({
            taskId: task.id,
            cwd: task.cwd,
            env: { HOME: this.tenantHomeEnvOverlay(task.cwd).HOME ?? process.env.HOME },
            ownerLogin: task.ownerLogin,
            uid: identity.uid,
            gid: identity.gid,
        });
        console.info(`[qaap-task-sandbox] task ${task.id} → ${sandbox.name} (${sandbox.created ? `started in ${sandbox.startupMs} ms` : 'reused'})`);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public releaseTaskSandbox(taskId: string): void {
        this.taskSandbox?.release(taskId);
    }

    /**
     * @internal Whether agents run inside a Linux container where Codex's own bubblewrap sandbox cannot start
     * (no user namespaces): the per-task sandbox container, container-per-tenant isolation, or a tenant backend,
     * which is itself a rootless container. The container isolates and the Tool Gate still approves every tool.
     */
    public runsInTaskSandbox(): boolean {
        if (process.platform !== 'linux') {
            return false;
        }
        return (!!this.taskSandbox?.isEnabled() && this.taskSandbox.isSupported())
            || this.tenantSpawn.isContainerIsolationEnabled()
            || isQaapTenantBackendMode();
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public agentSandboxFor(cwd: string): QaapTaskSandbox | undefined {
        return this.tenantSpawn.agentSandboxFor(cwd);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public buildChildEnv(task: QaapAgentTask): NodeJS.ProcessEnv {
        return buildChildEnvExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyOpenAiVendorCompatEnv(env: NodeJS.ProcessEnv, binding: QaapQaiqModelBinding): void {
        applyOpenAiVendorCompatEnvExtracted(this, env, binding);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyQaiqProviderEnv(env: NodeJS.ProcessEnv, command: string, binding?: QaapQaiqModelBinding): void {
        applyQaiqProviderEnvExtracted(this, env, command, binding);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyProviderPreferenceEnv(env: NodeJS.ProcessEnv, ownerLogin?: string): void {
        applyProviderPreferenceEnvExtracted(this, env, ownerLogin);
    }

    /**
     * Remove backend secrets, and operator provider API keys whenever `ownerLogin` must not use them
     *  (signed-in tenants; every owner on a multi-user backend). Each user configures their own keys.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public stripSharedProviderEnv(env: NodeJS.ProcessEnv, ownerLogin: string | undefined): void {
        stripSharedProviderEnvHelper(env, ownerLogin);
    }

    /**
     * Fallback when the backend PreferenceService has no User provider (common in VPS containers).
     *  Authenticated ownerLogin reads only the per-user settings file.
     */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public readUserSettingsFromDisk(ownerLogin?: string): Record<string, unknown> {
        return readUserSettingsFromDiskHelper(ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public listUnreadableSealedSettings(ownerLogin?: string): readonly string[] {
        return listUnreadableSealedUserSettingsHelper(ownerLogin);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public preferenceReaderForOwner(ownerLogin?: string): QaapPreferenceReader {
        return preferenceReaderForOwnerHelper(this, ownerLogin);
    }

    /** QAIQ's OpenAI provider reads OPENAI_*; map OpenRouter prefs when needed. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyOpenRouterOpenAiCompatEnv(env: NodeJS.ProcessEnv): void {
        applyOpenRouterOpenAiCompatEnvHelper(env);
    }

    /** QAIQ's OpenAI provider reads OPENAI_*; map NVIDIA NIM prefs when needed. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyNvidiaOpenAiCompatEnv(env: NodeJS.ProcessEnv): void {
        applyNvidiaOpenAiCompatEnvHelper(env);
    }

    /** QAIQ's OpenAI provider reads OPENAI_*; map Hugging Face Inference Router prefs when needed. */
    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public applyHuggingfaceOpenAiCompatEnv(env: NodeJS.ProcessEnv): void {
        applyHuggingfaceOpenAiCompatEnvHelper(env);
    }

    applyHelperEnv(env: NodeJS.ProcessEnv, ownerLogin?: string, parentTaskId?: string, autoApprove?: boolean, cwd?: string): boolean {
        return applyHelperEnvExtracted(this, env, ownerLogin, parentTaskId, autoApprove, cwd);
    }

    /**
     * @internal Origin an agent process started at `cwd` uses for this backend's tool gate and helper API.
     * Loopback, unless the process runs in a task sandbox: then the backend's address on the sandbox's
     * network (loopback there is the sandbox itself). Undefined when that address is unknown.
     */
    public resolveAgentReachableOrigin(cwd: string | undefined): string | undefined {
        if (!this.helperApiUrl) {
            return undefined;
        }
        const sandbox = cwd ? this.tenantSpawn.agentSandboxFor(cwd) : undefined;
        return agentReachableOriginFor(this.helperApiUrl, sandbox);
    }

    /** Reclassify a delivered task as `blocked`; `need` is what the agent asked the user for. */
    markTaskBlocked(id: string, need?: string): QaapAgentTask | undefined {
        return markTaskBlockedExtracted(this, id, need);
    }

    /** Attach the turn's measured diff to the task's closing report (no-op without a report). */
    recordTaskClosingDiff(id: string, diff: QaapAgentClosingDiffSummary): QaapAgentTask | undefined {
        return recordTaskClosingDiffExtracted(this, id, diff);
    }

    /**
     * Links a finished standalone task to the model-fallback retry that replaced it, so clients can
     * follow the chain to the attempt whose outcome counts. Persisted with the task index and
     * announced as an `updated` event. Returns the patched task, or `undefined` when it is gone.
     */
    recordModelFallback(failedTaskId: string, fallbackTaskId: string): QaapAgentTask | undefined {
        const task = this.tasks.get(failedTaskId);
        if (!task || !isQaapAgentTaskFinished(task.state)) {
            return undefined;
        }
        const linked: QaapAgentTask = { ...task, modelFallbackTaskId: fallbackTaskId };
        this.tasks.set(failedTaskId, linked);
        void this.persist();
        this.onDidChangeTaskEmitter.fire({ type: 'updated', task: linked });
        return linked;
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    applyOneShotToolGateEnv(env: NodeJS.ProcessEnv, task: Pick<QaapAgentTask, 'ownerLogin' | 'cwd' | 'agentId' | 'command'>): () => void {
        if (!this.toolGateTokens || !this.helperApiUrl) {
            return () => undefined;
        }
        const agentId = this.resolveTaskAgentId(task as QaapAgentTask);
        // Static capabilities: a one-shot never runs through the ACP bridge, so a bridge-gated harness gets no token here.
        const transport = resolveQaapHarnessCapabilities(agentId).gate;
        if (transport !== 'hook' && transport !== 'plugin' && transport !== 'extension') {
            return () => undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            // Sandboxed without a reachable backend address: no URL and no grant, so the gate fails closed.
            return () => undefined;
        }
        const grant = this.toolGateTokens.issueOneShot(agentId, task.ownerLogin, task.cwd);
        env.QAAP_GATE_URL = `${origin}${QAAP_TOOL_GATE_API_PATH}`;
        addAgentReachableNoProxy(env, origin);
        env.QAAP_GATE_TOKEN = grant.token;
        env.QAAP_GATE_ASK_TTL_SEC = '0';
        if (usesOpencodeGatePlugin(agentId)) {
            applyOpencodeGateEnv(env, this.isProjectFolderTrusted(task.ownerLogin, task.cwd));
        }
        return grant.release;
    }

    /**
     * Whether this turn should get the delegation tools: the flag is on, the task is a top-level conversation
     * turn (`delegationRole: 'parent'`, never a child), it may write (a read-only / plan turn must not gain writes
     * through a child), its harness takes the server (`delegateMcp`) and the gate token service runs. Inside a task
     * sandbox it also needs the sandbox's shared directory (where the shim and the credential file are placed, see
     * `resolveQaapDelegationPlacement`). The owner can turn helpers off in Settings ({@link QAAP_AGENT_HELPERS_PREF}); the backend's address there is checked when the URL is resolved.
     */
    protected wantsAgentDelegation(task: QaapAgentDelegationTaskFields): boolean {
        if (!isQaapAgentDelegationEnabled(process.env) || task.delegationRole !== 'parent' || task.readOnlyWorkspace
            || !this.toolGateTokens || !this.helperApiUrl || !this.ownerAllowsAgentHelpers(task.ownerLogin)) {
            return false;
        }
        // Runtime entry: an ACP flavor (Grok) gets `acp-stdio` delegation only with its flag on.
        const transport = resolveQaapRuntimeHarnessCapabilities(this.resolveTaskAgentId(task as QaapAgentTask)).delegateMcp ?? 'none';
        if (transport === 'none' || transport === 'antigravity-mcp-config' && isQaapHostedEnvironment()) {
            // Hosted `agy` shares its one MCP configuration between users (see `agentPreviewToolsTransport`).
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /** Whether `agentId` can start others with the `qaaq_*` tools for this owner (the conditions of its turn are checked at its start). */
    offersAgentHelpers(agentId: string, ownerLogin: string | undefined): boolean {
        const transport = resolveQaapRuntimeHarnessCapabilities(agentId).delegateMcp ?? 'none';
        return isQaapAgentDelegationEnabled(process.env) && !!this.toolGateTokens && !!this.helperApiUrl && this.ownerAllowsAgentHelpers(ownerLogin)
            && transport !== 'none' && !(transport === 'antigravity-mcp-config' && isQaapHostedEnvironment());
    }

    /** The owner's Settings switch. A preference that cannot be read counts as not set, which is on. */
    protected ownerAllowsAgentHelpers(ownerLogin: string | undefined): boolean {
        try {
            return isQaapAgentHelpersPreferenceOn(this.preferenceReaderForOwner(ownerLogin)(QAAP_AGENT_HELPERS_PREF));
        } catch {
            return true;
        }
    }

    /**
     * Issues the turn's delegation credentials when {@link wantsAgentDelegation}: a SEPARATE token (scope `delegate`
     * only; the gate token stays plain) and a random MCP server name. Returns what the spawn needs to wire the
     * server, or undefined. Only Codex gets the token in its environment (its `env_vars` forwarding needs it); for
     * Claude and OpenCode it travels in the server config only (see `qaap-agent-delegation-launch.ts`). HTTP-gated
     * harnesses get delegation only next to their gate token. The token dies with the task.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentDelegationEnv(env: NodeJS.ProcessEnv, task: QaapAgentDelegationTaskFields): QaapDelegationWiring | undefined {
        // A turn whose conversation has attached user MCP servers that ends up without them says why, once (never silently).
        const hasUserSnapshot = !!this.userMcpAgent?.hasTurn(task.id) && task.delegationRole !== 'child';
        if (!this.toolGateTokens) {
            if (hasUserSnapshot) {
                this.noteUserMcpSkipped(task.id, 'no-token-service');
            }
            return undefined;
        }
        const wantsDelegate = this.wantsAgentDelegation(task);
        const wantsPreview = this.wantsAgentPreviewTools(task);
        const wantsOffice = this.wantsAgentOfficeTools(task);
        const wantsTerminal = this.wantsAgentTerminalTools(task);
        const wantsAutomations = this.wantsAgentAutomationsTools(task);
        const wantsThreads = this.wantsAgentThreadsTools(task);
        const wantsSecret = this.wantsAgentSecretTools(task);
        const wantsDevice = this.wantsAgentDeviceTools(task);
        const wantsVisual = this.wantsAgentVisualTools(task);
        const wantsQuestion = this.wantsAgentQuestionTools(task);
        const wantsUser = this.wantsUserMcpTools(task);
        const skip = (reason: string): undefined => {
            if (wantsUser) {
                this.noteUserMcpSkipped(task.id, reason);
            }
            return undefined;
        };
        if (hasUserSnapshot && !wantsUser) {
            this.noteUserMcpSkipped(task.id, 'no-sandbox-shared-root');
        }
        const wantsPreviewBrowser = wantsPreview && this.agentBrowserDriverEnabled(task.ownerLogin);
        const wantsPreviewFlow = wantsPreviewBrowser && this.agentBrowserFlowEnabled(task.ownerLogin);
        const toolsets: QaapAgentMcpToolset[] = [
            ...(wantsDelegate ? ['delegate' as const] : []),
            ...(wantsPreview ? [wantsPreviewFlow ? 'preview-dive' as const : wantsPreviewBrowser ? 'preview' as const : 'preview-server' as const] : []),
            ...(wantsOffice ? ['office' as const] : []),
            ...(wantsTerminal ? ['terminal' as const] : []),
            ...(wantsAutomations ? ['automations' as const] : []),
            ...(wantsThreads ? ['threads' as const] : []),
            ...(wantsSecret ? ['secret' as const] : []),
            ...(wantsDevice ? ['device' as const] : []),
            ...(wantsVisual ? ['visual' as const] : []),
            ...(wantsQuestion ? ['question' as const] : []),
            ...(wantsUser ? ['user' as const] : []),
        ];
        if (toolsets.length === 0) {
            return undefined;
        }
        const capabilities = resolveQaapRuntimeHarnessCapabilities(this.resolveTaskAgentId(task as QaapAgentTask));
        const transport = wantsDelegate ? capabilities.delegateMcp : (capabilities.previewMcp ?? capabilities.delegateMcp);
        if (!transport || !QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
            return skip(`no-mcp-transport:${transport ?? 'none'}`);
        }
        const requiresGateToken = transport === 'codex-config'
            || transport === 'opencode-config'
            || transport === 'pi-extension'
            || transport === 'acp-stdio';
        if (requiresGateToken && !env.QAAP_GATE_TOKEN) {
            // An HTTP-gated harness without its gate token runs ungated: it gets no Qaap MCP tools either.
            return skip('no-gate-token');
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        // The `user` toolset's token scope is `mcp`; `preview-server` and `preview-dive` share the `preview` token scope.
        const scopes = toolsets.map(toolset => toolset === 'user'
            ? 'mcp' as const
            : (toolset === 'preview-server' || toolset === 'preview-dive') ? 'preview' as const : toolset);
        const issued = origin ? this.toolGateTokens.issueAgentMcp(
            task.id, task.ownerLogin, task.cwd, scopes, 0,
            transport === 'antigravity-mcp-config' ? {} : this.stableMcpServerNameOptions(task),
        ) : undefined;
        if (!origin || !issued) {
            return skip(origin ? 'no-token-issued' : 'no-reachable-origin');
        }
        addAgentReachableNoProxy(env, origin);
        if (transport === 'codex-config') {
            env[QAAP_AGENT_DELEGATION_URL_ENV] = origin;
            env[QAAP_AGENT_DELEGATION_TOKEN_ENV] = issued.token;
        }
        if (transport === 'claude-mcp-config' && !env.MCP_TOOL_TIMEOUT?.trim()) {
            // A wait may block for minutes; keep Claude Code's MCP tool-call timeout above it.
            env.MCP_TOOL_TIMEOUT = String(QAAP_DELEGATION_MCP_TOOL_TIMEOUT_MS);
        }
        // On-demand tools: the plan the prompt was built with decides which granted toolsets the shim lists in full; the
        // rest stay reachable through its catalog. The grant (token scopes above) is the same either way.
        const hotToolsets = resolveQaapAgentHotToolsets(toolsets, task.agentToolPlan);
        if (transport === 'claude-mcp-config' && this.claudeToolSearchApplies(task, env)) {
            // Claude Code defers MCP tool schemas behind its own Tool Search (same tools, loaded when it needs them).
            env.ENABLE_TOOL_SEARCH = 'true';
        }
        // `toolsets` is omitted for a delegation-only turn so its shim config stays exactly as before (unless the catalog
        // needs it: an on-demand turn whose only toolset is cold).
        const wiringToolsets = hotToolsets || toolsets.includes('preview') || toolsets.includes('preview-dive') || toolsets.includes('preview-server') || toolsets.includes('office') || toolsets.includes('terminal') || toolsets.includes('user') || toolsets.includes('automations') || toolsets.includes('threads') || toolsets.includes('secret') || toolsets.includes('device') || toolsets.includes('visual') || toolsets.includes('question') ? { toolsets } : {};
        const userMcpGuidance = wantsUser ? this.userMcpAgent?.guidance(task.id) : undefined;
        const externalBrowserMcp = wantsPreview ? this.browserDrivers?.resolveExternalMcpServer(task.ownerLogin) : undefined;
        return {
            transport: transport as QaapDelegationWiring['transport'],
            mcpServerName: issued.mcpServerName,
            url: origin,
            token: issued.token,
            ...wiringToolsets,
            ...(hotToolsets ? { hotToolsets } : {}),
            ...(task.agentToolPlan ? { toolPlan: task.agentToolPlan } : {}),
            ...(userMcpGuidance ? { userMcpGuidance } : {}),
            ...(externalBrowserMcp ? { externalMcpServers: [externalBrowserMcp] } : {}),
        };
    }

    /**
     * The note for the turn's prompt about the user's enabled MCP servers that this turn does not get (see
     * {@link QaapUserMcpAgentService.detachedHint}). Not for a delegated child, and not while the backend has the user's
     * tools switched off (then nothing could be switched on). `undefined` when there is none; never throws.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    /**
     * The turn's plugin injection: the owner's enabled plugins staged read-only below the turn's delegation
     * directory (visible at the same path inside a task sandbox), with native flags or a preamble per harness.
     * Placement failures run the turn without plugins, like delegation.
     */
    async prepareAgentPluginsForTurn(task: Pick<QaapAgentTask, 'id' | 'cwd' | 'ownerLogin'>, agentId: string | undefined, quote: (value: string) => string, pluginIds?: readonly string[]): Promise<QaapAgentPluginTurn | undefined> {
        const ownerLogin = task.ownerLogin;
        // Flag off: nothing is placed, so a sandbox's delegation directory is not even created (zero change).
        if (!this.pluginInjection || !ownerLogin || !isQaapPluginsEnabled()) {
            return undefined;
        }
        const identity = this.resolveAgentSpawnIdentity(task.cwd);
        const owner = typeof identity?.uid === 'number' ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
        let baseDir: string | undefined;
        try {
            baseDir = resolveQaapDelegationPlacement(task.id, this.agentSandboxFor(task.cwd), owner).baseDir;
        } catch {
            return undefined;
        }
        const detected = agentId ? this.detectedAgents.get(agentId) : undefined;
        return this.pluginInjection.prepareTurn({ taskId: task.id, ownerLogin, harnessId: agentId, bin: detected?.bin, baseDir, owner, quote, pluginIds });
    }

    userMcpDetachedHintForTask(task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'delegationRole' | 'startedByPerson' | 'interactiveQuestions'>): string | undefined {
        try {
            const owner = resolveQaapUserMcpAgentOwner(task.ownerLogin);
            if (!this.userMcpAgent || !owner || task.delegationRole === 'child' || process.env[QAAP_USER_MCP_AGENT_TOOLS_ENV]?.trim() === '0') {
                return undefined;
            }
            return this.userMcpAgent.detachedHint(owner, this.conversationIdForTask?.(task.id), task.startedByPerson === true || task.interactiveQuestions === true);
        } catch {
            return undefined;
        }
    }

    /**
     * Snapshots the user's MCP tools for this turn: connects the servers attached to its conversation (or marked
     * always available) with a short budget each and lists their tools. Call it before {@link applyAgentDelegationEnv};
     * a turn without attached servers (or a delegated child, which never gets them) keeps no snapshot and no `user`
     * toolset. Never throws: whatever goes wrong, the turn starts without the tools.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    async prepareUserMcpTurn(task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'readOnlyWorkspace' | 'delegationRole' | 'startedByPerson' | 'interactiveQuestions'>): Promise<void> {
        if (!this.userMcpAgent) {
            return;
        }
        this.userMcpAgent.release(task.id);
        const owner = resolveQaapUserMcpAgentOwner(task.ownerLogin);
        const conversationId = this.conversationIdForTask?.(task.id);
        const switchedOff = process.env[QAAP_USER_MCP_AGENT_TOOLS_ENV]?.trim() === '0';
        if (!owner || task.delegationRole === 'child' || switchedOff) {
            // A delegated child never gets the tools (normal, silent); a switched-off backend says so when servers are attached.
            if (switchedOff && owner && task.delegationRole !== 'child') {
                this.noteUserMcpSkippedWhenAttached(task.id, owner, conversationId, 'disabled-by-env');
            }
            return;
        }
        try {
            await this.userMcpAgent.prepareTurn({
                taskId: task.id,
                owner,
                conversationId,
                readOnly: task.readOnlyWorkspace === true,
                // "Always available" servers go to turns a person started: never to a routine, a review or a verification
                // that reads untrusted content. `startedByPerson` survives the start of the turn; `interactiveQuestions`
                // does not (it is cleared for harnesses and policies that cannot show questions), so it is only a fallback.
                attended: task.startedByPerson === true || task.interactiveQuestions === true,
            });
        } catch (error) {
            console.warn(`[qaap-user-mcp] the turn of task ${task.id} starts without the user's MCP tools: ${error instanceof Error ? error.name : 'error'}`);
        }
    }

    /**
     * One line (task id and a fixed reason code; no names, no secrets) saying that a turn with attached user MCP
     * servers starts without the `user` toolset. Silent for a turn that has no snapshot (nothing was attached).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    noteUserMcpSkipped(taskId: string, reason: string): void {
        if (this.userMcpAgent?.hasTurn(taskId)) {
            console.warn(`[qaap-user-mcp] task ${taskId}: servers are attached but this turn has no user tools (${reason})`);
        }
    }

    /** Same notice for a turn that never got a snapshot, only when its conversation does have attached servers. */
    protected noteUserMcpSkippedWhenAttached(taskId: string, owner: string | undefined, conversationId: string | undefined, reason: string): void {
        if (owner && conversationId && this.userMcpAgent?.hasAttachments(owner, conversationId)) {
            console.warn(`[qaap-user-mcp] task ${taskId}: servers are attached but this turn has no user tools (${reason})`);
        }
    }

    /** Whether this turn exposes the user's MCP tools: it has a snapshot (an attached server) and a place for the shim. */
    protected wantsUserMcpTools(task: QaapAgentDelegationTaskFields): boolean {
        if (!this.userMcpAgent?.hasTurn(task.id) || task.delegationRole === 'child') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Harness transports that carry the agent preview tools over MCP: Claude Code, Codex, Pi, OpenCode,
     * ACP flavors, plus native Copilot, Grok, Cursor, Antigravity/Gemini, OpenClaude and QAIQ.
     * Unknown/custom harnesses without a declared MCP transport fall back to the `qaaq-preview` CLI.
     */
    protected static readonly PREVIEW_TOOL_TRANSPORTS: ReadonlySet<string> = new Set([
        'claude-mcp-config',
        'codex-config',
        'pi-extension',
        'opencode-config',
        'acp-stdio',
        'copilot-mcp-config',
        'grok-config',
        'cursor-plugin-dir',
        'antigravity-mcp-config',
    ]);

    /**
     * Transport carrying agent preview tools for `agentId` (`mcp`, `cli`, or `none` when the flag is off or
     * the backend cannot issue tokens). The prompt builder uses it to pick the MCP or CLI `[QAAP preview tools]` block.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentPreviewToolsTransport(agentId: string): QaapAgentPreviewTransport {
        if (!isQaapAgentPreviewToolsEnabled(process.env) || !this.toolGateTokens || !this.helperApiUrl) {
            return 'none';
        }
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && agentId.trim().toLowerCase() !== 'gemini') {
            // Hosted `agy` cannot mutate a shared global mcp_config.json without ACP; fall back to the CLI unless ACP is on.
            return 'cli';
        }
        return QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport) ? 'mcp' : 'cli';
    }

    /**
     * Whether turns of `agentId` get the agent preview tools (MCP or CLI fallback).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentPreviewToolsAvailable(agentId: string): boolean {
        return this.agentPreviewToolsTransport(agentId) !== 'none';
    }

    /**
     * Whether at least one browser-driver plugin (such as `qaaq-browser@qaaq-builtin`) is active for `ownerLogin`.
     * Defaults to `true` when no driver registry is wired (legacy unit tests).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentBrowserDriverEnabled(ownerLogin: string | undefined): boolean {
        return this.browserDrivers ? this.browserDrivers.usesBuiltinPreviewBrowserTools(ownerLogin) : true;
    }

    /**
     * Whether the active browser-driver plugin supports instant `preview_flow` chains (QaaqDive).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentBrowserFlowEnabled(ownerLogin: string | undefined): boolean {
        return this.browserDrivers ? this.browserDrivers.supportsFlow(ownerLogin) : false;
    }

    /**
     * Whether this turn gets the preview tools over MCP: {@link agentPreviewToolsTransport} is `'mcp'` and, inside a
     * task sandbox, the sandbox's shared directory exists. Read-only turns and delegated children get them too: the
     * backend lets them read the preview only (decisions D3, D7).
     */
    protected wantsAgentPreviewTools(task: QaapAgentDelegationTaskFields): boolean {
        if (this.agentPreviewToolsTransport(this.resolveTaskAgentId(task as QaapAgentTask)) !== 'mcp') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Whether this turn gets `html_render` (toolset `visual`, token scope `visual`) over MCP. Own switch
     * (`QAAP_AGENT_VISUAL_TOOLS` not `0`). Same harnesses and sandbox rule as the office tools; the tool is harmless, so
     * read-only turns and delegated children get it too.
     */
    protected wantsAgentVisualTools(task: QaapAgentDelegationTaskFields): boolean {
        if (!isQaapAgentVisualToolsEnabled(process.env) || !this.toolGateTokens || !this.helperApiUrl) {
            return false;
        }
        const agentId = this.resolveTaskAgentId(task as QaapAgentTask);
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (!QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
            return false;
        }
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && agentId.trim().toLowerCase() !== 'gemini') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Whether attended turns of `agentId` get the MCP `ask_user_question` tool (every MCP-capable harness except
     * Claude Code's native-stdio path, which uses its built-in `AskUserQuestion`).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentQuestionToolsAvailable(agentId: string, cwd?: string): boolean {
        if (!isQaapAgentQuestionToolsEnabled(process.env) || !this.toolGateTokens || !this.helperApiUrl) {
            return false;
        }
        if (agentId.trim().toLowerCase() === 'claude' || resolveQaapHarnessCapabilities(agentId).gate === 'native-stdio') {
            return false;
        }
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (!QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
            return false;
        }
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && agentId.trim().toLowerCase() !== 'gemini') {
            return false;
        }
        const sandbox = cwd ? this.agentSandboxFor(cwd) : undefined;
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Whether this turn gets `ask_user_question` (toolset `question`, token scope `question`) over MCP: attended
     * top-level human turns on non-Claude MCP-capable harnesses (writable, plan/read-only and full-access). Never for
     * unattended runs or delegated children.
     */
    protected wantsAgentQuestionTools(task: QaapAgentDelegationTaskFields): boolean {
        if (!isQaapSecretPersonTurn(task)) {
            return false;
        }
        return this.agentQuestionToolsAvailable(this.resolveTaskAgentId(task as QaapAgentTask), task.cwd);
    }

    /**
     * Whether this turn gets the office viewer tools (`office_open`, `office_state`, `office_read`, `office_goto`,
     * `office_find`) over MCP. Own switch (`QAAP_PLUGINS` on and `QAAP_AGENT_OFFICE_TOOLS` not `0`), independent of the
     * preview tools. Same harnesses and sandbox rule as the preview tools; read-only turns and children get the read tools.
     */
    protected wantsAgentOfficeTools(task: QaapAgentDelegationTaskFields): boolean {
        if (!isQaapAgentOfficeToolsEnabled(process.env) || !this.toolGateTokens || !this.helperApiUrl) {
            return false;
        }
        const agentId = this.resolveTaskAgentId(task as QaapAgentTask);
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (!QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
            return false;
        }
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && agentId.trim().toLowerCase() !== 'gemini') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Transport carrying integrated terminal tools for `agentId` (`mcp`, `cli`, or `none` when the terminal bridge
     * or token service is absent, or for the raw `shell` agent). Harnesses without an MCP transport (and hosted
     * non-ACP Antigravity) get the `qaaq-terminal` CLI fallback so every harness can drive integrated terminals.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentTerminalToolsTransport(agentId: string): QaapAgentTerminalTransport {
        if (!this.agentTerminalService || !this.toolGateTokens || !this.helperApiUrl) {
            return 'none';
        }
        const normalized = agentId.trim().toLowerCase();
        if (normalized === SHELL_AGENT_ID) {
            return 'none';
        }
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && normalized !== 'gemini') {
            return 'cli';
        }
        return QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport) ? 'mcp' : 'cli';
    }

    /**
     * Flag `QAAP_MCP_SERVER_NAME_PER_CONVERSATION`: a top-level conversation turn's Qaap MCP server keeps one name for
     * the whole conversation (an HMAC, see {@link QaapToolGateTokenService.issueAgentMcp}), so harness prompt caches
     * survive across turns. Delegated children and turns without a conversation keep a random name per turn.
     *
     * Why this is safe: the name is not a credential. Every call still needs the turn's own token (per turn, scoped,
     * revoked when the turn ends or the next one is issued). The name only scopes the gate's auto-allow of Qaap's closed
     * list of tool names; a server that reused it could only be one the harness itself starts (a project MCP config),
     * which already runs code of its own without any tool call, and it cannot reach a Qaap endpoint without the token.
     * The name stays unguessable (keyed HMAC with a per-process secret), is never shared across owners or
     * conversations, and changes when the backend restarts.
     */
    protected stableMcpServerNameOptions(task: QaapAgentDelegationTaskFields): { readonly stableNameKey?: string } {
        if (!isQaapMcpServerNamePerConversationEnabled(process.env) || task.delegationRole === 'child') {
            return {};
        }
        const conversationId = this.conversationIdForTask?.(task.id);
        return conversationId ? { stableNameKey: `${task.ownerLogin ?? ''}\0${conversationId}` } : {};
    }

    /**
     * On-demand tools (`QAAP_AGENT_TOOLS_ON_DEMAND`): the turn's hot/cold plan from what the runner knows at turn start
     * (see {@link QaapAgentToolPlanner}). Undefined when the flag is off, for delegated children (their toolsets are already
     * narrow) and for a turn whose harness has no MCP transport. Never throws: any error means "no plan" (all hot).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    planAgentTools(
        task: QaapAgentTask,
        request: Pick<QaapCreateAgentTaskRequest, 'agent' | 'userQuery' | 'pluginIds' | 'attachmentPromptLines'>,
        prompt: string,
    ): QaapAgentToolPlan | undefined {
        if (!isQaapAgentToolsOnDemandEnabled(process.env) || task.delegationRole === 'child') {
            return undefined;
        }
        try {
            const agentId = this.resolveAgentId(prompt, request.agent, task.ownerLogin);
            const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
            const transport = capabilities.previewMcp ?? capabilities.delegateMcp;
            // Direct agy shares a config file across turns and grants permissions by concrete
            // tool name. Keep the per-task names and original tools until it supports scoped dispatch.
            if (!transport || transport === 'antigravity-mcp-config' || !QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
                return undefined;
            }
            const conversationId = this.conversationIdForTask?.(task.id);
            return this.agentToolPlanner().plan({
                userQuery: request.userQuery,
                previewActive: this.reservedDevPreviewPort(task) !== undefined,
                previewEntryPoint: QaapAgentTaskRunner.workspaceLooksPreviewable(task.cwd),
                terminalsOpen: this.agentTerminalService?.hasLiveTerminal(task.ownerLogin, task.cwd) === true,
                deviceActive: this.devices?.hasOpenSessions?.() === true,
                officeDocument: (request.attachmentPromptLines ?? []).some(line => /\.(?:pdf|docx?|xlsx?|pptx?)\b/i.test(line))
                    || (request.pluginIds ?? []).some(id => /office|pdf|document|spreadsheet|presentation/i.test(id)),
                delegatedBefore: conversationId !== undefined && this.conversationDelegated(conversationId),
                threadsOpened: conversationId !== undefined && this.conversationOpenedThreads?.(conversationId) === true,
                nativeToolSearch: this.claudeToolSearchApplies({ ...task, agentId }, process.env),
            });
        } catch (error) {
            console.warn(`[qaap-tools] on-demand plan skipped: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    }

    /** The planner behind {@link planAgentTools}; a product variant may override it. */
    protected agentToolPlanner(): QaapAgentToolPlanner {
        return QaapAgentToolPlanner.shared;
    }

    /** True when a child task of a turn of `conversationId` exists (it delegated before). */
    protected conversationDelegated(conversationId: string): boolean {
        for (const candidate of this.tasks.values()) {
            if (candidate.delegationRole === 'child' && candidate.parentId && this.conversationIdForTask?.(candidate.parentId) === conversationId) {
                return true;
            }
        }
        return false;
    }

    /**
     * A cheap, synchronous "could this workspace run a web preview" check for the on-demand plan: a Qaap launch plan,
     * a package.json with a dev/start/serve/develop/preview script or a web framework dependency, a root index.html, or
     * a Django manage.py. Any read error counts as "yes" (hot), never as "no".
     */
    static workspaceLooksPreviewable(cwd: string): boolean {
        try {
            if (fs.existsSync(path.join(cwd, '.qaap', 'preview.json')) || fs.existsSync(path.join(cwd, 'index.html'))
                || fs.existsSync(path.join(cwd, 'manage.py'))) {
                return true;
            }
            const packageJsonPath = path.join(cwd, 'package.json');
            if (!fs.existsSync(packageJsonPath)) {
                return false;
            }
            const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
                readonly scripts?: Record<string, unknown>;
                readonly dependencies?: Record<string, unknown>;
                readonly devDependencies?: Record<string, unknown>;
            };
            const scripts = Object.keys(pkg.scripts ?? {});
            if (scripts.some(name => /^(?:dev|start|serve|develop|preview)(?::|$)/.test(name))) {
                return true;
            }
            const deps = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
            return deps.some(name => /^(?:react|react-dom|vue|svelte|next|nuxt|vite|astro|@angular\/core|solid-js|express|fastify|koa|hono)$/.test(name));
        } catch {
            return true;
        }
    }

    /**
     * Whether a Claude Code turn should defer MCP tool schemas behind Claude Code's native Tool Search
     * (`ENABLE_TOOL_SEARCH=true`): flag `QAAP_CLAUDE_TOOL_SEARCH` on, the `claude` harness itself (not OpenClaude / QAIQ,
     * which run against custom endpoints), no custom `ANTHROPIC_BASE_URL` (a proxy may not support deferred tools), and
     * no `ENABLE_TOOL_SEARCH` the owner already set (theirs wins).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    claudeToolSearchApplies(task: Pick<QaapAgentTask, 'agentId'> & Partial<Pick<QaapAgentTask, 'command'>>, env: NodeJS.ProcessEnv): boolean {
        if (!isQaapClaudeToolSearchEnabled(process.env) || env.ENABLE_TOOL_SEARCH !== undefined) {
            return false;
        }
        const agentId = (task.agentId ?? '').trim().toLowerCase();
        if (agentId !== 'claude') {
            return false;
        }
        return !hasCustomAnthropicBaseUrl(env);
    }

    /**
     * Whether this turn gets the integrated terminal tools (`terminal_list`, `terminal_create`, `terminal_write`,
     * `terminal_read`, `terminal_close`) over MCP. Available whenever the backend has the terminal bridge service
     * wired and the harness supports an MCP transport; read-only turns can still list/read (the endpoint enforces
     * read-only restrictions on create/write/close).
     */
    protected wantsAgentTerminalTools(task: QaapAgentDelegationTaskFields): boolean {
        if (this.agentTerminalToolsTransport(this.resolveTaskAgentId(task as QaapAgentTask)) !== 'mcp') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Issues a dedicated `terminal`-only task token for the `qaaq-terminal` CLI fallback (non-MCP harnesses,
     * hosted non-ACP Antigravity, or fallback when MCP config staging did not carry `terminal`).
     * Uses its own token slot (`issueAgentTerminal`) so it never revokes `qaaq-preview` or MCP delegation tokens.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentTerminalCliEnv(
        env: NodeJS.ProcessEnv,
        task: QaapAgentDelegationTaskFields,
        options?: { readonly fallback?: boolean },
    ): { readonly url: string; readonly token: string } | undefined {
        if (!this.agentTerminalService || !this.toolGateTokens) {
            return undefined;
        }
        const transport = this.agentTerminalToolsTransport(this.resolveTaskAgentId(task as QaapAgentTask));
        if (transport === 'none' || (!options?.fallback && transport !== 'cli')) {
            return undefined;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        if (sandbox && !sandbox.sharedRoot) {
            return undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            return undefined;
        }
        const token = this.toolGateTokens.issueAgentTerminal(task.id, task.ownerLogin, task.cwd);
        addAgentReachableNoProxy(env, origin);
        return { url: origin, token };
    }

    /**
     * Whether this turn gets `request_secret` (toolset `secret`, token scope `secret`). Only a writable turn that a person
     * is waiting on: an attended parent turn (`startedByPerson`), or a delegated helper whose parent was attended
     * (`secretAttendedViaParentTaskId`, never `startedByPerson` itself). Never a read-only turn, or an unattended routine,
     * PR autofix or issue trigger, where nobody could answer the card. Otherwise the same transport and sandbox rules as
     * the terminal tools.
     */
    protected wantsAgentSecretTools(task: QaapAgentDelegationTaskFields): boolean {
        const attended = isQaapSecretPersonTurn(task) || qaapSecretAttendedParentTaskId(task) !== undefined;
        if (task.readOnlyWorkspace || !attended) {
            return false;
        }
        return this.wantsAgentTerminalTools(task);
    }

    /**
     * Whether this turn gets the device tools (toolset `device`, token scope `device`): the simulator / emulator service is
     * present and enabled on this host, and the built-in devices plugin is on for the task's owner (the same switch the
     * device endpoint checks). Read-only turns and delegated children get them too: the device endpoint refuses
     * every operation but list, find and screenshot for those (`readOnly`).
     */
    protected wantsAgentDeviceTools(task: QaapAgentDelegationTaskFields): boolean {
        if (this.devices?.isEnabled() !== true) {
            return false;
        }
        const owner = resolveQaapUserMcpAgentOwner(task.ownerLogin);
        return this.plugins ? this.plugins.isPluginEnabled(owner, QAAP_BUILTIN_DEVICES_PLUGIN_ID, true) : true;
    }

    /**
     * Whether a turn whose MCP transport did not carry `secret` gets the `qaaq-secret` CLI as its `request_secret`
     * fallback (harnesses without an MCP transport, or MCP config dropped). The attendance rules of
     * {@link wantsAgentSecretTools} without its MCP transport requirement; a sandbox must share a directory.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    wantsAgentSecretCli(task: QaapAgentDelegationTaskFields): boolean {
        if (!this.toolGateTokens || !this.isAgentSecretAttended(task)) {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * The attendance rules of `request_secret` for the CLI transport: the same as {@link wantsAgentSecretTools} (a
     * writable turn that a person is waiting on, directly or through an attended parent), without its transport check.
     */
    private isAgentSecretAttended(task: QaapAgentDelegationTaskFields): boolean {
        const attended = isQaapSecretPersonTurn(task) || qaapSecretAttendedParentTaskId(task) !== undefined;
        return !task.readOnlyWorkspace && attended;
    }

    /**
     * Issues the `qaaq-secret` CLI's credentials: a `secret-consume` token (only the consume route). With `canRequest`
     * (the CLI fallback of a turn whose MCP transport did not carry `secret`) the token also gets scope `secret`, so
     * `qaaq-secret request` can park a request. Without it, only for turns granted the `secret` toolset.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentSecretCliEnv(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace' | 'delegationRole' | 'startedByPerson' | 'secretAttendedViaParentTaskId'>,
        options?: { readonly canRequest?: boolean },
    ): { readonly url: string; readonly token: string } | undefined {
        const canRequest = options?.canRequest === true;
        const allowed = canRequest
            ? this.wantsAgentSecretCli(task as QaapAgentDelegationTaskFields)
            : this.wantsAgentSecretTools(task as QaapAgentDelegationTaskFields);
        if (!this.toolGateTokens || !allowed) {
            return undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            return undefined;
        }
        const issued = this.toolGateTokens.issueAgentSecretConsume(task.id, task.ownerLogin, task.cwd, { canRequest });
        if (!issued) {
            return undefined;
        }
        addAgentReachableNoProxy(env, origin);
        return { url: origin, token: issued.token };
    }

    /**
     * Whether this turn gets the scheduled-task tools (`qaaq_create_scheduled_task`, `qaaq_list_scheduled_tasks`):
     * ONLY attended, writable human chat turns (`startedByPerson === true`, never routines, PR autofix, external
     * GitHub issue triggers, delegated children, or read-only turns) on harnesses with an MCP transport.
     */
    protected wantsAgentAutomationsTools(task: QaapAgentDelegationTaskFields): boolean {
        return !!this.routineStore && this.isAttendedToolTurn(task);
    }

    /**
     * Whether this turn may open and use threads (`qaaq_thread_*`): the same turns as the scheduled tasks, while agents may
     * work with other agents at all (server flag and the owner's switch in Settings).
     */
    protected wantsAgentThreadsTools(task: QaapAgentDelegationTaskFields): boolean {
        return isQaapAgentDelegationEnabled(process.env) && this.ownerAllowsAgentHelpers(task.ownerLogin) && this.isAttendedToolTurn(task);
    }

    /** A writable turn a person started in a chat, on a harness that can be given MCP tools. */
    protected isAttendedToolTurn(task: QaapAgentDelegationTaskFields): boolean {
        if (!this.toolGateTokens || !this.helperApiUrl
            || task.startedByPerson !== true || task.delegationRole === 'child' || task.readOnlyWorkspace) {
            return false;
        }
        const agentId = this.resolveTaskAgentId(task as QaapAgentTask);
        const capabilities = resolveQaapRuntimeHarnessCapabilities(agentId);
        const transport = capabilities.previewMcp ?? capabilities.delegateMcp ?? 'none';
        if (!QaapAgentTaskRunner.PREVIEW_TOOL_TRANSPORTS.has(transport)) {
            return false;
        }
        if (transport === 'antigravity-mcp-config' && isQaapHostedEnvironment() && agentId.trim().toLowerCase() !== 'gemini') {
            return false;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Issues a preview-only token for harnesses without an MCP transport (custom CLIs, or a fallback when a native
     * MCP config could not be staged) so the spawn path can stage the `qaaq-preview` CLI and its 0600 token file.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentPreviewCliEnv(
        env: NodeJS.ProcessEnv,
        task: QaapAgentDelegationTaskFields,
        options?: { readonly fallback?: boolean },
    ): { readonly url: string; readonly token: string } | undefined {
        if (!this.toolGateTokens) {
            return undefined;
        }
        const transport = this.agentPreviewToolsTransport(this.resolveTaskAgentId(task as QaapAgentTask));
        if (transport === 'none' || (!options?.fallback && transport !== 'cli')) {
            return undefined;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        if (sandbox && !sandbox.sharedRoot) {
            return undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        const issued = origin ? this.toolGateTokens.issueAgentMcp(task.id, task.ownerLogin, task.cwd, ['preview'], 0) : undefined;
        if (!origin || !issued) {
            return undefined;
        }
        addAgentReachableNoProxy(env, origin);
        return { url: origin, token: issued.token };
    }

    /**
     * Whether turns get the sealed `qaaq-git` CLI (requires tool-gate tokens + flag enabled).
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentGitCliAvailable(): boolean {
        return !!this.toolGateTokens && isQaapAgentGitCliEnabled();
    }

    /**
     * Issues a `git`-only task token for the `qaaq-git` sealed push/PR CLI so agents can push
     * feature branches and open PRs through the backend without ever seeing a GitHub token.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentGitCliEnv(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace'>,
    ): { readonly url: string; readonly token: string } | undefined {
        if (!this.toolGateTokens || !isQaapAgentGitCliEnabled() || task.readOnlyWorkspace === true) {
            return undefined;
        }
        if (this.resolveTaskAgentId(task as QaapAgentTask) === SHELL_AGENT_ID) {
            return undefined;
        }
        const sandbox = this.agentSandboxFor(task.cwd);
        if (sandbox && !sandbox.sharedRoot) {
            return undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            return undefined;
        }
        const token = this.toolGateTokens.issueAgentGit(task.id, task.ownerLogin, task.cwd);
        addAgentReachableNoProxy(env, origin);
        return { url: origin, token };
    }

    /**
     * Whether turns in `cwd` get the `qaaq-bg` background-job CLI: tool-gate tokens + flag, and either no task
     * sandbox or one that shares a directory with the backend (where the CLI, its token and the job logs go).
     * Never with per-tenant container isolation (QAAP_CLOUD_MODE=docker), where the backend cannot own the job.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    agentBgCliAvailable(cwd?: string): boolean {
        if (!this.toolGateTokens || !isQaapAgentBgCliEnabled() || this.tenantSpawn.isContainerIsolationEnabled()) {
            return false;
        }
        const sandbox = cwd ? this.agentSandboxFor(cwd) : undefined;
        return !sandbox || !!sandbox.sharedRoot;
    }

    /**
     * Issues a `bg`-only task token for the `qaaq-bg` CLI so agents can run long commands as backend-owned
     * background jobs that survive the turn-end reap of their process group.
     * @internal Used by the extracted qaap-agent-task-runner-* modules.
     */
    applyAgentBgCliEnv(
        env: NodeJS.ProcessEnv,
        task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command' | 'readOnlyWorkspace'>,
    ): { readonly url: string; readonly token: string } | undefined {
        if (!this.agentBgCliAvailable(task.cwd) || task.readOnlyWorkspace === true) {
            return undefined;
        }
        if (this.resolveTaskAgentId(task as QaapAgentTask) === SHELL_AGENT_ID) {
            return undefined;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            return undefined;
        }
        const token = this.toolGateTokens!.issueAgentBg(task.id, task.ownerLogin, task.cwd);
        addAgentReachableNoProxy(env, origin);
        return { url: origin, token };
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    applyToolGateEnv(env: NodeJS.ProcessEnv, task: Pick<QaapAgentTask, 'id' | 'ownerLogin' | 'cwd' | 'agentId' | 'command'>, options?: { readonly acpBridge?: boolean }): void {
        if (!this.toolGateTokens || !this.helperApiUrl) {
            return;
        }
        // An ACP flavor gated by the bridge (`gate: 'acp'`) gets the token only for a turn that really runs through the
        // bridge (which answers permission requests with it); never for a native spawn of the same harness.
        const transport = resolveQaapRuntimeHarnessCapabilities(this.resolveTaskAgentId(task as QaapAgentTask)).gate;
        if (transport !== 'hook' && transport !== 'plugin' && transport !== 'extension' && !(transport === 'acp' && options?.acpBridge)) {
            return;
        }
        const origin = this.resolveAgentReachableOrigin(task.cwd);
        if (!origin) {
            // Sandboxed without a reachable backend address: no URL and no token, so the gate fails closed.
            return;
        }
        env.QAAP_GATE_URL = `${origin}${QAAP_TOOL_GATE_API_PATH}`;
        addAgentReachableNoProxy(env, origin);
        env.QAAP_GATE_TOKEN = this.toolGateTokens.issue(task.id, task.ownerLogin, task.cwd);
        env.QAAP_GATE_ASK_TTL_SEC = String(resolveQaapRuntimeHarnessCapabilities(this.resolveTaskAgentId(task as QaapAgentTask)).askTtlSec);
        if (usesOpencodeGatePlugin(this.resolveTaskAgentId(task as QaapAgentTask))) {
            applyOpencodeGateEnv(env, this.isProjectFolderTrusted(task.ownerLogin, task.cwd));
            const nonce = opencodeGatePluginSeeded(env) ? this.toolGateTokens.issueArmNonce(task.id) : undefined;
            if (nonce) {
                env.QAAP_GATE_ARM_NONCE = nonce;
            }
        }
    }

    /** @internal Whether the harness plugin of a task reported in through the gate's `/arm`. */
    isToolGateArmed(taskId: string): boolean {
        return this.toolGateTokens?.isArmed(taskId) ?? false;
    }

    toolGateWired(): boolean {
        return !!this.toolGateTokens && !!this.helperApiUrl;
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public finishTask(id: string, state: QaapAgentTaskState, exitCode: number | undefined): QaapAgentTask | undefined {
        const previousState = this.tasks.get(id)?.state;
        const task = finishTaskExtracted(this, id, state, exitCode);
        // The gate token dies with the task, and anything still waiting on a human is denied.
        this.toolGateTokens?.revoke(id);
        this.secretService?.releaseTask(id);
        this.userMcpAgent?.release(id);
        releaseQaapDelegationMcpConfigFile(id);
        releaseQaapAgentPluginStages(id);
        this.toolGateAsks?.cancelTask(id);
        this.releaseTenantOperation(id);
        this.taskSandbox?.release(id);
        if (task) {
            fireStopAgentHook(this, task, previousState, state);
            this.recordLastTurn(task).catch(() => undefined);
            // Files the turn copied in with an explicit mode stay read-only to the IDE (backend uid) otherwise.
            // Fire-and-forget: it never rejects and nothing waits for it (optional call: partial test doubles).
            this.tenantSpawn?.repairBackendAccessToAgentEntries?.(task.cwd)?.catch(() => undefined);
        }
        return task;
    }

    /** Remembers how the owner's turn with this agent ended; never affects the task itself. */
    protected async recordLastTurn(task: QaapAgentTask): Promise<void> {
        const agentId = this.resolveTaskAgentId(task);
        if (agentId === 'shell') {
            return;
        }
        try {
            const turn = classifyAgentLastTurn(task, await this.readLog(task.id), agentId);
            if (turn) {
                this.lastTurns?.record(task.ownerLogin, agentId, turn);
            }
            if (turn?.outcome === 'failed' && (turn.kind === 'auth' || isPiSignInRejectedFailure(agentId, turn.kind))) {
                this.rejectAgentSessionAfterAuthFailure(task, agentId);
            }
        } catch (error) {
            console.warn('[qaap-agent-last-turn] could not record task', task.id, error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * A turn of `agentId` failed with an auth error ("401 Unauthorized: Missing bearer…", Cursor's
     * "run 'agent login' first"): whatever the probe or the attestation claimed, the session did not
     * hold. Lock the harness's Pro models until the owner signs in again instead of failing every turn.
     * Not for Qaap's own pre-spawn refusal (it already reflects the lock, and "couldn't confirm" is a
     * probe that did not answer, not a rejected session), a Free model (it never used the session),
     * QAIQ (Settings key) or the shell.
     */
    protected rejectAgentSessionAfterAuthFailure(task: QaapAgentTask, agentId: string): void {
        const normalized = agentId.trim().toLowerCase();
        if (task.preflightFailure || normalized === QAIQ_AGENT_ID || normalized === 'shell') {
            return;
        }
        const model = resolveTaskAgentModel(task);
        // Pi's free models (OpenRouter `:free`) still run on Pi's own provider sign-in.
        if (normalized !== 'pi' && model && QaapHarnessModelAvailability.tier(normalized, { modelId: model.modelId, vendor: model.vendor }) === 'free') {
            return;
        }
        this.sessionAttestations?.revoke(task.ownerLogin, normalized);
        const sources = this.agentAuthSources(normalized, task.ownerLogin);
        if (!sources || typeof sources.settingsConnected === 'boolean') {
            return;
        }
        const cacheKey = this.agentConnectionCacheKey(normalized, task.ownerLogin);
        this.rejectedAgentSessions.add(cacheKey);
        this.agentConnectionStates.set(cacheKey, { state: 'disconnected', at: Date.now() });
        // The catalog discovered with the rejected session is stale too (same as a fresh sign-in).
        invalidateNativeAgentModels(normalized, task.ownerLogin);
    }

    protected releaseTenantOperation(id: string): void {
        const release = this.tenantOperationReleases?.get(id);
        if (!release) {
            return;
        }
        this.tenantOperationReleases.delete(id);
        release();
    }

    /** Running tasks an automation started: their outcome is notified as one. */
    readonly automationTaskIds = new Set<string>();

    /**
     * Optional resolver wired by the conversation store: maps a finished task back to the
     * conversation turn that spawned it, so completion pushes can deep-link into that session.
     */
    conversationIdForTask?: (taskId: string) => string | undefined;
    /** Whether the conversation of a task still runs background jobs of its agent. Set by the conversation store. */
    hasBackgroundJobsForTask?: (taskId: string) => boolean;
    /** Whether the task's turn ended by asking the user for something, known once its reply is stored. Set by the conversation store. */
    taskAsksUser?: (taskId: string) => Promise<boolean> | undefined;
    /** Whether the conversation opened threads before. Set by the conversation store. */
    conversationOpenedThreads?: (conversationId: string) => boolean;
    /** Whether the task's conversation runs a task pull request flow (Qaap commits the turn): see `isTaskPullRequestFlowActive`. */
    taskPullRequestFlowForTask?: (taskId: string) => boolean;

    /**
     * Optional predicate wired by the conversation store: `true` while a goal loop ("Until done")
     * drives the conversation — the loop sends one push at its end instead of one per turn.
     */
    suppressCompletionPushForConversation?: (conversationId: string) => boolean;

    /**
     * Optional gate wired by the standalone model-fallback service: resolves `true` when the finished
     * task was replaced by a fallback retry, so a chain of attempts sends one push (the final outcome).
     */
    suppressCompletionPushForTask?: (task: QaapAgentTask) => boolean | Promise<boolean>;

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async notifyCompletion(task: QaapAgentTask): Promise<void> {
        return notifyCompletionExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public async readLog(id: string): Promise<string> {
        return readLogExtracted(this, id);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public persist(): Promise<void> {
        return persistExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public logPath(id: string, ownerLogin?: string): string {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            throw new Error('Invalid task id.');
        }
        const owner = ownerLogin?.trim() || this.tasks.get(id)?.ownerLogin?.trim();
        // Keep legacy/anonymous logs readable, but physically segment authenticated task output.
        const root = owner ? path.join(STORE_DIR, 'owners', safeUserIdSegment(owner)) : STORE_DIR;
        return path.join(root, `${id}.log`);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public isDirectory(target: string): boolean {
        return isDirectoryHelper(target);
    }

    async improveComposerPrompt(options: {
        readonly prompt: string; readonly agentId: string; readonly agentModel?: QaapCreateAgentTaskQaiqModel; readonly cwd?: string;
        readonly ownerLogin?: string;
    }): Promise<string> {
        return improveComposerPromptExtracted(this, options);
    }

    /**
     * One-shot agent call in a read-only workspace; resolves with the agent's final text. The
     * goal loop evaluator uses it (task kind `review`, the owner's own keys).
     */
    async runReadOnlyOneShotPrompt(options: {
        readonly prompt: string; readonly agentId: string; readonly cwd: string; readonly agentModel?: QaapCreateAgentTaskQaiqModel;
        readonly ownerLogin?: string; readonly taskKind?: QaapAgentTaskKind; readonly timeoutMs: number;
    }): Promise<string> {
        return runReadOnlyOneShotPromptExtracted(this, options);
    }

    /** @internal Used by the extracted qaap-agent-task-runner-* modules. */
    public runOneShotCommand(command: string, cwd: string, env: NodeJS.ProcessEnv, agentId?: string, timeoutMs = 45_000, stdinPrompt?: string, promptTempDir?: string,): Promise<string> {
        return runOneShotCommandExtracted(this, command, cwd, env, agentId, timeoutMs, stdinPrompt, promptTempDir);
    }
}

/**
 * The tenant cwd when it exists, else `undefined` (the backend's own cwd). Outside docker mode a
 * tenant that never opened a repo has no repos folder yet (a fresh `QAAP_SKIP_AUTH` `_dev` session,
 * CI), and spawning with a missing cwd fails with ENOENT before the CLI runs: every auth probe then
 * read `unknown` and the picker asked a signed-in harness to sign in. Docker mode rejects earlier.
 */
function existingTenantCwd(tenantCwd: string): string | undefined {
    return fs.existsSync(tenantCwd) ? tenantCwd : undefined;
}
