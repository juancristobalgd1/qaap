// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// mobile-workbench.css was split into boot-critical and lazy partials
// (cascade order preserved). Boot-critical partials load statically;
// surface-specific partials lazy-load on activation to reduce initial CSS
// payload on mobile. Open-repo styles are boot-critical: the drawer opens
// from landing/FAB and its previous home (pr-review) is not imported.
// Surface-only sheets are `?qaap-lazy` (own asset, attached when the surface first opens):
// transcript timeline / conversation / transcript / markdown (ensureTranscriptSurfaceCss),
// pull requests (ensurePullRequestsSurfaceCss) and diff review (QaapWidgetStylesheetContribution).
import { QaapWorkHubDeviceContribution } from './qaap-work-hub-device-contribution';
import '../../src/browser/style/mobile-workbench-base.css';
import '../../src/browser/style/mobile-workbench-projects.css';
import '../../src/browser/style/qaap-usage-dialog.css';
import '../../src/browser/style/qaap-feedback-dialog.css';
import '../../src/browser/style/mobile-workbench-open-repo.css';
import '../../src/browser/style/mobile-workbench-work-hub.css';
import '../../src/browser/style/mobile-workbench-chrome.css';
import '../../src/browser/style/mobile-workbench-ide-chrome.css';
import '../../src/browser/style/qaap-catalog-card-tap-feedback.css';
import '@theia/qaap-mobile-shell/src/browser/style/qaap-mobile-touch-scroll.css';
import '@theia/qaap-mobile-shell/src/browser/style/qaap-scroll-edge-fades.css';
import '@theia/qaap-mobile-shell/src/browser/style/qaap-work-hub-dialog.css';
import '../../src/browser/style/qaap-empty-workbench-brand.css';
import '../../src/browser/style/qaap-ide-preferences.css';
import '../../src/browser/style/qaap-project-bootstrap.css';
import '@theia/qaap-agents-ui/src/browser/style/qaap-agent-cli-update-toast.css';
import '@theia/qaap-agents-ui/src/browser/style/qaap-agent-cli-update-status-chip.css';
import '@theia/qaap-composer/src/browser/style/qaap-chat-mic.css';
import '@theia/qaap-composer/src/browser/style/qaap-composer-prompt-improve.css';
import '@theia/qaap-composer/src/browser/style/qaap-composer-prompt-suggestion.css';
import '@theia/qaap-composer/src/browser/style/qaap-composer-stop-ack.css';
import '@theia/qaap-composer/src/browser/style/qaap-chat-select-dropdown.css';
import '@theia/qaap-composer/src/browser/style/qaap-composer-goal-loop.css';
import '../../src/browser/style/qaap-work-hub-sessions-sidebar.css';
import '../../src/browser/style/qaap-sidebar-notices.css';
import '../../src/browser/style/qaap-task-hover-card.css';
import '../../src/browser/style/qaap-work-hub-aux-panel.css';
import '../../src/browser/style/qaap-work-hub-plugins.css';
import '../../src/browser/style/qaap-work-hub-aux-pull-request.css';
import '../../src/browser/style/qaap-work-hub-aux-side-chat.css';
import '../../src/browser/style/qaap-work-hub-mobile-aux-sheet.css';
import '../../src/browser/style/qaap-work-hub-keybindings.css';
import '../../src/browser/style/qaap-work-hub-automations.css';
import '../../src/browser/style/qaap-work-hub-issues.css';
import '../../src/browser/style/qaap-user-mcp.css';
import '../../src/browser/style/qaap-billing-settings.css';
import '../../src/browser/style/qaap-env-vars.css';
import '../../src/browser/style/qaap-memory.css';
import '../../src/browser/style/qaap-default-branch-sync-notice.css';
import '../../src/browser/style/qaap-default-branch-sync-settings.css';
import '../../src/browser/style/qaap-projects-settings.css';
import '../../src/browser/style/qaap-cloud-handoff.css';
import '../../src/browser/style/qaap-code-theme.css';
import '@theia/qaap-transcript/src/browser/style/qaap-transcript-lobehub.css';
import '@theia/qaap-agents-ui/src/browser/style/qaap-agent-setup-animations.css';
import '@theia/ai-claude-code/src/browser/style/claude-code-tool-renderers.css';
import '../../src/browser/style/qaap-composer-model-picker.css';
import '../../src/browser/style/qaap-backend-restart-banner.css';
// Last: menu/sheet entrances and control press feedback layer over every surface stylesheet above.
import '../../src/browser/style/qaap-work-hub-header-tabs.css';
import '../../src/browser/style/qaap-work-hub-motion.css';

import { ChatResponsePartRenderer } from '@theia/ai-chat-ui/lib/browser/chat-response-part-renderer';

import { AgentNotificationService } from '@theia/ai-core/lib/browser/agent-notification-service';
import { bindToolProvider } from '@theia/ai-core/lib/common';
import { AIVariableContribution } from '@theia/ai-core/lib/common/variable-service';
import { ContainerModule } from '@theia/core/shared/inversify';
import { QaapLazyStylesheets } from '@theia/qaap-product-theme/lib/browser/qaap-lazy-stylesheets';
import { QaapWidgetStylesheetContribution } from '@theia/qaap-product-theme/lib/browser/qaap-lazy-widget-stylesheets';
import { QaapLazySurfaceStylesheetsPreload } from './qaap-lazy-surface-stylesheets-preload';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { QaapChatPreferencesContribution } from '@theia/qaap-shared-core/lib/browser/qaap-chat-preferences-contribution';
import { QaapComposerPastePreferenceContribution } from '@theia/qaap-shared-core/lib/browser/qaap-composer-paste-preferences';
import { WidgetFactory } from '@theia/core/lib/browser/widget-manager';
import { SCM_WIDGET_FACTORY_ID } from '@theia/scm/lib/browser/scm-contribution';
import { ScmContribution } from '@theia/scm/lib/browser/scm-contribution';
import { ScmWidget } from '@theia/scm/lib/browser/scm-widget';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { ChatViewTreeWidget } from '@theia/ai-chat-ui/lib/browser/chat-tree-view/chat-view-tree-widget';
import { createQaapChatViewTreeWidget } from '@theia/qaap-transcript/lib/browser/qaap-chat-view-tree-container';
import { ChatViewWidget } from '@theia/ai-chat-ui/lib/browser/chat-view-widget';
import {
    QaapBootstrapInstallTool,
    QaapBootstrapOpenPreviewTool,
    QaapBootstrapRunDevTool,
    QaapBootstrapStatusTool,
} from '@theia/qaap-shared-core/lib/browser/qaap-bootstrap-tool-providers';
import { QaapAgUiFrontendToolService } from '@theia/qaap-shared-core/lib/browser/qaap-ag-ui-frontend-tool-service';
import { QaapAnimationGridContribution } from './qaap-animation-grid-contribution';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { QaapUserMcpMigrationContribution } from './qaap-user-mcp-migration-contribution';
import { QaapPluginsMarketplaceEntryContribution } from './qaap-plugins-marketplace-entry-contribution';
import { CommandContribution } from '@theia/core/lib/common/command';
import { KeybindingContext, KeybindingContribution, KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { QuickCommandService } from '@theia/core/lib/browser/quick-input/quick-command-service';
import { MenuContribution } from '@theia/core/lib/common/menu';
import { ShellLayoutRestorer, ShellLayoutTransformer } from '@theia/core/lib/browser/shell/shell-layout-restorer';
import { QaapKeybindingRegistry } from '@theia/qaap-shared-core/lib/browser/qaap-keybinding-registry';
import { bindQaapWorkspaceService } from '@theia/qaap-shared-core/lib/browser/qaap-workspace-service';
import { bindQaapCodeTheme } from '@theia/qaap-transcript-overlay/lib/browser/qaap-code-theme-bindings';
import { bindQaapWorkspacePreferenceProvider } from '@theia/qaap-shared-core/lib/browser/qaap-workspace-preference-provider';
import { QaapQuickCommandService } from './qaap-quick-command-service';
import { QaapBuildUpdateContribution } from './qaap-build-update-contribution';
import { QaapBuildFreshnessContribution } from '@theia/qaap-shared-core/lib/browser/qaap-build-freshness-contribution';
import { QaapHasStateClasses } from './qaap-has-state-classes';
import { QaapWorkHubDialogScrollFadesContribution } from './qaap-work-hub-dialog-scroll-fades-contribution';
import { QaapWindowTitleProjectContribution } from './qaap-window-title-project-contribution';
import { QaapWorkHubBootReplicaContribution } from './qaap-work-hub-boot-replica-contribution';
import { QaapWorkHubKeybindingsPanel } from './qaap-work-hub-keybindings-panel';
import { QaapDefaultBranchSyncClient } from './qaap-default-branch-sync-client';
import { QaapDefaultBranchSyncContribution } from './qaap-default-branch-sync-contribution';
import { QaapAgentCliUpdateContribution } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-cli-update-contribution';
import { QaapAgentCliUpdateTracker } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-cli-update-tracker';
import { QaapAgentCliUpdateStatusChip } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-cli-update-status-chip';
import { MobileOneColumnShellContribution } from './mobile-one-column-shell-contribution';
import { QaapShellLayoutRestoreContribution } from './qaap-shell-layout-restore-contribution';
import { QaapShellLayoutRestorer } from './qaap-shell-layout-restorer';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { MiniBrowserEnvironment } from '@theia/mini-browser/lib/browser/environment/mini-browser-environment';
import { LocationMapper } from '@theia/mini-browser/lib/browser/location-mapper-service';
import { QaapFileLocationMapper, QaapMiniBrowserEnvironment } from './qaap-mini-browser-environment';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { TerminalWatcher } from '@theia/terminal/lib/common/terminal-watcher';
import { IShellTerminalServer } from '@theia/terminal/lib/common/shell-terminal-protocol';
import { TerminalFrontendContribution } from '@theia/terminal/lib/browser/terminal-frontend-contribution';
import { XtermLinkFactory } from '@theia/terminal/lib/browser/terminal-link-provider';
import { QaapIdeShellTerminalServer, QaapIdeTerminalService, QaapIdeTerminalWatcher } from '@theia/qaap-shared-core/lib/browser/qaap-ide-bridge';
import { QaapTerminalFrontendContribution } from '@theia/qaap-shared-core/lib/browser/qaap-terminal-frontend-contribution';
import { QaapTerminalWidget } from '@theia/qaap-shared-core/lib/browser/qaap-terminal-widget';
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';
import { QaapWorkHubNotificationSettings } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-notification-settings';
import { QaapCompletionSound } from '@theia/qaap-shared-core/lib/browser/qaap-completion-sound';
import { createQaapXtermLinkFactory } from '@theia/qaap-shared-core/lib/browser/qaap-xterm-link-adapter';
import { MobileOnboardingTutorialContribution } from './mobile-onboarding-tutorial-contribution';
import { MobileThemeChromeContribution } from './mobile-theme-chrome-contribution';
import { QaapAppearanceModeService } from '@theia/qaap-shared-core/lib/browser/qaap-appearance-mode-service';
import { QaapEmptyWorkbenchBrandingContribution } from './qaap-empty-workbench-branding-contribution';
import { QaapIdePreferencesResizer } from './qaap-ide-preferences-resizer';
import { QaapWatermarkCommandsContribution } from './qaap-watermark-commands-contribution';
import {
    QaapComposerModelPickerFocusKeybindingContext,
    QaapTranscriptSearchFocusKeybindingContext,
    QaapWorkHubShortcutPassthroughContribution,
} from './qaap-work-hub-shortcut-passthrough-contribution';
import { QaapWorkHubSurfaceRedirectContribution } from './qaap-work-hub-surface-redirect-contribution';
import { QaapWorkHubKeybindingContribution, QaapWorkHubSurfaceKeybindingContext } from './qaap-work-hub-keybinding-contribution';
import { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { bindRootContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QaapCloudHandoffNoticeContribution } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-notice-contribution';
import { QaapDesktopPowerNoticeContribution } from '@theia/qaap-shared-core/lib/browser/qaap-desktop-power-notice-contribution';
import { QaapDesktopUpdateNoticeContribution } from '@theia/qaap-shared-core/lib/browser/qaap-desktop-update-notice-contribution';
import { QaapDiskSpaceNoticeContribution } from '@theia/qaap-shared-core/lib/browser/qaap-disk-space-notice-contribution';
import {
    QaapSidebarNoticeContribution,
    QaapSidebarNoticeDismissStore,
    QaapSidebarNoticeService,
} from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { MobileWorkHubInboxStream } from './mobile-work-hub-inbox-stream';
import { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import {
    MobileProjectAIChatInputWidget,
    MobileProjectChatViewWidget,
    MobileProjectChatViewWidgetFactory,
} from '@theia/qaap-composer/lib/browser/mobile-project-ai-chat-input-widget';
import { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import { QaapPluginStartGate } from '@theia/qaap-shared-core/lib/browser/qaap-plugin-start-gate';
import { MobileProjectsReadmeContribution } from './mobile-projects-readme-contribution';
import { QaapProjectSwitcherContribution } from './qaap-project-switcher-contribution';
import { QaapProjectSwitcherService } from './qaap-project-switcher-service';
import { QaapProjectBootstrapDetector } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-detector';
import { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { QaapProjectBootstrapContribution } from './qaap-project-bootstrap-contribution';
import { QaapProjectSkillRoots } from '@theia/qaap-adapters/lib/common/qaap-project-skill-roots';
import { QaapWorkHubProjectSkillRoots } from './qaap-work-hub-project-skill-roots';
import { QaapPreviewPortClaimService } from '@theia/qaap-adapters/lib/browser/qaap-preview-port-claim-service';
import { QaapWorkspacePreviewPortClaimService } from '@theia/qaap-shared-core/lib/browser/qaap-preview-port-claim-service';
import { QaapBootstrapVariableContribution } from '@theia/qaap-shared-core/lib/browser/qaap-bootstrap-variable-contribution';
import { createQaapScmWidgetContainer } from '@theia/qaap-shared-core/lib/browser/qaap-scm-tree-widget';
import { QaapSelectComponentOverlayContribution } from '@theia/qaap-shared-core/lib/browser/qaap-select-component-overlay-contribution';
import { QaapChatMicTranscribeContribution } from '@theia/qaap-composer/lib/browser/qaap-chat-mic-transcribe-contribution';
import { QaapChatInputCodexLayoutContribution } from '@theia/qaap-composer/lib/browser/qaap-chat-input-codex-contribution';
import { QaapChatInputProductContribution } from '@theia/qaap-composer/lib/browser/qaap-chat-input-product-contribution';
import { MobileConnectionStatusContribution } from './mobile-connection-status-contribution';
import { ApplicationConnectionStatusContribution } from '@theia/core/lib/browser/connection-status-service';
import { QaapApplicationConnectionStatusContribution } from './qaap-application-connection-status-contribution';
import { QaapBackendReachabilityService } from './qaap-backend-reachability-service';
import { QaapBackendRestartBanner } from './qaap-backend-restart-banner';
import { MobileChatSessionRestoreContribution } from './mobile-chat-session-restore-contribution';
import { QaapBackgroundContextProvider } from '@theia/qaap-shared-core/lib/browser/qaap-background-context-provider';
import { QaapQaiqBashToolRenderer } from '@theia/qaap-transcript/lib/browser/qaap-qaiq-bash-tool-renderer';
import { QaapQaiqGenericToolRenderer } from '@theia/qaap-transcript/lib/browser/qaap-qaiq-generic-tool-renderer';
import { QaapMarkdownPartRenderer } from '@theia/qaap-transcript/lib/browser/qaap-markdown-part-renderer';
import { QaapLobehubToolRenderer } from '@theia/qaap-transcript/lib/browser/qaap-lobehub-tool-renderer';
import { QaapLobehubThinkingRenderer } from '@theia/qaap-transcript/lib/browser/qaap-lobehub-thinking-renderer';
import { QaapCommitMessageAi } from '@theia/qaap-diff-review/lib/browser/qaap-commit-message-ai';
import { QaapComposerPromptImprover } from '@theia/qaap-composer/lib/browser/qaap-composer-prompt-improver';
import { QaapComposerEditorContextContribution } from '@theia/qaap-composer/lib/browser/qaap-composer-editor-context-contribution';
import { QaapWorkHubComposerPromptContribution } from './qaap-work-hub-composer-prompt-contribution';
import { QaapWorkHubComposerPromptService } from './qaap-work-hub-composer-prompt-service';
import { QaapComposerEditorContextService } from '@theia/qaap-composer/lib/browser/qaap-composer-editor-context-service';
import { QaapStickyComposerPromptHistoryContribution } from '@theia/qaap-composer/lib/browser/qaap-sticky-composer-prompt-history';
import { QaapDiffReviewWidget } from '@theia/qaap-diff-review/lib/browser/qaap-diff-review-widget';
import { QaapDiffReviewContribution } from '@theia/qaap-diff-review/lib/browser/qaap-diff-review-contribution';
import { QaapWorkHubDiffService } from '@theia/qaap-diff-review/lib/browser/qaap-work-hub-diff-service';
import { QaapPushNotificationContribution } from '@theia/qaap-shared-core/lib/browser/qaap-push-notification-contribution';
import { QaapAgentCompletionContribution } from '@theia/qaap-shared-core/lib/browser/qaap-agent-completion-contribution';
import { QaapMobileAgentNotificationService } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-agent-notification-service';
import { QaapAgentDevPreviewAutopilotContribution } from '@theia/qaap-transcript/lib/browser/qaap-agent-dev-preview-autopilot-contribution';
import { QaapPreviewTurnRefreshContribution } from '@theia/qaap-transcript/lib/browser/qaap-preview-turn-refresh-contribution';
import { QaapTranscriptImageLightboxContribution } from '@theia/qaap-transcript/lib/browser/qaap-transcript-image-lightbox';
import { QaapTurnSettleNotifyContribution } from '@theia/qaap-transcript/lib/browser/qaap-turn-settle-notify-contribution';
import { QaapAgentFinishedToastContribution } from '@theia/qaap-shared-core/lib/browser/qaap-agent-finished-toast-contribution';
import { QaapMobileAppTesterContribution } from './qaap-mobile-app-tester-contribution';
import { QaapUserAiSettingsSyncContribution } from '@theia/qaap-shared-core/lib/browser/qaap-user-ai-settings-sync';
import { AIChatContribution } from '@theia/ai-chat-ui/lib/browser/ai-chat-ui-contribution';
import { OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { NavigatorTabBarDecorator } from '@theia/navigator/lib/browser/navigator-tab-bar-decorator';
import { QaapAiChatMobileContribution } from '@theia/qaap-shared-core/lib/browser/qaap-ai-chat-mobile-contribution';
import { QaapWorkHubChatViewWidget } from './qaap-work-hub-chat-view-widget';
import { WorkHubShellAIChatInputWidget } from '@theia/qaap-composer/lib/browser/work-hub-shell-ai-chat-input-widget';
import { QaapOutlineMobileContribution } from '@theia/qaap-shared-core/lib/browser/qaap-outline-mobile-contribution';
import { QaapScmContribution } from '@theia/qaap-shared-core/lib/browser/qaap-scm-contribution';
import { QaapScmKeybindingContribution } from '@theia/qaap-shared-core/lib/browser/qaap-scm-keybinding-contribution';
import { QaapCoreKeybindingContribution } from '@theia/qaap-shared-core/lib/browser/qaap-core-keybinding-contribution';
import { QaapFileNavigatorContribution } from '@theia/qaap-shared-core/lib/browser/qaap-file-navigator-contribution';
import { QaapNavigatorTabBarDecorator } from '@theia/qaap-shared-core/lib/browser/qaap-navigator-tab-bar-decorator';
import { createQaapFileNavigatorWidget } from '@theia/qaap-shared-core/lib/browser/qaap-navigator-widget-factory';
import { PreferenceLayoutProvider } from '@theia/preferences/lib/browser/util/preference-layout';
import { QaapPreferenceLayoutProvider } from '@theia/qaap-shared-core/lib/browser/qaap-preference-layout-provider';
import { decorateQaapTenantAiUserPreferenceProvider } from '@theia/qaap-shared-core/lib/browser/qaap-tenant-ai-user-preference-provider';
/**
 * Work Hub composition root, mobile-safe half (part of the `bundle-mobile` entry). It includes the
 * terminal bindings the Work Hub terminal surface needs. IDE-only contributions (desktop bottom-panel
 * terminal layout, memory inspector/debug, VSX) live in `qaap-work-hub-ide-frontend-module`, which
 * desktop loads right after this module.
 */
export default new ContainerModule((bind, _unbind, isBound, rebind, _unbindAsync, onActivation) => {
    // The preference sync contribution is part of this Work Hub container. Install the tenant
    // User-scope provider decorator here as well as in the product bindings module so standalone
    // Work Hub and tenant child containers cannot fall back to the shared process-wide settings.
    decorateQaapTenantAiUserPreferenceProvider(onActivation);
    // In Work Hub mode, let native browser editing shortcuts (Cmd+V, Cmd+C,
    // Cmd+X, etc.) pass through to the focused element instead of being
    // intercepted by the Theia keybinding system. In the classic IDE
    // (preferDesktopIde), the upstream KeybindingRegistry runs unchanged.
    // The registry is shared by the application and every widget. Keeping the
    // Qaap override singleton preserves contributions registered during startup.
    rebind(KeybindingRegistry).to(QaapKeybindingRegistry).inSingletonScope();
    // The desktop Work Hub (no workspace) opens the IDE on a project without reloading the page.
    bindQaapWorkspaceService(bind, rebind, isBound);
    bindQaapWorkspacePreferenceProvider(bind, onActivation);
    // Settings -> Appearance -> Code theme (transcript highlighter colors + derived Monaco theme).
    bindQaapCodeTheme(bind, rebind, isBound);
    // Work Hub command palette shows hub-relevant commands only; IDE keeps the full list.
    rebind(QuickCommandService).to(QaapQuickCommandService).inSingletonScope();
    // AI Features Settings: prioritize Qaap BYOK providers; omit Theia leftover groups.
    rebind(PreferenceLayoutProvider).to(QaapPreferenceLayoutProvider).inSingletonScope();
    rebind(ChatViewTreeWidget).toDynamicValue(ctx =>
        createQaapChatViewTreeWidget(ctx.container)
    );
    bind(MobileProjectsActiveTasks).toSelf().inSingletonScope();
    bind(MobileProjectsConversations).toSelf().inSingletonScope();
    // Desktop ↔ cloud handoff UI (doc/qaap-cloud-handoff.md, step 4): renders nothing outside the desktop app or with the flag off.
    bind(QaapCloudHandoffService).toSelf().inSingletonScope();
    // Sidebar footer notices (disk space, update waiting for a restart, cloud link, low battery): each source is a
    // QaapSidebarNoticeContribution; signed-out agents register from the panel that owns the harness catalog.
    bindRootContributionProvider(bind, QaapSidebarNoticeContribution);
    bind(QaapSidebarNoticeDismissStore).toSelf().inSingletonScope();
    bind(QaapSidebarNoticeService).toSelf().inSingletonScope();
    for (const source of [
        QaapDiskSpaceNoticeContribution,
        QaapDesktopUpdateNoticeContribution,
        QaapDesktopPowerNoticeContribution,
        QaapCloudHandoffNoticeContribution,
    ]) {
        bind(source).toSelf().inSingletonScope();
        bind(QaapSidebarNoticeContribution).toService(source);
        bind(FrontendApplicationContribution).toService(source);
    }
    bind(MobileWorkHubInboxStream).toSelf().inSingletonScope();
    bind(MobileProjectsConversationFlags).toSelf().inSingletonScope();
    bind(QaapWorkHubKeybindingsPanel).toSelf().inSingletonScope();
    // Transient binding so each `getOrCreateWidget` call (with a unique options.id) gets a fresh
    // instance — the workspace Agent AI view already mounts an AIChatInputWidget with a fixed
    // resource URI, and a second one would collide unless this subclass mints its own URI.
    bind(MobileProjectAIChatInputWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: 'mobile-projects-chat-input',
        createWidget: () => container.get(MobileProjectAIChatInputWidget),
    })).inSingletonScope();
    bind(MobileProjectChatViewWidgetFactory).toFactory(ctx => (id: string) => {
        const child = ctx.container.createChild();
        child.bind(AIChatInputWidget).to(MobileProjectAIChatInputWidget);
        child.bind(ChatViewTreeWidget).toDynamicValue(treeCtx =>
            createQaapChatViewTreeWidget(treeCtx.container)
        );
        child.bind(ChatViewWidget).to(MobileProjectChatViewWidget);
        child.bind(MobileProjectChatViewWidget).toSelf();
        const widget = child.get(MobileProjectChatViewWidget);
        widget.id = `mobile-projects-chat-view-${id}`;
        widget.node.classList.add('theia-mobile-projects-real-agent-view');
        return widget;
    });
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: SCM_WIDGET_FACTORY_ID,
        createWidget: () => createQaapScmWidgetContainer(container).get(ScmWidget)
    })).inSingletonScope();
    bind(QaapScmContribution).toSelf().inSingletonScope();
    rebind(ScmContribution).toService(QaapScmContribution);
    bind(QaapScmKeybindingContribution).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(QaapScmKeybindingContribution);
    bind(QaapCoreKeybindingContribution).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(QaapCoreKeybindingContribution);
    bind(MobileProjectsService).toSelf().inSingletonScope();
    bind(QaapPluginStartGate).toSelf().inSingletonScope();
    bind(QaapProjectSwitcherService).toSelf().inSingletonScope();
    bind(QaapProjectSwitcherContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapProjectSwitcherContribution);
    bind(CommandContribution).toService(QaapProjectSwitcherContribution);
    bind(MobileProjectsReadmeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileProjectsReadmeContribution);
    bind(MobileOneColumnShellContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileOneColumnShellContribution);
    bind(QaapWorkHubDeviceContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapWorkHubDeviceContribution);
    bind(QaapBuildFreshnessContribution).to(QaapBuildUpdateContribution).inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapBuildFreshnessContribution);
    bind(QaapWindowTitleProjectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapWindowTitleProjectContribution);
    // Classes standing in for the `:has()` on the streaming transcript's ancestors (H4.2 / R2).
    bind(QaapHasStateClasses).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapHasStateClasses);
    bind(QaapAnimationGridContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAnimationGridContribution);

    bind(QaapWorkHubDialogScrollFadesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapWorkHubDialogScrollFadesContribution);
    // The login gate repaints the phone Work Hub exactly from this record on the next load.
    bind(QaapWorkHubBootReplicaContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapWorkHubBootReplicaContribution);
    bind(QaapDefaultBranchSyncClient).toSelf().inSingletonScope();
    bind(QaapDefaultBranchSyncContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapDefaultBranchSyncContribution);
    bind(QaapAgentCliUpdateContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAgentCliUpdateContribution);
    // One-time import of the old `ai-features.mcp.mcpServers` entries into the user MCP gateway's registry.
    bind(QaapUserMcpMigrationContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapUserMcpMigrationContribution);
    // The plugin marketplace entry the composer and the views launcher check (enabled only with the plugin API).
    bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapPluginsMarketplaceEntryContribution);
    bind(QaapAgentCliUpdateTracker).toSelf().inSingletonScope();
    bind(QaapAgentCliUpdateStatusChip).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAgentCliUpdateStatusChip);
    bind(CommandContribution).toService(MobileOneColumnShellContribution);
    rebind(ShellLayoutRestorer).to(QaapShellLayoutRestorer).inSingletonScope();
    // Do not block browser startup on the MiniBrowser host-pattern backend RPC; Electron already
    // resolves locally via ElectronMiniBrowserEnvironment.
    if (!environment.electron.is()) {
        if (isBound(MiniBrowserEnvironment)) {
            rebind(MiniBrowserEnvironment).to(QaapMiniBrowserEnvironment).inSingletonScope();
        }
        bind(LocationMapper).to(QaapFileLocationMapper).inSingletonScope();
    }
    // Work Hub terminal surface (desktop and mobile): bridge aliases of the upstream terminal services.
    bind(QaapIdeTerminalService).toService(TerminalService);
    bind(QaapIdeTerminalWatcher).toService(TerminalWatcher);
    bind(QaapIdeShellTerminalServer).toService(IShellTerminalServer);
    bind(QaapTerminalFrontendContribution).toSelf().inSingletonScope();
    rebind(TerminalFrontendContribution).toService(QaapTerminalFrontendContribution);
    // Hidden preview terminals (Work Hub spawns dev servers with reveal: false) must still report their
    // output, or a fast dev-server exit reaches the user without its reason. Seam for packages/terminal.
    rebind(TerminalWidget).to(QaapTerminalWidget).inTransientScope();
    // Terminal link taps must open reliably on touch devices (Qaap is mobile-first);
    // subclass XtermLinkAdapter via a replacement factory. Seam for packages/terminal.
    rebind(XtermLinkFactory).toFactory(createQaapXtermLinkFactory);
    bind(QaapShellLayoutRestoreContribution).toSelf().inSingletonScope();
    bind(ShellLayoutTransformer).toService(QaapShellLayoutRestoreContribution);
    bind(MobileOnboardingTutorialContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileOnboardingTutorialContribution);
    bind(CommandContribution).toService(MobileOnboardingTutorialContribution);
    bind(MobileThemeChromeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileThemeChromeContribution);
    bind(QaapAppearanceModeService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAppearanceModeService);

    bind(QaapWatermarkCommandsContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(QaapWatermarkCommandsContribution);
    bind(KeybindingContribution).toService(QaapWatermarkCommandsContribution);
    bind(QaapWorkHubShortcutPassthroughContribution).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(QaapWorkHubShortcutPassthroughContribution);
    bind(QaapWorkHubSurfaceRedirectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapWorkHubSurfaceRedirectContribution);
    bind(QaapTranscriptSearchFocusKeybindingContext).toSelf().inSingletonScope();
    bind(KeybindingContext).toService(QaapTranscriptSearchFocusKeybindingContext);
    bind(QaapComposerModelPickerFocusKeybindingContext).toSelf().inSingletonScope();
    bind(KeybindingContext).toService(QaapComposerModelPickerFocusKeybindingContext);
    bind(QaapWorkHubKeybindingContribution).toSelf().inSingletonScope();
    bind(KeybindingContribution).toService(QaapWorkHubKeybindingContribution);
    bind(QaapWorkHubSurfaceKeybindingContext).toSelf().inSingletonScope();
    bind(KeybindingContext).toService(QaapWorkHubSurfaceKeybindingContext);

    bind(QaapEmptyWorkbenchBrandingContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapEmptyWorkbenchBrandingContribution);

    bind(QaapIdePreferencesResizer).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapIdePreferencesResizer);

    bind(QaapProjectBootstrapDetector).toSelf().inSingletonScope();
    bind(QaapProjectBootstrapService).toSelf().inSingletonScope();
    rebind(QaapPreviewPortClaimService).to(QaapWorkspacePreviewPortClaimService).inSingletonScope();
    bind(QaapSelectComponentOverlayContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapSelectComponentOverlayContribution);
    bind(QaapChatMicTranscribeContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapChatMicTranscribeContribution);
    bind(QaapStickyComposerPromptHistoryContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapStickyComposerPromptHistoryContribution);
    bind(QaapComposerEditorContextService).toSelf().inSingletonScope();
    bind(QaapComposerEditorContextContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(QaapComposerEditorContextContribution);
    bind(MenuContribution).toService(QaapComposerEditorContextContribution);
    bind(KeybindingContribution).toService(QaapComposerEditorContextContribution);
    bind(QaapWorkHubComposerPromptService).toSelf().inSingletonScope();
    bind(QaapWorkHubComposerPromptContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(QaapWorkHubComposerPromptContribution);
    bind(QaapChatInputCodexLayoutContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapChatInputCodexLayoutContribution);
    bind(QaapChatInputProductContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapChatInputProductContribution);
    bind(QaapChatPreferencesContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapChatPreferencesContribution);
    bind(QaapComposerPastePreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapComposerPastePreferenceContribution);
    // A backend restart (deploy) shows "Updating…" instead of "Offline"; a real network loss keeps upstream behaviour.
    bind(QaapBackendReachabilityService).toSelf().inSingletonScope();
    bind(QaapBackendRestartBanner).toSelf().inSingletonScope();
    rebind(ApplicationConnectionStatusContribution).to(QaapApplicationConnectionStatusContribution).inSingletonScope();
    bind(MobileConnectionStatusContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileConnectionStatusContribution);
    bind(MobileChatSessionRestoreContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MobileChatSessionRestoreContribution);
    bind(QaapBackgroundContextProvider).toSelf().inSingletonScope();

    bind(QaapQaiqBashToolRenderer).toSelf().inSingletonScope();
    bind(ChatResponsePartRenderer).toService(QaapQaiqBashToolRenderer);
    bind(QaapQaiqGenericToolRenderer).toSelf().inSingletonScope();
    bind(ChatResponsePartRenderer).toService(QaapQaiqGenericToolRenderer);

    bind(QaapMarkdownPartRenderer).toSelf().inSingletonScope();
    bind(ChatResponsePartRenderer).toService(QaapMarkdownPartRenderer);

    // LobeHub-style inline trace renderers (priority 11): override the upstream
    // generic toolcall (10) and thinking (10) renderers for plain content;
    // QAIQ renderers (13) keep Claude Code tools.
    bind(QaapLobehubToolRenderer).toSelf().inSingletonScope();
    bind(ChatResponsePartRenderer).toService(QaapLobehubToolRenderer);
    bind(QaapLobehubThinkingRenderer).toSelf().inSingletonScope();
    bind(ChatResponsePartRenderer).toService(QaapLobehubThinkingRenderer);

    bind(QaapProjectBootstrapContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapProjectBootstrapContribution);

    bind(QaapWorkHubProjectSkillRoots).toSelf().inSingletonScope();
    bind(QaapProjectSkillRoots).toService(QaapWorkHubProjectSkillRoots);

    bindToolProvider(QaapBootstrapStatusTool, bind);
    bindToolProvider(QaapBootstrapInstallTool, bind);
    bindToolProvider(QaapBootstrapRunDevTool, bind);
    bindToolProvider(QaapBootstrapOpenPreviewTool, bind);

    bind(QaapAgUiFrontendToolService).toSelf().inSingletonScope();

    bind(QaapBootstrapVariableContribution).toSelf().inSingletonScope();
    bind(AIVariableContribution).toService(QaapBootstrapVariableContribution);

    bind(QaapCommitMessageAi).toSelf().inSingletonScope();
    bind(QaapComposerPromptImprover).toSelf().inSingletonScope();
    bind(QaapWorkHubDiffService).toSelf().inSingletonScope();
    bind(QaapDiffReviewWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: QaapDiffReviewWidget.ID,
        createWidget: () => container.get(QaapDiffReviewWidget),
    })).inSingletonScope();
    bind<QaapWidgetStylesheetContribution>(QaapWidgetStylesheetContribution).toConstantValue({
        factoryIds: [QaapDiffReviewWidget.ID],
        loadStylesheets: () => QaapLazyStylesheets.loadModules(
            import('@theia/qaap-diff-review/src/browser/style/qaap-diff-review.css?qaap-lazy'),
        ),
    });
    bind(QaapLazySurfaceStylesheetsPreload).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapLazySurfaceStylesheetsPreload);
    bind(QaapDiffReviewContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapDiffReviewContribution);

    bind(QaapAiChatMobileContribution).toSelf().inSingletonScope();
    rebind(AIChatContribution).toService(QaapAiChatMobileContribution);
    bind(ShellLayoutTransformer).toService(QaapAiChatMobileContribution);
    // Child container so Work Hub's inherited input widget does not claim the
    // singleton `ai-chat:/input.aichatviewlanguage` resource used by Monaco / IDE chat.
    bind(WorkHubShellAIChatInputWidget).toSelf();
    rebind(ChatViewWidget).toDynamicValue(ctx => {
        const child = ctx.container.createChild();
        child.bind(AIChatInputWidget).to(WorkHubShellAIChatInputWidget);
        child.bind(QaapWorkHubChatViewWidget).toSelf();
        return child.get(QaapWorkHubChatViewWidget);
    });

    bind(QaapOutlineMobileContribution).toSelf().inSingletonScope();
    rebind(OutlineViewContribution).toService(QaapOutlineMobileContribution);
    bind(ShellLayoutTransformer).toService(QaapOutlineMobileContribution);

    rebind(FileNavigatorWidget).toDynamicValue(ctx => createQaapFileNavigatorWidget(ctx.container));
    bind(QaapFileNavigatorContribution).toSelf().inSingletonScope();
    rebind(FileNavigatorContribution).toService(QaapFileNavigatorContribution);

    bind(QaapNavigatorTabBarDecorator).toSelf().inSingletonScope();
    rebind(NavigatorTabBarDecorator).toService(QaapNavigatorTabBarDecorator);

    bind(QaapPushNotificationContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapPushNotificationContribution);

    // Suppress the upstream AgentNotificationService on mobile: its onActivate opens the classic-IDE
    // chat panel. The Qaap notification pipeline (turn-settle + push) owns mobile notifications and
    // routes activation to the Work Hub conversation instead. Desktop behavior is preserved.
    rebind(AgentNotificationService).to(QaapMobileAgentNotificationService).inSingletonScope();

    bind(QaapAgentCompletionContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAgentCompletionContribution);
    bind(QaapAgentDevPreviewAutopilotContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAgentDevPreviewAutopilotContribution);
    // Agent turns that change the project restart the managed dev server (server code) and reload the open preview.
    bind(QaapPreviewTurnRefreshContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapPreviewTurnRefreshContribution);
    bind(QaapTranscriptImageLightboxContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapTranscriptImageLightboxContribution);
    bind(QaapTurnSettleNotifyContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapTurnSettleNotifyContribution);
    bind(QaapWorkHubNotificationSettings).toSelf().inSingletonScope();
    bind(QaapCompletionSound).toSelf().inSingletonScope();
    bind(QaapAgentFinishedToastContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapAgentFinishedToastContribution);

    bind(QaapMobileAppTesterContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapMobileAppTesterContribution);

    bind(QaapUserAiSettingsSyncContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapUserAiSettingsSyncContribution);
});
