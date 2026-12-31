// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapHarnessEnvSecretStore } from './qaap-harness-env-secret-store';
import { takeQaapTerminalPlacement } from './qaap-terminal-placement';
import { ContainerModule } from '@theia/core/shared/inversify';
import { EnvironmentUtils } from '@theia/core/lib/node/environment-utils';
import { ModelSnapshotStore } from '@theia/ai-core/lib/node/model-snapshot-store';
import { qaapCopilotConnectionModule } from './qaap-copilot-credential-store';
import { QaapModelSnapshotStore } from './qaap-model-snapshot-store';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { bindQaapSecretPlaceholderResolver, qaapOpenAiConnectionModule } from './qaap-openai-manager-binding';
import { QaapBackendEnvironmentUtils } from './qaap-backend-env-utils';
import { bindRootContributionProvider } from '@theia/core';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { MessagingListenerContribution } from '@theia/core/lib/node/messaging/messaging-listeners';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { HttpConnectionValidator } from '@theia/core/lib/node/hosting/browser-connection-token';
import { FileDownloadEndpoint } from '@theia/filesystem/lib/node/download/file-download-endpoint';
import { NodeFileUploadService } from '@theia/filesystem/lib/node/upload/node-file-upload-service';
import { WorkspaceServer } from '@theia/workspace/lib/common';
import { DefaultWorkspaceServer } from '@theia/workspace/lib/node/default-workspace-server';
import { IShellTerminalServer, IShellTerminalServerOptions } from '@theia/terminal/lib/common/shell-terminal-protocol';
import { ShellProcess, getRootPath } from '@theia/terminal/lib/node/shell-process';
import { parseArgs } from '@theia/process/lib/node/utils';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { MultiKeyMap } from '@theia/core/lib/common/collections';
import URI from '@theia/core/lib/common/uri';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { promises as fs } from 'fs';
import {
    QAAP_ANONYMOUS_USER_LOGIN,
    normalizeIsolationPath,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapFileDownloadEndpoint } from './qaap-file-download-endpoint';
import { QaapHttpConnectionValidator } from './qaap-http-connection-validator';
import { QaapNodeFileUploadService } from './qaap-node-file-upload-service';
import { QaapAgentApprovalEndpoint } from './qaap-agent-approval-endpoint';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapToolGateService } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { QaapToolGateEndpoint } from './qaap-tool-gate-endpoint';
import { QaapAgentDelegationEndpoint } from './qaap-agent-delegation-endpoint';
import { QaapAgentPreviewEndpoint } from './qaap-agent-preview-endpoint';
import { QaapAgentOfficeEndpoint } from './qaap-agent-office-endpoint';
import { QaapAgentPreviewLiveBroker } from './qaap-agent-preview-live-broker';
import { QaapAgentGitEndpoint } from './qaap-agent-git-endpoint';
import { QaapAgentBgEndpoint } from './qaap-agent-bg-endpoint';
import { QaapAgentBackgroundJobService } from './qaap-agent-background-job-service';
import { QaapAgentPreviewService } from './qaap-agent-preview-service';
import {
    QaapBrowserDriver,
    QaapBrowserDriverRegistry,
} from './qaap-browser-driver';
import { QaapBuiltinBrowserDriver } from './qaap-builtin-browser-driver';
import { QaapPreviewPageInspector } from './qaap-preview-page-inspector';
import { QaapAgentDelegationService } from './qaap-agent-delegation-service';
import { QaapAgentHookConfigLoader } from './qaap-agent-hook-config-loader';
import { QaapAgentHookEndpoint } from './qaap-agent-hook-endpoint';
import { QaapAgentLoginCallbackEndpoint } from './qaap-agent-login-callback-endpoint';
import { QaapHandoffLinkEndpoint } from './qaap-handoff-link-endpoint';
import { QaapHandoffConversationEndpoint } from './qaap-handoff-conversation-endpoint';
import { QaapHandoffConversationService } from './qaap-handoff-conversation-service';
import { QaapHandoffDeviceBroker } from './qaap-handoff-device-broker';
import { QaapCloudHandoffBridgeTransport, QaapCloudHandoffTransport } from './qaap-cloud-handoff-transport';
import { QaapAgentTurnsReporter } from './qaap-agent-turns-reporter';
import { QaapCloudHandoffDesktopClient } from './qaap-cloud-handoff-desktop-client';
import { QaapLocalHandoffEndpoint } from './qaap-local-handoff-endpoint';
import { QaapAutoCloudHandoffService } from './qaap-auto-cloud-handoff-service';
import { QaapDeviceHandoffService } from './qaap-device-handoff-service';
import { QaapDeviceRequestPoller } from './qaap-device-request-poller';
import { QaapRemoteControlService } from './qaap-remote-control-service';
import { QaapRemoteLivePublisher } from './qaap-remote-live-publisher';
import { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import { MCPOAuthCallbackEndpoint } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-endpoint';
import { MCPOAuthCallbackService } from '@theia/ai-mcp/lib/node/mcp-oauth-callback-service';
import { QaapUserMcpAgentEndpoint } from './user-mcp/qaap-user-mcp-agent-endpoint';
import { QaapUserMcpAgentService } from './user-mcp/qaap-user-mcp-agent-service';
import { QaapUserMcpEndpoint } from './user-mcp/qaap-user-mcp-endpoint';
import { QaapEnvVarStore } from './env-vars/qaap-env-var-store';
import { QaapEnvVarInjection } from './env-vars/qaap-env-var-injection';
import { QaapEnvVarEndpoint } from './env-vars/qaap-env-var-endpoint';
import { QaapUserMcpGateway } from './user-mcp/qaap-user-mcp-gateway';
import { QaapUserMcpRegistry } from './user-mcp/qaap-user-mcp-registry';
import { QaapUserMcpSettingsMigration } from './user-mcp/qaap-user-mcp-settings-migration';
import { QAAP_MCP_MARKETPLACE_PLUGINS } from '@theia/qaap-composer/lib/common/qaap-mcp-plugin-marketplace-catalog';
import { QaapAgentHookProcessRunner } from './qaap-agent-hook-process-runner';
import { QaapAgentHookService } from './qaap-agent-hook-service';
import { QaapAgentHookTrustStore } from './qaap-agent-hook-trust-store';
import { QaapProjectFolderTrustEndpoint } from './qaap-project-folder-trust-endpoint';
import { QaapProjectFolderTrustStore } from './qaap-project-folder-trust-store';
import { QaapAgentPostToolUseHookBridge } from './qaap-agent-post-tool-use-hook-bridge';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';
import { QaapAgentAttachmentEndpoint } from './qaap-agent-attachment-endpoint';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';
import { QaapConversationReadMarkEndpoint } from './qaap-conversation-read-mark-endpoint';
import { QaapConversationReadMarkStore } from './qaap-conversation-read-mark-store';
import { QaapUserComposerPreferencesEndpoint } from './qaap-user-composer-preferences-endpoint';
import { QaapUserComposerPreferencesStore } from './qaap-user-composer-preferences-store';
import { QaapAgentLastTurnStore } from './qaap-agent-last-turn-store';
import { QaapAgentSessionAttestationStore } from './qaap-agent-session-attestation-store';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentGoalLoopRunner } from './qaap-agent-goal-loop-runner';
import { QaapTaskPullRequestService } from './qaap-task-pull-request-service';
import { QaapPullRequestWatchService } from './qaap-pull-request-watch-service';
import { QaapTaskPlanFanOutService } from './qaap-task-plan-fanout-service';
import { QaapTaskPullRequestConsentStore } from './qaap-task-pull-request-consent-store';
import { QaapExternalTaskEndpoint } from './qaap-external-task-endpoint';
import { QaapExternalTaskIntake } from './qaap-external-task-intake';
import { QaapExternalTaskLauncher } from './qaap-external-task-launcher';
import { QaapExternalTaskNotifier } from './qaap-external-task-notifier';
import { QaapExternalTaskStore } from './qaap-external-task-store';
import { QaapGithubExternalTaskSource } from './qaap-github-external-task-source';
import { QaapGithubWebhookListener } from '@theia/qaap-shared-core/lib/node/qaap-github-webhook-listener';
import { QaapAgentTaskEndpoint } from './qaap-agent-task-endpoint';
import { QaapStandaloneTaskModelFallback } from './qaap-standalone-task-model-fallback';
import { QaapUserAiSettingsEndpoint } from './qaap-user-ai-settings-endpoint';
import { QaapBillingEndpoint } from './qaap-billing-endpoint';
import { QaapUsageEndpoint } from './usage/qaap-usage-endpoint';
import { QaapUsageLimitsService } from './usage/qaap-usage-limits';
import { QaapUsageScanner } from './usage/qaap-usage-scanner';
import { QaapUsageScannerRegistry } from './usage/qaap-usage-scanner-registry';
import { QaapUsageScanTargetResolver } from './usage/qaap-usage-scan-target';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapBillingQuotaService } from './qaap-billing-quota-service';
import { QaapProjectResourcesEndpoint } from './qaap-project-resources-endpoint';
import { QaapProjectResourcesStore } from './qaap-project-resources-store';
import { QaapTenantResourceSizing } from './qaap-tenant-resource-sizing';
import { QaapTenantStorageQuotaService } from './qaap-tenant-storage-quota-service';
import { QaapBillingQuota } from '@theia/qaap-adapters/lib/common/qaap-billing-quota';
import { QaapAgentCliUpdateService } from './qaap-agent-cli-update-service';
import { QaapHarnessSignOutService } from './qaap-harness-sign-out-service';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentPluginInjection, QaapHarnessFlagProbe } from './qaap-agent-plugin-injection';
import { QaapAgentStorageHealthCheck } from './qaap-agent-storage-health-check';
import { QaapConversationStorageHealthCheck } from './qaap-conversation-storage-health-check';
import { QaapHealthCheckContribution } from '@theia/qaap-shared-core/lib/node/qaap-health-check-contribution';
import { QaapDevPreviewForwardedPorts } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-forwarded-ports';
import { QaapWorktreeGcContribution } from './qaap-worktree-gc';
import { QaapTaskSandboxService } from './qaap-task-sandbox';
import { QaapOffsiteBackupMonitor } from './qaap-offsite-backup-monitor';
import { QaapServerDiskMonitor } from './qaap-server-disk-monitor';
import { QaapTenantCacheCleaner } from './qaap-tenant-cache-cleaner';
import { QaapTaskSandboxBroker } from './qaap-task-sandbox-broker';
import { QaapTaskSandboxBrokerClient } from './qaap-task-sandbox-broker-client';
import { QaapDevcontainerResolver } from './qaap-devcontainer-config';
import { QaapCloudOrchestrator } from './qaap-cloud-orchestrator';
import { QaapCloudWorkspaceEndpoint } from './qaap-cloud-workspace-endpoint';
import { QaapCloudWorkspaceStore } from './qaap-cloud-workspace-store';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { QaapDeployRunner } from './qaap-deploy-runner';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantRuntimeStartupContribution } from './qaap-tenant-runtime-startup';
import { QaapHeadlessVisualCaptureService } from './qaap-headless-visual-capture';
import { QaapPreviewShareStore } from './qaap-preview-share-store';
import { QaapPreviewSupervisor } from './qaap-preview-supervisor';
import { QaapPreviewRestoreStore } from './qaap-preview-restore-store';
import { QaapPreviewRestoreService } from './qaap-preview-restore-service';
import { QaapPushSubscriptionStore } from './qaap-push-subscription-store';
import { QaapResearchEndpoint } from './qaap-research-endpoint';
import { QaapResearchRunner } from './qaap-research-runner';
import { QaapResearchStore } from './qaap-research-store';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QaapWorkspaceDirectoryAccessService } from './qaap-workspace-directory-access-service';
import { QaapWorkspaceDirectoryAccess } from '@theia/qaap-shared-core/lib/node/qaap-workspace-directory-access';
import { QaapTerminalSessionStore } from './qaap-terminal-session-store';
import { QaapPreviewShareProxyContribution } from './qaap-preview-share-proxy';
import { QaapAgentAttentionPushService } from './qaap-agent-attention-push-service';
import { QaapPushPreferencesStore } from './qaap-push-preferences-store';
import { QaapWebPushService } from './qaap-web-push-service';
import { QaapPushOutbox } from './qaap-push-outbox';
import { QaapPushOutboxEndpoint } from './qaap-push-outbox-endpoint';
import { QaapPushDrainer } from './qaap-push-drainer';
import { QaapSelfRepairOutbox } from './qaap-self-repair-outbox';
import { QaapSelfRepairOutboxEndpoint } from './qaap-self-repair-outbox-endpoint';
import { QaapSelfRepairReporter } from './qaap-self-repair-reporter';
import { QaapSelfRepairDrainer } from './qaap-self-repair-drainer';
import { QaapProjectMemoryEndpoint } from './qaap-project-memory-endpoint';
import { QaapAgentLimitResumeService } from './qaap-agent-limit-resume-service';
import { QaapDefaultBranchSyncEndpoint } from './qaap-default-branch-sync-endpoint';
import { QaapDefaultBranchSyncPreferenceStore } from './qaap-default-branch-sync-preference-store';
import { QaapDefaultBranchSyncService } from './qaap-default-branch-sync-service';
import { QaapGitPreferencesEndpoint } from './qaap-git-preferences-endpoint';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';
import { QaapFeedbackEndpoint } from './qaap-feedback-endpoint';
import { QaapFeedbackService } from './qaap-feedback-service';
import { QaapFeedbackStore } from './qaap-feedback-store';
import { QaapWorkHubRoutineEndpoint } from './qaap-work-hub-routine-endpoint';
import { QaapAgentThreadsEndpoint } from './qaap-agent-threads-endpoint';
import { QaapAgentThreadsService } from './qaap-agent-threads-service';
import { QaapAgentAutomationsEndpoint } from './qaap-agent-automations-endpoint';
import { QaapWorkHubRoutineRunner } from './qaap-work-hub-routine-runner';
import { QaapWorkHubRoutineScheduler } from './qaap-work-hub-routine-scheduler';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';
import { QaapHostedWorkspaceServer } from './qaap-hosted-workspace-server';
import { QaapRemovedRepositoryCleanup } from './qaap-removed-repository-cleanup';
import { QaapRepositoryRemovalContribution } from '@theia/qaap-shared-core/lib/node/qaap-repository-removal-contribution';
import { bindQaapTenantDiskFileSystemProvider } from './qaap-tenant-disk-file-system-provider';
import { QaapWebsocketAuthListener } from './qaap-websocket-auth-listener';
import { QaapAuthenticatedWsRequestValidator } from './qaap-authenticated-ws-request-validator';
import { QaapControlPlaneRpcGuard } from './qaap-control-plane-rpc-guard';
import { QaapSecurityLogRateLimiter } from './qaap-security-log-rate-limiter';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';
import { QaapMessagingAuthContribution } from './qaap-messaging-auth-contribution';
import { QaapJobEndpoint } from './qaap-job-endpoint';
import { QaapJobRuntime } from './qaap-job-runtime';
import {
    QaapBuiltinJobFunctions,
    QaapJobFunctionContribution,
    QaapJobFunctionRegistry,
} from './qaap-job-function-registry';
import { QaapAgentHealthTracker } from './qaap-agent-health';
import { QAAP_CHAT_TURN_WORKFLOW_ID } from '../common/qaap-chat-turn-workflow';
import { QaapWorkflowPromptRegistry } from '../common/qaap-workflow-prompt-registry';
import { QaapWorkflowRoutingPolicy, parseQaapWorkflowRoutingTable } from '../common/qaap-workflow-routing';
import { QaapWorkflowTemplateRegistry } from '../common/qaap-workflow-template-registry';
import { QaapWorkflowDispatcher } from './qaap-workflow-dispatcher';
import { QaapWorkflowEndpoint } from './qaap-workflow-endpoint';
import { QaapWorkflowJobFunctions } from './qaap-workflow-job-functions';
import { QaapWorkflowRunStore } from './qaap-workflow-run-store';
import {
    QaapWorkflowAgentTurnAdapter,
    QaapWorkflowDeterministicAdapter,
} from './qaap-workflow-runtime-ports';
import { QaapWorkflowService } from './qaap-workflow-service';
import { ProcessManager } from '@theia/process/lib/node';
import { QaapTerminalOwnership, installQaapTerminalOwnership } from './qaap-terminal-ownership';
import { QaapAgentTerminalService } from './qaap-agent-terminal-service';
import { QaapAgentTerminalEndpoint } from './qaap-agent-terminal-endpoint';
import { QaapAgentSecretService } from './qaap-agent-secret-service';
import { QaapAgentSecretEndpoint } from './qaap-agent-secret-endpoint';
import { QaapAgentQuestionEndpoint } from './qaap-agent-question-endpoint';
import { QaapAgentDeviceEndpoint } from './qaap-agent-device-endpoint';
import { QaapDevicesEnablement } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { QaapDevicesPluginEnablement } from './qaap-devices-plugin-enablement';
import { QaapTerminalCwdGuard } from './qaap-terminal-cwd-guard';
import { buildTerminalPromptEnv } from './qaap-terminal-prompt';
import { QaapDockerControlPlaneContribution } from './qaap-docker-control-plane-contribution';
import { QaapTenantActivityContribution } from './qaap-tenant-activity-contribution';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QaapTenantContainerReaper } from './qaap-tenant-container-reaper';
import { QaapTenantHostMemory } from './qaap-tenant-host-memory';
import { QaapTenantBackendImageRefresher } from './qaap-tenant-backend-refresher';
import { QaapTenantRuntimeEndpoint } from './qaap-tenant-runtime-endpoint';
import { QaapTenantUpdateEndpoint } from './qaap-tenant-update-endpoint';
import { QaapFrontendConnectionReleaseEndpoint } from './qaap-frontend-connection-release-endpoint';
import { QaapResumableSocketChannel } from './qaap-resumable-socket-channel';
import { QaapWebsocketFrontendConnectionService } from './qaap-websocket-frontend-connection-service';
import { WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';
import { QaapTenantEgressEndpoint } from './qaap-tenant-egress-endpoint';
import { QaapTenantEgressHostValidator } from './qaap-tenant-egress-host-validator';
import { QaapTenantRuntimeMetrics } from './qaap-tenant-runtime-metrics';
import { QaapTenantRuntimeStore } from './qaap-tenant-runtime-store';
import { QaapTenantBackendProxyContribution } from './qaap-tenant-backend-proxy';
import { QaapFrontendStaticManifest } from './qaap-frontend-static-manifest';
import { QaapTenantPreviewRouteTable } from './qaap-tenant-preview-route-table';
import { QaapDockerDevPreviewUpstreamTunnel } from './qaap-docker-dev-preview-upstream-tunnel';
import { QaapDevPreviewUpstreamTunnel } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-upstream-tunnel';
import { QaapRemoteSshAuditSink } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-audit';
import { QaapRemoteSshEgress, QaapRemoteSshTenantChannel } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-seams';
import { QaapRemoteSshEgressWriter } from './qaap-remote-ssh-egress-writer';
import { QaapRemoteSshTenantChannelImpl } from './qaap-remote-ssh-tenant-channel';
import { QaapObservability } from './qaap-observability';
import { isQaapHostedOrTenantBackendRuntime, isQaapHostedRuntime } from './qaap-docker-control-plane';
import { QaapTenantProcessExecutor } from '@theia/qaap-adapters/lib/common/qaap-tenant-process';
import {
    rememberQaapSharedTheiaConfigDir,
    resolveQaapTenantConfigRoot,
    resolveQaapTenantConfigDir,
    resolveQaapTenantUserRoot,
} from './qaap-tenant-config-scope';
import { filterQaapFrontendEnvironment, isQaapSensitiveEnvKey } from './qaap-env-variables';
import { hangUpAgentTerminal } from './qaap-agent-process-signal';

export default new ContainerModule((bind, _unbind, isBound, rebind, _unbindAsync, onActivation) => {
    // Placeholder resolution for the OpenAI-compatible manager (see qaap-openai-manager-binding.ts).
    bindQaapSecretPlaceholderResolver(bind);
    bind(ConnectionContainerModule).toConstantValue(qaapOpenAiConnectionModule);
    bind(ConnectionContainerModule).toConstantValue(qaapCopilotConnectionModule);
    rebind(ModelSnapshotStore).to(QaapModelSnapshotStore).inSingletonScope();
    // Session check of the HTTP file routes; Theia's own check compares a per-backend cookie (see the class).
    bind(QaapHttpConnectionValidator).toSelf().inSingletonScope();
    rebind(HttpConnectionValidator).toService(QaapHttpConnectionValidator);
    // Confine HTTP file uploads to the caller's workspace (auth + ownership); the upstream
    // NodeFileUploadService is unauthenticated and lets absolute paths through its traversal check.
    bind(QaapNodeFileUploadService).toSelf().inSingletonScope();
    rebind(NodeFileUploadService).toService(QaapNodeFileUploadService);
    // The same for the HTTP file download routes.
    bind(QaapFileDownloadEndpoint).toSelf().inSingletonScope();
    rebind(FileDownloadEndpoint).toService(QaapFileDownloadEndpoint);
    // Terminals merge the full process.env into user shells; drop backend-only secrets from every merge.
    rebind(EnvironmentUtils).to(QaapBackendEnvironmentUtils).inSingletonScope();
    bind(QaapWebsocketAuthRegistry).toSelf().inSingletonScope();
    bind(QaapTerminalOwnership).toSelf().inSingletonScope();
    bind(QaapAgentTerminalService).toSelf().inSingletonScope();
    onActivation<QaapAgentTerminalService>(QaapAgentTerminalService, (ctx, service) => {
        service.setShellServerResolver(() => (ctx.container.isBound(IShellTerminalServer)
            ? ctx.container.get<IShellTerminalServer>(IShellTerminalServer)
            : undefined));
        return service;
    });
    bind(QaapAgentTerminalEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentTerminalEndpoint);
    // Private secret requests: in-memory only (see qaap-agent-secret-service.ts); the approval store reads it.
    bind(QaapAgentSecretService).toSelf().inSingletonScope();
    bind(QaapAgentSecretEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentSecretEndpoint);
    bind(QaapAgentQuestionEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentQuestionEndpoint);
    bind(QaapAgentDeviceEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentDeviceEndpoint);
    // The per-account device plugin switch overrides the qaap-devices default (always on), whichever module loaded first.
    bind(QaapDevicesPluginEnablement).toSelf().inSingletonScope();
    if (isBound(QaapDevicesEnablement)) {
        rebind(QaapDevicesEnablement).toService(QaapDevicesPluginEnablement);
    } else {
        bind(QaapDevicesEnablement).toService(QaapDevicesPluginEnablement);
    }
    bind(QaapTerminalCwdGuard).toSelf().inSingletonScope();
    bind(QaapDockerControlPlaneContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapDockerControlPlaneContribution);
    bind(QaapTenantRuntimeStore).toSelf().inSingletonScope();
    // onStop flushes throttled activity touches to SQLite.
    bind(BackendApplicationContribution).toService(QaapTenantRuntimeStore);
    bind(QaapObservability).toSelf().inSingletonScope();
    // `remote.ssh.*` records of the remote server registry (qaap-remote sits below this package) go to the structured audit log.
    bind(QaapRemoteSshAuditSink).toDynamicValue(({ container }): QaapRemoteSshAuditSink => ({
        record: (event, fields) => container.get(QaapObservability).record(event, fields),
    })).inSingletonScope();
    // qaap-remote sits below this package: it declares the proxy lists and the control plane -> tenant channel it needs, this package owns them.
    bind(QaapRemoteSshEgressWriter).toSelf().inSingletonScope();
    bind(QaapRemoteSshEgress).toService(QaapRemoteSshEgressWriter);
    bind(QaapRemoteSshTenantChannelImpl).toSelf().inSingletonScope();
    bind(QaapRemoteSshTenantChannel).toService(QaapRemoteSshTenantChannelImpl);
    bind(QaapTenantRuntimeMetrics).toSelf().inSingletonScope();
    bind(QaapTenantActivityTracker).toSelf().inSingletonScope();
    bind(QaapTenantActivityContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantActivityContribution);
    bind(QaapTenantBackendImageRefresher).toSelf().inSingletonScope();
    bind(QaapTenantHostMemory).toSelf().inSingletonScope();
    bind(QaapTenantContainerReaper).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantContainerReaper);
    bind(QaapTenantCacheCleaner).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantCacheCleaner);
    bind(QaapServerDiskMonitor).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapServerDiskMonitor);
    bind(QaapOffsiteBackupMonitor).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapOffsiteBackupMonitor);
    bind(QaapTenantRuntimeEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantRuntimeEndpoint);
    bind(QaapTenantUpdateEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantUpdateEndpoint);
    // A reloaded / closed page frees its connection context (plugin host, language servers) at once, not after the
    // 10-min reconnect grace: `pagehide` beacon -> release endpoint -> markForClose closes an already-dropped socket.
    rebind(WebsocketFrontendConnectionService).to(QaapWebsocketFrontendConnectionService).inSingletonScope();
    // Transient, as Theia binds its own channel: one per page.
    bind(QaapResumableSocketChannel).toSelf();
    bind(QaapFrontendConnectionReleaseEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapFrontendConnectionReleaseEndpoint);
    bind(QaapTenantEgressAllowlist).toSelf().inSingletonScope();
    bind(QaapTenantEgressHostValidator).toSelf().inSingletonScope();
    bind(QaapTenantEgressEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantEgressEndpoint);
    bind(QaapTenantPreviewRouteTable).toSelf().inSingletonScope();
    bind(QaapFrontendStaticManifest).toSelf().inSingletonScope();
    bind(QaapTenantBackendProxyContribution).toSelf().inSingletonScope();
    // Dev servers of docker-isolated tenants listen inside their worker; the preview proxy reaches
    // them through a docker-exec bridge. Inert unless QAAP_CLOUD_MODE=docker (see handles()).
    bind(QaapDockerDevPreviewUpstreamTunnel).toSelf().inSingletonScope();
    bind(QaapDevPreviewUpstreamTunnel).toService(QaapDockerDevPreviewUpstreamTunnel);
    bind(BackendApplicationContribution).toService(QaapTenantBackendProxyContribution);
    bind(QaapWebsocketAuthListener).toSelf().inSingletonScope();
    bind(MessagingListenerContribution).toService(QaapWebsocketAuthListener);
    // Hosted runtimes refuse the Theia Socket.IO handshake of an unauthenticated caller.
    bind(QaapSecurityLogRateLimiter).toSelf().inSingletonScope();
    bind(QaapAuthenticatedWsRequestValidator).toSelf().inSingletonScope();
    bind(WsRequestValidatorContribution).toService(QaapAuthenticatedWsRequestValidator);
    // Hosted control planes never serve Theia RPC themselves: that runs in per-tenant backends.
    bind(QaapControlPlaneRpcGuard).toSelf().inSingletonScope();
    bind(WsRequestValidatorContribution).toService(QaapControlPlaneRpcGuard);
    bind(QaapMessagingAuthContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapMessagingAuthContribution);
    onActivation<ProcessManager>(ProcessManager, (ctx, processManager) => {
        const agentTerminals = ctx.container.get(QaapAgentTerminalService);
        installQaapTerminalOwnership(
            processManager,
            ctx.container.get(QaapTerminalOwnership),
            () => ctx.container.get(QaapWebsocketAuthRegistry).getCurrentLogin(),
            (managedProcess, ownerLogin, id) => agentTerminals.trackManagedProcess(managedProcess, ownerLogin, id),
        );
        return processManager;
    });
    onActivation<EnvVariablesServer>(EnvVariablesServer, (ctx, environments) => {
        const registry = ctx.container.get(QaapWebsocketAuthRegistry);
        const originalGetConfigDirUri = environments.getConfigDirUri.bind(environments);
        const originalGetHomeDirUri = environments.getHomeDirUri.bind(environments);
        const originalGetVariables = environments.getVariables.bind(environments);
        const originalGetValue = environments.getValue.bind(environments);
        environments.getConfigDirUri = async (): Promise<string> => {
            const baseConfigDirUri = await originalGetConfigDirUri();
            rememberQaapSharedTheiaConfigDir(baseConfigDirUri);
            const ownerLogin = registry.getCurrentLogin();
            if (!isQaapHostedRuntime(process.env)) {
                return baseConfigDirUri;
            }
            const tenantConfigDir = resolveQaapTenantConfigDir(ownerLogin || QAAP_ANONYMOUS_USER_LOGIN);
            await fs.mkdir(tenantConfigDir, { recursive: true, mode: 0o700 });
            if (process.platform !== 'win32') {
                await fs.chmod(tenantConfigDir, 0o700);
            }
            return FileUri.create(tenantConfigDir).toString();
        };
        environments.getHomeDirUri = async (): Promise<string> => {
            const baseHomeDirUri = await originalGetHomeDirUri();
            if (!isQaapHostedRuntime(process.env)) {
                return baseHomeDirUri;
            }
            const ownerLogin = registry.getCurrentLogin() || QAAP_ANONYMOUS_USER_LOGIN;
            const tenantHome = resolveQaapTenantUserRoot(ownerLogin);
            await fs.mkdir(tenantHome, { recursive: true, mode: 0o700 });
            if (process.platform !== 'win32') {
                await fs.chmod(tenantHome, 0o700);
            }
            return FileUri.create(tenantHome).toString();
        };
        environments.getVariables = async () => {
            const variables = await originalGetVariables();
            return isQaapHostedRuntime(process.env) ? filterQaapFrontendEnvironment(variables) : variables;
        };
        environments.getValue = async key => {
            if (isQaapHostedRuntime(process.env) && key === 'QAAP_TENANT_CONFIG_ROOT') {
                return { value: resolveQaapTenantConfigRoot() };
            }
            if (isQaapHostedRuntime(process.env) && isQaapSensitiveEnvKey(key)) {
                return undefined;
            }
            return originalGetValue(key);
        };
        return environments;
    });
    // Guard the browser-reachable provider: `FileSystemProvider` is what the remote filesystem
    // RPC server injects. `DiskFileSystemProvider` stays upstream's transient, unguarded instance:
    // its only direct consumer is the backend's own preference storage (backend config dir, never
    // a browser-supplied URI), which runs at boot without any tenant login and disposes its
    // provider on dispose — routing it through the tenant guard made the boot-time
    // `watch` of backend-settings.json throw an uncaught "Forbidden workspace path".
    bindQaapTenantDiskFileSystemProvider(bind, rebind);
    bind(QaapHostedWorkspaceServer).toSelf().inSingletonScope();
    rebind(DefaultWorkspaceServer).toService(QaapHostedWorkspaceServer);
    rebind(WorkspaceServer).toService(QaapHostedWorkspaceServer);
    bind(QaapCloudWorkspaceStore).toSelf().inSingletonScope();
    bind(QaapDockerOrchestrator).toSelf().inSingletonScope();
    bind(QaapTenantRuntimeStartupContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTenantRuntimeStartupContribution);
    bind(QaapCloudOrchestrator).toSelf().inSingletonScope();
    bind(QaapDeployRunner).toSelf().inSingletonScope();
    bind(QaapPushSubscriptionStore).toSelf().inSingletonScope();
    bind(QaapPushPreferencesStore).toSelf().inSingletonScope();
    bind(QaapWebPushService).toSelf().inSingletonScope();
    bind(QaapAgentAttentionPushService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentAttentionPushService);
    bind(QaapPushOutbox).toSelf().inSingletonScope();
    bind(QaapPushOutboxEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPushOutboxEndpoint);
    bind(QaapPushDrainer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPushDrainer);
    // "Qaap repair": failures on Qaap's side are queued here and filed as issues in Qaap's repository by the drainer,
    // which runs only where the GitHub credentials live (control plane or a single backend; QAAP_SELF_REPAIR_REPO).
    bind(QaapSelfRepairOutbox).toSelf().inSingletonScope();
    bind(QaapSelfRepairOutboxEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapSelfRepairOutboxEndpoint);
    bind(QaapSelfRepairReporter).toSelf().inSingletonScope();
    bind(QaapSelfRepairDrainer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapSelfRepairDrainer);
    bind(QaapPreviewShareStore).toSelf().inSingletonScope();
    bind(QaapDevcontainerResolver).toSelf().inSingletonScope();
    bind(QaapTaskSandboxService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTaskSandboxService);
    // The dev-preview endpoint tells the owner's own sandbox forwarder from a foreign port holder.
    bind(QaapDevPreviewForwardedPorts).toService(QaapTaskSandboxService);
    // Production path (doc/qaap-task-sandbox.md): the broker runs on the control plane, its client in tenant backends.
    bind(QaapTaskSandboxBroker).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTaskSandboxBroker);
    bind(QaapTaskSandboxBrokerClient).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTaskSandboxBrokerClient);
    bind(QaapTenantSpawnService).toSelf().inSingletonScope();
    bind(QaapTenantProcessExecutor).toService(QaapTenantSpawnService);
    bind(QaapWorkspaceDirectoryAccessService).toSelf().inSingletonScope();
    bind(QaapWorkspaceDirectoryAccess).toService(QaapWorkspaceDirectoryAccessService);
    bindRootContributionProvider(bind, QaapJobFunctionContribution);
    bind(QaapJobFunctionRegistry).toSelf().inSingletonScope();
    bind(QaapBuiltinJobFunctions).toSelf().inSingletonScope();
    bind(QaapJobFunctionContribution).toService(QaapBuiltinJobFunctions);
    bind(QaapWorkflowJobFunctions).toSelf().inSingletonScope();
    bind(QaapJobFunctionContribution).toService(QaapWorkflowJobFunctions);
    bind(QaapJobRuntime).toSelf().inSingletonScope();
    bind(QaapJobEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapJobEndpoint);

    // Dynamic Workflows (ADR-001). Inert until a run is started: the service only reacts to
    // terminal events for tasks and jobs that belong to a workflow run.
    bind(QaapAgentHealthTracker).toSelf().inSingletonScope();
    bind(QaapWorkflowPromptRegistry).toSelf().inSingletonScope();
    bind(QaapWorkflowRoutingPolicy).toDynamicValue(
        () => new QaapWorkflowRoutingPolicy(parseQaapWorkflowRoutingTable(process.env.QAAP_WORKFLOW_AGENT_ROUTES)),
    ).inSingletonScope();
    bind(QaapWorkflowRunStore).toSelf().inSingletonScope();
    bind(QaapWorkflowAgentTurnAdapter).toSelf().inSingletonScope();
    bind(QaapWorkflowDeterministicAdapter).toSelf().inSingletonScope();
    bind(QaapWorkflowDispatcher).toDynamicValue(({ container }) => new QaapWorkflowDispatcher(
        container.get(QaapWorkflowRunStore),
        {
            agent: container.get(QaapWorkflowAgentTurnAdapter),
            deterministic: container.get(QaapWorkflowDeterministicAdapter),
        },
        // Chat-turn runs (ADR-002) are reconciled and settled by the conversation store; the
        // template-workflow dispatcher must never spawn, interrupt or expire them.
        record => record.def.id !== QAAP_CHAT_TURN_WORKFLOW_ID,
    )).inSingletonScope();
    bind(QaapWorkflowTemplateRegistry).toSelf().inSingletonScope();
    bind(QaapWorkflowService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapWorkflowService);
    bind(QaapWorkflowEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapWorkflowEndpoint);
    bind(QaapPreviewSupervisor).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPreviewSupervisor);
    bind(QaapPreviewRestoreStore).toSelf().inSingletonScope();
    bind(QaapPreviewRestoreService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPreviewRestoreService);
    bind(QaapTerminalSessionStore).toSelf().inSingletonScope();
    bind(QaapPreviewShareProxyContribution).toSelf().inSingletonScope();
    bind(QaapCloudWorkspaceEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapCloudWorkspaceEndpoint);
    bind(BackendApplicationContribution).toService(QaapPreviewShareProxyContribution);
    bind(QaapHarnessEnvSecretStore).toSelf().inSingletonScope();
    bind(QaapAgentTaskRunner).toSelf().inSingletonScope();
    bind(QaapHarnessFlagProbe).toSelf().inSingletonScope();
    bind(QaapAgentPluginInjection).toSelf().inSingletonScope();
    bind(QaapAgentStorageHealthCheck).toSelf().inSingletonScope();
    bind(QaapHealthCheckContribution).toService(QaapAgentStorageHealthCheck);
    bind(QaapConversationStorageHealthCheck).toSelf().inSingletonScope();
    bind(QaapHealthCheckContribution).toService(QaapConversationStorageHealthCheck);
    bind(QaapAgentCliUpdateService).toSelf().inSingletonScope();
    bind(QaapHarnessSignOutService).toSelf().inSingletonScope();
    bind(QaapWorktreeGcContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapWorktreeGcContribution);
    bind(QaapStandaloneTaskModelFallback).toSelf().inSingletonScope();
    bind(QaapAgentTaskEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentTaskEndpoint);
    bind(QaapUserAiSettingsEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserAiSettingsEndpoint);
    bind(QaapBillingStore).toSelf().inSingletonScope();
    bind(QaapBillingQuotaService).toSelf().inSingletonScope();
    bind(QaapBillingQuota).toService(QaapBillingQuotaService);
    bind(QaapBillingEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapBillingEndpoint);
    bind(QaapProjectResourcesStore).toSelf().inSingletonScope();
    bind(QaapTenantResourceSizing).toSelf().inSingletonScope();
    bind(QaapTenantStorageQuotaService).toSelf().inSingletonScope();
    bind(QaapProjectResourcesEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapProjectResourcesEndpoint);
    bind(QaapUsageScanner).toSelf().inSingletonScope();
    bind(QaapUsageScanTargetResolver).toSelf().inSingletonScope();
    bind(QaapUsageScannerRegistry).toSelf().inSingletonScope();
    bind(QaapUsageLimitsService).toSelf().inSingletonScope();
    bind(QaapUsageEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUsageEndpoint);
    bind(QaapAgentConversationStore).toSelf().inSingletonScope();
    // onStop flushes pending conversation rows to SQLite and stops the sweep.
    bind(BackendApplicationContribution).toService(QaapAgentConversationStore);
    // A removed clone's conversations, terminal sessions and recent workspaces must not list it again.
    bind(QaapRemovedRepositoryCleanup).toSelf().inSingletonScope();
    bind(QaapRepositoryRemovalContribution).toService(QaapRemovedRepositoryCleanup);
    // Headless server-side visual evidence — subscribes to the store on startup, so it must be
    // instantiated eagerly via the contribution provider (singletons are otherwise lazy).
    bind(QaapHeadlessVisualCaptureService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapHeadlessVisualCaptureService);
    bind(QaapConversationWorktreeService).toSelf().inSingletonScope();
    // "Until done" goal loops: registers its turn hook on the store at construction, and sweeps
    // budgets from onStart — eager via the contribution provider.
    bind(QaapAgentGoalLoopRunner).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentGoalLoopRunner);
    // Task → PR with evidence (doc/qaap-task-to-pr.md): subscribes to the store at construction,
    // so it is eager via the contribution provider. `QAAP_TASK_PR=0` turns it off.
    bind(QaapTaskPullRequestConsentStore).toSelf().inSingletonScope();
    bind(QaapTaskPullRequestService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTaskPullRequestService);
    bind(QaapPullRequestWatchService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPullRequestWatchService);
    bind(QaapAgentLimitResumeService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentLimitResumeService);
    bind(QaapTaskPlanFanOutService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTaskPlanFanOutService);
    // Tasks started from GitHub issues (doc/qaap-external-task-inputs.md), behind QAAP_EXTERNAL_TASKS_GITHUB.
    bind(QaapExternalTaskStore).toSelf().inSingletonScope();
    bind(QaapGithubExternalTaskSource).toSelf().inSingletonScope();
    bind(QaapExternalTaskLauncher).toSelf().inSingletonScope();
    bind(QaapExternalTaskIntake).toSelf().inSingletonScope();
    bind(QaapGithubWebhookListener).toService(QaapExternalTaskIntake);
    bind(QaapExternalTaskNotifier).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapExternalTaskNotifier);
    bind(QaapExternalTaskEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapExternalTaskEndpoint);
    bind(QaapAgentConversationEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentConversationEndpoint);
    // Composer attachments kept outside projects (per owner, read-only for the agent).
    bind(QaapAgentAttachmentStore).toSelf().inSingletonScope();
    bind(QaapAgentAttachmentEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentAttachmentEndpoint);
    // Per-user read marks behind the Work Hub unread dot (shared by every device of the user).
    bind(QaapConversationReadMarkStore).toSelf().inSingletonScope();
    bind(QaapAgentLastTurnStore).toSelf().inSingletonScope();
    bind(QaapAgentSessionAttestationStore).toSelf().inSingletonScope();
    bind(QaapConversationReadMarkEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapConversationReadMarkEndpoint);
    bind(QaapUserComposerPreferencesStore).toSelf().inSingletonScope();
    bind(QaapUserComposerPreferencesEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserComposerPreferencesEndpoint);
    bind(QaapAgentApprovalStore).toSelf().inSingletonScope();
    bind(QaapToolGateService).toSelf().inSingletonScope();
    bind(QaapToolGateTokenService).toSelf().inSingletonScope();
    bind(QaapToolGateAskBroker).toSelf().inSingletonScope();
    bind(QaapToolGateEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapToolGateEndpoint);
    // Agent delegation (qaaq_* MCP tools): routes answer 404 unless QAAP_AGENT_DELEGATION is on.
    bind(QaapAgentDelegationService).toSelf().inSingletonScope();
    bind(QaapAgentDelegationEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentDelegationEndpoint);
    // Agent preview tools (doc/qaap-agent-preview-tools-design.md): routes answer 404 unless QAAP_PREVIEW_SERVICE /
    // QAAP_AGENT_PREVIEW_TOOLS is on; the service only arms its idle reaper when enabled.
    bind(QaapPreviewPageInspector).toSelf().inSingletonScope();
    bind(QaapAgentPreviewLiveBroker).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentPreviewLiveBroker);
    bindRootContributionProvider(bind, QaapBrowserDriver);
    bind(QaapBuiltinBrowserDriver).toSelf().inSingletonScope();
    bind(QaapBrowserDriver).toService(QaapBuiltinBrowserDriver);
    bind(QaapBrowserDriverRegistry).toSelf().inSingletonScope();
    bind(QaapAgentPreviewService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentPreviewService);
    bind(QaapAgentPreviewEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentPreviewEndpoint);
    // Agent office tools (Office viewers): routes answer 404 unless QAAP_PLUGINS and QAAP_AGENT_OFFICE_TOOLS allow them.
    bind(QaapAgentOfficeEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentOfficeEndpoint);
    // Sealed agent git CLI (`qaaq-git push` / `qaaq-git pr create`): GitHub tokens stay on the backend.
    bind(QaapAgentGitEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentGitEndpoint);
    bind(QaapAgentBackgroundJobService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentBackgroundJobService);
    bind(QaapAgentBgEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentBgEndpoint);
    bind(QaapAgentApprovalEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentApprovalEndpoint);
    // Qaap-level agent lifecycle hooks + workspace trust review (doc/qaap-agent-hooks.md).
    bind(QaapAgentHookConfigLoader).toSelf().inSingletonScope();
    bind(QaapAgentHookTrustStore).toSelf().inSingletonScope();
    bind(QaapAgentHookProcessRunner).toSelf().inSingletonScope();
    bind(QaapAgentHookService).toSelf().inSingletonScope();
    bind(QaapAgentHookEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentHookEndpoint);
    // Per-project "Do you trust the files in this folder?" decision feeding the {trust_flags} template variable.
    bind(QaapProjectFolderTrustStore).toSelf().inSingletonScope();
    bind(QaapProjectFolderTrustEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapProjectFolderTrustEndpoint);
    bind(QaapAgentLoginCallbackEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentLoginCallbackEndpoint);
    // Desktop ↔ cloud handoff, step 1: linking a desktop app to the account (QAAP_CLOUD_HANDOFF, control plane only).
    bind(QaapHandoffLinkEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapHandoffLinkEndpoint);
    // Steps 2–3: moving conversations between the desktop and the cloud (control plane forwards, tenant serves).
    bind(QaapHandoffConversationService).toSelf().inSingletonScope();
    bind(QaapHandoffDeviceBroker).toSelf().inSingletonScope();
    bind(QaapHandoffConversationEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapHandoffConversationEndpoint);
    // Desktop side (desktop runtime only, 404 elsewhere): the link token stays in Electron main (bridge transport).
    bind(QaapCloudHandoffBridgeTransport).toSelf().inSingletonScope();
    bind(QaapCloudHandoffTransport).toService(QaapCloudHandoffBridgeTransport);
    bind(QaapCloudHandoffDesktopClient).toSelf().inSingletonScope();
    bind(QaapDeviceHandoffService).toSelf().inSingletonScope();
    bind(QaapDeviceRequestPoller).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapDeviceRequestPoller);
    bind(QaapRemoteControlService).toSelf().inSingletonScope();
    bind(QaapRemoteLivePublisher).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapRemoteLivePublisher);
    // Desktop runtime only: the number of running local agent turns, for caffeinate and restart-on-update (no handoff flag needed).
    bind(QaapAgentTurnsReporter).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentTurnsReporter);
    bind(QaapAutoCloudHandoffSettingsStore).toSelf().inSingletonScope();
    bind(QaapAutoCloudHandoffService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAutoCloudHandoffService);
    bind(QaapLocalHandoffEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapLocalHandoffEndpoint);
    // User MCP gateway: a root singleton (one per backend, i.e. one per tenant in production), not per frontend connection.
    bind(QaapUserMcpRegistry).toDynamicValue(() => new QaapUserMcpRegistry()).inSingletonScope();
    bind(QaapUserMcpGateway).toDynamicValue(({ container }) => new QaapUserMcpGateway({
        registry: container.get(QaapUserMcpRegistry),
        callbackService: container.get(MCPOAuthCallbackService),
        ...(container.isBound(MCPOAuthCallbackEndpoint) ? { callbackEndpoint: container.get<MCPOAuthCallbackEndpoint>(MCPOAuthCallbackEndpoint) } : {}),
    })).inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserMcpGateway);
    bind(QaapUserMcpSettingsMigration).toDynamicValue(({ container }) => new QaapUserMcpSettingsMigration({
        registry: container.get(QaapUserMcpRegistry),
        // Marketplace plugins are installed and removed through the preference by the composer: they stay there.
        keepNames: new Set(QAAP_MCP_MARKETPLACE_PLUGINS.map(plugin => plugin.slug)),
    })).inSingletonScope();
    bind(QaapUserMcpEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserMcpEndpoint);
    // Settings → Environment variables: store, the spawn-time injection seam and the REST routes.
    bind(QaapEnvVarStore).toSelf().inSingletonScope();
    bind(QaapEnvVarInjection).toSelf().inSingletonScope();
    bind(QaapEnvVarEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapEnvVarEndpoint);
    // The user's MCP tools for agent turns (toolset `user`): the per-turn snapshot and policy, and the shim's HTTP door.
    bind(QaapUserMcpAgentService).toSelf().inSingletonScope();
    bind(QaapUserMcpAgentEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserMcpAgentEndpoint);
    bind(QaapAgentPostToolUseHookBridge).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentPostToolUseHookBridge);
    bind(QaapWorkHubRoutineStore).toSelf().inSingletonScope();
    bind(QaapWorkHubRoutineRunner).toSelf().inSingletonScope();
    bind(QaapWorkHubRoutineScheduler).toSelf().inSingletonScope();
    // Eagerly instantiated (via the BackendApplicationContribution provider): its @postConstruct starts the minute
    // tick that fires due routines. Nothing else injects it, so without this scheduled automations never ran.
    bind(BackendApplicationContribution).toService(QaapWorkHubRoutineScheduler);
    bind(QaapDefaultBranchSyncPreferenceStore).toSelf().inSingletonScope();
    bind(QaapDefaultBranchSyncService).toSelf().inSingletonScope();
    bind(QaapProjectMemoryEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapProjectMemoryEndpoint);
    bind(QaapDefaultBranchSyncEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapDefaultBranchSyncEndpoint);
    bind(QaapGitPreferencesStore).toSelf().inSingletonScope();
    bind(QaapGitPreferencesEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapGitPreferencesEndpoint);
    bind(QaapFeedbackStore).toSelf().inSingletonScope();
    bind(QaapFeedbackService).toSelf().inSingletonScope();
    bind(QaapFeedbackEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapFeedbackEndpoint);
    bind(QaapWorkHubRoutineEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapWorkHubRoutineEndpoint);
    bind(QaapAgentAutomationsEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentAutomationsEndpoint);
    bind(QaapAgentThreadsService).toSelf().inSingletonScope();
    bind(QaapAgentThreadsEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapAgentThreadsEndpoint);
    bind(QaapResearchStore).toSelf().inSingletonScope();
    bind(QaapResearchRunner).toSelf().inSingletonScope();
    // Eagerly instantiated (via the BackendApplicationContribution provider) so its @postConstruct
    // reconciliation resumes any goal left `running` on disk BEFORE the first HTTP request —
    // mirrors QaapHeadlessVisualCaptureService, the other postConstruct-only eager singleton here.
    bind(BackendApplicationContribution).toService(QaapResearchRunner);
    bind(QaapResearchEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapResearchEndpoint);
    // Inject the `qaap-task` helper env (PATH prefix, token, API URL) into every interactive
    // shell so users can call `qaap-task` from the Terminal tab — not just background-task
    // subprocesses, which already get it via QaapAgentTaskRunner.buildChildEnv.
    //
    // We patch the existing IShellTerminalServer instance rather than rebinding so the original
    // dispatching-client wiring (set up via a closure in @theia/terminal's onActivation) stays
    // intact.
    onActivation<IShellTerminalServer>(IShellTerminalServer, (ctx, server) => {
        const taskRunner = ctx.container.get(QaapAgentTaskRunner);
        const tenantSpawn = ctx.container.get(QaapTenantSpawnService);
        const registry = ctx.container.get(QaapWebsocketAuthRegistry);
        const cwdGuard = ctx.container.get(QaapTerminalCwdGuard);
        const agentTerminals = ctx.container.get(QaapAgentTerminalService);
        const shellServer = server as IShellTerminalServer & {
            collections: MultiKeyMap<string, unknown>;
            applyToProcessEnvironment(cwdUri: URI, env: { [key: string]: string | null }): void;
        };
        const sharedCollections = shellServer.collections;
        const tenantCollections = new Map<string, MultiKeyMap<string, unknown>>();
        const currentCollections = (): MultiKeyMap<string, unknown> => {
            if (!isQaapHostedRuntime(process.env)) {
                return sharedCollections;
            }
            const owner = registry.getCurrentLogin()?.trim().toLowerCase();
            if (!owner) {
                throw new Error('Tenant terminal environment requires an authenticated owner.');
            }
            let collections = tenantCollections.get(owner);
            if (!collections) {
                collections = new MultiKeyMap<string, unknown>(2);
                tenantCollections.set(owner, collections);
            }
            return collections;
        };
        const withTenantCollections = <T>(callback: () => T): T => {
            const previous = shellServer.collections;
            shellServer.collections = currentCollections();
            try {
                return callback();
            } finally {
                shellServer.collections = previous;
            }
        };
        // ShellTerminalServer stores extension environment mutators in one process-global
        // MultiKeyMap. Swap that map only for the synchronous upstream method bodies, so one
        // tenant cannot inject variables into another tenant's terminal. The RPC auth patcher
        // establishes the owner context before any of these methods run.
        const originalApplyToProcessEnvironment = shellServer.applyToProcessEnvironment.bind(shellServer);
        shellServer.applyToProcessEnvironment = (cwdUri, env) =>
            withTenantCollections(() => originalApplyToProcessEnvironment(cwdUri, env));
        const originalSetCollection = shellServer.setCollection.bind(shellServer);
        shellServer.setCollection = (...args) => withTenantCollections(() => originalSetCollection(...args));
        const originalDeleteCollection = shellServer.deleteCollection.bind(shellServer);
        shellServer.deleteCollection = (...args) => withTenantCollections(() => originalDeleteCollection(...args));
        const originalRestorePersisted = shellServer.restorePersisted.bind(shellServer);
        shellServer.restorePersisted = (...args) => withTenantCollections(() => originalRestorePersisted(...args));
        const originalGetEnvVarCollections = shellServer.getEnvVarCollections.bind(shellServer);
        shellServer.getEnvVarCollections = (...args) => withTenantCollections(() => originalGetEnvVarCollections(...args));
        const originalGetEnvVarCollectionDescriptions = shellServer.getEnvVarCollectionDescriptionsByExtension.bind(shellServer);
        shellServer.getEnvVarCollectionDescriptionsByExtension = (...args) =>
            withTenantCollections(() => originalGetEnvVarCollectionDescriptions(...args));
        // The uid each terminal's shell runs as, so closing it can hang it up as that uid (see hangUpAgentTerminal).
        const terminalIdentities = new Map<number, { uid?: number; gid?: number }>();
        const processManager = (server as unknown as { processManager?: { get(id: number): { pid?: number } | undefined } }).processManager;
        const originalClose = server.close.bind(server);
        server.close = async (id: number) => {
            const pid = processManager?.get(id)?.pid;
            const identity = terminalIdentities.get(id);
            terminalIdentities.delete(id);
            await originalClose(id);
            if (identity?.uid !== undefined) {
                hangUpAgentTerminal(pid, { uid: identity.uid, gid: identity.gid });
            }
        };
        const originalCreate = server.create.bind(server);
        server.create = async (options: IShellTerminalServerOptions) => {
            // Placement is a backend control input: take it out of the env before anything copies the
            // env, so it never reaches the shell. Only the exact value `tenant` is honoured.
            const requestedPlacement = takeQaapTerminalPlacement(options.env);
            // S2: the rootURI comes from the browser and decides which tenant the shell runs as
            // (uid / worker container below). In hosted mode (tenant backends included) it must
            // belong to the caller.
            const cwd = isQaapHostedOrTenantBackendRuntime(process.env)
                ? cwdGuard.resolveHostedTerminalCwd(options.rootURI ? getRootPath(options.rootURI) : undefined, registry.getCurrentLogin())
                : normalizeIsolationPath(getRootPath(options.rootURI));
            if (options.strictEnv !== true) {
                // Under a PTY, corepack's interactive download prompt blocks stdin forever (no
                // packageManager pin ⇒ latest-resolve too); explicit incoming env still wins below.
                options.env = {
                    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
                    COREPACK_DEFAULT_TO_LATEST: '0',
                    ...(options.env ?? {}),
                };
                // Seed PATH from process.env so the helper-bin prefix builds on top of it.
                // mergeProcessEnv (called inside super.create) keeps options.env entries over
                // process.env, so anything we set here survives.
                const seeded: NodeJS.ProcessEnv = { PATH: process.env.PATH };
                for (const [key, value] of Object.entries(options.env ?? {})) {
                    if (value !== undefined && value !== null) {
                        seeded[key] = value;
                    }
                }
                if (taskRunner.applyHelperEnv(seeded, undefined, undefined, undefined, cwd)) {
                    options.env = {
                        ...(options.env ?? {}),
                        PATH: seeded.PATH ?? null,
                        QAAP_TASK_TOKEN: seeded.QAAP_TASK_TOKEN ?? null,
                        QAAP_TASK_API_URL: seeded.QAAP_TASK_API_URL ?? null,
                    };
                }
            }
            // SEC-1: the interactive terminal shell runs as the backend uid (root in prod), bypassing
            // the agent's uid drop — a user could read/write another tenant's code from the Terminal
            // tab. Rewrite the shell to run under the tenant uid via `setpriv --clear-groups` (the pty
            // execs setpriv, which execs the shell in the same TTY — signals/resize are preserved), and
            // point HOME/USER at the tenant home. No-op when uid-per-user is off / not root / cwd is
            // outside a tenant tree; throws (failing the terminal open) rather than leaking a root shell.
            //
            // Windows browsers often send FileUri.fsPath as "/\workspace\repos\..." — normalize and
            // rewrite rootURI so ShellProcess.getRootPath also gets a real Linux cwd for the PTY.
            options.rootURI = FileUri.create(cwd).toString(true);
            const shell = options.shell || ShellProcess.getShellExecutablePath();
            const shellArgs = options.args === undefined
                ? ShellProcess.getShellExecutableArgs()
                : (Array.isArray(options.args) ? options.args : parseArgs(options.args));
            if (options.strictEnv !== true) {
                // Short prompt for interactive shells: no user, host or container id in PS1. The caller's
                // explicit env still wins, and managed `-c` commands get nothing (see buildTerminalPromptEnv).
                options.env = { ...buildTerminalPromptEnv({ shellPath: shell, shellArgs, cwd }), ...(options.env ?? {}) };
            }
            if (options.strictEnv !== true) {
                // Settings → Environment variables: the owner's `all` + this project's variables, underneath the
                // env the terminal was explicitly opened with (and the helper env set above), which wins.
                options.env = await ctx.container.get(QaapEnvVarInjection).mergeTerminalEnv(options.env, registry.getCurrentLogin(), cwd);
            }
            const tenantEnvironment: NodeJS.ProcessEnv = {};
            for (const [key, value] of Object.entries(options.env ?? {})) {
                if (value !== undefined && value !== null) {
                    tenantEnvironment[key] = value;
                }
            }
            // TerminalServer.create is async even though the shell wrapper itself is synchronous.
            // Await the same lifecycle gate used by agents so a terminal is also a valid cold-start
            // entry point after the reaper stopped or destroyed the worker.
            await tenantSpawn.prepareTenantIsolationAsync(cwd);
            const wrapped = tenantSpawn.wrapShellForTenant(cwd, shell, shellArgs, tenantEnvironment,
                requestedPlacement === 'tenant' ? { placement: 'tenant' } : undefined);
            options.shell = wrapped.file;
            options.args = wrapped.args;
            const homeOverlay = tenantSpawn.tenantHomeEnvOverlay(cwd);
            if (Object.keys(homeOverlay).length > 0) {
                options.env = { ...(options.env ?? {}), ...homeOverlay };
            }
            const terminalId = await originalCreate(options);
            const identity = tenantSpawn.resolveSpawnIdentity(cwd);
            if (terminalId >= 0) {
                if (identity.uid !== undefined) {
                    terminalIdentities.set(terminalId, identity);
                }
                agentTerminals.recordMetadata(terminalId, {
                    ownerLogin: registry.getCurrentLogin(),
                    cwd,
                });
            }
            return terminalId;
        };
        agentTerminals.attachShellServer(server);
        return server;
    });
});
