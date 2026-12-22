import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';
// Constructor initialization and arrow-function fields extracted from mobile-projects-panel.ts

import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { installTranscriptLinkContextMenu } from '@theia/qaap-transcript/lib/browser/qaap-transcript-link-context-menu';
import { registerTranscriptIntegratedBrowserOpener } from '@theia/qaap-transcript/lib/browser/qaap-transcript-link-opener';
import type { MobileProjectsPanelOptions } from './mobile-projects-panel-types';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { fetchQaapPreviewConfig } from '@theia/qaap-shared-core/lib/browser/qaap-agent-preview-client';

/**
 * Copies options fields onto the panel instance. Extracted from the constructor
 * to keep the main file under control.
 */
export function applyPanelOptions(self: MobileProjectsPanelContext, options: MobileProjectsPanelOptions): void {
    // Pre-warm the preview feature-flag cache at panel mount so the first turn knows whether
    // agent-driven preview is active instead of firing a legacy bootstrap run before the cache fills.
    void fetchQaapPreviewConfig();
    self.homeMode = !!options.homeMode;
    self.whenFrontendReadyProvider = options.whenFrontendReady;
    self.activeTasks = options.activeTasks;
    self.conversations = options.conversations;
    self.backgroundContext = options.backgroundContext;
    self.inboxStream = options.inboxStream;
    self.conversationFlags = options.conversationFlags;
    self.createChatInputWidget = options.createChatInputWidget;
    self.createChatViewWidget = options.createChatViewWidget;
    self.createDiffReviewWidget = options.createDiffReviewWidget;
    self.pickContextVariable = options.pickContextVariable;
    self.dropComposerFiles = options.dropComposerFiles;
    self.formatContextChip = options.formatContextChip;
    self.resolveAttachmentPreview = options.resolveAttachmentPreview;
    self.getComposerVariables = options.getComposerVariables;
    self.getComposerSkills = options.getComposerSkills;
    self.getComposerSlashCommands = options.getComposerSlashCommands;
    self.chatService = options.chatService;
    self.chatAgentService = options.chatAgentService;
    self.messageService = options.messageService;
    self.resolveVerifyChecks = options.resolveVerifyChecks;
    self.uploadComposerFeedbackImages = options.uploadComposerFeedbackImages;
    self.createTranscriptFilesViewServices = options.createTranscriptFilesViewServices;
    self.createTranscriptTerminalViewServices = options.createTranscriptTerminalViewServices;
    self.previewSurfaceRegistry = options.previewSurfaceRegistry;
    self.previewInspectorDeps = options.previewInspectorDeps;
    self.previewClipboard = options.clipboard;
    self.readPreference = options.readPreference;
    self.preferenceService = options.preferenceService;
    self.appearanceModeService = options.appearanceModeService;
    self.keybindingRegistry = options.keybindingRegistry;
    self.getRegisteredLanguageModels = options.getRegisteredLanguageModels;
    self.quickInputService = options.quickInputService;
    self.commitMessageAi = options.commitMessageAi;
    self.composerPromptImprover = options.composerPromptImprover;
    self.cloudHandoff = options.cloudHandoff;
    self.sidebarNotices = options.sidebarNotices;
    self.openPreferencesSheet = options.openPreferencesSheet;
    self.openBillingSheet = options.openBillingSheet;
    self.openAiConfigurationSheet = options.openAiConfigurationSheet;
    self.headerOverflowMenuGroups = options.headerOverflowMenuGroups;
    self.sessionsSidebarContainer = options.sessionsSidebarContainer ?? (() => self.shouldEmbedSessionsSidebarInPanel() ? self.root : undefined);
    self.mobileIdeViewPicker = options.mobileIdeViewPicker;
    self.agentFinishedToast = options.agentFinishedToast;
    self.projectBootstrap = options.projectBootstrap;
    self.agUiFrontendTools = options.agUiFrontendTools;
    self.expandComposerDraftForSubmit = options.expandComposerDraftForSubmit;
    self.applyComposerAttachmentsToDraft = options.applyComposerAttachmentsToDraft;
    self.composerEditorContextService = options.composerEditorContextService;
    self.workHubProjectSkillRoots = options.workHubProjectSkillRoots;
    self.openTranscriptChanges = options.openTranscriptChanges;
}

/**
 * Wires `openTranscriptFile` / `openTranscriptReviewFile` callbacks that delegate
 * to the transcript surfaces UI when a project+summary are active.
 */
export function wireTranscriptFileOpeners(self: MobileProjectsPanelContext, options: MobileProjectsPanelOptions): void {
    wireTranscriptLinkContextMenu(self);
    const editorOpenFallback = options.openTranscriptFile;
    self.openTranscriptFile = (filePath: string) => {
        // Mobile mode: the classic IDE never opens; only the hub Files viewer is used.
        const mobileMode = matchesMobileOneColumnLayout();
        if (!mobileMode && peekPreferDesktopIde()) {
            return editorOpenFallback?.(filePath);
        }
        const state = self.transcriptController.state;
        const project = state.transcriptOpenProject ?? state.transcriptComposerProject;
        const summary = state.transcriptOpenSummary ?? state.transcriptComposerSummary;
        if (project && summary) {
            return self.transcriptSurfacesUi.revealTranscriptFile(project, summary, filePath);
        }
        if (!mobileMode && editorOpenFallback) {
            return editorOpenFallback(filePath);
        }
    };
    self.openTranscriptReviewFile = (filePath: string) => {
        if (!matchesMobileOneColumnLayout() && peekPreferDesktopIde()) {
            return options.openTranscriptReviewFile?.(filePath);
        }
        const state = self.transcriptController.state;
        const project = state.transcriptOpenProject ?? state.transcriptComposerProject;
        const summary = state.transcriptOpenSummary ?? state.transcriptComposerSummary;
        if (project && summary) {
            return self.transcriptSurfacesUi.revealTranscriptReviewFile(project, summary, filePath);
        }
    };
}

/**
 * Creates the root DOM element for the panel.
 */
export function createPanelRoot(self: MobileProjectsPanelContext): void {
    self.root = document.createElement('div');
    self.root.className = self.homeMode ? 'theia-mobile-projects theia-mod-home' : 'theia-mobile-projects';
    if (!self.homeMode) {
        self.root.setAttribute('role', 'dialog');
        self.root.setAttribute('aria-modal', 'true');
    }
    self.root.setAttribute('aria-hidden', 'true');
    self.root.hidden = true;
}

/**
 * The bootstrap just opened/navigated the IDE mini-browser preview widget. While the Work Hub
 * is the foreground surface that widget sits hidden behind the hub overlay and is suspended to
 * `about:blank`, so every "Open preview" affordance looked like a silent no-op. Mirror the
 * navigation into the hub's own Preview tab — but only for explicit user-initiated opens
 * (pill / link / manual). Agent/auto paths must not yank the transcript to Browser.
 */
export function onBootstrapPreviewOpenedHandler(self: MobileProjectsPanelContext, event: Event): void {
    if (!self.visible || !self.agentsHubShellActive) {
        return;
    }
    // In the classic IDE the preview widget is on screen in the IDE's own tabs, so there is nothing
    // to mirror. Selecting the Preview tab here would mount a modal drawer over the whole IDE
    // (the IDE has no right panel to dock it in) and "open the browser maximized".
    if (!matchesMobileOneColumnLayout() && peekPreferDesktopIde()) {
        return;
    }
    const detail = (event as CustomEvent<{ userInitiated?: boolean }>).detail;
    // Explicit false = agent/auto path. Missing detail = legacy user focusPreview.
    if (detail?.userInitiated === false) {
        return;
    }
    const state = self.transcriptController.state;
    const project = state.transcriptOpenProject ?? state.transcriptComposerProject;
    const summary = state.transcriptOpenSummary ?? state.transcriptComposerSummary;
    if (!project || !summary) {
        return;
    }
    // The bootstrap is scoped to the ACTIVE workspace. If the open transcript belongs to a
    // different project, surfacing its Preview tab here would show (and let the surface
    // record) another app's preview — never mirror a foreign bootstrap navigation.
    if (!self.projectOwnsActiveBootstrap(project)) {
        return;
    }
    if (self.executionSurfaceTabsUi.activeExecutionTab(project) === 'preview') {
        return;
    }
    self.selectTranscriptTab('preview', project, summary);
}

/**
 * Auth session changed handler.
 */
export function onAuthSessionChangedHandler(self: MobileProjectsPanelContext): void {
    if (self.hubView === 'tasks') {
        self.resetInboxPullRequestState();
        void self.refreshInboxPullRequests(undefined, true);
    }
    if (self.refreshProjectsInFlight) {
        return;
    }
    self.refreshProjectsInFlight = self.refreshProjects().finally(() => {
        self.refreshProjectsInFlight = undefined;
    });
}

/** Opens a URL in the system browser (new tab). */
function openInSystemBrowser(url: string): void {
    window.open(url, '_blank', 'noopener,noreferrer');
}

/** Panels that render chats; the link menu resolves the open conversation from whichever has one. */
const transcriptLinkMenuPanels = new Set<MobileProjectsPanelContext>();
let transcriptLinkMenuInstalled = false;

interface OpenTranscriptTarget {
    readonly panel: MobileProjectsPanelContext;
    readonly project: MobileProjectEntry;
    readonly summary: QaapAgentConversationSummaryDTO;
}

/** The panel showing an open conversation, with its project and summary. */
function resolveOpenTranscriptTarget(): OpenTranscriptTarget | undefined {
    for (const panel of transcriptLinkMenuPanels) {
        const state = panel.transcriptController.state;
        const surfacesHost = (panel.transcriptSurfacesUi as unknown as {
            readonly host?: { readonly transcriptOpenProject?: MobileProjectEntry; readonly transcriptOpenSummary?: QaapAgentConversationSummaryDTO };
        }).host;
        const project = state.transcriptOpenProject ?? state.transcriptComposerProject ?? surfacesHost?.transcriptOpenProject;
        const summary = state.transcriptOpenSummary ?? state.transcriptComposerSummary ?? surfacesHost?.transcriptOpenSummary;
        if (project && summary) {
            return { panel, project, summary };
        }
    }
    return undefined;
}

/**
 * Chat links: a left click opens the integrated browser (the transcript's Browser tab); right-click /
 * long-press offers Open in External Browser and Copy Link. Installed once, delegated on the document.
 */
function wireTranscriptLinkContextMenu(self: MobileProjectsPanelContext): void {
    transcriptLinkMenuPanels.add(self);
    if (transcriptLinkMenuInstalled) {
        return;
    }
    transcriptLinkMenuInstalled = true;
    // Plain left clicks on any transcript http(s) link open the transcript's Browser surface.
    registerTranscriptIntegratedBrowserOpener(async url => {
        const target = resolveOpenTranscriptTarget();
        if (!target) {
            return false;
        }
        return target.panel.transcriptSurfacesUi.openUrlInTranscriptBrowser(target.project, target.summary, url);
    });
    installTranscriptLinkContextMenu(document, {
        openInSystemBrowser,
        notifyCopied: () => MobileSnackbar.show(nls.localize('qaap/transcript/linkMenu/copied', 'Link copied'), { kind: 'success' }),
    });
}
