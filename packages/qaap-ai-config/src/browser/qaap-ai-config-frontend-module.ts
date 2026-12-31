// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import '../../src/browser/style/qaap-ai-model-options.css';
import '../../src/browser/style/qaap-ai-skills-configuration.css';
import '../../src/browser/style/qaap-ai-harness-configuration.css';
import '../../src/browser/style/qaap-ai-configuration.css';

import { ContainerModule } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution, WidgetFactory } from '@theia/core/lib/browser';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { QaapCoderPromptContribution } from './qaap-coder-prompt-contribution';
import { QaapTasksBackgroundPromptContribution } from './qaap-tasks-background-prompt-contribution';
import { QaapAiModelDefaultsContribution } from '../common/qaap-ai-model-defaults-contribution';
import { QaapIncrementalStreamParsingContribution } from './qaap-incremental-stream-parsing-contribution';
import { QaapTerminalPreferenceContribution } from './qaap-terminal-preferences';
import { QaapSkillsPreferenceContribution } from './qaap-skills-preferences';
import { QaapHarnessPreferenceContribution } from './qaap-harness-preferences';
import { QaapAgentApprovalPreferenceContribution } from './qaap-agent-approval-preferences';
import { FilterContribution } from '@theia/core/lib/common/contribution-filter';
import { AIMCPConfigurationWidget } from './legacy-ai-configuration/mcp-configuration-widget';
import { QaapVisibleAiPreferencesFilter } from './qaap-visible-ai-preferences-filter';
import { QaapHarnessConfigurationWidget } from './qaap-harness-configuration-widget';
import { QaapMcpFrontendApplicationContribution } from './qaap-mcp-frontend-application-contribution';
import { QaapGithubMcpDefaultMigration } from './qaap-github-mcp-default-migration';
import { McpFrontendApplicationContribution } from '@theia/ai-mcp/lib/browser/mcp-frontend-application-contribution';
import { MCPFrontendService } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { QaapGithubMcpConnectionState } from '@theia/qaap-shared-core/lib/browser/qaap-github-mcp-connection-state';
import { QAAP_GITHUB_MCP_STATUS_PATH, QaapGithubMcpStatusService } from '../common/qaap-github-mcp-status';
import { QaapGithubMcpOnDemandStarter } from './qaap-github-mcp-on-demand-starter';
import { QaapGithubMcpConnectionStateImpl } from './qaap-github-mcp-connection-state-impl';
import { QaapMcpFrontendService } from './qaap-mcp-frontend-service';

import { CodexChatAgent } from '@theia/ai-codex/lib/browser/codex-chat-agent';
import { QaapCodexChatAgent } from './qaap-codex-chat-agent';
import { DefaultSkillService, SkillService } from '@theia/ai-core/lib/browser/skill-service';
import { QaapSkillService } from './qaap-skill-service';
import { SkillPromptCoordinator } from '@theia/ai-core/lib/browser/skill-prompt-coordinator';
import { QaapSkillPromptCoordinator } from './qaap-skill-prompt-coordinator';

/**
 * Mobile-safe AI configuration bindings (part of the `bundle-mobile` entry). The IDE's AI
 * configuration views (`@theia/ai-ide`) and the terminal command permissions (`@theia/ai-terminal`)
 * live in `qaap-ai-config-ide-frontend-module`; the Work Hub lands AI settings in its preferences sheet.
 */
export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(QaapCoderPromptContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapCoderPromptContribution);

    bind(QaapTasksBackgroundPromptContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapTasksBackgroundPromptContribution);

    bind(QaapAiModelDefaultsContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapAiModelDefaultsContribution);

    bind(QaapIncrementalStreamParsingContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapIncrementalStreamParsingContribution);

    // Failed MCP autostarts are remembered per session instead of re-launched on every agent start.
    bind(QaapMcpFrontendApplicationContribution).toSelf().inSingletonScope();
    rebind(McpFrontendApplicationContribution).toService(QaapMcpFrontendApplicationContribution);

    // Removes the GitHub MCP entry the old marketplace catalog installed, only when it is still exactly that default.
    bind(QaapGithubMcpDefaultMigration).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapGithubMcpDefaultMigration);

    // Managed GitHub MCP server: credential status over RPC (never the token), on-demand start, the state the
    // composer's Connect GitHub chip follows, and the `mcp_github_tools` alias for the upstream prompts.
    bind(QaapGithubMcpStatusService).toDynamicValue(ctx =>
        ServiceConnectionProvider.createProxy<QaapGithubMcpStatusService>(ctx.container, QAAP_GITHUB_MCP_STATUS_PATH)
    ).inSingletonScope();
    bind(QaapGithubMcpOnDemandStarter).toSelf().inSingletonScope();
    bind(QaapGithubMcpConnectionStateImpl).toSelf().inSingletonScope();
    bind(QaapGithubMcpConnectionState).toService(QaapGithubMcpConnectionStateImpl);
    bind(QaapMcpFrontendService).toSelf().inSingletonScope();
    rebind(MCPFrontendService).toService(QaapMcpFrontendService);

    bind(QaapCodexChatAgent).toSelf().inSingletonScope();
    rebind(CodexChatAgent).toService(QaapCodexChatAgent);

    bind(QaapSkillService).toSelf().inSingletonScope();
    rebind(DefaultSkillService).toService(QaapSkillService);
    rebind(SkillService).toService(QaapSkillService);

    bind(QaapSkillPromptCoordinator).toSelf().inSingletonScope();
    rebind(SkillPromptCoordinator).toService(QaapSkillPromptCoordinator);

    bind(QaapTerminalPreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapTerminalPreferenceContribution);

    bind(QaapSkillsPreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapSkillsPreferenceContribution);

    bind(QaapHarnessPreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapHarnessPreferenceContribution);

    bind(QaapAgentApprovalPreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapAgentApprovalPreferenceContribution);

    bind(FilterContribution).to(QaapVisibleAiPreferencesFilter).inSingletonScope();

    bind(AIMCPConfigurationWidget).toSelf();
    bind(WidgetFactory)
        .toDynamicValue(ctx => ({
            id: AIMCPConfigurationWidget.ID,
            createWidget: () => ctx.container.get(AIMCPConfigurationWidget)
        }))
        .inSingletonScope();

    bind(QaapHarnessConfigurationWidget).toSelf();
    bind(WidgetFactory)
        .toDynamicValue(ctx => ({
            id: QaapHarnessConfigurationWidget.ID,
            createWidget: () => ctx.container.get(QaapHarnessConfigurationWidget)
        }))
        .inSingletonScope();
});
