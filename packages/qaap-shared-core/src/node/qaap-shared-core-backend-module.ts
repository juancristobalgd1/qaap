// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { bindRootContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { CliManager } from '@theia/core/lib/node/cli';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';
import { QaapBackgroundWorkGate } from './qaap-background-work-gate';
import { QaapConnectionCloseContribution } from './qaap-connection-close-contribution';
import { QaapClientErrorEndpoint } from './qaap-client-error-endpoint';
import { QaapDiskSpaceEndpoint } from './qaap-disk-space-endpoint';
import { QaapFrameCheckEndpoint } from './qaap-frame-check-endpoint';
import { QaapApiRateLimitContribution } from './qaap-api-rate-limit';
import { QaapDevPreviewEndpoint } from './qaap-dev-preview-endpoint';
import { QaapDevPreviewPortRegistry } from './qaap-dev-preview-port-registry';
import { QaapGithubAuthGuard } from './qaap-github-auth-guard';
import { QaapGithubInboxEndpoint } from './qaap-github-inbox-endpoint';
import { QaapGithubInboxHub } from './qaap-github-inbox-hub';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';
import { QaapHealthCheckContribution } from './qaap-health-check-contribution';
import { QaapMissingCloneRecovery } from './qaap-missing-clone-recovery';
import { QaapGithubWorkspaceJobRegistry } from './qaap-github-workspace-jobs';
import { QaapHostedGitFetch } from './qaap-hosted-git-fetch';
import { QaapHostedGitPush } from './qaap-hosted-git-push';
import { QaapHostedWorktreeRegistry } from './qaap-hosted-worktree-registry';
import { QaapHostedProjectResolver } from './qaap-hosted-project-resolver';
import { QaapGithubOwnerTokenCache } from './qaap-github-owner-token-cache';
import { QaapGithubMcpCredentialResolver } from './qaap-github-mcp-credential-resolver';
import { QaapDesktopGithubSignOutStore } from './qaap-desktop-github-sign-out-store';
import { QaapGithubDesktopCredentialSession } from './qaap-github-desktop-credential-session';
import { QaapApiTokenEndpoint } from './qaap-api-token-endpoint';
import { QaapApiTokenStore } from './qaap-api-token-store';
import { QaapHandoffLinkPage } from './qaap-handoff-link-page';
import { QaapHandoffLinkStore } from './qaap-handoff-link-store';
import { QaapGithubSessionIdentityBackfill } from './qaap-github-session-identity-backfill';
import { QaapGithubSessionStore } from './qaap-github-session-store';
import { QaapGithubWebhookListener } from './qaap-github-webhook-listener';
import { QaapLegacyGitCredentialCleanup } from './qaap-legacy-git-credential-cleanup';
import { QaapProjectSessionStore } from './qaap-project-session-store';
import { QaapProductionBootGuardContribution } from './qaap-production-boot-guard';
import { QaapRawWebSocketUpgradeGate } from './qaap-raw-websocket-upgrade-gate';
import { QaapRepositoryRemovalContribution } from './qaap-repository-removal-contribution';
import { QaapStaticFilePreviewService } from './qaap-static-file-preview-service';
import { QaapWriterLockCliManager } from './qaap-writer-lock-cli-manager';

export default new ContainerModule((bind, unbind, isBound, rebind) => {
    // Pre-warmed handoff: take the single-writer lock (when QAAP_WRITER_LOCK_FILE is set) before any contribution resolves.
    rebind(CliManager).to(QaapWriterLockCliManager).inSingletonScope();
    bind(QaapBackendLifecycle).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapBackendLifecycle);
    bind(QaapBackgroundWorkGate).toSelf().inSingletonScope();
    bind(QaapConnectionCloseContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapConnectionCloseContribution);
    bind(QaapProductionBootGuardContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapProductionBootGuardContribution);
    bind(QaapGithubSessionStore).toSelf().inSingletonScope();
    bind(QaapGithubSessionIdentityBackfill).toSelf().inSingletonScope();
    bind(QaapApiTokenStore).toSelf().inSingletonScope();
    bind(QaapHandoffLinkStore).toSelf().inSingletonScope();
    bind(QaapHandoffLinkPage).toSelf().inSingletonScope();
    bind(QaapApiTokenEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapApiTokenEndpoint);
    bind(QaapLegacyGitCredentialCleanup).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapLegacyGitCredentialCleanup);
    bind(QaapGithubAuthGuard).toSelf().inSingletonScope();
    // Theia's WebSocket validators in front of the raw upgrade listeners of the agent streams and the dev-preview proxy.
    bind(QaapRawWebSocketUpgradeGate).toSelf().inSingletonScope();
    bind(QaapGithubInboxHub).toSelf().inSingletonScope();
    bind(QaapGithubInboxEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapGithubInboxEndpoint);
    bindRootContributionProvider(bind, QaapGithubWebhookListener);
    bind(QaapProjectSessionStore).toSelf().inSingletonScope();
    bindRootContributionProvider(bind, QaapRepositoryRemovalContribution);
    bindRootContributionProvider(bind, QaapHealthCheckContribution);
    bind(QaapGithubWorkspaceJobRegistry).toSelf().inSingletonScope();
    // Sealed GitHub git as the backend uid; shared by the GitHub open/clone flow and the git-review push.
    bind(QaapHostedGitFetch).toSelf().inSingletonScope();
    bind(QaapHostedGitPush).toSelf().inSingletonScope();
    bind(QaapHostedWorktreeRegistry).toSelf().inSingletonScope();
    bind(QaapHostedProjectResolver).toSelf().inSingletonScope();
    bind(QaapGithubOwnerTokenCache).toSelf().inSingletonScope();
    bind(QaapDesktopGithubSignOutStore).toSelf().inSingletonScope();
    bind(QaapGithubMcpCredentialResolver).toSelf().inSingletonScope();
    bind(QaapGithubDesktopCredentialSession).toSelf().inSingletonScope();
    bind(QaapGithubOauthEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapGithubOauthEndpoint);
    bind(QaapMissingCloneRecovery).toSelf().inSingletonScope();
    bind(QaapDevPreviewPortRegistry).toSelf().inSingletonScope();
    bind(QaapStaticFilePreviewService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapStaticFilePreviewService);
    bind(QaapDevPreviewEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapDevPreviewEndpoint);
    bind(QaapFrameCheckEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapFrameCheckEndpoint);
    bind(QaapDiskSpaceEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapDiskSpaceEndpoint);
    bind(QaapApiRateLimitContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapApiRateLimitContribution);
    bind(QaapClientErrorEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapClientErrorEndpoint);
});
