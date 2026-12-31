// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { WidgetFactory } from '@theia/core/lib/browser';
import { FilterContribution } from '@theia/core/lib/common/contribution-filter';
import { LaunchListProvider } from '@theia/ai-ide/lib/browser/workspace-launch-provider';
import { AIConfigurationViewContribution } from '@theia/ai-ide/lib/browser/ai-configuration/ai-configuration-view-contribution';
import { ShellCommandPermissionService } from '@theia/ai-terminal/lib/browser/shell-command-permission-service';
import { GitHubChatAgent } from '@theia/ai-ide/lib/browser/github-chat-agent';
import { QaapGitHubChatAgent } from './qaap-github-chat-agent';
import { MCPRegistryUiBridge } from '@theia/ai-mcp/lib/browser/mcp-registry-ui-bridge';
import { MCPExtensionsContribution } from '@theia/ai-registry/lib/browser/mcp/mcp-extensions-contribution';
import { SkillExtensionsContribution } from '@theia/ai-registry/lib/browser/skill/skill-extensions-contribution';
import { RegistryFetchService } from '@theia/ai-registry/lib/common/registry-fetch-service';
import { QaapRegistryFetchService } from './qaap-registry-fetch-service';
import { QaapRegistryDemand } from './qaap-registry-on-demand';
import { PluginExtensionsContribution } from '@theia/ai-registry/lib/browser/plugin/plugin-extensions-contribution';
import { RegistryAutoUpdateContribution } from '@theia/ai-registry/lib/browser/auto-update/registry-auto-update-contribution';
import {
    QaapMcpExtensionsContribution, QaapPluginExtensionsContribution, QaapRegistryAutoUpdateContribution, QaapSkillExtensionsContribution
} from './qaap-registry-extensions-contributions';
import { QaapMcpRegistryUiBridge } from './qaap-mcp-registry-ui-bridge';
import { QaapLaunchListProvider } from './qaap-launch-list-provider';
import { QaapAiConfigurationViewContribution } from './qaap-ai-configuration-view-contribution';
import { QaapAiSkillsConfigurationWidget } from './qaap-ai-skills-configuration-widget';
import { QaapShellCommandPermissionService } from './qaap-shell-command-permission-service';
import { QaapHiddenAiIdeViewsFilter } from './qaap-hidden-ai-ide-views-filter';

/**
 * IDE-only half of the AI configuration bindings: desktop loads it right after
 * `qaap-ai-config-frontend-module`; the `bundle-mobile` entry excludes it: the IDE's AI configuration
 * views (`@theia/ai-ide`), launch configurations (`@theia/debug`) and terminal command permissions
 * (`@theia/ai-terminal`).
 */
export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(QaapLaunchListProvider).toSelf().inSingletonScope();
    rebind(LaunchListProvider).toService(QaapLaunchListProvider);

    bind(QaapAiConfigurationViewContribution).toSelf().inSingletonScope();
    rebind(AIConfigurationViewContribution).toService(QaapAiConfigurationViewContribution);

    bind(FilterContribution).to(QaapHiddenAiIdeViewsFilter).inSingletonScope();

    // Settings embeds the Skills and MCP pages by widget id. Theia 1.75 removed both widgets, so Qaap keeps them.
    bind(QaapAiSkillsConfigurationWidget).toSelf();
    bind(WidgetFactory)
        .toDynamicValue(ctx => ({
            id: QaapAiSkillsConfigurationWidget.ID,
            createWidget: () => ctx.container.get(QaapAiSkillsConfigurationWidget)
        }))
        .inSingletonScope();

    bind(QaapShellCommandPermissionService).toSelf().inSingletonScope();
    rebind(ShellCommandPermissionService).toService(QaapShellCommandPermissionService);

    // The GitHub agent uses the managed GitHub MCP server, started on demand; it never persists an entry.
    bind(QaapGitHubChatAgent).toSelf().inSingletonScope();
    rebind(GitHubChatAgent).toService(QaapGitHubChatAgent);

    // The multi-MB AI registry catalog: one shared download, and only once something needs it.
    bind(QaapRegistryFetchService).toSelf().inSingletonScope();
    rebind(RegistryFetchService).toService(QaapRegistryFetchService);
    bind(QaapRegistryDemand).toSelf().inSingletonScope();
    rebind(MCPExtensionsContribution).to(QaapMcpExtensionsContribution).inSingletonScope();
    rebind(SkillExtensionsContribution).to(QaapSkillExtensionsContribution).inSingletonScope();
    rebind(PluginExtensionsContribution).to(QaapPluginExtensionsContribution).inSingletonScope();
    rebind(RegistryAutoUpdateContribution).to(QaapRegistryAutoUpdateContribution).inSingletonScope();
    bind(QaapMcpRegistryUiBridge).toSelf().inSingletonScope();
    rebind(MCPRegistryUiBridge).toService(QaapMcpRegistryUiBridge);
});
