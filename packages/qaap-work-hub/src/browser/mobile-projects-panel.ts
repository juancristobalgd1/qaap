// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { withoutFileNameLinks } from '@theia/qaap-shared-core/lib/common/qaap-markdown-file-names';
import { environment } from '@theia/core/lib/common';
import { Emitter, Event as TheiaEvent } from '@theia/core/lib/common/event';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { Disposable } from '@theia/core/lib/common/disposable';
import { MessageService } from '@theia/core/lib/common/message-service';
import { } from '@theia/core/lib/common/';
import * as markdownit from '@theia/core/shared/markdown-it';
import * as markdownitemoji from '@theia/core/shared/markdown-it-emoji';
import type { QuickPick } from '@theia/core/lib/common/quick-pick-service';
import { QuickInputService } from '@theia/core/lib/browser/quick-input';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { AIVariableResolutionRequest, GenericCapabilitySelections } from '@theia/ai-core';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import { ChatAgent, ChatService, ChatSession } from '@theia/ai-chat';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { MobileProjectChatViewWidget } from '@theia/qaap-composer/lib/browser/mobile-project-ai-chat-input-widget';
import {
    MobileProjectEntry,
    MobileProjectFilter,
    MobileProjectsHubView,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsActiveTasks, MobileProjectTaskView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import { MobileProjectsParallelUi } from './mobile-projects-parallel-ui';
import type { QaapComposerPullRequest, QaapComposerPullRequestPill } from '@theia/qaap-composer/lib/browser/qaap-composer-pull-request-pill';
import { resolveQaapPullRequestStatus, type QaapPullRequestStatus } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-pill';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { QaapChatWorkList } from './qaap-chat-work-list';
import { MobileProjectsTeamHubUi, type WorkHubApprovalItem } from './mobile-projects-team-hub-ui';
import { QaapBackgroundContextProvider } from '@theia/qaap-shared-core/lib/browser/qaap-background-context-provider';
import type { QaapWorkHubProjectSkillRoots } from './qaap-work-hub-project-skill-roots';
import {
    type WorkHubTeamMember,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-team';
import { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import { confirmRemoveProjectDialog } from './mobile-projects-remove-confirm';
import {
    isAgentsHubExecutionSurfacePainted,
} from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { QaapChatViewStreamUpdateScheduler } from '@theia/qaap-shared-core/lib/common/qaap-chat-view-stream-update-scheduler';
import { } from './qaap-work-hub-perf-probe';
import type { } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-perf-probe';
import { QaapBoundedLruMap } from '@theia/qaap-shared-core/lib/browser/qaap-bounded-lru-map';
import {
    conversationToSummary,
    getConversation,
    QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
    QaapAgentConversationDTO,
    QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { } from '@theia/qaap-shared-core/lib/common/qaap-conversation-clipboard-text';
import { } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { MobileOpenRepositoryDialog } from './mobile-open-repository-dialog';
import {
    invalidateAgentModelsCache,
    invalidateAgentTaskListAllCache,
    type QaapAgentTaskAgentOption,
    type QaapCreateAgentTaskQaiqModel,
    type QaapQaiqModelOption,
    type QaapAgentTaskListSnapshot,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    QAAP_AGENT_MODELS_CHANGED_EVENT,
    QAAP_AGENT_SIGNED_OUT_EVENT,
    type QaapAgentModelsChangedDetail,
    type QaapAgentSignedOutDetail,
} from '@theia/qaap-shared-core/lib/common/qaap-harness-sign-out';
import { attachQaapPreviewFailureAgentHandoff } from './qaap-preview-failure-agent-handoff';
import { clearComposerAgentCatalogSession } from '@theia/qaap-composer/lib/browser/composer-agent-catalog-session-cache';
import { subscribeToDisabledHarnessesPreference } from './qaap-disabled-harness-preference';
import {
    type QaapAgentApprovalPolicyId,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    type QaapAgentToolApprovalRules,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import {
    attachComposerPlugin,
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import {
    type QaapAttachComposerImageAttachment,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import { URI } from '@theia/core/lib/common/uri';
import { type QaapSegmentedFieldController } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-form-ui';
import { buildQaapAccountMenuEntries, QAAP_AUTH_SIGN_IN_GITHUB_COMMAND, toggleQaapAccountMenu } from './qaap-workbench-account-menu';
import { resolveQaapAccountMenuProfile } from './qaap-account-avatar-visual';
import { openQaapFeedbackDialog } from './qaap-feedback-dialog';
import { createQaapEmptyWelcomeHints, syncQaapEmptyWelcomeHints } from './qaap-empty-welcome-hints';
import { QAAP_PROJECT_SWITCHER_COMMAND } from './qaap-project-switcher-contribution';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { QaapWorkHubShellSnapshotWriter } from '@theia/qaap-adapters/lib/browser/qaap-work-hub-shell-snapshot';
import type { AnnotationComposerSessionControls } from '@theia/qaap-adapters/lib/browser/qaap-preview-annotation-popover';
import { } from '@theia/qaap-composer/lib/browser/qaap-preview-annotation-composer-session';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { isQaapGithubAccountConnected, isQaapGithubAccountMissing, lookupQaapGithubPullRequest } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { MobileProjectsExecutionSurfaceTabsUi, resolveWorkHubAuxPanelForSettingsToggle, type MobileProjectsExecutionSurfaceTabsHost } from './mobile-projects-execution-surface-tabs-ui';
import { QaapWorkHubPreviewLiveClient } from './qaap-work-hub-preview-live-client';
import { openMarketplacePluginApp } from './mobile-work-hub-aux-sheet';
import { QAAP_OFFICE_MARKETPLACE, QAAP_OFFICE_VIEWER_ID } from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import { clearQaapPreviewDismissedByUser, qaapProjectPreviewDirectory } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';
import { type MobileProjectsTranscriptOverlayHost } from './mobile-projects-transcript-overlay-host';
import { TranscriptOverlayController } from './mobile-projects-transcript-overlay-controller';
import { MobileProjectsOpenTranscriptWatch } from './mobile-projects-open-transcript-watch';
import { bindTranscriptOverlayStateAccessors } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-overlay-state';
import type { WorkHubTranscriptBridge, WorkHubTranscriptPullRequestRef } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import type { MobileBottomButtonId } from '@theia/qaap-mobile-shell/lib/browser/mobile-shell-bottom-bar-widget';
import { MobileProjectsTasksHubUi, type MobileProjectsTasksHubHost } from './mobile-projects-tasks-hub-ui';
import { MobileProjectsWorkHubInboxUi, type MobileProjectsWorkHubInboxHost } from './mobile-projects-work-hub-inbox-ui';
import { MobileProjectsTheiaChatSessionUi, type MobileProjectsTheiaChatSessionHost } from './mobile-projects-theia-chat-session-ui';
import { MobileProjectsHubCatalogUi, type MobileProjectsHubCatalogHost } from './mobile-projects-hub-catalog-ui';
import { MobileProjectsProjectActionsUi, type MobileProjectsProjectActionsHost } from './mobile-projects-project-actions-ui';
import { MobileProjectsInboxPrUi, type MobileProjectsInboxPrHost } from './mobile-projects-inbox-pr-ui';
import { MobileProjectsPullRequestsSidebarUi, type MobileProjectsPullRequestsSidebarHost } from './mobile-projects-pull-requests-sidebar-ui';
import { MobileProjectsPullRequestDetailUi, type MobileProjectsPullRequestDetailHost } from '@theia/qaap-diff-review/lib/browser/mobile-projects-pull-request-detail-ui';
import { QaapPullRequestDetailPoller } from '@theia/qaap-diff-review/lib/browser/qaap-pull-request-detail-poller';
import { MobileProjectsCardMenuUi, type MobileProjectsCardMenuHost } from './mobile-projects-card-menu-ui';
import { QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS, QaapWorkHubConversationTabs, type QaapConversationTabsAction } from './qaap-work-hub-conversation-tabs';
import {
    captureQaapExplicitUrlWorkspacePath,
    findQaapProjectForUrlWorkspace,
    parseQaapUrlWorkspacePath,
    qaapUrlWorkspaceStorage,
    rememberQaapUrlWorkspacePath,
    resolveQaapUrlWorkspaceHashChange,
    shouldFollowQaapUrlWorkspaceChange,
    shouldRestoreConversationForUrlWorkspace,
} from './qaap-work-hub-url-workspace';
import { resolveWorkHubDeepLinkProject } from './qaap-work-hub-deep-link-project';
import {
    QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS,
    QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS,
} from './qaap-work-hub-automations-classes';
import type { QaapWorkHubAutomationsPage, QaapWorkHubAutomationsProject } from './qaap-work-hub-automations-page';
import { deferredAutomationsPage, deferredIssuesPage } from './qaap-work-hub-deferred-views';
import { QaapWorkHubDeferredViewNotice } from './qaap-work-hub-deferred-view-notice';
import { QaapDeferredViewGate } from '@theia/qaap-shared-core/lib/browser/qaap-deferred-view-gate';
import { QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID } from '@theia/qaap-plugins/lib/common/qaap-plugins-marketplace-command';
import type { QaapPluginComposerSelection } from '@theia/qaap-plugins/lib/common/qaap-plugin-types';
import { addQaapPluginsPageHost, getQaapPluginsPageController, type QaapPluginsPageHost } from '@theia/qaap-plugins/lib/browser/qaap-plugins-page-host';
import type { QaapWorkHubIssuesPage, QaapWorkHubIssuesProject } from './qaap-work-hub-issues-page';
import type { QaapGithubIssueSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    MobileProjectsProjectRowsUi,
    MOBILE_PROJECTS_CONVERSATIONS_COLLAPSED_LIMIT,
    type MobileProjectsProjectRowsHost,
} from './mobile-projects-project-rows-ui';
import { MobileProjectsHubTeamDataUi, type MobileProjectsHubTeamDataHost } from './mobile-projects-hub-team-data-ui';
import { MobileProjectsConversationActionsUi, type MobileProjectsConversationActionsHost } from './mobile-projects-conversation-actions-ui';
import { MobileProjectsAgentsHubInlineUi, type MobileProjectsAgentsHubInlineHost } from './mobile-projects-agents-hub-inline-ui';
import { MobileProjectsUnreadTrackerUi, type MobileProjectsUnreadTrackerHost } from './mobile-projects-unread-tracker-ui';
import {
    MobileProjectsBackgroundTaskUi,
    type MobileProjectsBackgroundTaskHost,
} from './mobile-projects-background-task-ui';
import {
    MobileProjectsChatServiceSummariesUi,
    type MobileProjectsChatServiceSummariesHost,
} from './mobile-projects-chat-service-summaries-ui';
import {
    MobileProjectsComposerHeaderUi,
    type MobileProjectsComposerHeaderHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-composer-header-ui';
import {
    MobileProjectsConversationIndexUi,
    type MobileProjectsConversationIndexHost,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui';
import {
    MobileProjectsConversationOpenUi,
    type MobileProjectsConversationOpenHost,
} from './mobile-projects-conversation-open-ui';
import {
    MobileProjectsDiffHubUi,
    type MobileProjectsDiffHubHost,
} from '@theia/qaap-diff-review/lib/browser/mobile-projects-diff-hub-ui';
import {
    MobileProjectsHomeHubUi,
    type MobileProjectsHomeHubHost,
    type WorkHubHomeQuickActionId,
} from './mobile-projects-home-hub-ui';
import {
    MobileProjectsHubHeaderUi,
    type MobileProjectsHubHeaderHost,
} from './mobile-projects-hub-header-ui';
import {
    MobileProjectsHubLandingUi,
    type MobileProjectsHubLandingHost,
} from './mobile-projects-hub-landing-ui';
import {
    MobileProjectsHubListChromeUi,
    type MobileProjectsHubListChromeHost,
} from './mobile-projects-hub-list-chrome-ui';
import {
    MobileProjectsHubQueryUi,
    type MobileProjectsHubQueryHost,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-hub-query-ui';
import {
    MobileProjectsHubRenderUi,
    type MobileProjectsHubRenderHost,
} from './mobile-projects-hub-render-ui';
import {
    MobileProjectsOverlayFactoryUi,
    type MobileProjectsOverlayFactoryHost,
} from './mobile-projects-overlay-factory-ui';
import {
    MobileProjectsProjectDetailUi,
    type MobileProjectsProjectDetailHost,
} from './mobile-projects-project-detail-ui';
import {
    MobileProjectsProjectNavigationUi,
    type MobileProjectsProjectNavigationHost,
} from './mobile-projects-project-navigation-ui';
import {
    MobileProjectsHubIncrementalUi,
    type MobileProjectsHubIncrementalPatchHost,
} from './mobile-projects-hub-incremental-ui';
import {
    MobileProjectsRenderListUi,
    type MobileProjectsRenderListHost,
} from './mobile-projects-render-list-ui';
import {
    MobileProjectsRepoFiltersUi,
    type MobileProjectsRepoFiltersHost,
} from './mobile-projects-repo-filters-ui';
import {
    MobileProjectsRepoLifecycleUi,
    type MobileProjectsRepoLifecycleHost,
} from './mobile-projects-repo-lifecycle-ui';
import {
    MobileProjectsSubtitleUi,
    type MobileProjectsSubtitleHost,
} from './mobile-projects-subtitle-ui';
import {
    MobileProjectsTasksHubAttentionUi,
    type MobileProjectsTasksHubAttentionHost,
} from './mobile-projects-tasks-hub-attention-ui';
import {
    MobileProjectsPanelLifecycleUi,
    type MobileProjectsPanelLifecycleHost,
} from './mobile-projects-panel-lifecycle-ui';
import {
    MobileProjectsPanelChromeUi,
    type MobileProjectsPanelChromeHost,
} from './mobile-projects-panel-chrome-ui';
import {
    MobileProjectsActiveTaskActionsUi,
    type MobileProjectsActiveTaskActionsHost,
} from './mobile-projects-active-task-actions-ui';
import {
    MobileProjectsWorkHubSearchUi,
    type MobileProjectsWorkHubSearchHost,
} from './mobile-projects-work-hub-search-ui';
import {
    MobileProjectsStickyComposerContextUi,
    type MobileProjectsStickyComposerContextHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-context-ui';
import {
    MobileProjectsStickyComposerAgentsUi,
    type MobileProjectsStickyComposerAgentsHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-agents-ui';
import {
    MobileProjectsStickyComposerSheetsUi,
    type MobileProjectsStickyComposerSheetsHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-sheets-ui';
import {
    MobileProjectsStickyComposerWorkspaceUi,
    type MobileProjectsStickyComposerWorkspaceHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-workspace-ui';
import {
    MobileProjectsStickyComposerColumnUi,
    type MobileProjectsStickyComposerColumnHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-column-ui';
import {
    MobileProjectsStickyComposerRenderUi,
    type MobileProjectsStickyComposerRenderHost,
} from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-render-ui';
import {
    type QaapTranscriptLiveRefreshOptions,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-live-controller';
import {
    MobileProjectsSessionsSidebarUi,
    type MobileProjectsSessionsSidebarHost,
} from './mobile-projects-sessions-sidebar-ui';
import { MobileWorkHubSessionsSidebar, shouldKeepSessionsSidebarOpenAfterNavigation } from './mobile-work-hub-sessions-sidebar';
import {
    type QaapComposerSurface,
} from '@theia/qaap-composer/lib/common/qaap-composer-surface';
import type { WorkHubCatalogAction } from '@theia/qaap-shared-core/lib/common/mobile-work-hub-catalog';
import type { QaapAppearanceModeService } from '@theia/qaap-shared-core/lib/browser/qaap-appearance-mode-service';
import {
    githubRepoKeysForProjects,
    pullRequestKey,
    type MobileWorkHubInboxItem,
} from './mobile-work-hub-inbox';
import { MobileWorkHubInboxStream } from './mobile-work-hub-inbox-stream';
import type { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { QAAP_BOOTSTRAP_PREVIEW_OPENED_EVENT } from './qaap-mobile-app-tester-contribution';
import { QAAP_NAVIGATE_TO_CONVERSATION_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-turn-settle-notifier';
import { nls } from '@theia/core/lib/common/nls';
import { QAAP_EMPTY_WELCOME_PROJECT_CLASS } from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import {
    type TranscriptWorkspaceSurfaceKey,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-workspace-surfaces-cache';
import {
    createHeaderIdeViewIcon as createHeaderIdeViewIconHelper,
    createHeaderIdeViewChevron as createHeaderIdeViewChevronHelper,
    appendHeaderOverflowSeparator as appendHeaderOverflowSeparatorHelper,
    positionHeaderIdeViewPickerMenu as positionHeaderIdeViewPickerMenuHelper,
    positionHeaderOverflowMenu as positionHeaderOverflowMenuHelper,
} from './mobile-projects-panel-dom-helpers';
import {
    projectOwnsActiveBootstrap as projectOwnsActiveBootstrapHelper,
    isCopyConversationEnabled as isCopyConversationEnabledHelper,
    resolveActiveConversationForCopy as resolveActiveConversationForCopyHelper,
    resolveConversationSummaryForCopy as resolveConversationSummaryForCopyHelper,
} from './mobile-projects-panel-helpers';
import { activateAgentsHubProjectExtracted, appendSessionsSidebarConversationItemsExtracted, bindAgentFinishedToastCallbacksExtracted, collectSessionsSidebarPinnedGroupsExtracted, createSessionsSidebarPinnedProjectGroupExtracted, createSessionsSidebarPinnedSectionExtracted, createSessionsSidebarProjectGroupExtracted, createSessionsSidebarProjectRowHeadExtracted, createSessionsSidebarShowMoreControlExtracted, disposeExtracted, ensureAgentsHubExecutionShellRenderedExtracted, getFilteredTeamHubStateExtracted, getSessionsSidebarConversationDisplayLimitExtracted, hideExtracted, installAgentsHubEmptySurfaceGuardExtracted, maybeInstallWorkHubPerfProbeExtracted, onHeaderProjectClickExtracted, onNavigateToConversationHandler, openDesktopIdeFromAgentsHubExtracted, resolveSessionsSidebarVisibleConversationsExtracted, selectHubLandingViewExtracted, syncCurrentProjectsScrollHostExtracted, syncHeaderIdeViewPickerExtracted, syncWorkHubProjectSkillRootsExtracted, touchProjectActivityByConversationIdExtracted, tryPatchHubListBeforeRebuildExtracted } from './mobile-projects-panel-render';
import { activateMessagesSurfaceForExternalSubmitExtracted, attachExternalComposerContextExtracted, attachExternalComposerImagesExtracted, attachExternalFeedbackImageEntriesExtracted, closeHeaderIdeViewPickerMenuExtracted, closeHeaderOverflowMenuExtracted, copyActiveConversationToClipboardExtracted, copyConversationToClipboardExtracted, ensureExternalSubmitConversationRenderedExtracted, ensureHeaderIdeViewPickerMenuExtracted, ensureHeaderOverflowMenuExtracted, isHeaderOverflowMenuItemEnabledExtracted, isHeaderOverflowMenuItemVisibleExtracted, onHeaderOverflowMenuClickExtracted, openConversationSummaryExtracted, openHeaderIdeViewPickerMenuExtracted, openHeaderOverflowMenuExtracted, renderHeaderOverflowMenuItemsExtracted, resolveAnnotationComposerSessionExtracted, resolveExternalComposerUploadDirExtracted, sendExternalComposerContextExtracted, shouldEmbedSessionsSidebarInPanelExtracted, submitBackgroundAgentTaskExtracted } from './mobile-projects-panel-streaming';
import { cancelOpenTranscriptStreamExtracted, collectAgentsHubRecentItemsExtracted, collectChatHubGroupsExtracted, collectReviewGroupsExtracted, collectTasksInboxGroupsExtracted, continueOpenFailedConversationWithHarnessExtracted, createInboxProjectGroupExtracted, createProjectChatSessionExtracted, forkTheiaConversationExtracted, getOrRestoreProjectChatSessionExtracted, mountTranscriptChatInputExtracted, onArchiveConversationExtracted, onCancelConversationExtracted, onDeleteConversationExtracted, onForkConversationExtracted, onRenameConversationExtracted, onRetryConversationExtracted, onSetConversationAutoApproveExtracted, onSetConversationPausedExtracted, onSetConversationPriorityExtracted, openAgentSignInTerminalExtracted, openInlineTranscriptExtracted, patchWorkHubConversationRowInPlaceExtracted, pickAgentAndSubmitExternalPromptExtracted, refreshHubChromeExtracted, refreshInboxPullRequestsExtracted, removeExternalPreviewFeedbackChipExtracted, renderIdleSubmitOptimisticExtracted, resolveExternalComposerProjectExtracted, resolveFallbackHarnessForOpenConversationExtracted, retryOpenFailedConversationTaskExtracted, retryOpenTranscriptConversationExtracted, retryOpenTranscriptStreamExtracted, seedTranscriptOptimisticSubmitExtracted, selectBackendConversationAgentExtracted, shouldUseTheiaCoderExtracted, submitExternalComposerPromptExtracted, submitTranscriptViaBackendConversationExtracted } from './mobile-projects-panel-timeline';
import { attachTranscriptChatViewWidgetExtracted, beginTranscriptDevPreviewRequestExtracted, createComposerEditorContextPanelDelegateExtracted, ensureOverlayUiExtracted, handleTranscriptStatusForAutoVerifyExtracted, openAgentsHubInlineTranscriptExtracted, refreshOpenTranscriptConversationExtracted, refreshTranscriptChecksViewsExtracted, releasePreviewForConversationExtracted, renderAgentsHubIdleSubmitOptimisticExtracted, renderChecksSectionExtracted, resolveActiveComposerContextTargetExtracted, stageTranscriptPreviewReadyUrlExtracted, syncTranscriptPreviewFromConversationExtracted } from './mobile-projects-panel-activity';

import {
    type MobileProjectsPanelDelegate,
    type MobileProjectsPanelOptions,
    type MobileProjectsHeaderOverflowMenuItem,
    type WorkHubSearchPickItem,
    type QaapDiffProjectTab,
    type TranscriptTab,
    type WorkHubSearchTarget,
    type ExecutionSurfaceTabId,
    TRANSCRIPT_CONVERSATION_CACHE_LIMIT,
} from './mobile-projects-panel-types';

// Re-export types for external consumers
export {
    type MobileProjectsPanelDelegate,
    type MobileProjectsPanelOptions,
    type MobileProjectsHeaderOverflowMenuItem,
    type WorkHubSearchPickItem,
    type QaapDiffProjectTab,
    type TranscriptTab,
    type WorkHubSearchTarget,
    TRANSCRIPT_CONVERSATION_CACHE_LIMIT,
} from './mobile-projects-panel-types';

import {
    applyPanelOptions,
    wireTranscriptFileOpeners,
    createPanelRoot,
    onBootstrapPreviewOpenedHandler,
    onAuthSessionChangedHandler,
} from './mobile-projects-panel-init';
import type { MobileViewToggleId } from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
import { ensurePullRequestsSurfaceCss } from './ensure-pull-requests-surface-css';
import {
    QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND,
    QAAP_WORK_HUB_OPEN_ISSUES_COMMAND,
    QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND,
} from '../common/qaap-work-hub-command-palette';

export class MobileProjectsPanel implements WorkHubTranscriptBridge {
    /** Max conversation rows per repo card before "More" expands the list. */
    protected static readonly CONVERSATIONS_COLLAPSED_LIMIT = MOBILE_PROJECTS_CONVERSATIONS_COLLAPSED_LIMIT;

    /** Max automatic verify→fix loops before the closed loop gives up (avoids runaway turns/cost). */
    protected readonly transcriptMarkdownIt = withoutFileNameLinks(markdownit({ linkify: true }).use(markdownitemoji.full));

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    /** The center column as the plugin marketplace page's host. It resolves only while this panel is on screen. */
    protected readonly pluginsPageHost: QaapPluginsPageHost = {
        resolveMount: () => this.root.classList.contains(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS) || !this.isVisible()
            ? undefined
            : this.currentProjectsScrollHost(),
        onDidChangeVisibility: visible => { this.onPluginsPageVisibilityChanged(visible); },
        tryPlugin: plugin => this.addPluginToComposer(plugin),
        openPluginApp: (pluginId, appId) => openMarketplacePluginApp({
            desktopPanel: () => this.executionSurfaceTabsUi.claimWorkHubAuxPanel(),
            openMobileSheet: tab => this.executionSurfaceTabsUi.openMobileAuxSheet(tab),
        }, pluginId, appId),
    };
    /** Registers {@link pluginsPageHost} for the panel's lifetime. */
    protected readonly pluginsPageHostRelease = addQaapPluginsPageHost(this.pluginsPageHost);
    public readonly root: HTMLElement;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly scroll: HTMLElement;
    protected readonly stickyComposerHost: HTMLElement;
    protected readonly subtitleEl: HTMLElement;
    protected readonly filtersHost: HTMLElement;
    protected readonly searchToggleBtn: HTMLButtonElement;
    protected workHubSearchQuickPick: QuickPick<WorkHubSearchPickItem> | undefined;
    protected workHubSearchQuickPickDispose: Disposable = Disposable.NULL;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly accountBtn: HTMLButtonElement;
    protected readonly accountAvatar: HTMLSpanElement;
    protected readonly titleBlock: HTMLElement;
    protected readonly titleRow: HTMLElement;
    protected readonly titleEl: HTMLHeadingElement;
    protected readonly titleAttentionEl: HTMLSpanElement;
    protected readonly headerBackBtn: HTMLButtonElement;
    protected readonly sessionsMenuBtn: HTMLButtonElement;
    protected readonly headerProjectCluster: HTMLElement;
    protected readonly headerConversationTabsHost: HTMLElement;
    protected conversationTabs: QaapWorkHubConversationTabs | undefined;
    protected conversationTabsDispose: Disposable = Disposable.NULL;
    /** Project of each conversation a tab showed in this page, so a tab reopens it in the same project. */
    protected readonly conversationTabProjects = new Map<string, MobileProjectEntry>();
    protected readonly headerProjectBtn: HTMLButtonElement;
    protected readonly headerProjectLabelEl: HTMLSpanElement;
    protected readonly headerConversationsBtn: HTMLButtonElement;
    protected readonly headerNewChatBtn: HTMLButtonElement;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly headerOverflowMenuBtn: HTMLButtonElement;
    protected readonly newFabBtn: HTMLButtonElement;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly headerIdeViewPickerHost: HTMLElement;
    protected readonly headerSurfacePickerHost: HTMLElement;
    protected readonly headerExecutionCluster: HTMLElement;
    protected readonly headerPreviewRunHost: HTMLElement;
    protected readonly headerFilesMoreHost: HTMLElement;
    protected readonly headerViewModeSwitchHost: HTMLElement;
    protected readonly headerIdeAgentsSwitchHost: HTMLElement;
    protected readonly headerExecutionTabsHost: HTMLElement;
    protected readonly pullRequestHeaderEl: HTMLElement;
    protected headerSurfacePicker?: QaapSegmentedFieldController<MobileBottomButtonId>;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public headerIdeViewPickerBtn: HTMLButtonElement | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public headerIdeViewPickerMenu: HTMLElement | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public headerIdeViewPickerDismiss: Disposable = Disposable.NULL;
    protected headerExecutionTabsProjectId: string | undefined;
    protected filter: MobileProjectFilter = 'all';
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public hubView: MobileProjectsHubView = 'tasks';
    protected query = '';
    protected agentApprovalsFetchGeneration = 0;
    /** Project ids whose conversation list is fully expanded (not capped at {@link CONVERSATIONS_COLLAPSED_LIMIT}). */
    protected readonly expandedConversationProjectIds = new Set<string>();
    protected readonly diffProjectTabsHost: HTMLElement;
    protected readonly diffWidgetHost: HTMLElement;
    protected diffProjectTabs: QaapDiffProjectTab[] = [];
    protected diffActiveProjectId: string | undefined;
    protected diffScanning = false;
    protected diffPendingPreferredProjectId: string | undefined;
    /** When true, diff is scoped to one repo (workspace sheet) instead of cross-project hub tabs. */
    protected diffScopedToProject = false;
    /** Project row to restore when leaving a scoped diff via the header back control. */
    protected diffReturnProjectId: string | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public projects: MobileProjectEntry[] = [];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public visible = false;
    /** Id of the single project row currently expanded; undefined when all are collapsed. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public expandedId: string | undefined;
    /**
     * True when the expansion was driven by the user (vs. the auto-expand of the current workspace
     * at render time). When true, renderList hides the other project rows so the user can focus
     * on the expanded project's chats without surrounding noise; collapsing restores the full list.
     */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public soloExpanded = false;
    /** Once the user collapses the current workspace row, do not auto-expand it again. */
    protected suppressCurrentAutoExpand = false;
    /** Last measured lift for the home FAB so it does not jump when the sticky composer hides. */
    protected stickyComposerFabLiftPx = 0;
    protected stickyComposerFabLiftObserver: ResizeObserver | undefined;
    protected stickyComposerDraft = '';
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public stickyComposerContext: StickyComposerContextEntry[] = [];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public stickyComposerPinnedAgentId: string | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public stickyComposerAgentModel: QaapCreateAgentTaskQaiqModel | undefined;
    protected stickyComposerBackendAgents: QaapAgentTaskAgentOption[] = [];
    protected stickyComposerQaiqModels: QaapQaiqModelOption[] = [];
    protected stickyComposerAgentSheet: HTMLElement | undefined;
    protected stickyComposerModeSheet: HTMLElement | undefined;
    protected stickyComposerApprovalSheet: HTMLElement | undefined;
    protected stickyComposerWorkspaceSheet: HTMLElement | undefined;
    protected stickyComposerContextUsageSheet: HTMLElement | undefined;
    protected stickyComposerCapabilitySheet: HTMLElement | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public agentsHubSelectedProjectId: string | undefined;
    protected readonly composerWorkspaceBranchByProjectId = new Map<string, string>();
    protected stickyComposerModeId: string | undefined;
    protected stickyComposerApprovalPolicyId: QaapAgentApprovalPolicyId | undefined;
    protected stickyComposerToolApprovalRules: QaapAgentToolApprovalRules | undefined;
    protected stickyComposerSurface: QaapComposerSurface = 'task';
    protected tasksHubSurface: QaapComposerSurface = 'task';
    /** When true, Agents tab shows the legacy full inbox instead of the new landing. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public agentsHubLegacyInbox = false;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public sessionsSidebar: MobileWorkHubSessionsSidebar | undefined;
    protected automationsPage: QaapWorkHubAutomationsPage | undefined;
    protected issuesPage: QaapWorkHubIssuesPage | undefined;
    /** Latest request for a center page (Automations, Issues, PR detail, Settings sheet); a load that finishes after it was superseded or closed opens nothing. */
    protected readonly centerPageGate = new QaapDeferredViewGate();
    /** Project session groups expanded in the sessions sidebar accordion. */
    protected readonly sessionsSidebarExpandedProjectIds = new Set<string>();
    /** Per-project visible session count in the sidebar (undefined → default collapsed limit). */
    protected readonly sessionsSidebarVisibleConversationCountByProjectId = new Map<string, number>();
    protected sessionsSidebarAccordionDefaultsApplied = false;
    protected agentChatInputSession: ChatSession | undefined;
    // Bounded so a long-lived tab that opens many conversations does not retain every full DTO for
    // the tab's lifetime (each can be tens of KB). LRU keeps the recently-viewed ones hot.
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly transcriptConversationCache: Map<string, QaapAgentConversationDTO> =
        new QaapBoundedLruMap<string, QaapAgentConversationDTO>(TRANSCRIPT_CONVERSATION_CACHE_LIMIT);

    /** Transcript overlay controller — state bag + `MobileProjectsTranscript*Ui` modules (Phase 3). */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public transcriptController!: TranscriptOverlayController;
    /** The one place the open transcript reaches the computer watch (see MobileProjectsOpenTranscriptWatch). */
    public readonly openTranscriptWatch = new MobileProjectsOpenTranscriptWatch(
        () => this.cloudHandoff,
        // A read mark still held back must go now: saved later, it would cover output produced off screen.
        conversationId => this.conversationFlags?.flushReadMark(conversationId),
    );

    /** Single cast surface for all `MobileProjectsTranscript*Ui` host contracts. */
    protected get transcriptOverlayHost(): MobileProjectsTranscriptOverlayHost {
        return this as unknown as MobileProjectsTranscriptOverlayHost;
    }

    protected get transcriptUi() { return this.transcriptController.transcriptUi; }
    protected get transcriptHistoryUi() { return this.transcriptController.historyUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptComposerUi() { return this.transcriptController.composerUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptStickyComposerUi() { return this.transcriptController.stickyComposerUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptSheetUi() { return this.transcriptController.sheetUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptSurfacesUi() { return this.transcriptController.surfacesUi; }
    protected get transcriptHeaderUi() { return this.transcriptController.headerUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptSubmitUi() { return this.transcriptController.submitUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptMessagesUi() { return this.transcriptController.messagesUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptLiveUi() { return this.transcriptController.liveUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public get transcriptVerifyUi() { return this.transcriptController.verifyUi; }
    /** Turn-end result card actions, implemented by the sticky composer. */
    public get turnResultApi() { return this.transcriptController.stickyComposerUi; }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hasEditorEdits?: () => boolean;
    public readonly backgroundTaskUi = new MobileProjectsBackgroundTaskUi(this as unknown as MobileProjectsBackgroundTaskHost);
    protected readonly chatServiceSummariesUi = new MobileProjectsChatServiceSummariesUi(this as unknown as MobileProjectsChatServiceSummariesHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly composerHeaderUi = new MobileProjectsComposerHeaderUi(this as unknown as MobileProjectsComposerHeaderHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly sessionsSidebarUi = new MobileProjectsSessionsSidebarUi(this as unknown as MobileProjectsSessionsSidebarHost);
    protected readonly conversationIndexUi = new MobileProjectsConversationIndexUi(this as unknown as MobileProjectsConversationIndexHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly conversationOpenUi = new MobileProjectsConversationOpenUi(this as unknown as MobileProjectsConversationOpenHost);
    protected readonly diffHubUi = new MobileProjectsDiffHubUi(this as unknown as MobileProjectsDiffHubHost);
    protected readonly homeHubUi = new MobileProjectsHomeHubUi(this as unknown as MobileProjectsHomeHubHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hubHeaderUi = new MobileProjectsHubHeaderUi(this as unknown as MobileProjectsHubHeaderHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hubLandingUi = new MobileProjectsHubLandingUi(this as unknown as MobileProjectsHubLandingHost);
    protected readonly hubListChromeUi = new MobileProjectsHubListChromeUi(this as unknown as MobileProjectsHubListChromeHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hubQueryUi = new MobileProjectsHubQueryUi(this as unknown as MobileProjectsHubQueryHost);
    protected readonly hubRenderUi = new MobileProjectsHubRenderUi(this as unknown as MobileProjectsHubRenderHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly overlayFactoryUi = new MobileProjectsOverlayFactoryUi(this as unknown as MobileProjectsOverlayFactoryHost);
    /** Live SSE client that opens the right-side Browser panel and executes agent browser commands visibly. */
    public readonly previewLiveClient = new QaapWorkHubPreviewLiveClient({
        isVisible: () => this.visible && this.executionSurfaceTabsUi.isRenderedOnScreen(),
        getActiveTarget: () => {
            const target = this.executionSurfaceTabsUi.resolveWorkHubAuxPanelTarget();
            if (target) {
                return { project: target.project, summary: target.summary };
            }
            const overlay = this.transcriptOverlayHost;
            if (overlay.transcriptOpenProject && overlay.transcriptOpenSummary) {
                return { project: overlay.transcriptOpenProject, summary: overlay.transcriptOpenSummary };
            }
            return undefined;
        },
        getActiveTab: project => this.executionSurfaceTabsUi.executionSurfaceTabForProject(project),
        getProjectFolder: () => this.resolveSelectedProjectCwd(),
        openOfficeApp: app => openMarketplacePluginApp({
            desktopPanel: () => this.executionSurfaceTabsUi.claimWorkHubAuxPanel(),
            openMobileSheet: tab => this.executionSurfaceTabsUi.openMobileAuxSheet(tab),
        }, `${app}@${QAAP_OFFICE_MARKETPLACE}`, QAAP_OFFICE_VIEWER_ID),
        openAndMountPreview: (target, url, options) => {
            const overlay = this.transcriptOverlayHost;
            const directory = qaapProjectPreviewDirectory(this.projectsService, target.project);
            clearQaapPreviewDismissedByUser(directory);
            overlay.transcriptPreviewSuppressedByUser = false;
            overlay.transcriptPreviewRequestPending = false;
            overlay.transcriptPreviewRequestRunning = false;
            const updatedProject: MobileProjectEntry = { ...target.project, previewUrl: url };
            this.projects = this.projects.map(candidate => candidate.id === updatedProject.id ? updatedProject : candidate);
            if (overlay.transcriptOpenProject?.id === updatedProject.id) {
                overlay.transcriptOpenProject = updatedProject;
            }
            void this.projectsService.recordProjectPreviewUrl(updatedProject, url).catch(() => undefined);
            const scopeId = this.transcriptSurfacesUi.previewScopeId(target.summary);
            this.transcriptSurfacesUi.setProbeReadyPreviewUrl(scopeId, url);
            this.transcriptSurfacesUi.showPrimaryBrowserTab(target.summary);
            this.executionSurfaceTabsUi.selectTranscriptTab('preview', updatedProject, target.summary);
            const host = this.transcriptSurfacesUi.executionPreviewHost();
            if (host) {
                const prevChrome = overlay.transcriptEmbeddedPreview;
                const prevUrl = prevChrome?.getCurrentUrl();
                this.transcriptSurfacesUi.mountTranscriptEmbeddedPreview(host, url, updatedProject, target.summary);
                if (options?.hardReload && prevChrome && prevChrome === overlay.transcriptEmbeddedPreview && prevUrl === url) {
                    if (prevChrome.hardReload) {
                        prevChrome.hardReload();
                    } else {
                        prevChrome.reload();
                    }
                }
            }
        },
        stagePreviewReady: (target, url) => {
            const scopeId = this.transcriptSurfacesUi.previewScopeId(target.summary);
            this.transcriptSurfacesUi.stageTranscriptPreviewReadyUrl(scopeId, url);
        },
        getMountedPreviewChrome: () => {
            // Only agent browser commands ask for the chrome: let the user watch them on the preview tab.
            this.transcriptSurfacesUi.showPrimaryBrowserTab();
            return this.transcriptOverlayHost.transcriptEmbeddedPreview;
        },
        openAndAttachTerminal: (target, terminalId, options) =>
            this.transcriptSurfacesUi.attachTranscriptTerminalById(target.project, target.summary, terminalId, options?.title),
    });
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly panelLifecycleUi = new MobileProjectsPanelLifecycleUi(this as unknown as MobileProjectsPanelLifecycleHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly panelChromeUi = new MobileProjectsPanelChromeUi(this as unknown as MobileProjectsPanelChromeHost);
    protected readonly activeTaskActionsUi = new MobileProjectsActiveTaskActionsUi(this as unknown as MobileProjectsActiveTaskActionsHost);
    protected readonly projectDetailUi = new MobileProjectsProjectDetailUi(this as unknown as MobileProjectsProjectDetailHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly projectNavigationUi = new MobileProjectsProjectNavigationUi(this as unknown as MobileProjectsProjectNavigationHost);
    protected readonly renderListUi = new MobileProjectsRenderListUi(this as unknown as MobileProjectsRenderListHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hubIncrementalUi = new MobileProjectsHubIncrementalUi(this as unknown as MobileProjectsHubIncrementalPatchHost);
    /** Coalesces bursty hub list rebuilds from WS/SSE into one paint per animation frame. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly hubListRenderScheduler = new QaapChatViewStreamUpdateScheduler(
        () => this.renderListUi.renderList(),
        () => 0,
    );
    protected readonly repoFiltersUi = new MobileProjectsRepoFiltersUi(this as unknown as MobileProjectsRepoFiltersHost);
    protected readonly repoLifecycleUi = new MobileProjectsRepoLifecycleUi(this as unknown as MobileProjectsRepoLifecycleHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly subtitleUi = new MobileProjectsSubtitleUi(this as unknown as MobileProjectsSubtitleHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly tasksHubAttentionUi = new MobileProjectsTasksHubAttentionUi(this as unknown as MobileProjectsTasksHubAttentionHost);
    protected readonly workHubSearchUi = new MobileProjectsWorkHubSearchUi(this as unknown as MobileProjectsWorkHubSearchHost);
    protected readonly stickyComposerContextUi = new MobileProjectsStickyComposerContextUi(this as unknown as MobileProjectsStickyComposerContextHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly stickyComposerAgentsUi = new MobileProjectsStickyComposerAgentsUi(this as unknown as MobileProjectsStickyComposerAgentsHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly stickyComposerSheetsUi = new MobileProjectsStickyComposerSheetsUi(this as unknown as MobileProjectsStickyComposerSheetsHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly stickyComposerWorkspaceUi = new MobileProjectsStickyComposerWorkspaceUi(this as unknown as MobileProjectsStickyComposerWorkspaceHost);
    protected readonly stickyComposerColumnUi = new MobileProjectsStickyComposerColumnUi(this as unknown as MobileProjectsStickyComposerColumnHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly stickyComposerRenderUi = new MobileProjectsStickyComposerRenderUi(this as unknown as MobileProjectsStickyComposerRenderHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly executionSurfaceTabsUi = new MobileProjectsExecutionSurfaceTabsUi(this as unknown as MobileProjectsExecutionSurfaceTabsHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly tasksHubUi = new MobileProjectsTasksHubUi(this as unknown as MobileProjectsTasksHubHost);
    protected readonly hubCatalogUi = new MobileProjectsHubCatalogUi(this as unknown as MobileProjectsHubCatalogHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly inboxPrUi = new MobileProjectsInboxPrUi(this as unknown as MobileProjectsInboxPrHost);
    protected readonly pullRequestsSidebarUi = new MobileProjectsPullRequestsSidebarUi(this as unknown as MobileProjectsPullRequestsSidebarHost);
    protected readonly pullRequestDetailUi = new MobileProjectsPullRequestDetailUi(this as unknown as MobileProjectsPullRequestDetailHost);
    /** Keeps the open pull request's checks current; asks nothing while the panel is hidden. */
    protected readonly pullRequestDetailPoller = new QaapPullRequestDetailPoller({
        current: () => this.pullRequestDetail,
        refresh: async pullRequest => {
            if (this.visible) {
                await this.pullRequestsSidebarUi.refreshPullRequest(pullRequest);
            }
        },
    });
    protected readonly cardMenuUi = new MobileProjectsCardMenuUi(this as unknown as MobileProjectsCardMenuHost);
    protected readonly projectRowsUi = new MobileProjectsProjectRowsUi(this as unknown as MobileProjectsProjectRowsHost);
    protected readonly hubTeamDataUi = new MobileProjectsHubTeamDataUi(this as unknown as MobileProjectsHubTeamDataHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly conversationActionsUi = new MobileProjectsConversationActionsUi(this as unknown as MobileProjectsConversationActionsHost);
    protected readonly projectActionsUi = new MobileProjectsProjectActionsUi(this as unknown as MobileProjectsProjectActionsHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly workHubInboxUi = new MobileProjectsWorkHubInboxUi(this as unknown as MobileProjectsWorkHubInboxHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly theiaChatSessionUi = new MobileProjectsTheiaChatSessionUi(this as unknown as MobileProjectsTheiaChatSessionHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly agentsHubInlineUi = new MobileProjectsAgentsHubInlineUi(this as unknown as MobileProjectsAgentsHubInlineHost);
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly unreadTrackerUi = new MobileProjectsUnreadTrackerUi(this as unknown as MobileProjectsUnreadTrackerHost);
    /** Shared Changes · Preview · Files · Terminal tab per project (task surface + transcript sheet). */
    protected readonly executionSurfaceTabByProjectId = new Map<string, TranscriptTab>();
    protected projectDetailExpandedId: string | undefined;
    protected projectDetailTabStrip: HTMLElement | undefined;
    protected overlayUi: {
        parallel: MobileProjectsParallelUi;
        chatWork: QaapChatWorkList;
        pullRequest: QaapComposerPullRequestPill;
        teamHub: MobileProjectsTeamHubUi;
    } | undefined;
    /** Monotonic counter that disambiguates each AIChatInputWidget instance from the WidgetManager cache. */
    protected agentChatInputMountSeq = 0;
    /** Last-flashed task id — drives the highlight animation when a fresh task appears. */
    protected justAddedTaskId: string | undefined;
    /** cwd resolved after clone/prepare — keyed by project id when uri is not yet on the card. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly preparedCwdByProjectId = new Map<string, string>();
    protected inboxPullRequests: QaapGithubPullRequestSummary[] = [];
    protected inboxPullRequestsLoading = false;
    protected inboxPullRequestsLoaded = false;
    protected inboxGithubLogin: string | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public pullRequestDetail: QaapGithubPullRequestSummary | undefined;
    /** Server GitHub session for inbox PRs (undefined when no GitHub repos in the hub). */
    protected inboxGithubSignedIn: boolean | undefined;
    /** Bumps when the inbox tab is re-entered so stale PR fetches cannot repaint. */
    protected inboxLoadGeneration = 0;
    /** True until the first conversations prime resolves, so Tasks shows a skeleton instead of an empty flash. */
    protected tasksFirstLoadPending = true;
    /** Safety timer so a rejected initial prime can never strand the Tasks skeleton. */
    protected tasksFirstLoadFallback: number | undefined;
    protected inboxPullRequestsAbort: AbortController | undefined;
    protected readonly chatServiceSessionSummariesByProjectId = new Map<string, QaapAgentConversationSummaryDTO[]>();
    protected executionTabOverflowMenu: HTMLElement | undefined;
    protected executionTabOverflowAnchor: HTMLElement | undefined;
    protected executionTabOverflowDispose: Disposable = Disposable.NULL;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public headerOverflowMenu: HTMLElement | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public headerOverflowMenuDismiss: Disposable = Disposable.NULL;
    protected openRepoDialog: MobileOpenRepositoryDialog | undefined;
    protected dragDismissDispose: Disposable = Disposable.NULL;
    protected pullToRefreshDispose: Disposable = Disposable.NULL;
    protected lastTitleTap = 0;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly homeMode: boolean;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly whenFrontendReadyProvider: (() => Promise<void>) | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly activeTasks: MobileProjectsActiveTasks | undefined;

    /** Resolves when the frontend app is 'ready'; immediately when no provider was wired. */
    whenFrontendReady(): Promise<void> {
        return this.whenFrontendReadyProvider?.() ?? Promise.resolve();
    }
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly conversations: MobileProjectsConversations | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly backgroundContext: QaapBackgroundContextProvider | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly inboxStream: MobileWorkHubInboxStream | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly conversationFlags: MobileProjectsConversationFlags | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly createChatInputWidget: MobileProjectsPanelOptions['createChatInputWidget'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly createChatViewWidget: MobileProjectsPanelOptions['createChatViewWidget'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly createDiffReviewWidget: MobileProjectsPanelOptions['createDiffReviewWidget'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly pickContextVariable: MobileProjectsPanelOptions['pickContextVariable'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly dropComposerFiles: MobileProjectsPanelOptions['dropComposerFiles'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly formatContextChip: MobileProjectsPanelOptions['formatContextChip'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly resolveAttachmentPreview: MobileProjectsPanelOptions['resolveAttachmentPreview'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly getComposerVariables: MobileProjectsPanelOptions['getComposerVariables'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly getComposerSkills: MobileProjectsPanelOptions['getComposerSkills'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly getComposerSlashCommands: MobileProjectsPanelOptions['getComposerSlashCommands'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly chatService: ChatService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly chatAgentService: ChatAgentService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly messageService: MessageService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly resolveVerifyChecks: MobileProjectsPanelOptions['resolveVerifyChecks'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly openTranscriptFile: MobileProjectsPanelOptions['openTranscriptFile'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly uploadComposerFeedbackImages: MobileProjectsPanelOptions['uploadComposerFeedbackImages'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly openTranscriptReviewFile: (filePath: string) => void | Promise<void>;
    /**
     * Opens the IDE Source Control view for aggregate transcript changes. Assigned from the options
     * by `applyPanelOptions` and read through {@link MobileProjectsExecutionSurfaceTabsHost}; it was
     * previously set without being declared on the class.
     * @internal Used by the extracted mobile-projects-panel-* modules.
     */
    public openTranscriptChanges: MobileProjectsPanelOptions['openTranscriptChanges'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly createTranscriptFilesViewServices: MobileProjectsPanelOptions['createTranscriptFilesViewServices'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly createTranscriptTerminalViewServices: MobileProjectsPanelOptions['createTranscriptTerminalViewServices'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly previewSurfaceRegistry: MobileProjectsPanelOptions['previewSurfaceRegistry'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly previewInspectorDeps: MobileProjectsPanelOptions['previewInspectorDeps'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly previewClipboard: MobileProjectsPanelOptions['clipboard'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly readPreference: MobileProjectsPanelOptions['readPreference'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly preferenceService: PreferenceService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly appearanceModeService: QaapAppearanceModeService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly keybindingRegistry: MobileProjectsPanelOptions['keybindingRegistry'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly getRegisteredLanguageModels: MobileProjectsPanelOptions['getRegisteredLanguageModels'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly quickInputService: QuickInputService | undefined;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly commitMessageAi: MobileProjectsPanelOptions['commitMessageAi'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly composerPromptImprover: MobileProjectsPanelOptions['composerPromptImprover'];
    /** Desktop ↔ cloud handoff UI; `undefined` or unavailable outside the desktop app (`doc/qaap-cloud-handoff.md`). */
    public readonly cloudHandoff: MobileProjectsPanelOptions['cloudHandoff'];
    /** @internal Footer notices of the sessions sidebar. */
    public readonly sidebarNotices: MobileProjectsPanelOptions['sidebarNotices'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly openPreferencesSheet: MobileProjectsPanelOptions['openPreferencesSheet'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly openBillingSheet: MobileProjectsPanelOptions['openBillingSheet'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly openAiConfigurationSheet: MobileProjectsPanelOptions['openAiConfigurationSheet'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly headerOverflowMenuGroups: MobileProjectsPanelOptions['headerOverflowMenuGroups'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly sessionsSidebarContainer: MobileProjectsPanelOptions['sessionsSidebarContainer'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly mobileIdeViewPicker: MobileProjectsPanelOptions['mobileIdeViewPicker'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly agentFinishedToast: MobileProjectsPanelOptions['agentFinishedToast'];
    readonly projectBootstrap: QaapProjectBootstrapService | undefined;
    readonly agUiFrontendTools: MobileProjectsPanelOptions['agUiFrontendTools'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly expandComposerDraftForSubmit: MobileProjectsPanelOptions['expandComposerDraftForSubmit'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly applyComposerAttachmentsToDraft: MobileProjectsPanelOptions['applyComposerAttachmentsToDraft'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly composerEditorContextService: MobileProjectsPanelOptions['composerEditorContextService'];
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly workHubProjectSkillRoots: QaapWorkHubProjectSkillRoots | undefined;
    protected activeTasksDispose: Disposable = Disposable.NULL;
    protected conversationsDispose: Disposable = Disposable.NULL;
    protected inboxStreamDispose: Disposable = Disposable.NULL;
    protected chatServiceDispose: Disposable = Disposable.NULL;
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public agentsHubEmptySurfaceGuardDispose: Disposable = Disposable.NULL;
    protected readonly chatSessionModelDisposables = new Map<string, Disposable>();
    protected readonly chatSessionProjectIds = new Map<string, string>();
    protected chatServiceRefreshHandle: number | undefined;
    /** Agents tab: unified execution shell (tabs + surfaces) in-panel, no body overlay. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public agentsHubShellActive = false;
    /** Agents tab: a real session is open in the shell (header back returns to idle shell). */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public agentsHubInlineActive = false;
    protected agentsHubInlineChatHost: HTMLElement | undefined;
    protected agentsHubInlineTranscriptRoot: HTMLElement | undefined;
    protected agentsHubInlineExecutionRoot: HTMLElement | undefined;
    protected agentsHubInlineTabStrip: HTMLElement | undefined;
    protected readonly onDocumentPointerDown = (ev: PointerEvent): void => {
        this.cardMenuUi.handleDocumentPointerDown(ev);
    };

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public refreshProjectsInFlight: Promise<void> | undefined;

    protected readonly onAuthSessionChanged = (): void => {
        this.panelLifecycleUi.updateAccountAvatar();
        this.sessionsSidebar?.updateAccountAvatar();
        // The full-screen chat of a phone hangs from the body, not from this panel.
        syncQaapEmptyWelcomeHints(document, !isQaapGithubAccountMissing());
        onAuthSessionChangedHandler(this);
    };

    protected readonly onAccountClick = (): void => {
        toggleQaapAccountMenu(
            this.accountBtn,
            this.commands,
            buildQaapAccountMenuEntries(isQaapGithubAccountConnected(), {
                workHub: true,
                openBilling: environment.electron.is() ? undefined : () => this.openBillingSheet?.(),
                openSettings: () => {
                    this.closeAutomationsPage();
                    this.closeIssuesPage();
                    this.closePullRequestDetail();
                    return this.commands.executeCommand(QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND);
                },
                openFeedback: () => openQaapFeedbackDialog(this.commands),
                openCommandSearch: () => this.openWorkHubCommandSearch(),
                appearance: this.appearanceModeService,
                profile: resolveQaapAccountMenuProfile(),
            }),
        );
    };

    constructor(
        /** @internal Used by the extracted mobile-projects-panel-* modules. */
        public readonly projectsService: MobileProjectsService,
        /** @internal Used by the extracted mobile-projects-panel-* modules. */
        public readonly commands: CommandRegistry,
        protected readonly delegate: MobileProjectsPanelDelegate,
        options: MobileProjectsPanelOptions = {},
    ) {
        this.transcriptController = new TranscriptOverlayController(
            this as unknown as MobileProjectsTranscriptOverlayHost,
            this,
        );
        bindTranscriptOverlayStateAccessors(this, this.transcriptController.state);
        // After the state accessors: this one also reports every write to the open transcript to the computer watch.
        this.openTranscriptWatch.install(this, this.transcriptController.state);
        this.hasEditorEdits = options.hasEditorEdits;
        applyPanelOptions(this, options);
        wireTranscriptFileOpeners(this, options);
        createPanelRoot(this);

        const grabber = this.panelChromeUi.constructPanelShell();
        this.panelChromeUi.wirePanelInteractions(grabber, this.onAuthSessionChanged);
        this.installAgentsHubEmptySurfaceGuard();
        window.addEventListener(QAAP_BOOTSTRAP_PREVIEW_OPENED_EVENT, this.onBootstrapPreviewOpened);
        window.addEventListener(QAAP_NAVIGATE_TO_CONVERSATION_EVENT, this.onNavigateToConversation);
        window.addEventListener(QAAP_AGENT_SIGNED_OUT_EVENT, this.onAgentSignedOut);
        window.addEventListener(QAAP_AGENT_MODELS_CHANGED_EVENT, this.onAgentModelsChanged);
        window.addEventListener('hashchange', this.onUrlWorkspaceHashChange);
        this.bindAgentFinishedToastCallbacks();
        // A preview that fails because of the app goes back to the open task's agent, so the task continues.
        this.previewFailureHandoff = this.projectBootstrap
            ? attachQaapPreviewFailureAgentHandoff(this.projectBootstrap, () => this.transcriptController.state.transcriptOpenSummary)
            : undefined;
    }

    /** @internal Disposed with the panel (see disposeExtracted). */
    public previewFailureHandoff: Disposable | undefined;

    /**
     * Workspace path this page load was explicitly sent to through the URL fragment (not a plain reload of this
     * tab): its project becomes the Work Hub selection, and the reload restore only reopens its conversations.
     */
    protected readonly explicitUrlWorkspacePath = captureQaapExplicitUrlWorkspacePath(typeof window !== 'undefined' ? window : undefined);
    /** {@link explicitUrlWorkspacePath} (or a later fragment change) until the project list knows its project. */
    protected pendingUrlWorkspacePath: string | undefined = this.explicitUrlWorkspacePath;

    /** A fragment change in a loaded tab (WorkspaceService only reads it at boot) moves Work Hub to its project. */
    protected readonly onUrlWorkspaceHashChange = (): void => {
        const fragmentPath = parseQaapUrlWorkspacePath(window.location.hash);
        // Read before the selection changes: afterwards the idle shell already reports the URL project.
        const shownProjectId = this.hubHeaderUi.resolveHeaderProject()?.id;
        const following = !!fragmentPath
            && shouldFollowQaapUrlWorkspaceChange(fragmentPath, this.projectsService.getCurrentWorkspaceCwd());
        if (following) {
            this.pendingUrlWorkspacePath = fragmentPath;
        }
        const project = following ? this.takeUrlWorkspaceProject() : undefined;
        const action = resolveQaapUrlWorkspaceHashChange({
            fragmentPath,
            currentWorkspacePath: this.projectsService.getCurrentWorkspaceCwd(),
            projectFound: !!project,
            shownProjectId,
            targetProjectId: project?.id,
            panelShowing: this.visible && !this.root.classList.contains(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS),
        });
        if (action === 'remember') {
            rememberQaapUrlWorkspacePath(qaapUrlWorkspaceStorage(window), fragmentPath);
        } else if (action === 'select' && this.visible) {
            // Repaint the header and composer chip with the new selection (a hidden panel paints on show).
            this.render();
        } else if (action === 'open' && project) {
            // Same path as the sidebar's "New task" on a project row: the idle composer scoped to that project.
            void this.openEmptyMobileChatSheet(project);
        }
    };

    /** Project id the URL workspace selected, followed while the first paint's cached ids give way to loaded ones. */
    protected urlWorkspaceProjectId: string | undefined;

    /**
     * The project of {@link pendingUrlWorkspacePath} once loaded: it becomes the selection and the pending path
     * clears. A selection made from the URL is re-resolved when `loadProjects()` replaces the cached entry's id.
     */
    protected takeUrlWorkspaceProject(): MobileProjectEntry | undefined {
        const lostUrlSelection = this.urlWorkspaceProjectId !== undefined
            && this.agentsHubSelectedProjectId === this.urlWorkspaceProjectId
            && !this.projects.some(candidate => candidate.id === this.urlWorkspaceProjectId);
        const path = this.pendingUrlWorkspacePath ?? (lostUrlSelection ? this.urlWorkspaceSelectedPath : undefined);
        if (!path) {
            return undefined;
        }
        const project = findQaapProjectForUrlWorkspace(this.projects, path,
            candidate => this.projectsService.getProjectCwd(candidate) ?? this.preparedCwdByProjectId.get(candidate.id));
        if (project) {
            this.pendingUrlWorkspacePath = undefined;
            this.urlWorkspaceSelectedPath = path;
            this.urlWorkspaceProjectId = project.id;
            this.agentsHubSelectedProjectId = project.id;
            // Only now does this tab count the URL as seen: a load or hash change that could not select its
            // project must still switch on the next F5.
            rememberQaapUrlWorkspacePath(qaapUrlWorkspaceStorage(typeof window !== 'undefined' ? window : undefined), path);
        }
        return project;
    }

    protected urlWorkspaceSelectedPath: string | undefined;

    /** Reload restore guard for the tab strip: an explicit URL workspace only reopens its own conversations. */
    protected shouldRestoreConversationTab(conversationId: string): boolean {
        if (!this.explicitUrlWorkspacePath) {
            return true;
        }
        const summary = this.findConversationSummaryById(conversationId);
        return shouldRestoreConversationForUrlWorkspace(this.explicitUrlWorkspacePath, summary?.cwd || summary?.workspacePath);
    }

    protected bindAgentFinishedToastCallbacks(): void {
        bindAgentFinishedToastCallbacksExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly onBootstrapPreviewOpened = (event: Event): void => {
        onBootstrapPreviewOpenedHandler(this, event);
    };

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public readonly onNavigateToConversation = (event: Event): void => {
        onNavigateToConversationHandler(this, event);
    };

    /**
     * Settings → Harness signed a harness out: drop every frontend catalog cache, close any open
     * composer picker sheet, and immediately reload both the main composer and any open transcript
     * composer so Pro models lock and "Sign in" reappears without waiting for a tab reload.
     */
    public readonly onAgentSignedOut = (event: Event): void => {
        const agentId = (event as CustomEvent<QaapAgentSignedOutDetail | undefined>).detail?.agentId;
        invalidateAgentTaskListAllCache();
        invalidateAgentModelsCache(agentId);
        clearComposerAgentCatalogSession();
        this.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.closeTranscriptComposerSheets();
        void this.reloadComposersAfterAgentSignOut();
    };

    /**
     * Backend pushed a live native model catalog update (for example, Pi finished listing a newly
     * connected provider): keep the pinned composer's stored model selection and labels current.
     */
    public readonly onAgentModelsChanged = (event: Event): void => {
        const agentId = (event as CustomEvent<QaapAgentModelsChangedDetail | undefined>).detail?.agentId?.trim();
        if (!agentId) {
            return;
        }
        invalidateAgentModelsCache(agentId);
        void this.refreshStickyModelSelectionForAgent(agentId);
    };

    protected async refreshStickyModelSelectionForAgent(agentId: string): Promise<void> {
        const pinned = this.stickyComposerPinnedAgentId?.trim();
        if (!pinned || pinned.toLowerCase() !== agentId.toLowerCase()) {
            return;
        }
        const filtered = this.hubQueryUi.applySearch(this.hubQueryUi.applyFilter(this.projects, this.filter));
        const stickyProject = this.composerHeaderUi.resolveStickyComposerProject(filtered);
        const cwd = stickyProject
            ? (this.projectsService.getProjectCwd(stickyProject) ?? this.preparedCwdByProjectId.get(stickyProject.id))
            : undefined;
        const previous = this.stickyComposerAgentModel;
        const resolved = await this.stickyComposerAgentsUi.ensureStickyComposerAgentModel(pinned, cwd);
        if (this.stickyComposerPinnedAgentId?.trim().toLowerCase() !== agentId.toLowerCase()) {
            return;
        }
        const changed = resolved?.modelId !== previous?.modelId
            || resolved?.vendor !== previous?.vendor
            || resolved?.provider !== previous?.provider;
        if (changed) {
            this.stickyComposerAgentModel = resolved;
            if (this.visible) {
                this.stickyComposerRenderUi.renderStickyComposer();
            }
        }
    }

    protected async reloadComposersAfterAgentSignOut(): Promise<void> {
        const filtered = this.hubQueryUi.applySearch(this.hubQueryUi.applyFilter(this.projects, this.filter));
        const stickyProject = this.composerHeaderUi.resolveStickyComposerProject(filtered);
        const transcriptProject = this.transcriptController.state.transcriptOpenProject
            ?? this.transcriptController.state.transcriptComposerProject
            ?? this.resolveAgentsHubShellProject();
        if (stickyProject) {
            await this.stickyComposerAgentsUi.refreshStickyComposerAgents(stickyProject, { forceRefresh: true });
        }
        if (transcriptProject) {
            await this.transcriptComposerUi.refreshTranscriptComposerAgents(transcriptProject);
        }
        if (this.visible) {
            this.stickyComposerRenderUi.renderStickyComposer();
        }
    }

    /** True when `project`'s clone directory is the workspace the bootstrap service operates on. */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public projectOwnsActiveBootstrap(project: MobileProjectEntry): boolean {
        return projectOwnsActiveBootstrapHelper(project, this.projectBootstrap, this.projectsService, this.preparedCwdByProjectId);
    }

    protected handleHeaderBackClick(): void {
        if (this.pullRequestDetail) {
            this.closePullRequestDetail();
            return;
        }
        this.hubHeaderUi.handleHeaderBackClick();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public selectTranscriptTab(tab: ExecutionSurfaceTabId, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void {
        this.executionSurfaceTabsUi.selectTranscriptTab(tab, project, summary);
    }

    /** Seam for {@link MobileProjectsStickyComposerSheetsUi.closeAllComposerSheets}. */
    closeTranscriptComposerSheets(): void {
        this.transcriptComposerUi.closeTranscriptComposerSheets();
    }

    protected onTitleTap(): void {
        this.hubHeaderUi.onTitleTap();
    }

    get node(): HTMLElement {
        return this.root;
    }

    isVisible(): boolean {
        return this.visible;
    }

    /** True when the panel is the workbench home (no active workspace), not a dismissable sheet. */
    isHomeMode(): boolean {
        return this.homeMode;
    }

    /** Agents hub inline execution shell (agentic chat) is mounted in this panel. */
    isAgentsHubShellActive(): boolean {
        return this.agentsHubShellActive;
    }

    /** True when the Agents tab scroll area contains the inline execution shell (or a painted placeholder). */
    isAgentsHubExecutionSurfaceReady(): boolean {
        return isAgentsHubExecutionSurfacePainted(this.agentsHubShellActive, this.currentProjectsScrollHost());
    }

    ensureAgentsHubExecutionShellRendered(): void {
        ensureAgentsHubExecutionShellRenderedExtracted(this);
    }

    /**
     * Re-evaluate sticky composer visibility after the panel's host widget is attached to the DOM.
     * The panel creates its execution shell in @postConstruct init(), before the widget is attached —
     * at that point chatHost?.isConnected is false, so renderStickyComposer() hides the composer.
     * This call corrects the visibility once the elements are live in the DOM.
     */
    refreshStickyComposerAfterAttach(): void {
        if (this.visible) {
            this.stickyComposerRenderUi.renderStickyComposer();
        }
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public currentProjectsScrollHost(): HTMLElement {
        return this.root.querySelector<HTMLElement>(':scope > .theia-mobile-projects-scroll') ?? this.scroll;
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public syncCurrentProjectsScrollHost(): void {
        syncCurrentProjectsScrollHostExtracted(this);
    }

    protected installAgentsHubEmptySurfaceGuard(): void {
        installAgentsHubEmptySurfaceGuardExtracted(this);
    }

    getHubView(): MobileProjectsHubView {
        return this.hubView;
    }

    /** Apply the composer surface. The local Chat surface was removed, so this always resolves to Task. */
    preferComposerSurface(surface: QaapComposerSurface, projectCwd?: string): void {
        this.composerHeaderUi.preferComposerSurface(surface, projectCwd);
    }

    /** Work Hub home: user drilled into a single repository (tasks list + sticky composer). */
    isProjectDetailView(): boolean {
        return this.homeMode && this.hubView === 'repos' && this.expandedId !== undefined;
    }

    /** Diff review opened from the active workspace (sheet), not the cross-project Work Hub tab. */
    isProjectDiffView(): boolean {
        return this.hubView === 'diff' && this.diffScopedToProject;
    }

    closeProjectDetail(): void {
        this.projectNavigationUi.closeProjectDetail();
    }

    onHubExpandedProjectChanged(project: MobileProjectEntry): void {
        this.transcriptSurfacesUi.onHubProjectExpanded(project);
    }

    protected resetProjectDetailSurfaces(): void {
        this.projectNavigationUi.resetProjectDetailSurfaces();
    }

    selectHubLandingView(view: MobileProjectsHubView, preferredDiffProjectId?: string, options?: { force?: boolean },): void {
        selectHubLandingViewExtracted(this, view, preferredDiffProjectId, options);
    }

    navigateHubTab(view: MobileProjectsHubView): void {
        this.hubLandingUi.navigateHubTab(view);
    }

    async openProjectDiffView(preferredProjectId?: string): Promise<void> {
        await this.hubLandingUi.openProjectDiffView(preferredProjectId);
    }

    closeProjectDiffView(): void {
        this.hubLandingUi.closeProjectDiffView();
    }

    dispose(): void {
        this.openTranscriptWatch.dispose();
        this.selectedProjectCwdEmitter.dispose();
        window.removeEventListener('hashchange', this.onUrlWorkspaceHashChange);
        this.automationsPage?.dispose();
        this.automationsPage = undefined;
        this.issuesPage?.dispose();
        this.issuesPage = undefined;
        this.shellSnapshotWriter.dispose();
        this.disabledHarnessesSubscription?.dispose();
        this.disabledHarnessesSubscription = undefined;
        this.conversationTabsDispose.dispose();
        this.conversationTabsDispose = Disposable.NULL;
        this.conversationTabs?.dispose();
        this.conversationTabs = undefined;
        disposeExtracted(this);
    }

    async show(options?: { preferredHubView?: MobileProjectsHubView }): Promise<void> {
        this.openTranscriptWatch.setVisible(true);
        await this.panelLifecycleUi.show(options);
        this.subscribeToDisabledHarnessChanges();
        this.composerEditorContextService?.registerPanelDelegate(this.createComposerEditorContextPanelDelegate());
    }

    /** Settings → Harness changed the disabled harnesses: the caches drop, an open picker closes, the composer repaints. */
    protected subscribeToDisabledHarnessChanges(): void {
        if (this.disabledHarnessesSubscription || !this.preferenceService) {
            return;
        }
        this.disabledHarnessesSubscription = subscribeToDisabledHarnessesPreference(this.preferenceService, () => {
            invalidateAgentTaskListAllCache();
            invalidateAgentModelsCache();
            this.stickyComposerSheetsUi.closeStickyComposerSheets();
            if (this.visible) {
                // Painting the composer refreshes its agents, which now read the new disabled list.
                this.stickyComposerRenderUi.renderStickyComposer();
            }
        });
    }

    protected disabledHarnessesSubscription: { dispose(): void } | undefined;

    hide(): void {
        this.openTranscriptWatch.setVisible(false);
        hideExtracted(this);
    }

    protected updateAccountAvatar(): void {
        this.panelLifecycleUi.updateAccountAvatar();
    }

    protected subscribeToActiveTasks(): void {
        this.panelLifecycleUi.subscribeToActiveTasks();
    }

    protected subscribeToInboxStream(): void {
        this.panelLifecycleUi.subscribeToInboxStream();
    }

    protected subscribeToChatServiceSessions(): void {
        this.panelLifecycleUi.subscribeToChatServiceSessions();
    }

    protected trackChatServiceSessionModels(): void {
        this.panelLifecycleUi.trackChatServiceSessionModels();
    }

    protected disposeChatSessionModelListeners(): void {
        this.panelLifecycleUi.disposeChatSessionModelListeners();
    }

    protected scheduleChatServiceRefresh(): void {
        this.panelLifecycleUi.scheduleChatServiceRefresh();
    }

    protected async applyActiveTasksRefresh(): Promise<void> {
        await this.panelLifecycleUi.applyActiveTasksRefresh();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderHeader(): void {
        this.hubHeaderUi.renderHeader();
        this.syncHeaderIdeViewPicker();
        this.panelChromeUi.syncHeaderIdeAgentsSwitch();
        this.notifySelectedProjectCwdChange();
    }

    protected readonly selectedProjectCwdEmitter = new Emitter<string | undefined>();
    protected lastSelectedProjectCwd: string | undefined;

    /** Fires with the new {@link resolveSelectedProjectCwd} whenever the project the hub header names changes. */
    readonly onDidChangeSelectedProjectCwd: TheiaEvent<string | undefined> = this.selectedProjectCwdEmitter.event;

    /**
     * Local folder of the project the hub header / composer chip currently names (the same project the composer
     * sends agent turns to from the landing). `undefined` while the project list has not loaded or no clone exists.
     */
    resolveSelectedProjectCwd(): string | undefined {
        const project = this.hubHeaderUi.resolveHeaderProject();
        if (!project) {
            return undefined;
        }
        return this.projectsService.getProjectCwd(project) ?? this.preparedCwdByProjectId.get(project.id) ?? undefined;
    }

    protected notifySelectedProjectCwdChange(): void {
        const cwd = this.resolveSelectedProjectCwd();
        if (cwd !== this.lastSelectedProjectCwd) {
            this.lastSelectedProjectCwd = cwd;
            this.selectedProjectCwdEmitter.fire(cwd);
        }
    }

    /** Agents hub: account lives in the sessions sidebar Settings control, not the header. */
    protected syncAgentsHubAccountChrome(): void {
        this.hubHeaderUi.syncAgentsHubAccountChrome();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderSubtitle(): void {
        this.subtitleUi.renderSubtitle();
    }

    protected async onNewClick(): Promise<void> {
        await this.repoLifecycleUi.onNewClick();
    }

    protected async onStartNewProject(): Promise<void> {
        await this.stickyComposerWorkspaceUi.onCreateNewProjectFromSheet();
    }

    protected async onStartNewLocalProject(): Promise<void> {
        await this.stickyComposerWorkspaceUi.onCreateNewProjectFromSheet('local');
    }

    protected async onOpenLocalProject(): Promise<void> {
        // openLocalProject() reloads into the chosen folder; nothing to re-render when the picker is cancelled.
        await this.projectsService.openLocalProject();
    }

    protected async activateAgentsHubProject(project: MobileProjectEntry): Promise<void> {
        return activateAgentsHubProjectExtracted(this, project);
    }

    protected async onOpenLocalWorkspaceFolder(): Promise<void> {
        await this.projectNavigationUi.openLocalWorkspaceFolder();
    }

    protected async onCloneClick(): Promise<void> {
        await this.repoLifecycleUi.onCloneClick();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async refreshProjects(): Promise<void> {
        await this.repoLifecycleUi.refreshProjects();
    }

    touchProjectActivityByConversationId(conversationId: string): void {
        touchProjectActivityByConversationIdExtracted(this, conversationId);
    }

    syncWorkHubProjectSkillRoots(): void {
        syncWorkHubProjectSkillRootsExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public render(): void {
        this.takeUrlWorkspaceProject();
        this.hubRenderUi.render();
        this.scheduleShellSnapshotWrite();
    }

    protected readonly shellSnapshotWriter = new QaapWorkHubShellSnapshotWriter();

    /**
     * Keeps the login gate's next-load skeleton (`qaap.workhub.shellSnapshot.v1`) in sync with the
     * projects the Work Hub landing lists. Only the landing panel writes it; burst renders coalesce.
     */
    protected scheduleShellSnapshotWrite(): void {
        if (!this.homeMode || !this.visible || this.projects.length === 0) {
            return;
        }
        this.shellSnapshotWriter.schedule(this.projects.map(project => ({
            name: project.name,
            subtitle: project.github?.fullName,
        })), readQaapAuthUser()?.login);
    }

    protected syncHubViewAvailability(): void {
        this.hubRenderUi.syncHubViewAvailability();
    }

    protected static readonly REPO_FILTER_ORDER: readonly MobileProjectFilter[] = ['all', 'active', 'pinned'];

    protected renderFilters(): void {
        this.repoFiltersUi.renderFilters();
    }

    protected async activateWorkHubSearchTarget(target: WorkHubSearchTarget): Promise<void> {
        await this.workHubSearchUi.activateWorkHubSearchTarget(target);
    }

    /**
     * SSE conversation ticks call {@link renderList} to refresh sidebar dots, but must not
     * `replaceChildren()` the inline transcript shell — that disconnects the chat host mid-stream
     * and aborts live refresh until the user reopens the conversation.
     */

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderList(): void {
        this.renderListUi.renderList();
    }

    protected renderPullRequestDetail(): void {
        this.pullRequestDetailUi.render();
    }

    protected renderPullRequestEmptyState(): void {
        this.pullRequestDetailUi.renderEmpty();
    }

    protected pullRequestDetailActiveTab(): 'summary' | 'timeline' | 'code' {
        return this.pullRequestDetailUi.getActiveTab();
    }

    protected setPullRequestDetailTab(tab: 'summary' | 'timeline' | 'code'): void {
        this.pullRequestDetailUi.setActiveTab(tab);
        if (this.visible) {
            this.render();
        }
    }

    protected pullRequestDetailTopbar(): HTMLElement {
        return this.pullRequestDetailUi.getTopbar();
    }

    protected openPullRequestChat(): void {
        this.pullRequestDetailUi.openChat();
    }

    protected togglePullRequestMerge(): void {
        this.pullRequestDetailUi.toggleMergeConfirmation();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public isPullRequestsSidebarVisible(): boolean {
        return this.sessionsSidebar?.isPullRequestsModeActive() === true;
    }

    protected isPullRequestsSidebarOpen(): boolean {
        return this.sessionsSidebar?.isPullRequestsVisible() === true;
    }

    protected tryPatchHubListBeforeRebuild(): boolean {
        return tryPatchHubListBeforeRebuildExtracted(this);
    }

    protected resetHubIncrementalStructure(): void {
        this.hubIncrementalUi.resetStructureFingerprint();
    }

    protected scheduleRenderList(): void {
        this.hubListRenderScheduler.schedule();
    }

    protected maybeInstallWorkHubPerfProbe(): void {
        maybeInstallWorkHubPerfProbeExtracted(this);
    }

    /** FAB opens "new repository"; hide while a repo row is expanded (conversations + composer). */
    protected updateNewFabVisibility(): void {
        this.hubListChromeUi.updateNewFabVisibility();
    }

    /**
     * Landing hub list (no expanded project): show the global bottom nav. Hide it while a project
     * row is expanded so the user can focus on chats and the sticky composer.
     */
    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public syncLandingHubListChrome(): void {
        this.hubListChromeUi.syncLandingHubListChrome();
    }

    protected renderDiffHubView(): void {
        this.diffHubUi.renderDiffHubView();
    }

    protected renderDiffProjectTabs(): void {
        this.diffHubUi.renderDiffProjectTabs();
    }

    protected async refreshDiffHubView(): Promise<void> {
        await this.diffHubUi.refreshDiffHubView();
    }

    protected async scanSingleProjectWithChanges(preferredProjectId?: string): Promise<QaapDiffProjectTab | undefined> {
        return this.diffHubUi.scanSingleProjectWithChanges(preferredProjectId);
    }

    protected async scanProjectsWithChanges(): Promise<QaapDiffProjectTab[]> {
        return this.diffHubUi.scanProjectsWithChanges();
    }

    protected async mountDiffReviewWidget(): Promise<void> {
        await this.diffHubUi.mountDiffReviewWidget();
    }

    protected async applyDiffTabToWidget(tab: QaapDiffProjectTab): Promise<void> {
        await this.diffHubUi.applyDiffTabToWidget(tab);
    }

    protected detachDiffReviewWidget(): void {
        this.diffHubUi.detachDiffReviewWidget();
    }

    protected attachDiffReviewWidget(host: HTMLElement): void {
        this.diffHubUi.attachDiffReviewWidget(host);
    }

    protected detachDiffReviewWidgetFromHost(): void {
        this.diffHubUi.detachDiffReviewWidgetFromHost();
    }

    protected resolveHomePinnedProject(): MobileProjectEntry | undefined {
        return this.homeHubUi.resolveHomePinnedProject();
    }

    protected async onHomeQuickAction(action: WorkHubHomeQuickActionId): Promise<void> {
        await this.homeHubUi.onHomeQuickAction(action);
    }

    protected countTasksAttention(): { needsYou: number; running: number } {
        return this.tasksHubAttentionUi.countTasksAttention();
    }

    protected refreshTasksHubApprovals(forceRender = true): void {
        this.tasksHubAttentionUi.refreshTasksHubApprovals(forceRender);
    }

    protected getFilteredTeamHubState(): {
        members: WorkHubTeamMember[];
        filteredApprovals: WorkHubApprovalItem[];
    } {
        return getFilteredTeamHubStateExtracted(this);
    }

    openWorkHubSessionsSidebar(): void {
        this.sessionsSidebarUi.openWorkHubSessionsSidebar();
        if (this.sessionsSidebar?.isPullRequestsModeActive()) {
            this.render();
        }
    }

    async openDesktopIdeFromAgentsHub(): Promise<void> {
        return openDesktopIdeFromAgentsHubExtracted(this);
    }

    toggleWorkHubSessionsSidebar(): void {
        this.sessionsSidebarUi.toggleWorkHubSessionsSidebar();
    }

    /** Carga proyectos + sesiones antes de pintar filas `createTaskItem` en el sidebar. */
    protected async prepareSessionsSidebarData(): Promise<void> {
        await this.sessionsSidebarUi.prepareSessionsSidebarData();
    }

    isWorkHubSessionsSidebarVisible(): boolean {
        return this.sessionsSidebarUi.isWorkHubSessionsSidebarVisible();
    }

    protected ensureWorkHubSessionsSidebar(): MobileWorkHubSessionsSidebar {
        return this.sessionsSidebarUi.ensureWorkHubSessionsSidebar();
    }

    protected resolveWorkHubSessionsSidebarProject(): MobileProjectEntry | undefined {
        return this.sessionsSidebarUi.resolveWorkHubSessionsSidebarProject();
    }

    protected renderWorkHubSessionsSidebarList(host: HTMLElement): void {
        this.sessionsSidebarUi.renderWorkHubSessionsSidebarList(host);
    }

    protected renderSessionsSidebarPullRequestList(host: HTMLElement): void {
        this.pullRequestsSidebarUi.render(host);
    }

    protected togglePullRequestSearch(anchor: HTMLElement): void {
        this.pullRequestsSidebarUi.toggleSearchPopup(anchor);
    }

    protected closePullRequestSearch(): void {
        this.pullRequestsSidebarUi.closeSearchPopup();
    }

    protected async openSessionsSidebarPullRequests(): Promise<void> {
        this.render();
        this.inboxStream?.start();
        this.subscribeToInboxStream();
        const refresh = this.refreshInboxPullRequests(undefined, true);
        // Served from the backend's short-lived cache when fresh, so reopening stays rate-limit friendly.
        void this.pullRequestsSidebarUi.reloadSearch(false);
        this.sessionsSidebar?.refreshList({ force: true });
        await refresh;
        this.sessionsSidebar?.refreshList({ force: true });
    }

    protected refreshPullRequestsSidebar(): void {
        if (this.sessionsSidebar?.isPullRequestsVisible()) {
            this.sessionsSidebar.refreshList({ force: true });
            this.render();
        }
    }

    protected openPullRequestDetail(pullRequest: QaapGithubPullRequestSummary): void {
        void ensurePullRequestsSurfaceCss();
        this.pullRequestDetail = pullRequest;
        this.pullRequestDetailPoller.sync();
        if (shouldKeepSessionsSidebarOpenAfterNavigation()) {
            this.sessionsSidebar?.refreshList({ force: true });
        } else {
            this.sessionsSidebar?.hideForMobileOverlay();
        }
        if (this.visible) {
            this.render();
        }
    }

    /** Swap in the hydrated summary (branches, stats, files) of a PR opened from the all-PRs search. */
    protected updatePullRequestDetail(pullRequest: QaapGithubPullRequestSummary): void {
        const current = this.pullRequestDetail;
        if (!current || pullRequestKey(current) !== pullRequestKey(pullRequest)) {
            return;
        }
        this.pullRequestDetail = pullRequest;
        this.pullRequestDetailPoller.sync();
        if (!this.visible) {
            return;
        }
        if (current.partial) {
            this.render();
        } else {
            this.pullRequestDetailUi.refresh();
        }
    }

    /** Called by the detail view after it published a comment, a review or a description. */
    protected reloadPullRequest(pullRequest: QaapGithubPullRequestSummary): Promise<void> {
        return this.pullRequestsSidebarUi.refreshPullRequest(pullRequest);
    }

    /** Called by the detail view after a successful merge so the all-PRs navigator reflects it. */
    protected onPullRequestMerged(pullRequest: QaapGithubPullRequestSummary): void {
        this.pullRequestsSidebarUi.markPullRequestMerged(pullRequest);
    }

    /** Work Hub project repositories that the all-PRs search should cover besides the user's own scope. */
    protected pullRequestRepoKeys(): string[] {
        return githubRepoKeysForProjects(this.hubQueryUi.projectsForCurrentHubList());
    }

    closePullRequestDetail(): void {
        this.centerPageGate.cancel();
        if (!this.pullRequestDetail) {
            if (this.visible) {
                this.render();
            }
            return;
        }
        const restorePullRequestSidebar = !shouldKeepSessionsSidebarOpenAfterNavigation();
        const sidebar = this.sessionsSidebar;
        this.pullRequestDetail = undefined;
        this.pullRequestDetailPoller.stop();
        if (restorePullRequestSidebar && sidebar && !sidebar.isVisible()) {
            sidebar.show();
            sidebar.showPullRequests();
        } else {
            sidebar?.refreshList({ force: true });
        }
        if (this.visible) {
            this.render();
        }
    }

    protected syncSessionsSidebarAnimatedListHeights(host: HTMLElement): void {
        this.sessionsSidebarUi.syncSessionsSidebarAnimatedListHeights(host);
    }

    protected isSessionsSidebarPinnedConversation(summary: QaapAgentConversationSummaryDTO): boolean {
        return this.sessionsSidebarUi.isSessionsSidebarPinnedConversation(summary);
    }

    protected collectSessionsSidebarPinnedGroups(projects: MobileProjectEntry[], query: string,): Array<{ project: MobileProjectEntry; conversations: QaapAgentConversationSummaryDTO[] }> {
        return collectSessionsSidebarPinnedGroupsExtracted(this, projects, query);
    }

    protected createSessionsSidebarPinnedSection(groups: Array<{ project: MobileProjectEntry; conversations: QaapAgentConversationSummaryDTO[] }>, onActivate: () => void, bypassConversationLimit = false,): HTMLElement {
        return createSessionsSidebarPinnedSectionExtracted(this, groups, onActivate, bypassConversationLimit);
    }

    protected getSessionsSidebarConversationDisplayLimit(project: MobileProjectEntry, totalCount: number, bypassLimit: boolean,): number {
        return getSessionsSidebarConversationDisplayLimitExtracted(this, project, totalCount, bypassLimit);
    }

    protected resolveSessionsSidebarVisibleConversations(project: MobileProjectEntry, conversations: readonly QaapAgentConversationSummaryDTO[], bypassLimit: boolean,): { visible: QaapAgentConversationSummaryDTO[]; hiddenCount: number; showLess: boolean } {
        return resolveSessionsSidebarVisibleConversationsExtracted(this, project, conversations, bypassLimit);
    }

    protected appendSessionsSidebarConversationItems(listHost: HTMLElement, project: MobileProjectEntry, conversations: readonly QaapAgentConversationSummaryDTO[], onActivate: () => void, bypassLimit: boolean,): void {
        appendSessionsSidebarConversationItemsExtracted(this, listHost, project, conversations, onActivate, bypassLimit);
    }

    protected createSessionsSidebarShowMoreControl(project: MobileProjectEntry, hiddenCount: number, totalCount: number,): HTMLButtonElement {
        return createSessionsSidebarShowMoreControlExtracted(this, project, hiddenCount, totalCount);
    }

    protected createSessionsSidebarShowLessControl(project: MobileProjectEntry): HTMLButtonElement {
        return this.sessionsSidebarUi.createSessionsSidebarShowLessControl(project);
    }

    protected createSessionsSidebarPinnedProjectGroup(project: MobileProjectEntry, conversations: readonly QaapAgentConversationSummaryDTO[], onActivate: () => void, bypassConversationLimit = false,): HTMLElement {
        return createSessionsSidebarPinnedProjectGroupExtracted(this, project, conversations, onActivate, bypassConversationLimit);
    }

    /** Expand current workspace (+ running) by default; user toggles persist for the session. */
    protected seedSessionsSidebarAccordionDefaults(projects: MobileProjectEntry[]): void {
        this.sessionsSidebarUi.seedSessionsSidebarAccordionDefaults(projects);
    }

    protected createSessionsSidebarProjectGroup(project: MobileProjectEntry, conversations: readonly QaapAgentConversationSummaryDTO[], onActivate: () => void, bypassConversationLimit = false,): HTMLElement {
        return createSessionsSidebarProjectGroupExtracted(this, project, conversations, onActivate, bypassConversationLimit);
    }

    protected createSessionsSidebarProjectRowHead(project: MobileProjectEntry, expanded: boolean, onToggleExpand: () => void,): HTMLElement {
        return createSessionsSidebarProjectRowHeadExtracted(this, project, expanded, onToggleExpand);
    }

    protected async selectSessionsSidebarProject(project: MobileProjectEntry): Promise<void> {
        this.projectsService.askFolderTrustIfUndecided(project);
        const context = this.resolveAgentsHubShellProject()
            ?? this.transcriptController.state.transcriptOpenProject
            ?? this.projects.find(entry => entry.isCurrent)
            ?? this.projects[0];
        if (!context) {
            await this.activateAgentsHubProject(project);
            return;
        }
        await this.stickyComposerWorkspaceUi.selectComposerWorkspaceProject(project, context);
    }

    protected async onWorkHubSessionsSidebarNewChat(): Promise<void> {
        this.closeAutomationsPage();
        this.closeIssuesPage();
        this.closePullRequestDetail();
        await this.sessionsSidebarUi.onWorkHubSessionsSidebarNewChat();
    }

    protected async onHeaderNewChatClick(): Promise<void> {
        await this.onWorkHubSessionsSidebarNewChat();
    }

    protected onHeaderProjectClick(anchor: HTMLButtonElement): void {
        onHeaderProjectClickExtracted(this, anchor);
    }

    protected onHeaderConversationsClick(anchor: HTMLButtonElement): void {
        this.hubHeaderUi.openHeaderConversationMenu(anchor);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public syncHeaderIdeViewPicker(): void {
        syncHeaderIdeViewPickerExtracted(this);
    }

    protected onHeaderViewModeChange(id: MobileViewToggleId): void {
        this.sessionsSidebarUi.onSessionsSidebarViewModeChange(id);
    }

    protected onHeaderViewModeReselect(id: MobileViewToggleId): void {
        if (id === 'agent') {
            // Re-clicking Agents while inside a task or secondary Work Hub view returns to the Agents home overview.
            void this.delegate.onShowAgentsHub?.();
        }
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public createHeaderIdeViewIcon(icon: string): HTMLElement {
        return createHeaderIdeViewIconHelper(icon);
    }

    protected createHeaderIdeViewChevron(): HTMLElement {
        return createHeaderIdeViewChevronHelper();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public openHeaderIdeViewPickerMenu(): void {
        openHeaderIdeViewPickerMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public ensureHeaderIdeViewPickerMenu(): HTMLElement {
        return ensureHeaderIdeViewPickerMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public closeHeaderIdeViewPickerMenu(): void {
        closeHeaderIdeViewPickerMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public positionHeaderIdeViewPickerMenu(): void {
        positionHeaderIdeViewPickerMenuHelper(this.headerIdeViewPickerMenu, this.headerIdeViewPickerBtn);
    }

    protected onHeaderOverflowMenuClick(event: MouseEvent): void {
        onHeaderOverflowMenuClickExtracted(this, event);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public openHeaderOverflowMenu(): void {
        openHeaderOverflowMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public ensureHeaderOverflowMenu(): HTMLElement {
        return ensureHeaderOverflowMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public closeHeaderOverflowMenu(): void {
        closeHeaderOverflowMenuExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public positionHeaderOverflowMenu(): void {
        positionHeaderOverflowMenuHelper(this.headerOverflowMenu, this.headerOverflowMenuBtn);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderHeaderOverflowMenuItems(menu: HTMLElement): void {
        renderHeaderOverflowMenuItemsExtracted(this, menu);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public isHeaderOverflowMenuItemVisible(item: MobileProjectsHeaderOverflowMenuItem): boolean {
        return isHeaderOverflowMenuItemVisibleExtracted(this, item);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public isHeaderOverflowMenuItemEnabled(item: MobileProjectsHeaderOverflowMenuItem): boolean {
        return isHeaderOverflowMenuItemEnabledExtracted(this, item);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public appendHeaderOverflowSeparator(menu: HTMLElement): void {
        appendHeaderOverflowSeparatorHelper(menu);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public isCopyConversationEnabled(): boolean {
        return isCopyConversationEnabledHelper(this.transcriptController, this.transcriptConversationCache);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async resolveActiveConversationForCopy(): Promise<QaapAgentConversationDTO | undefined> {
        return resolveActiveConversationForCopyHelper(this.transcriptController, this.transcriptConversationCache, this.conversations);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async copyActiveConversationToClipboard(): Promise<void> {
        return copyActiveConversationToClipboardExtracted(this);
    }

    /**
     * Open-conversation tabs of the desktop Work Hub header. `eligible` is the agents landing (the header
     * shows the sessions button); the stylesheet shows the strip only at desktop width outside the IDE.
     */
    syncConversationTabs(eligibleView: boolean): void {
        this.syncEmptyWelcomeProjectLinks();
        // The Work Hub embedded in the IDE's right panel keeps its own header (and must not share the strip's state).
        const eligible = eligibleView && !this.root.classList.contains(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS);
        const header = this.headerConversationTabsHost?.closest('.theia-mobile-projects-header');
        header?.classList.toggle('qaap-mod-conversation-tabs', eligible);
        if (!eligible || !this.headerConversationTabsHost) {
            return;
        }
        if (!this.conversationTabs) {
            this.conversationTabs = new QaapWorkHubConversationTabs({
                activeConversationId: () => {
                    const open = this.openInlineConversation();
                    if (open) {
                        this.conversationTabProjects.set(open.summary.id, open.project);
                    }
                    return open?.summary.id;
                },
                describeConversation: id => {
                    const summary = this.findConversationSummaryById(id);
                    return summary ? { title: summary.title, streaming: summary.status === 'streaming' } : undefined;
                },
                isConversationDeleted: id => this.conversations?.deletedConversationIds.has(id) === true,
                openConversation: id => this.openConversationTab(id),
                shouldRestoreConversation: id => this.shouldRestoreConversationTab(id),
                openNewChat: () => this.openHeaderNewChat(),
                duplicateConversation: async id => {
                    const copy = await this.conversationActionsUi.duplicateConversationForTab(id);
                    const project = this.conversationTabProjects.get(id);
                    if (copy && project) {
                        // The copy lives in the source's project: open it there, like the source tab.
                        this.conversationTabProjects.set(copy.id, project);
                    }
                    return copy?.id;
                },
            });
            this.headerConversationTabsHost.append(this.conversationTabs.node);
            this.conversationTabsDispose = this.conversationsOnDidChange(() => this.conversationTabs?.sync());
        }
        this.conversationTabs.sync();
    }

    /** Opens a tab's conversation in its project: the one it was shown in, else the sidebar's row for it. */
    protected async openConversationTab(conversationId: string): Promise<void> {
        const entry = this.sessionsSidebarUi.collectSessionsSidebarConversationEntries()
            .find(candidate => candidate.summary.id === conversationId);
        const summary = this.findConversationSummaryById(conversationId) ?? entry?.summary;
        const remembered = this.conversationTabProjects.get(conversationId);
        const projectBySummary = this.projects.find(candidate =>
            this.conversationIndexUi.conversationsForProject(candidate).some(item => item.id === conversationId)
        );
        const project = (remembered && this.projects.find(candidate => candidate.id === remembered.id))
            ?? projectBySummary
            ?? remembered
            ?? entry?.project
            ?? (summary && await this.resolveUnlistedConversationProject(summary));
        if (project && summary) {
            await this.openConversationSummary(project, summary);
            return;
        }
        // Not in any loaded project (yet): the notification route searches every project's threads.
        window.dispatchEvent(new CustomEvent(QAAP_NAVIGATE_TO_CONVERSATION_EVENT, { detail: { conversationId } }));
    }

    /** Opens a conversation by id wherever it works: a copy of its project, or a project whose threads are not loaded. */
    async openConversationOfAnyFolder(conversationId: string): Promise<void> {
        const summary = this.findConversationSummaryById(conversationId)
            ?? await getConversation(conversationId, { limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT, compact: true }).then(conversationToSummary, () => undefined);
        const project = summary && await this.resolveUnlistedConversationProject(summary);
        if (project && summary) {
            await this.openConversationSummary(project, summary);
        }
    }

    /**
     * The project of a conversation no card lists yet. On a phone the projects load when the sessions sidebar opens, so after a
     * reload there is none: the task that was open stayed closed. Resolved like a deep link from a notification.
     */
    protected async resolveUnlistedConversationProject(summary: QaapAgentConversationSummaryDTO): Promise<MobileProjectEntry | undefined> {
        try {
            return resolveWorkHubDeepLinkProject(await this.projectsService.loadProjects(), summary, {
                projectCwd: candidate => this.projectsService.getProjectCwd(candidate),
            });
        } catch {
            return undefined;
        }
    }

    /** "Copy full conversation" from a thread's own menu (sessions sidebar, project rows), open or not. */
    async onCopyConversation(summary: QaapAgentConversationSummaryDTO): Promise<void> {
        const conversation = resolveConversationSummaryForCopyHelper(
            summary, this.transcriptController, this.transcriptConversationCache, this.conversations);
        return copyConversationToClipboardExtracted(this, conversation);
    }

    async openHeaderNewChat(): Promise<void> {
        await this.onHeaderNewChatClick();
    }

    isHeaderNewChatVisible(): boolean {
        return this.hubHeaderUi.resolveHeaderNewChatVisible();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public shouldEmbedSessionsSidebarInPanel(): boolean {
        return shouldEmbedSessionsSidebarInPanelExtracted(this);
    }

    /** Mockup `newChat()`: misma vista vacía que Agents (idle), no una sesión paralela. */
    protected async openEmptyMobileChatSheet(project: MobileProjectEntry): Promise<void> {
        await this.sessionsSidebarUi.openEmptyMobileChatSheet(project);
    }

    protected onSessionsSidebarAccountClick(anchor: HTMLButtonElement): void {
        this.sessionsSidebarUi.onSessionsSidebarAccountClick(anchor);
    }

    protected async openSessionsSidebarSearch(): Promise<void> {
        await this.sessionsSidebarUi.openSessionsSidebarSearch();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public notifyWorkspaceHubBottomBarRefresh(): void {
        this.repoLifecycleUi.notifyWorkspaceHubBottomBarRefresh();
    }

    protected async openProjectDetail(project: MobileProjectEntry): Promise<void> {
        await this.projectNavigationUi.openProjectDetail(project);
    }

    protected async toggleRowExpanded(project: MobileProjectEntry): Promise<void> {
        await this.projectNavigationUi.toggleRowExpanded(project);
    }

    protected async closeCurrentWorkspace(): Promise<void> {
        await this.projectNavigationUi.closeCurrentWorkspace();
    }

    protected async openTaskInAgent(project: MobileProjectEntry, task?: MobileProjectTaskView): Promise<void> {
        await this.conversationOpenUi.openTaskInAgent(project, task);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async openConversationSummary(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        this.closeAutomationsPage();
        this.closeIssuesPage();
        return openConversationSummaryExtracted(this, project, summary);
    }

    /** Ticket for a center-column view that opens after an async load (the Settings sheet); see {@link isCenterPageRequestCurrent}. */
    beginCenterPageRequest(): number {
        return this.centerPageGate.begin();
    }

    isCenterPageRequestCurrent(ticket: number): boolean {
        return this.centerPageGate.isCurrent(ticket);
    }

    /** Shows Automations (scheduled tasks) in the center column, over the chat. The first open waits for its chunk. */
    openAutomationsPage(): void {
        if (this.root.classList.contains(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS)) {
            // The shared sessions sidebar can belong to the chat view's panel (the IDE side chat): Automations always
            // opens in the Work Hub's own center column, which the command resolves.
            void this.commands.executeCommand(QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND);
            return;
        }
        const ticket = this.centerPageGate.begin();
        const loaded = deferredAutomationsPage.peek();
        if (!loaded) {
            this.loadAutomationsPageThen(ticket);
            return;
        }
        this.showAutomationsPage(loaded.QaapWorkHubAutomationsPage);
    }

    protected loadAutomationsPageThen(ticket: number): void {
        void deferredAutomationsPage.get().then(
            module => {
                if (this.centerPageGate.isCurrent(ticket)) {
                    this.showAutomationsPage(module.QaapWorkHubAutomationsPage);
                }
            },
            () => {
                if (this.centerPageGate.isCurrent(ticket)) {
                    QaapWorkHubDeferredViewNotice.showLoadFailure();
                }
            },
        );
    }

    protected showAutomationsPage(pageClass: typeof QaapWorkHubAutomationsPage): void {
        if (!this.automationsPage) {
            this.automationsPage = new pageClass({
                resolveHost: () => this.isVisible()
                    ? this.node.querySelector<HTMLElement>(':scope > .theia-mobile-projects-scroll') ?? undefined
                    : undefined,
                resolveHeaderTabsSlot: () => this.headerConversationTabsHost,
                listProjects: () => this.automationsProjects(),
                // The composer's harness/model catalog (Settings → Harness applies) and its sign-in dialog.
                listModels: () => this.executionSurfaceTabsUi.listComposerPickerModels(this.resolveWorkHubSessionsSidebarProject()),
                startSignIn: agentId => this.executionSurfaceTabsUi.startWorkHubAuxSideChatSignIn(agentId),
                createFromChat: initialPrompt => this.openAutomationsChatDraft(initialPrompt),
                currentProjectCwd: () => this.resolveWorkHubSessionsSidebarProject()?.uri?.path.toString(),
                onDidChangeVisibility: visible => MobileWorkHubSessionsSidebar.setAutomationsActiveIn(this.node.ownerDocument, visible),
            });
        }
        this.closeIssuesPage();
        this.closePullRequestDetail();
        this.closePluginsPage();
        this.automationsPage.show();
    }

    /** Shows GitHub Issues in the center column, over the chat. */
    openIssuesPage(): void {
        if (this.root.classList.contains(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS)) {
            void this.commands.executeCommand(QAAP_WORK_HUB_OPEN_ISSUES_COMMAND);
            return;
        }
        const ticket = this.centerPageGate.begin();
        const loaded = deferredIssuesPage.peek();
        if (!loaded) {
            void deferredIssuesPage.get().then(
                module => {
                    if (this.centerPageGate.isCurrent(ticket)) {
                        this.showIssuesPage(module.QaapWorkHubIssuesPage);
                    }
                },
                () => {
                    if (this.centerPageGate.isCurrent(ticket)) {
                        QaapWorkHubDeferredViewNotice.showLoadFailure();
                    }
                },
            );
            return;
        }
        this.showIssuesPage(loaded.QaapWorkHubIssuesPage);
    }

    protected showIssuesPage(pageClass: typeof QaapWorkHubIssuesPage): void {
        if (!this.issuesPage) {
            this.issuesPage = new pageClass({
                resolveHost: () => this.isVisible()
                    ? this.node.querySelector<HTMLElement>(':scope > .theia-mobile-projects-scroll') ?? undefined
                    : undefined,
                resolveHeaderTabsSlot: () => this.headerConversationTabsHost,
                listProjects: () => this.issuesProjects(),
                workOnIssue: (issue, initialPrompt) => this.openIssueChatDraft(issue, initialPrompt),
                onDidChangeVisibility: visible => MobileWorkHubSessionsSidebar.setIssuesActiveIn(this.node.ownerDocument, visible),
            });
        }
        this.closeAutomationsPage();
        this.closePullRequestDetail();
        this.issuesPage.show();
    }

    closeIssuesPage(): void {
        this.centerPageGate.cancel();
        deferredIssuesPage.peek()?.QaapWorkHubIssuesPage.hideAll();
    }

    isIssuesPageVisible(): boolean {
        return this.issuesPage?.isVisible() === true;
    }

    /** GitHub-backed projects for the Issues source filter and repo scoping. */
    protected issuesProjects(): QaapWorkHubIssuesProject[] {
        const seen = new Set<string>();
        const result: QaapWorkHubIssuesProject[] = [];
        for (const project of this.projects) {
            const fullName = project.github?.fullName?.trim();
            if (!fullName || project.worktreeSourceCwd) {
                continue;
            }
            const key = fullName.toLowerCase();
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            result.push({
                label: fullName,
                repoFullName: fullName,
                cwd: project.uri?.path.toString(),
            });
        }
        return result;
    }

    /** Closes Issues, switches to the matching repository project if present, and prefills a fresh chat composer. */
    protected async openIssueChatDraft(issue: QaapGithubIssueSummary, initialPrompt: string): Promise<void> {
        const repoKey = `${issue.owner}/${issue.repo}`.toLowerCase();
        const matchingProject = this.projects.find(project =>
            !project.worktreeSourceCwd && project.github?.fullName?.toLowerCase() === repoKey,
        );
        if (matchingProject) {
            await this.selectSessionsSidebarProject(matchingProject);
        }
        await this.openAutomationsChatDraft(initialPrompt);
    }

    /** Closes Automations/Issues, opens a fresh chat on the active project, and prefills the composer. */
    protected async openAutomationsChatDraft(initialPrompt: string): Promise<void> {
        this.closeAutomationsPage();
        this.closeIssuesPage();
        this.closePullRequestDetail();
        await this.sessionsSidebarUi.onWorkHubSessionsSidebarNewChat();
        this.stickyComposerDraft = initialPrompt;
        this.transcriptOverlayHost.transcriptComposerDraft = initialPrompt;
        const applyDraft = (): boolean => {
            const transcriptHost = this.transcriptOverlayHost.transcriptComposerHost;
            const host = transcriptHost?.isConnected ? transcriptHost : this.stickyComposerHost;
            const input = host?.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
            if (!input) {
                return false;
            }
            input.value = initialPrompt;
            input.focus();
            const end = input.value.length;
            input.setSelectionRange(end, end);
            input.dispatchEvent(new window.Event('input', { bubbles: true }));
            return true;
        };
        if (!applyDraft()) {
            this.stickyComposerRenderUi.renderStickyComposer();
            window.requestAnimationFrame(() => {
                applyDraft();
            });
        }
    }

    closeAutomationsPage(): void {
        this.centerPageGate.cancel();
        this.hideAutomationsPageInstances();
        this.closePluginsPage();
    }

    /** Hides Automations if its module has loaded. Before the first load there is no page to hide. */
    protected hideAutomationsPageInstances(): void {
        deferredAutomationsPage.peek()?.QaapWorkHubAutomationsPage.hideAll();
    }

    /** Shows the plugin marketplace page in the center column, over the chat. The page mounts through its host. */
    openPluginsPage(): void {
        this.centerPageGate.cancel();
        this.hideAutomationsPageInstances();
        this.closeIssuesPage();
        this.closePullRequestDetail();
        void this.commands.executeCommand(QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID, { view: 'browse' });
    }

    /** Hides the plugin marketplace page, wherever it is on screen. */
    closePluginsPage(): void {
        getQaapPluginsPageController()?.hide();
    }

    addPluginToComposer(plugin: QaapPluginComposerSelection): boolean {
        if (!this.resolveExternalComposerProject()) {
            return false;
        }
        this.closePluginsPage();
        const transcript = this.resolveActiveComposerContextTarget() === 'transcript';
        attachComposerPlugin(transcript ? this.transcriptOverlayHost.transcriptComposerContext : this.stickyComposerContext, plugin);
        if (transcript) {
            this.transcriptStickyComposerUi.remountTranscriptStickyComposer();
        } else {
            this.stickyComposerRenderUi.renderStickyComposer();
        }
        this.focusComposerDraft();
        return true;
    }

    protected focusComposerDraft(): boolean {
        const transcript = this.transcriptOverlayHost.transcriptComposerHost;
        return this.stickyComposerColumnUi.focusDraft(transcript?.isConnected ? transcript : this.stickyComposerHost);
    }

    /** Marks the sidebar entry and the composer state while the plugin page is on screen in this panel. */
    protected onPluginsPageVisibilityChanged(visible: boolean): void {
        if (visible) {
            // The command can open the page from anywhere (composer, launcher): the other center pages step aside first.
            this.centerPageGate.cancel();
            this.hideAutomationsPageInstances();
            this.closeIssuesPage();
            this.closePullRequestDetail();
        }
        this.currentProjectsScrollHost().classList.toggle(QAAP_WORK_HUB_AUTOMATIONS_HOST_CLASS, visible);
        this.node.closest('.theia-mobile-projects')?.classList.toggle(QAAP_WORK_HUB_AUTOMATIONS_ACTIVE_CLASS, visible);
        MobileWorkHubSessionsSidebar.setPluginsActiveIn(this.node.ownerDocument, visible);
    }

    isAutomationsPageVisible(): boolean {
        return this.automationsPage?.isVisible() === true;
    }

    /** Projects an automation can run in: one per repository (task worktrees belong to their source project). */
    protected automationsProjects(): QaapWorkHubAutomationsProject[] {
        const seen = new Set<string>();
        const projects: QaapWorkHubAutomationsProject[] = [];
        for (const project of this.projects) {
            const cwd = project.uri?.path.toString();
            if (!cwd || project.worktreeSourceCwd) {
                continue;
            }
            const key = cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            projects.push({ label: project.github?.fullName ?? project.name, cwd });
        }
        return projects;
    }

    protected async onTogglePin(project: MobileProjectEntry): Promise<void> {
        await this.repoLifecycleUi.onTogglePin(project);
    }

    protected async openAgentComposer(project: MobileProjectEntry, draft?: string): Promise<void> {
        await this.repoLifecycleUi.openAgentComposer(project, draft);
    }

    protected async ensureInlineComposerCwd(project: MobileProjectEntry): Promise<string | undefined> {
        return this.backgroundTaskUi.ensureInlineComposerCwd(project);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async submitBackgroundAgentTask(project: MobileProjectEntry, draft: string, options: { openConversation?: boolean; forceVps?: boolean; selectedAgentId?: string; modeId?: string; autoApprove?: boolean; approvalPolicyId?: string; toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules; capabilityOverrides?: Record<string, boolean>; genericCapabilitySelections?: GenericCapabilitySelections; variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>; pluginIds?: readonly string[]; worktree?: boolean; agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel; } = {},): Promise<QaapAgentConversationSummaryDTO | undefined> {
        return submitBackgroundAgentTaskExtracted(this, project, draft, options);
    }

    resolveAnnotationComposerSession(): AnnotationComposerSessionControls | undefined {
        return resolveAnnotationComposerSessionExtracted(this);
    }

    attachExternalComposerContext(args: { readonly chipTitle: string; readonly contextBody: string; readonly dedupeKey: string; readonly images?: readonly QaapAttachComposerImageAttachment[]; }): boolean {
        return attachExternalComposerContextExtracted(this, args);
    }

    attachExternalComposerImages(images: readonly QaapAttachComposerImageAttachment[]): Promise<boolean> {
        return attachExternalComposerImagesExtracted(this, images);
    }

    async sendExternalComposerContext(args: { readonly chipTitle: string; readonly contextBody: string; readonly dedupeKey: string; readonly prompt?: string; readonly images?: readonly QaapAttachComposerImageAttachment[]; }): Promise<boolean> {
        return sendExternalComposerContextExtracted(this, args);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveExternalComposerUploadDir(project: MobileProjectEntry): URI | undefined {
        return resolveExternalComposerUploadDirExtracted(this, project);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public attachExternalFeedbackImageEntries(requests: readonly AIVariableResolutionRequest[]): void {
        attachExternalFeedbackImageEntriesExtracted(this, requests);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public activateMessagesSurfaceForExternalSubmit(project: MobileProjectEntry): void {
        activateMessagesSurfaceForExternalSubmitExtracted(this, project);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public ensureExternalSubmitConversationRendered(): void {
        ensureExternalSubmitConversationRenderedExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public removeExternalPreviewFeedbackChip(dedupeKey: string): void {
        removeExternalPreviewFeedbackChipExtracted(this, dedupeKey);
    }

    async submitExternalComposerPrompt(draft: string, options: { readonly agentId?: string; readonly agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel; } = {},): Promise<boolean> {
        return submitExternalComposerPromptExtracted(this, draft, options);
    }

    pickAgentAndSubmitExternalPrompt(draft: string, options: { readonly title?: string; readonly intro?: string; readonly anchor?: HTMLElement; } = {},): boolean {
        return pickAgentAndSubmitExternalPromptExtracted(this, draft, options);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveExternalComposerProject(): MobileProjectEntry | undefined {
        return resolveExternalComposerProjectExtracted(this);
    }

    protected async createProjectChatSession(project: MobileProjectEntry, cwd: string, draft: string, options: { forceVps?: boolean; selectedAgentId?: string; modeId?: string; autoApprove?: boolean; approvalPolicyId?: string; toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules; capabilityOverrides?: Record<string, boolean>; genericCapabilitySelections?: GenericCapabilitySelections; variables?: ReturnType<AIChatInputWidget['getAllVariablesForRequest']>; pluginIds?: readonly string[]; agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel; latencyMarks?: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapPostConversationMessageOptions['latencyMarks']; },): Promise<import('@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts').QaapProjectChatSessionCreated> {
        return createProjectChatSessionExtracted(this, project, cwd, draft, options);
    }

    seedTranscriptOptimisticSubmit(summary: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapAgentConversationSummaryDTO, outbound: string, agentId?: string, imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[], pluginIds?: readonly string[],): void {
        seedTranscriptOptimisticSubmitExtracted(this, summary, outbound, agentId, imagePreviews, pluginIds);
    }

    /** Roll back the pre-create idle optimistic paint after the server rejected the create. */
    rollbackTranscriptOptimisticSubmit(): void {
        this.agentsHubInlineUi.rollbackAgentsHubIdleSubmitOptimistic();
    }

    protected shouldUseTheiaCoder(content: string, selectedAgentId?: string, options: { forceVps?: boolean; isLegacyTheiaChat?: boolean } = {},): boolean {
        return shouldUseTheiaCoderExtracted(this, content, selectedAgentId, options);
    }

    protected async loadBackendAgentSnapshot(options?: { readonly forceRefresh?: boolean; readonly refreshAgent?: string }): Promise<QaapAgentTaskListSnapshot> {
        return this.backgroundTaskUi.loadBackendAgentSnapshot(options);
    }

    protected async selectBackendConversationAgent(cwd: string, prompt: string, selectedAgentId?: string, conversationAgentId?: string,): Promise<string> {
        return selectBackendConversationAgentExtracted(this, cwd, prompt, selectedAgentId, conversationAgentId);
    }

    protected applyTaskStartedToProject(cwd: string, title: string, taskId: string): void {
        this.backgroundTaskUi.applyTaskStartedToProject(cwd, title, taskId);
    }

    protected ensureAgentChatSession(cwd?: string): ChatSession {
        return this.theiaChatSessionUi.ensureAgentChatSession(cwd);
    }

    protected async cancelActiveTask(taskId: string): Promise<void> {
        await this.activeTaskActionsUi.cancelActiveTask(taskId);
    }

    protected async retryActiveTask(taskId: string): Promise<void> {
        await this.activeTaskActionsUi.retryActiveTask(taskId);
    }

    protected async showTaskLog(project: MobileProjectEntry, taskId: string): Promise<void> {
        await this.activeTaskActionsUi.showTaskLog(project, taskId);
    }

    async showOpenRepositoryDialog(): Promise<void> {
        await this.onNewClick();
    }

    /** Command palette / toolbar: start a new agent on the Work Hub surface. */
    async startNewWorkHubAgent(): Promise<void> {
        await this.sessionsSidebarUi.onWorkHubSessionsSidebarNewChat();
    }

    /** Work Hub command palette: the unified search dialog with the Commands tab active. */
    async openWorkHubCommandSearch(): Promise<void> {
        await this.sessionsSidebarUi.openSessionsSidebarSearch('commands');
    }

    /** The search dialog on its Chats tab, as the sessions sidebar's Search button opens it. */
    async openWorkHubChatSearch(): Promise<void> {
        await this.sessionsSidebarUi.openSessionsSidebarSearch('chats');
    }

    /** True in the desktop layout, where the Work Hub has a right (views) panel to open and close. */
    hasWorkHubViewsPanel(): boolean {
        return !!resolveWorkHubAuxPanelForSettingsToggle();
    }

    /** Opens or closes the desktop right (views) panel, as its toggle does. */
    toggleWorkHubViewsPanel(): void {
        resolveWorkHubAuxPanelForSettingsToggle()?.toggle();
    }

    /** Work Hub tab commands (keyboard, palette): acts on the header's conversation tabs. False when there are none. */
    runConversationTabAction(action: QaapConversationTabsAction): boolean {
        return this.conversationTabs?.runAction(action) ?? false;
    }

    /** Command palette / chrome: open the Work Hub search quick-pick. */
    openWorkHubSearch(): void {
        this.workHubSearchUi.openWorkHubSearchQuickPick();
    }

    async openProject(project: MobileProjectEntry): Promise<void> {
        await this.projectNavigationUi.openProject(project);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async submitTranscriptViaBackendConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, content: string, options: { selectedAgentId?: string; modeId?: string; autoApprove?: boolean; approvalPolicyId?: string; toolApprovalRules?: import('@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules; capabilityOverrides?: Record<string, boolean>; genericCapabilitySelections?: GenericCapabilitySelections; variables?: AIVariableResolutionRequest[]; pluginIds?: readonly string[]; widget?: AIChatInputWidget; agentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel; imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[]; parallel?: boolean; deliveryMode?: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapMessageDeliveryMode; clientMessageId?: string; queueOnly?: boolean; } = {},): Promise<boolean> {
        return submitTranscriptViaBackendConversationExtracted(this, project, summary, content, options);
    }

    protected collectAgentsHubRecentItems(projects: MobileProjectEntry[], limit?: number, scopeProject?: MobileProjectEntry,): Array<{ project: MobileProjectEntry; summary: QaapAgentConversationSummaryDTO }> {
        return collectAgentsHubRecentItemsExtracted(this, projects, limit, scopeProject);
    }

    protected updateTasksAttentionChrome(): void {
        this.tasksHubUi.updateTasksAttentionChrome();
    }

    protected updateWorkingPillChrome(): void {
        this.tasksHubUi.updateWorkingPillChrome();
    }

    protected appendTasksHubTeamSection(container: HTMLElement): boolean {
        return this.tasksHubUi.appendTasksHubTeamSection(container);
    }

    protected renderTasksHubView(projects: MobileProjectEntry[]): void {
        this.tasksHubUi.renderTasksHubView(projects);
    }

    protected markTasksFirstLoadComplete(render: boolean): void {
        this.tasksHubUi.markTasksFirstLoadComplete(render);
    }

    protected renderCatalogHubView(): void {
        this.hubCatalogUi.renderCatalogHubView();
    }

    protected async runCatalogAction(action: WorkHubCatalogAction): Promise<void> {
        return this.hubCatalogUi.runCatalogAction(action);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resetInboxPullRequestState(): void {
        this.inboxPrUi.resetInboxPullRequestState();
    }

    protected mergeInboxPullRequests(polled: QaapGithubPullRequestSummary[]): QaapGithubPullRequestSummary[] {
        return this.inboxPrUi.mergeInboxPullRequests(polled);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async refreshInboxPullRequests(projects: MobileProjectEntry[] | undefined = undefined, force = false,): Promise<void> {
        return refreshInboxPullRequestsExtracted(this, projects, force);
    }

    protected collectTeamMembersForHub(): WorkHubTeamMember[] {
        return this.hubTeamDataUi.collectTeamMembersForHub();
    }

    protected collectTeamApprovalItems(members: readonly WorkHubTeamMember[]): WorkHubApprovalItem[] {
        return this.hubTeamDataUi.collectTeamApprovalItems(members);
    }

    protected onTeamMemberClick(member: WorkHubTeamMember): void {
        this.hubTeamDataUi.onTeamMemberClick(member);
    }

    protected async onForkConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return onForkConversationExtracted(this, project, summary);
    }

    protected async onRenameConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return onRenameConversationExtracted(this, project, summary);
    }

    protected async onSetConversationPriority(summary: QaapAgentConversationSummaryDTO, priority: boolean,): Promise<void> {
        return onSetConversationPriorityExtracted(this, summary, priority);
    }

    protected async onSetConversationPaused(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, paused: boolean,): Promise<void> {
        return onSetConversationPausedExtracted(this, project, summary, paused);
    }

    protected async onSetConversationTaskPullRequest(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void> {
        return this.conversationActionsUi.onSetConversationTaskPullRequest(summary, enabled);
    }

    protected async onSetConversationTaskPullRequestAutofix(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void> {
        return this.conversationActionsUi.onSetConversationTaskPullRequestAutofix(summary, enabled);
    }

    protected async onRespondTaskPullRequestConsent(summary: QaapAgentConversationSummaryDTO, allow: boolean): Promise<void> {
        return this.conversationActionsUi.onRespondTaskPullRequestConsent(summary, allow);
    }

    protected async toggleConversationAutoApproveById(conversationId: string): Promise<void> {
        return this.conversationActionsUi.toggleConversationAutoApproveById(conversationId);
    }

    protected async onSetConversationAutoApprove(summary: QaapAgentConversationSummaryDTO, autoApprove: boolean,): Promise<void> {
        return onSetConversationAutoApproveExtracted(this, summary, autoApprove);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public onCancelConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        onCancelConversationExtracted(this, project, summary);
    }

    isAgentWorking(): boolean {
        return this.transcriptStickyComposerUi.isTranscriptStickyComposerAgentWorking();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async onRetryConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return onRetryConversationExtracted(this, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async onContinueConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void> {
        return this.conversationActionsUi.onContinueConversation(project, summary);
    }

    cancelOpenTranscriptStream(): void {
        cancelOpenTranscriptStreamExtracted(this);
    }

    retryOpenTranscriptConversation(): void {
        retryOpenTranscriptConversationExtracted(this);
    }

    retryOpenTranscriptStream(): void {
        retryOpenTranscriptStreamExtracted(this);
    }

    retryOpenFailedConversationTask(): void {
        retryOpenFailedConversationTaskExtracted(this);
    }

    openAgentSignInTerminal(agentId?: string, project?: MobileProjectEntry): void {
        openAgentSignInTerminalExtracted(this, agentId, project);
    }

    /** Opens the composer's agent and model picker for the conversation on screen ("Change model" on a failed turn). */
    public openTranscriptModelPicker(): void {
        const project = this.transcriptController.state.transcriptComposerProject ?? this.transcriptController.state.transcriptOpenProject;
        if (project) {
            this.stickyComposerSheetsUi.openStickyComposerAgentSheet(project);
        }
    }

    /** Picks a ready alternate harness for the 1-click "Continue with <harness>" quota/model fallback CTA. */
    public resolveFallbackHarnessForOpenConversation(failedAgentId?: string): import('@theia/qaap-shared-core/lib/common/qaap-harness-handoff-fallback').QaapFallbackHarnessChoice | undefined {
        return resolveFallbackHarnessForOpenConversationExtracted(this, failedAgentId);
    }

    /** Switches the composer to `agentId` and immediately retries the failed turn in the open conversation. */
    public continueOpenFailedConversationWithHarness(agentId: string): Promise<void> {
        return continueOpenFailedConversationWithHarnessExtracted(this, agentId);
    }

    /** Removes a project through the existing confirmed remove flow (the transcript's missing-folder banner). */
    public removeTranscriptProject(project: MobileProjectEntry): Promise<void> {
        return this.onRemoveProject(project);
    }

    protected async onDeleteConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return onDeleteConversationExtracted(this, project, summary);
    }

    protected async onArchiveConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return onArchiveConversationExtracted(this, project, summary);
    }

    protected async onRenameProject(project: MobileProjectEntry): Promise<void> {
        return this.projectActionsUi.onRenameProject(project);
    }

    protected async onDuplicateProject(project: MobileProjectEntry): Promise<void> {
        return this.projectActionsUi.onDuplicateProject(project);
    }

    protected async onClearProjectChats(project: MobileProjectEntry): Promise<void> {
        this.sessionsSidebar?.hideForMobileOverlay();
        return this.projectActionsUi.onClearProjectChats(project);
    }

    protected async onClearFailedTasks(project: MobileProjectEntry, ids?: readonly string[]): Promise<boolean> {
        if (!ids || ids.length === 0) {
            this.sessionsSidebar?.hideForMobileOverlay();
        }
        return this.projectActionsUi.onClearFailedTasks(project, ids);
    }

    protected async onRemoveProject(project: MobileProjectEntry): Promise<void> {
        return this.projectActionsUi.onRemoveProject(project);
    }

    /** Host hook for {@link MobileProjectsProjectActionsUi}: keep synthetic conversation/worktree projects after a reload. */
    reconcileLoadedProjects(projects: MobileProjectEntry[]): MobileProjectEntry[] {
        return this.sessionsSidebarUi.mergeSessionsSidebarProjects(projects);
    }

    protected renderReviewHubView(projects: MobileProjectEntry[]): void {
        this.workHubInboxUi.renderReviewHubView(projects);
    }

    protected collectChatHubGroups(projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; summaries: QaapAgentConversationSummaryDTO[] }> {
        return collectChatHubGroupsExtracted(this, projects);
    }

    protected projectsForCurrentHubList(): MobileProjectEntry[] {
        return this.hubQueryUi.projectsForCurrentHubList();
    }

    protected collectTasksInboxGroups(projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; items: MobileWorkHubInboxItem[] }> {
        return collectTasksInboxGroupsExtracted(this, projects);
    }

    protected collectReviewGroups(projects: MobileProjectEntry[],): Array<{ project: MobileProjectEntry; items: MobileWorkHubInboxItem[] }> {
        return collectReviewGroupsExtracted(this, projects);
    }

    protected compareChatInboxProjectOrder(a: MobileProjectEntry, b: MobileProjectEntry): number {
        return this.workHubInboxUi.compareChatInboxProjectOrder(a, b);
    }

    protected createInboxProjectGroup(project: MobileProjectEntry, items: MobileWorkHubInboxItem[],): HTMLElement {
        return createInboxProjectGroupExtracted(this, project, items);
    }

    protected createInboxGithubSignInHint(): HTMLElement {
        return this.workHubInboxUi.createInboxGithubSignInHint();
    }

    protected createReviewEmptyState(): HTMLElement {
        return this.workHubInboxUi.createReviewEmptyState();
    }

    protected createReviewLoadingState(): HTMLElement {
        return this.workHubInboxUi.createReviewLoadingState();
    }

    protected createChatEmptyState(): HTMLElement {
        return this.workHubInboxUi.createChatEmptyState();
    }

    protected formatTheiaChatRequestText(content: string, pinnedAgentId?: string): string {
        return this.theiaChatSessionUi.formatTheiaChatRequestText(content, pinnedAgentId);
    }

    protected async getOrRestoreProjectChatSession(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<ChatSession | undefined> {
        return getOrRestoreProjectChatSessionExtracted(this, project, summary);
    }

    protected async forkTheiaConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<ChatSession | undefined> {
        return forkTheiaConversationExtracted(this, project, summary);
    }

    protected async getChatServiceConversation(summary: QaapAgentConversationSummaryDTO): Promise<QaapAgentConversationDTO | undefined> {
        return this.theiaChatSessionUi.getChatServiceConversation(summary);
    }

    protected async mountTranscriptChatInput(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, host: HTMLElement, submit: (content: string, modeId?: string, capabilityOverrides?: Record<string, boolean>, genericCapabilitySelections?: GenericCapabilitySelections, widget?: AIChatInputWidget) => Promise<void>,): Promise<void> {
        return mountTranscriptChatInputExtracted(this, project, summary, host, submit);
    }

    // ========================================================================
    // WorkHubTranscriptBridge — explicit hub surface for transcript overlay
    // ========================================================================

    isAgentsHubLanding(): boolean {
        return this.shouldUseAgentsHubLanding();
    }

    getAgentsHubSelectedProjectId(): string | undefined {
        return this.agentsHubSelectedProjectId;
    }

    resolveShellProject(): MobileProjectEntry | undefined {
        return this.resolveAgentsHubShellProject();
    }

    resolveShellSummary(project: MobileProjectEntry): QaapAgentConversationSummaryDTO | undefined {
        return this.resolveAgentsHubShellSummary(project);
    }

    shouldEmbedAgentsHubRecentsInWorkspaceTranscript(): boolean {
        return this.tasksHubUi.shouldEmbedAgentsHubRecentsInWorkspaceTranscript();
    }

    /**
     * A pull request chip in the transcript: the desktop right panel shows exactly that pull request; without
     * the panel (mobile, IDE chat) the existing Work Hub pull request detail opens once it is fetched, and the
     * GitHub page opens when it cannot be.
     */
    openPullRequestInPanel(ref: WorkHubTranscriptPullRequestRef): boolean {
        if (this.executionSurfaceTabsUi.openPullRequestInWorkHubAuxPanel(ref)) {
            return true;
        }
        void lookupQaapGithubPullRequest({ owner: ref.owner, repo: ref.repo, number: ref.number }).then(result => {
            if (result.kind === 'found') {
                this.openPullRequestDetail(result.pullRequest);
            } else {
                this.executionSurfaceTabsUi.openWorkHubAuxPanelExternal(ref.url);
            }
        });
        return true;
    }

    async openInlineTranscript(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return openInlineTranscriptExtracted(this, project, summary);
    }

    refreshHubChrome(): void {
        refreshHubChromeExtracted(this);
    }

    refreshHubSubtitle(): void {
        this.renderSubtitle();
    }

    teardownAgentsHubShell(): void {
        this.teardownAgentsHubExecutionShell();
    }

    refreshHubBottomBar(): void {
        this.notifyWorkspaceHubBottomBarRefresh();
    }

    renderChatWorkInTranscript(_host: HTMLElement, conv: QaapAgentConversationDTO): void {
        this.ensureOverlayUi().chatWork.render(conv);
    }

    openChatPullRequest(): QaapComposerPullRequest | undefined {
        const open = this.transcriptOverlayHost.transcriptComposerSummary;
        if (!open || isAgentsHubIdleConversationSummary(open)) {
            return undefined;
        }
        const create = this.transcriptStickyComposerUi.resolveTaskPullRequestConsent();
        // Work that waits to be published comes before an older pull request that is finished.
        return create ? { chatId: open.id, create } : { chatId: open.id, status: resolveQaapPullRequestStatus(this.conversations?.findSummaryById(open.id) ?? open) };
    }

    showPullRequest(status: QaapPullRequestStatus): void {
        const { owner, repo, number, url } = status;
        this.openPullRequestInPanel({ owner, repo, number, url });
    }

    chatComposerHosts(): (HTMLElement | undefined)[] {
        return [this.stickyComposerHost, this.transcriptOverlayHost.transcriptComposerHost];
    }

    renderInlineApproval(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        this.renderTranscriptInlineApproval(host, conv);
    }

    createAgentsHubRecentsBlock(project: MobileProjectEntry): HTMLElement {
        return this.tasksHubUi.createAgentsHubRecentsBlock(project);
    }

    createAgentsHubQuickActionsBlock(): HTMLElement {
        return this.tasksHubUi.createAgentsHubQuickActionsBlock();
    }

    createEmptyWelcomeHints(): HTMLElement | undefined {
        const project = this.hubHeaderUi.resolveHeaderProject();
        const hints = this.createEmptyWelcomeHintChips(Boolean(project));
        if (!project) {
            return hints;
        }
        // The project picker lives under the welcome line (the desktop header no longer carries it).
        const extras = document.createElement('div');
        extras.className = 'qaap-empty-welcome-extras';
        const controls = document.createElement('div');
        controls.className = 'qaap-empty-welcome-workspace-controls';
        controls.append(...(['project', 'branch', 'destination'] as const).map(kind => this.createEmptyWelcomeProjectLink(project, kind)));
        extras.append(controls);
        if (hints) {
            extras.append(hints);
        }
        return extras;
    }

    /** Repaints the welcome "Run in" destination link when handoff state changes. */
    syncCloudHandoffNewTaskChip(): void {
        this.syncEmptyWelcomeProjectLinks();
    }

    protected createEmptyWelcomeProjectLink(project: MobileProjectEntry, kind: 'project' | 'branch' | 'destination'): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = QAAP_EMPTY_WELCOME_PROJECT_CLASS;
        button.dataset.workspaceControl = kind;
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-haspopup', 'dialog');
        const folder = document.createElement('span');
        folder.className = 'codicon ' + (kind === 'project'
            ? 'codicon-folder'
            : kind === 'branch'
                ? 'codicon-git-branch'
                : this.stickyComposerWorkspaceUi.resolveComposerWorkspaceDestinationIconClass(project));
        folder.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'qaap-empty-welcome-project-label';
        const chevron = document.createElement('span');
        chevron.className = 'codicon codicon-chevron-down';
        chevron.setAttribute('aria-hidden', 'true');
        button.append(folder, label, chevron);
        if (kind === 'project') {
            this.paintEmptyWelcomeProjectLink(button, project);
        } else if (kind === 'destination') {
            this.paintEmptyWelcomeDestinationLink(button, project);
        } else {
            label.textContent = nls.localize('qaap/composerWorkspace/branchSheetTitle', 'Branch');
        }
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const current = this.hubHeaderUi.resolveHeaderProject();
            if (current) {
                const ui = this.stickyComposerWorkspaceUi;
                switch (kind) {
                    case 'project': ui.openComposerWorkspaceProjectSheet(current, false, button); break;
                    case 'branch': ui.openComposerWorkspaceBranchSheet(current, false, button); break;
                    case 'destination': ui.openComposerWorkspaceDestinationSheet(current, false, button); break;
                }
            }
        });
        return button;
    }

    protected paintEmptyWelcomeProjectLink(button: HTMLElement, project: MobileProjectEntry): void {
        const label = button.querySelector('.qaap-empty-welcome-project-label');
        if (label && label.textContent !== project.name) {
            label.textContent = project.name;
        }
        const aria = nls.localize('qaap/composerWorkspace/projectAria', 'Project: {0}', project.name);
        button.title = aria;
        button.setAttribute('aria-label', aria);
    }

    protected paintEmptyWelcomeDestinationLink(button: HTMLElement, project: MobileProjectEntry): void {
        const iconClass = this.stickyComposerWorkspaceUi.resolveComposerWorkspaceDestinationIconClass(project);
        const destinationLabel = this.stickyComposerWorkspaceUi.resolveComposerWorkspaceDestinationLabel(project);
        const icon = button.querySelector<HTMLElement>('.codicon:not(.codicon-chevron-down)');
        if (icon) {
            icon.className = `codicon ${iconClass}`;
        }
        const label = button.querySelector('.qaap-empty-welcome-project-label');
        if (label && label.textContent !== destinationLabel) {
            label.textContent = destinationLabel;
        }
        const aria = nls.localize('qaap/composerWorkspace/destinationAria', 'Run in: {0}', destinationLabel);
        button.title = aria;
        button.setAttribute('aria-label', aria);
    }

    /** A project or destination picked from the popover (or the sidebar) updates the welcome links in place. */
    protected syncEmptyWelcomeProjectLinks(): void {
        const project = this.hubHeaderUi.resolveHeaderProject();
        for (const link of Array.from(this.root.querySelectorAll<HTMLElement>(`.${QAAP_EMPTY_WELCOME_PROJECT_CLASS}`))) {
            if (project && link.dataset.workspaceControl === 'project') {
                this.paintEmptyWelcomeProjectLink(link, project);
            } else if (project && link.dataset.workspaceControl === 'destination') {
                this.paintEmptyWelcomeDestinationLink(link, project);
            }
            link.hidden = !project;
        }
    }

    protected createEmptyWelcomeHintChips(hasOpenProject: boolean): HTMLElement | undefined {
        return createQaapEmptyWelcomeHints(!isQaapGithubAccountMissing(), {
            // The Work Hub's own project picker (Project / Branch / Run in), anchored on the header project
            // button; the quick-pick switcher only when the header has no project to anchor on.
            openProject: () => {
                const welcomeProjectBtn = this.root.querySelector<HTMLButtonElement>('[data-workspace-control="project"]');
                if (welcomeProjectBtn && !welcomeProjectBtn.hidden && welcomeProjectBtn.offsetParent !== null && this.hubHeaderUi.resolveHeaderProject()) {
                    this.onHeaderProjectClick(welcomeProjectBtn);
                    return;
                }
                if (this.headerProjectBtn.isConnected && !this.headerProjectBtn.hidden && this.headerProjectBtn.offsetParent !== null && this.hubHeaderUi.resolveHeaderProject()) {
                    this.onHeaderProjectClick(this.headerProjectBtn);
                    return;
                }
                void this.commands.executeCommand(QAAP_PROJECT_SWITCHER_COMMAND.id);
            },
            connectGithub: () => { void this.commands.executeCommand(QAAP_AUTH_SIGN_IN_GITHUB_COMMAND); },
        }, hasOpenProject);
    }

    renderIdleSubmitOptimistic(chatHost: HTMLElement, summary: QaapAgentConversationSummaryDTO, draft: string, selectedAgentId: string, imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[], contentOverride?: string, pluginIds?: readonly string[],): void {
        renderIdleSubmitOptimisticExtracted(this, chatHost, summary, draft, selectedAgentId, imagePreviews, contentOverride, pluginIds);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public shouldUseAgentsHubLanding(): boolean {
        return this.agentsHubInlineUi.shouldUseAgentsHubLanding();
    }

    protected shouldPreserveAgentsHubInlineTranscriptShell(): boolean {
        return this.agentsHubInlineUi.shouldPreserveAgentsHubInlineTranscriptShell();
    }

    protected shouldPreserveAgentsHubExecutionShell(): boolean {
        return this.agentsHubInlineUi.shouldPreserveAgentsHubExecutionShell();
    }

    protected shouldPreserveAgentsHubToolSurface(): boolean {
        return this.agentsHubInlineUi.shouldPreserveAgentsHubToolSurface();
    }

    protected shouldSkipFullRenderListOnConversationTick(): boolean {
        return this.agentsHubInlineUi.shouldSkipFullRenderListOnConversationTick();
    }

    protected refreshGoalLoopChrome(): void {
        this.tasksHubUi.updateStepPillChrome();
    }

    protected refreshWorkHubConversationChrome(): void {
        this.agentsHubInlineUi.refreshWorkHubConversationChrome();
    }

    protected syncDesktopWorkHubLayout(): void {
        this.sessionsSidebar?.syncDesktopLayout();
        this.panelChromeUi.syncHeaderIdeAgentsSwitch();
    }

    /** Reconcile the open sessions sidebar when the window crosses the mobile breakpoint. */
    syncSessionsSidebarLayout(): void {
        this.sessionsSidebarUi.syncWorkHubSessionsSidebarLayout();
    }

    protected patchWorkHubConversationRowInPlace(conversationId: string): void {
        patchWorkHubConversationRowInPlaceExtracted(this, conversationId);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveAgentsHubShellProject(): MobileProjectEntry | undefined {
        return this.agentsHubInlineUi.resolveAgentsHubShellProject();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveAgentsHubShellSummary(project: MobileProjectEntry): QaapAgentConversationSummaryDTO {
        return this.agentsHubInlineUi.resolveAgentsHubShellSummary(project);
    }

    protected conversationsForProject(project: MobileProjectEntry): QaapAgentConversationSummaryDTO[] {
        return this.conversationIndexUi.conversationsForProject(project);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderAgentsHubExecutionShell(): void {
        this.agentsHubInlineUi.renderAgentsHubExecutionShell();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public renderAgentsHubIdleSubmitOptimistic(chatHost: HTMLElement, summary: QaapAgentConversationSummaryDTO, draft: string, agentId: string, imagePreviews?: readonly import('@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview').QaapTranscriptUserImagePreview[], contentOverride?: string, pluginIds?: readonly string[],): void {
        renderAgentsHubIdleSubmitOptimisticExtracted(this, chatHost, summary, draft, agentId, imagePreviews, contentOverride, pluginIds);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public teardownAgentsHubExecutionShell(): void {
        this.agentsHubInlineUi.teardownAgentsHubExecutionShell();
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public async openAgentsHubInlineTranscript(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return openAgentsHubInlineTranscriptExtracted(this, project, summary);
    }

    /** The real conversation open in the Work Hub transcript, or `undefined` on the idle new-task shell. */
    openInlineConversation(): { project: MobileProjectEntry; summary: QaapAgentConversationSummaryDTO } | undefined {
        return this.agentsHubInlineUi.openInlineConversation();
    }

    closeAgentsHubSession(): void {
        this.agentsHubInlineUi.closeAgentsHubSession();
    }

    resetAgentsHubIdleTranscriptShell(project: MobileProjectEntry): void {
        this.agentsHubInlineUi.resetAgentsHubIdleTranscriptShell(project);
    }

    findConversationSummaryById(id: string): QaapAgentConversationSummaryDTO | undefined {
        return this.conversations?.findSummaryById(id);
    }

    get conversationsOnDidChange(): TheiaEvent<void> {
        return this.conversations?.onDidChange ?? TheiaEvent.None;
    }

    protected syncTranscriptConversationSettledChrome(): void {
        this.transcriptLiveUi.syncTranscriptConversationSettledChrome();
    }

    protected maybeSyncTranscriptVisuallySettledChrome(conv: QaapAgentConversationDTO): void {
        this.transcriptLiveUi.maybeSyncTranscriptVisuallySettledChrome(conv);
    }

    protected isActiveTranscriptConversation(summaryId: string): boolean {
        return this.transcriptLiveUi.isActiveTranscriptConversation(summaryId);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveActiveTranscriptChatHost(): HTMLElement | undefined {
        return this.transcriptLiveUi.resolveActiveTranscriptChatHost();
    }

    protected async refreshOpenTranscriptConversation(options?: QaapTranscriptLiveRefreshOptions,): Promise<void> {
        return refreshOpenTranscriptConversationExtracted(this, options);
    }

    protected syncOpenTranscriptApprovalPolicy(conversationId: string, approvalPolicyId: 'approve-for-me' | 'request-approval'): void {
        const state = this.transcriptController.state;
        if (state.transcriptOpenSummaryId === conversationId) {
            state.transcriptComposerApprovalPolicyId = approvalPolicyId;
        }
    }

    protected isWatchingOpenTranscript(conversationId: string): boolean {
        return this.transcriptLiveUi.isWatchingOpenTranscript(conversationId);
    }

    protected isAutoVerifyEnabled(cwd: string | undefined): boolean {
        return this.transcriptVerifyUi.isAutoVerifyEnabled(cwd);
    }

    protected setAutoVerifyEnabled(cwd: string | undefined, on: boolean): void {
        this.transcriptVerifyUi.setAutoVerifyEnabled(cwd, on);
    }

    protected refreshTranscriptChecksViews(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        refreshTranscriptChecksViewsExtracted(this, project, summary);
    }

    protected onResumePreview(project: MobileProjectEntry): void | Promise<void> | undefined {
        return this.delegate.onResumePreview?.(project);
    }

    protected renderChecksSection(host: HTMLElement | undefined, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, options: { readonly embedded?: boolean } = {},): void {
        renderChecksSectionExtracted(this, host, project, summary, options);
    }

    protected handleTranscriptStatusForAutoVerify(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, status: QaapAgentConversationSummaryDTO['status'],): void {
        handleTranscriptStatusForAutoVerifyExtracted(this, project, summary, status);
    }

    protected async syncTranscriptPreviewFromConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, conv: QaapAgentConversationDTO,): Promise<void> {
        return syncTranscriptPreviewFromConversationExtracted(this, project, summary, conv);
    }

    protected beginTranscriptDevPreviewRequest(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        beginTranscriptDevPreviewRequestExtracted(this, project, summary);
    }

    protected async requestTranscriptPreview(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        options?: { readonly revealPreviewTab?: boolean; readonly allowAgentFallback?: boolean; readonly automatic?: boolean },
    ): Promise<void> {
        return this.transcriptSurfacesUi.requestTranscriptPreview(project, summary, options);
    }

    protected stageTranscriptPreviewReadyUrl(readyUrl: string): void {
        stageTranscriptPreviewReadyUrlExtracted(this, readyUrl);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public ensureOverlayUi(): {
        parallel: MobileProjectsParallelUi;
        chatWork: QaapChatWorkList;
        pullRequest: QaapComposerPullRequestPill;
        teamHub: MobileProjectsTeamHubUi;
    } {
        return ensureOverlayUiExtracted(this);
    }

    protected appendTranscriptHeaderActions(header: HTMLElement, title: HTMLElement): HTMLButtonElement {
        return this.overlayFactoryUi.appendTranscriptHeaderActions(header, title);
    }

    protected createProjectDetailView(project: MobileProjectEntry): HTMLElement {
        return this.projectDetailUi.createProjectDetailView(project);
    }

    protected disposeTranscriptTerminalSlides(workspaceKey?: TranscriptWorkspaceSurfaceKey): void {
        this.transcriptSurfacesUi.disposeTranscriptTerminalSlides(workspaceKey);
    }

    prepareTranscriptTerminalsForPageUnload(): void {
        this.transcriptSurfacesUi.prepareTranscriptTerminalsForPageUnload();
    }

    protected syncSearchChrome(): void {
        this.repoFiltersUi.syncSearchChrome();
    }

    protected closeParallelSheet(): void {
        this.overlayFactoryUi.closeParallelSheet();
    }

    protected detachTranscriptReviewWidget(): void {
        this.transcriptSurfacesUi.detachTranscriptReviewWidget();
    }

    protected disposeTranscriptEmbeddedPreview(): void {
        this.transcriptSurfacesUi.disposeTranscriptEmbeddedPreview();
    }

    releasePreviewForConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        releasePreviewForConversationExtracted(this, project, summary);
    }

    protected confirmRemoveProject(project: MobileProjectEntry): Promise<boolean | undefined> {
        return confirmRemoveProjectDialog(project);
    }

    protected detachTranscriptWorkspaceSurfacesFromSheet(): void {
        this.transcriptSurfacesUi.detachTranscriptWorkspaceSurfacesFromSheet();
    }

    protected attachTranscriptChatViewWidget(widget: MobileProjectChatViewWidget, chatHost: HTMLElement, session: ChatSession,): boolean {
        return attachTranscriptChatViewWidgetExtracted(this, widget, chatHost, session);
    }

    protected chatAgentForBackendId(agentId: string | undefined): ChatAgent | undefined {
        return this.theiaChatSessionUi.chatAgentForBackendId(agentId);
    }

    protected resolvePinnedAgentForCwd(cwd: string | undefined): ChatAgent | undefined {
        return this.theiaChatSessionUi.resolvePinnedAgentForCwd(cwd);
    }

    protected renderTranscriptInlineApproval(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        this.transcriptLiveUi.renderTranscriptInlineApproval(host, conv);
    }

    protected dismissPanelIfSheet(): void {
        this.panelLifecycleUi.dismissPanelIfSheet();
    }

    handleComposerContextItemRemoved(entry: StickyComposerContextEntry): void {
        this.composerEditorContextService?.notifyEditorContextRemoved(entry);
    }

    protected createComposerEditorContextPanelDelegate(): import('@theia/qaap-composer/lib/browser/qaap-composer-editor-context-service').QaapComposerEditorContextPanelDelegate {
        return createComposerEditorContextPanelDelegateExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-panel-* modules. */
    public resolveActiveComposerContextTarget(): import('@theia/qaap-composer/lib/browser/qaap-composer-editor-context-service').ComposerEditorContextTarget {
        return resolveActiveComposerContextTargetExtracted(this);
    }
}
