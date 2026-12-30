// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS } from './qaap-work-hub-conversation-tabs';
import { AIVariableService, FrontendLanguageModelRegistry, PromptService } from '@theia/ai-core';
import { SkillService } from '@theia/ai-core/lib/browser/skill-service';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import { AI_SHOW_SETTINGS_COMMAND } from '@theia/ai-core/lib/browser';
import { ChatViewTreeWidget } from '@theia/ai-chat-ui/lib/browser/chat-tree-view/chat-view-tree-widget';
import { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import { ChatViewWidget } from '@theia/ai-chat-ui/lib/browser/chat-view-widget';
import { AI_CHAT_SHOW_CHATS_COMMAND, ChatCommands } from '@theia/ai-chat-ui/lib/browser/chat-view-commands';
import { MCPFrontendService } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { QaapCloudLinkService } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapDesktopSettingsService } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import { QaapCodeThemeService } from '@theia/qaap-transcript-overlay/lib/browser/qaap-code-theme-service';
import { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { QaapSidebarNoticeService } from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { ApplicationShell, LabelProvider, PanelLayout } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { ColorRegistry } from '@theia/core/lib/browser/color-registry';
import { DecorationsService } from '@theia/core/lib/browser/decorations-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { QuickInputService } from '@theia/core';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { Disposable } from '@theia/core/lib/common/disposable';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Widget as LuminoWidget } from '@lumino/widgets';
import { Message } from '@lumino/messaging';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { RpcProxy } from '@theia/core/lib/common/messaging/proxy-factory';
import { RemoteFileSystemServer } from '@theia/filesystem/lib/common/remote-file-system-provider';
import { WebSocketConnectionSource } from '@theia/core/lib/browser/messaging/ws-connection-source';
import { FileUploadService } from '@theia/filesystem/lib/common/upload/file-upload';
import { FileSearchService } from '@theia/file-search/lib/common/file-search-service';
import { MonacoEditorProvider } from '@theia/monaco/lib/browser/monaco-editor-provider';
import { MarkdownPreviewHandler } from '@theia/preview/lib/browser/markdown/markdown-preview-handler';
import { createWorkHubMoreActionsIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import { QaapPreviewSurfaceRegistry } from '@theia/qaap-adapters/lib/browser/qaap-preview-surface-registry';
import { ElementInspectorService } from '@theia/qaap-element-inspector/lib/browser/element-inspector-service';
import { QaapIdeTerminalService } from '@theia/qaap-shared-core/lib/browser/qaap-ide-bridge';
import { ScmService } from '@theia/scm/lib/browser/scm-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import { MobileProjectsHeaderOverflowMenuItem, MobileProjectsPanel } from './mobile-projects-panel';
import { MobileProjectsPanelFactory } from './mobile-projects-panel-factory';
import { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import { markPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import type { MobileProjectsHubView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileWorkHubInboxStream } from './mobile-work-hub-inbox-stream';
import { MobileProjectChatViewWidgetFactory } from '@theia/qaap-composer/lib/browser/mobile-project-ai-chat-input-widget';
import { MobileWorkHubBillingSheet } from './mobile-work-hub-billing-sheet';
import type { MobileWorkHubPreferencesSheet } from './mobile-work-hub-preferences-sheet';
import { deferredPreferencesSheet } from './qaap-work-hub-deferred-views';
import { QaapWorkHubDeferredViewNotice } from './qaap-work-hub-deferred-view-notice';
import { QaapDeferredViewGate } from '@theia/qaap-shared-core/lib/browser/qaap-deferred-view-gate';
import { MobileWorkHubPanelProjectsSource } from './mobile-work-hub-projects-source';
import type { MobileWorkHubProjectsSource } from './mobile-work-hub-projects-section';
import { environment } from '@theia/core/lib/common';
import { QaapWorkHubKeybindingsPanel } from './qaap-work-hub-keybindings-panel';
import { QaapAgUiFrontendToolService } from '@theia/qaap-shared-core/lib/browser/qaap-ag-ui-frontend-tool-service';
import { QaapBackgroundContextProvider } from '@theia/qaap-shared-core/lib/browser/qaap-background-context-provider';
import { QaapCommitMessageAi } from '@theia/qaap-diff-review/lib/browser/qaap-commit-message-ai';
import { QaapComposerEditorContextService } from '@theia/qaap-composer/lib/browser/qaap-composer-editor-context-service';
import { QaapComposerPromptImprover } from '@theia/qaap-composer/lib/browser/qaap-composer-prompt-improver';
import { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { QaapWorkHubComposerPromptService } from './qaap-work-hub-composer-prompt-service';
import { QaapWorkHubProjectSkillRoots } from './qaap-work-hub-project-skill-roots';
import { resolveWorkHubChatFocusTarget } from './qaap-work-hub-chat-focus-target';
import { QaapAppearanceModeService } from '@theia/qaap-shared-core/lib/browser/qaap-appearance-mode-service';

/**
 * Product replacement for Theia's AI Chat panel body.
 *
 * The widget keeps the upstream ChatViewWidget id so all existing View/toolbar commands still
 * target the same right-panel slot, but the mounted content is the QAAP Work Hub.
 */
@injectable()
export class QaapWorkHubChatViewWidget extends ChatViewWidget {

    @inject(MobileProjectsService)
    protected readonly projectsService: MobileProjectsService;
    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;
    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;
    @inject(ApplicationShell)
    protected readonly applicationShell: ApplicationShell;
    @inject(ScmService)
    protected readonly scmService: ScmService;
    @inject(MobileProjectChatViewWidgetFactory)
    protected readonly mobileProjectChatViewWidgetFactory: MobileProjectChatViewWidgetFactory;
    @inject(ChatAgentService)
    protected readonly chatAgentService: ChatAgentService;
    @inject(AIVariableService)
    protected readonly aiVariableService: AIVariableService;
    @inject(SkillService)
    protected readonly skillService: SkillService;
    @inject(PromptService)
    protected readonly promptService: PromptService;
    @inject(QuickInputService)
    protected readonly quickInputService: QuickInputService;
    @inject(FileUploadService)
    protected readonly fileUploadService: FileUploadService;
    @inject(FileSearchService)
    protected readonly fileSearchService: FileSearchService;
    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(RemoteFileSystemServer)
    protected readonly fileSystemServer: RemoteFileSystemServer;

    @inject(WebSocketConnectionSource)
    protected readonly connectionSource: WebSocketConnectionSource;
    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;
    @inject(EditorManager)
    protected readonly editorManager: EditorManager;
    @inject(MonacoEditorProvider)
    protected readonly monacoEditorProvider: MonacoEditorProvider;
    @inject(LabelProvider)
    protected readonly labelProvider: LabelProvider;
    @inject(DecorationsService)
    protected readonly decorationsService: DecorationsService;
    @inject(ColorRegistry)
    protected readonly colorRegistry: ColorRegistry;
    @inject(MarkdownPreviewHandler)
    protected readonly markdownPreviewHandler: MarkdownPreviewHandler;
    /** IDE-only (desktop): undefined in the `bundle-mobile` entry. */
    @inject(QaapIdeTerminalService) @optional()
    protected readonly terminalService: QaapIdeTerminalService | undefined;
    @inject(StorageService)
    protected readonly storageService: StorageService;
    @inject(QaapPreviewSurfaceRegistry)
    protected readonly previewSurfaceRegistry: QaapPreviewSurfaceRegistry;
    @inject(ElementInspectorService)
    protected readonly elementInspectorService: ElementInspectorService;
    @inject(ClipboardService)
    protected readonly clipboardService: ClipboardService;
    @inject(PreferenceService)
    protected readonly preferences: PreferenceService;
    @inject(QaapAppearanceModeService)
    protected readonly appearanceModeService: QaapAppearanceModeService;
    @inject(ThemeService)
    protected readonly themeService: ThemeService;
    @inject(QaapWorkHubKeybindingsPanel)
    protected readonly keybindingsPanel: QaapWorkHubKeybindingsPanel;
    @inject(MCPFrontendService) @optional()
    protected readonly mcpFrontendService?: MCPFrontendService;
    /** Desktop only (bound by the Electron renderer module): Profile → "Qaaq cloud account". */
    @inject(QaapCloudLinkService) @optional()
    protected readonly cloudLinkService?: QaapCloudLinkService;
    /** Desktop only: the automatic-handoff opt-in shown in the same card. */
    @inject(QaapCloudHandoffService) @optional()
    protected readonly cloudHandoff?: QaapCloudHandoffService;
    /** The sidebar footer notices (also in the IDE's Work Hub side panel). */
    @inject(QaapSidebarNoticeService) @optional()
    protected readonly sidebarNotices?: QaapSidebarNoticeService;

    /** Desktop only (Electron renderer module): Settings → General "Caffeinate" and "Restart on update". */
    @inject(QaapDesktopSettingsService) @optional()
    protected readonly desktopSettings?: QaapDesktopSettingsService;
    /** Settings → Appearance "Code theme"; unbound where the transcript overlay is not loaded. */
    @inject(QaapCodeThemeService) @optional()
    protected readonly codeThemeService?: QaapCodeThemeService;
    @inject(FrontendLanguageModelRegistry) @optional()
    protected readonly workHubLanguageModelRegistry?: FrontendLanguageModelRegistry;
    @inject(QaapCommitMessageAi) @optional()
    protected readonly commitMessageAi?: QaapCommitMessageAi;
    @inject(QaapComposerPromptImprover) @optional()
    protected readonly composerPromptImprover?: QaapComposerPromptImprover;
    @inject(QaapProjectBootstrapService)
    protected readonly projectBootstrap: QaapProjectBootstrapService;
    @inject(QaapWorkHubProjectSkillRoots)
    protected readonly workHubProjectSkillRoots: QaapWorkHubProjectSkillRoots;
    @inject(QaapAgUiFrontendToolService) @optional()
    protected readonly agUiFrontendTools?: QaapAgUiFrontendToolService;
    @inject(QaapComposerEditorContextService)
    protected readonly composerEditorContextService: QaapComposerEditorContextService;
    @inject(QaapWorkHubComposerPromptService)
    protected readonly composerPromptService: QaapWorkHubComposerPromptService;
    @inject(MobileProjectsActiveTasks)
    protected readonly activeTasks: MobileProjectsActiveTasks;
    @inject(MobileProjectsConversations)
    protected readonly conversations: MobileProjectsConversations;
    @inject(QaapBackgroundContextProvider)
    protected readonly backgroundContext: QaapBackgroundContextProvider;
    @inject(MobileWorkHubInboxStream)
    protected readonly inboxStream: MobileWorkHubInboxStream;
    @inject(MobileProjectsConversationFlags)
    protected readonly conversationFlags: MobileProjectsConversationFlags;
    protected workHubPanel: MobileProjectsPanel | undefined;
    /** Built in `init`, used by {@link ensureWorkHubPanel} on first show. */
    protected workHubPanelFactory: MobileProjectsPanelFactory | undefined;
    protected workHubHost: LuminoWidget | undefined;
    protected preferencesSheet: MobileWorkHubPreferencesSheet | undefined;
    /** Latest Settings-sheet open; an earlier open whose chunk loads late must not build a second sheet. */
    protected readonly preferencesSheetGate = new QaapDeferredViewGate();
    protected billingSheet: MobileWorkHubBillingSheet | undefined;
    protected toolbarMenuButton: HTMLButtonElement | undefined;
    protected toolbarMenu: HTMLElement | undefined;
    protected toolbarMenuDismiss: Disposable = Disposable.NULL;

    constructor(
        @inject(ChatViewTreeWidget)
        treeWidget: ChatViewTreeWidget,
        @inject(AIChatInputWidget)
        inputWidget: AIChatInputWidget,
    ) {
        super(treeWidget, inputWidget);
        this.node.classList.add('qaap-work-hub-chat-view-widget');
        this.node.tabIndex = -1;
    }

    @postConstruct()
    protected override init(): void {
        this.toDispose.pushAll([this.treeWidget, this.inputWidget]);
        this.chatSession = this.chatService.createSession();
        // Handlers before model assignment: async Monaco / React updates must not
        // hit undefined onQuery/onUnpin while the shell input is still wiring up.
        this.inputWidget.onQuery = async () => { /* Work Hub uses its sticky composer. */ };
        this.inputWidget.onUnpin = () => undefined;
        this.inputWidget.onCancel = () => undefined;
        this.inputWidget.onDeleteChangeSet = () => undefined;
        this.inputWidget.onDeleteChangeSetElement = () => undefined;
        // The Work Hub replaces the upstream chat body, but the inherited
        // ChatViewWidget still owns an AIChatInputWidget (WorkHubShellAIChatInputWidget).
        // Bind a real model so restore cannot blank the shell on undefined chatModel.
        this.inputWidget.chatModel = this.chatSession.model;
        this.inputWidget.pinnedAgent = this.chatSession.pinnedAgent;

        const layout = this.layout = new PanelLayout();
        const host = new LuminoWidget();
        host.node.className = 'qaap-work-hub-chat-view-host';
        layout.addWidget(host);
        this.toDispose.push(Disposable.create(() => host.dispose()));

        this.workHubHost = host;
        this.workHubPanelFactory = new MobileProjectsPanelFactory({
            deps: {
                projectsService: this.projectsService,
                commands: this.commands,
                widgetManager: this.widgetManager,
                applicationShell: this.applicationShell,
                scmService: this.scmService,
                mobileProjectChatViewWidgetFactory: this.mobileProjectChatViewWidgetFactory,
                chatService: this.chatService,
                chatAgentService: this.chatAgentService,
                messageService: this.messageService,
                variableService: this.aiVariableService,
                skillService: this.skillService,
                promptService: this.promptService,
                quickInputService: this.quickInputService,
                fileUploadService: this.fileUploadService,
                fileSearchService: this.fileSearchService,
                fileService: this.fileService,
                // A short drop only reopens the socket (same channel); a long one opens a new channel.
                backendReconnectEvents: [
                    this.connectionSource.onSocketDidOpen,
                    (this.fileSystemServer as RpcProxy<RemoteFileSystemServer>).onDidOpenConnection,
                ],
                workspaceService: this.workspaceService,
                editorManager: this.editorManager,
                monacoEditorProvider: this.monacoEditorProvider,
                labelProvider: this.labelProvider,
                markdownPreviewHandler: this.markdownPreviewHandler,
                decorationsService: this.decorationsService,
                colorRegistry: this.colorRegistry,
                terminalService: this.terminalService,
                storageService: this.storageService,
                previewSurfaceRegistry: this.previewSurfaceRegistry,
                elementInspectorService: this.elementInspectorService,
                clipboardService: this.clipboardService,
                preferenceService: this.preferences,
                appearanceModeService: this.appearanceModeService,
                mcpFrontendService: this.mcpFrontendService,
                languageModelRegistry: this.workHubLanguageModelRegistry ?? this.languageModelRegistry,
                commitMessageAi: this.commitMessageAi,
                composerPromptImprover: this.composerPromptImprover,
                sidebarNotices: this.sidebarNotices,
                composerEditorContextService: this.composerEditorContextService,
                workHubProjectSkillRoots: this.workHubProjectSkillRoots,
                projectBootstrap: this.projectBootstrap,
                agUiFrontendTools: this.agUiFrontendTools,
                activeTasks: this.activeTasks,
                conversations: this.conversations,
                backgroundContext: this.backgroundContext,
                inboxStream: this.inboxStream,
                conversationFlags: this.conversationFlags,
            },
            delegate: {
                onProjectOpen: project => { void this.projectsService.openInCurrentWindowAsync(project); },
                onProjectOpenInIde: project => {
                    // Persist the IDE surface before opening the selected project so a workspace
                    // reload lands in that project's classic IDE with the shared IDE/Agents switch.
                    if (!matchesMobileOneColumnLayout()) {
                        markPreferDesktopIde();
                    }
                    void this.projectsService.openInCurrentWindowAsync(project);
                },
                onDismiss: () => this.close(),
                onWorkspaceOpened: () => undefined,
                onProjectsChanged: () => undefined,
                onCurrentProjectActivated: () => undefined,
                onResumePreview: project => { void this.commands.executeCommand('qaap.hub.resumePreview', project); },
                onOpenAgentOnTask: project => { void this.commands.executeCommand('qaap.mobile.openAgentOnTask', project); },
                onOpenPullRequest: () => undefined,
                onShowAgentsHub: () => this.navigateWorkHub('tasks'),
                onHubLandingViewChanged: () => undefined,
                onEnterActiveTranscript: () => undefined,
                onEnterWorkHubConversation: () => undefined,
                onExitActiveTranscript: () => undefined,
                openWorkHubPreferencesSheet: query => this.openWorkHubPreferencesSheet(query),
                openWorkHubBillingSheet: () => this.openWorkHubBillingSheet(),
                openWorkHubAiConfigurationSheet: tabId => this.openWorkHubAiConfigurationSheet(tabId),
            },
            panelOptions: {
                headerOverflowMenuGroups: () => this.createIdeHeaderOverflowMenuGroups(),
                sessionsSidebarContainer: () => this.workHubPanel?.node,
            },
        });

        this.toDispose.push(Disposable.create(() => {
            this.workHubPanel?.dispose();
            this.workHubPanel?.node.parentElement?.removeChild(this.workHubPanel.node);
            this.workHubPanel = undefined;
        }));
        this.toDispose.push(this.progressBarFactory({ container: this.node, insertMode: 'prepend', locationId: 'ai-chat' }));
    }

    /**
     * Builds the Work Hub inside this view the first time it is shown. The classic IDE layout creates this widget
     * at startup (`initializeLayout` / layout restore) even while its right panel stays collapsed; building the
     * panel eagerly then ran a second complete Work Hub (fetches, live streams, a second sticky composer) beside the
     * main one for a view the user may never open.
     */
    protected ensureWorkHubPanel(): MobileProjectsPanel | undefined {
        if (this.workHubPanel || !this.workHubPanelFactory || !this.workHubHost || this.isDisposed) {
            return this.workHubPanel;
        }
        const host = this.workHubHost;
        const panel = this.workHubPanel = this.workHubPanelFactory.create(true);
        panel.node.classList.add(QAAP_WORK_HUB_CHAT_VIEW_PANEL_CLASS);
        host.node.appendChild(panel.node);
        this.resetWorkHubHostScroll(host.node);
        this.toDispose.push(this.composerPromptService.trackPanel(panel));
        void panel.show({ preferredHubView: 'tasks' });
        window.requestAnimationFrame(() => this.resetWorkHubHostScroll(host.node));
        this.installToolbarOverflowMenu();
        window.requestAnimationFrame(() => this.installToolbarOverflowMenu());
        if (this.isAttached) {
            panel.refreshStickyComposerAfterAttach();
        }
        return panel;
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        this.ensureWorkHubPanel();
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.ensureWorkHubPanel();
        this.focusWorkHubChatView();
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        if (this.isVisible) {
            this.ensureWorkHubPanel();
        }
        // The panel creates its execution shell in @postConstruct init(), before the widget is
        // attached to the DOM. At that point chatHost?.isConnected is false, so renderStickyComposer()
        // hides the composer. Re-render after attach to show it now that elements are live.
        this.workHubPanel?.refreshStickyComposerAfterAttach();
    }

    protected focusWorkHubChatView(): void {
        const host = this.node.querySelector<HTMLElement>('.qaap-work-hub-chat-view-host');
        if (host) {
            this.resetWorkHubHostScroll(host);
        }
        resolveWorkHubChatFocusTarget(this.workHubPanel?.node, this.node).focus({ preventScroll: true });
        window.requestAnimationFrame(() => {
            if (!this.node.contains(document.activeElement)) {
                this.node.focus({ preventScroll: true });
            }
        });
    }

    protected resetWorkHubHostScroll(host: HTMLElement): void {
        host.scrollLeft = 0;
        host.scrollTop = 0;
    }

    protected navigateWorkHub(view: MobileProjectsHubView): void {
        this.ensureWorkHubPanel()?.navigateHubTab(view);
    }

    protected async openWorkHubPreferencesSheet(query?: string): Promise<void> {
        this.workHubPanel?.closeAutomationsPage?.();
        this.workHubPanel?.closeIssuesPage?.();
        this.workHubPanel?.closePullRequestDetail?.();
        const panel = this.workHubPanel;
        const panelTicket = panel?.beginCenterPageRequest();
        const ticket = this.preferencesSheetGate.begin();
        if (!this.preferencesSheet) {
            // The Settings sheet is a large module: its chunk loads on the first open. A failed load shows a visible notice.
            const sheetModule = await deferredPreferencesSheet.get().catch(() => {
                QaapWorkHubDeferredViewNotice.showLoadFailure();
                return undefined;
            });
            const superseded = !this.preferencesSheetGate.isCurrent(ticket)
                || (panel !== undefined && panelTicket !== undefined && !panel.isCenterPageRequestCurrent(panelTicket));
            if (!sheetModule || superseded) {
                return;
            }
            const { MobileWorkHubPreferencesSheet } = sheetModule;
            this.preferencesSheet = new MobileWorkHubPreferencesSheet(
                this.widgetManager,
                this.preferences,
                this.appearanceModeService,
                this.themeService,
                () => this.openWorkHubBillingSheet(),
                // In the classic IDE this chat view is the right side panel: Settings opens
                // inside it (settings nav in the panel's own sessions sidebar) instead of as a
                // full-window overlay over the editors. Elsewhere it keeps the overlay.
                () => this.resolveIdeSettingsPanel()
                    ?.node.querySelector<HTMLElement>(':scope > .theia-mobile-projects-scroll') ?? this.resolveIdeSettingsPanel()?.node,
                () => this.resolveIdeSettingsPanel()?.sessionsSidebarUi.ensureWorkHubSessionsSidebar(),
                this.keybindingsPanel,
                this.mcpFrontendService,
                this.cloudLinkService,
                () => this.projectsService.loadProjects(),
                this.cloudHandoff ? { get: () => this.cloudHandoff!.getAutoSettings(), set: enabled => this.cloudHandoff!.setAutoSettings(enabled), setAcceptRemoteTasks: accept => this.cloudHandoff!.setAcceptRemoteTasks(accept) } : undefined,
                (): MobileWorkHubProjectsSource | undefined => this.workHubPanel
                    ? new MobileWorkHubPanelProjectsSource(() => this.workHubPanel, environment.electron.is())
                    : undefined,
                this.cloudHandoff ? { refresh: async () => (this.cloudHandoff!.areDevicesAvailable() || (await this.cloudHandoff!.refreshDevices(), this.cloudHandoff!.areDevicesAvailable()) ? this.cloudHandoff!.listDevices() : undefined), unlink: id => this.cloudHandoff!.unlinkDevice(id) } : undefined,
                this.desktopSettings,
                this.codeThemeService,
                () => this.composerPromptService.resolveSelectedProjectCwd(),
            );
            document.body.appendChild(this.preferencesSheet.node);
            this.toDispose.push(Disposable.create(() => {
                this.preferencesSheet?.dispose();
                this.preferencesSheet?.node.parentElement?.removeChild(this.preferencesSheet.node);
                this.preferencesSheet = undefined;
            }));
        }
        await this.preferencesSheet.show(query);
    }

    /** The Work Hub panel that hosts Settings inline, i.e. this view docked in the classic IDE. */
    protected resolveIdeSettingsPanel(): MobileProjectsPanel | undefined {
        const panel = this.workHubPanel;
        return panel?.node.isConnected && document.body.classList.contains('theia-mobile-mod-desktop-ide') ? panel : undefined;
    }

    protected async openWorkHubBillingSheet(): Promise<void> {
        if (!this.billingSheet) {
            this.billingSheet = new MobileWorkHubBillingSheet();
            document.body.appendChild(this.billingSheet.node);
            this.toDispose.push(Disposable.create(() => {
                this.billingSheet?.dispose();
                this.billingSheet?.node.parentElement?.removeChild(this.billingSheet.node);
                this.billingSheet = undefined;
            }));
        }
        await this.billingSheet.show();
    }

    protected async openWorkHubAiConfigurationSheet(_tabId?: string): Promise<void> {
        // Legacy composer actions continue to work, but all configuration now lives
        // in the organized AI Features settings surface.
        await this.openWorkHubPreferencesSheet('ai-features');
    }

    protected createIdeHeaderOverflowMenuGroups(): MobileProjectsHeaderOverflowMenuItem[][] {
        return [
            [
                this.createIdeCommandMenuItem('Navigate Back', 'codicon-arrow-left', ChatCommands.AI_CHAT_NAVIGATE_BACK.id),
                this.createIdeCommandMenuItem('Navigate Forward', 'codicon-arrow-right', ChatCommands.AI_CHAT_NAVIGATE_FORWARD.id),
            ],
            [
                this.createIdeCommandMenuItem('Session Settings', 'codicon-bracket', ChatCommands.EDIT_SESSION_SETTINGS.id),
            ],
            [
                this.createIdeCommandMenuItem('Summarize Current Session', 'codicon-go-to-editing-session', ChatCommands.AI_CHAT_SUMMARIZE_CURRENT_SESSION.id),
                this.createIdeCommandMenuItem('Open Current Summary', 'codicon-note', ChatCommands.AI_CHAT_OPEN_SUMMARY_FOR_CURRENT_SESSION.id),
                this.createIdeCommandMenuItem(
                    this.isLocked ? 'Turn Auto Scrolling On' : 'Turn Auto Scrolling Off',
                    this.isLocked ? 'codicon-lock' : 'codicon-unlock',
                    this.isLocked ? ChatCommands.SCROLL_UNLOCK_WIDGET.id : ChatCommands.SCROLL_LOCK_WIDGET.id,
                ),
            ],
        ];
    }

    protected createIdeCommandMenuItem(label: string, icon: string, command: string): MobileProjectsHeaderOverflowMenuItem {
        return {
            label,
            icon,
            command,
            isVisible: () => this.commands.isVisible(command, this),
            isEnabled: () => this.commands.isEnabled(command, this),
            run: () => this.commands.executeCommand(command, this),
        };
    }

    protected installToolbarOverflowMenu(): void {
        if (this.toolbarMenuButton || !this.workHubPanel?.node.isConnected) {
            return;
        }
        if (this.workHubPanel.node.querySelector('.qaap-work-hub-toolbar-menu-button')) {
            return;
        }
        const cluster = this.workHubPanel.node.querySelector<HTMLElement>('.theia-mobile-projects-header-execution-cluster');
        const tabHost = this.workHubPanel.node.querySelector<HTMLElement>('.theia-mobile-projects-header-execution-tabs');
        if (!cluster) {
            return;
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-workbench-nav-btn qaap-work-hub-toolbar-menu-button';
        button.title = 'More actions';
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.append(createWorkHubMoreActionsIcon());
        button.addEventListener('click', this.onToolbarMenuButtonClick);
        if (tabHost && tabHost.parentElement === cluster) {
            cluster.insertBefore(button, tabHost);
        } else {
            cluster.append(button);
        }
        this.workHubPanel.node.querySelector<HTMLElement>('.theia-mobile-projects-new-chat-btn')?.remove();

        const menu = document.createElement('div');
        menu.className = 'qaap-work-hub-toolbar-menu';
        menu.hidden = true;
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', button.title);
        this.workHubPanel.node.append(menu);

        this.toolbarMenuButton = button;
        this.toolbarMenu = menu;
        this.toDispose.push(Disposable.create(() => {
            this.closeToolbarMenu();
            button.removeEventListener('click', this.onToolbarMenuButtonClick);
            button.remove();
            menu.remove();
            this.toolbarMenuButton = undefined;
            this.toolbarMenu = undefined;
        }));
    }

    protected readonly onToolbarMenuButtonClick = (event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        if (this.toolbarMenu?.classList.contains('theia-mod-open')) {
            this.closeToolbarMenu();
            return;
        }
        this.openToolbarMenu();
    };

    protected openToolbarMenu(): void {
        const button = this.toolbarMenuButton;
        const menu = this.toolbarMenu;
        if (!button || !menu) {
            return;
        }
        this.renderToolbarMenuItems(menu);
        if (!menu.childElementCount) {
            return;
        }
        button.setAttribute('aria-expanded', 'true');
        menu.hidden = false;
        menu.classList.add('theia-mod-open');
        this.positionToolbarMenu();

        const onDismiss = (event: Event): void => {
            const target = event.target;
            if (target instanceof Node && (menu.contains(target) || button.contains(target))) {
                return;
            }
            this.closeToolbarMenu();
        };
        const onReposition = (): void => this.positionToolbarMenu();
        window.setTimeout(() => window.addEventListener('pointerdown', onDismiss, true), 0);
        window.addEventListener('resize', onReposition);
        this.toolbarMenuDismiss.dispose();
        this.toolbarMenuDismiss = Disposable.create(() => {
            window.removeEventListener('pointerdown', onDismiss, true);
            window.removeEventListener('resize', onReposition);
        });
    }

    protected closeToolbarMenu(): void {
        this.toolbarMenuButton?.setAttribute('aria-expanded', 'false');
        if (this.toolbarMenu) {
            this.toolbarMenu.hidden = true;
            this.toolbarMenu.classList.remove('theia-mod-open');
            this.toolbarMenu.style.top = '';
            this.toolbarMenu.style.left = '';
        }
        this.toolbarMenuDismiss.dispose();
        this.toolbarMenuDismiss = Disposable.NULL;
    }

    protected positionToolbarMenu(): void {
        const button = this.toolbarMenuButton;
        const menu = this.toolbarMenu;
        if (!button || !menu || menu.hidden) {
            return;
        }
        const margin = 8;
        const gap = 6;
        const anchor = button.getBoundingClientRect();
        const menuWidth = Math.max(menu.offsetWidth || menu.scrollWidth, 220);
        let left = anchor.right - menuWidth;
        left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));
        menu.style.top = `${Math.round(anchor.bottom + gap)}px`;
        menu.style.left = `${Math.round(left)}px`;
    }

    protected renderToolbarMenuItems(menu: HTMLElement): void {
        menu.replaceChildren();
        const groups: QaapWorkHubToolbarMenuItem[][] = [
            [
                { label: 'Navigate Back', icon: 'codicon-arrow-left', command: ChatCommands.AI_CHAT_NAVIGATE_BACK.id },
                { label: 'Navigate Forward', icon: 'codicon-arrow-right', command: ChatCommands.AI_CHAT_NAVIGATE_FORWARD.id },
            ],
            [
                {
                    label: 'New Chat',
                    icon: 'codicon-add',
                    isVisible: () => this.isHeaderNewChatVisible(),
                    isEnabled: () => this.isHeaderNewChatVisible(),
                    run: () => this.workHubPanel?.openHeaderNewChat(),
                },
                { label: 'Show Chats', icon: 'codicon-history', command: AI_CHAT_SHOW_CHATS_COMMAND.id },
            ],
            [
                { label: 'AI Settings', icon: 'codicon-settings-gear', command: AI_SHOW_SETTINGS_COMMAND.id },
                { label: 'Session Settings', icon: 'codicon-bracket', command: ChatCommands.EDIT_SESSION_SETTINGS.id },
            ],
            [
                { label: 'Summarize Current Session', icon: 'codicon-go-to-editing-session', command: ChatCommands.AI_CHAT_SUMMARIZE_CURRENT_SESSION.id },
                { label: 'Open Current Summary', icon: 'codicon-note', command: ChatCommands.AI_CHAT_OPEN_SUMMARY_FOR_CURRENT_SESSION.id },
                {
                    label: this.isLocked ? 'Turn Auto Scrolling On' : 'Turn Auto Scrolling Off',
                    icon: this.isLocked ? 'codicon-lock' : 'codicon-unlock',
                    command: this.isLocked ? ChatCommands.SCROLL_UNLOCK_WIDGET.id : ChatCommands.SCROLL_LOCK_WIDGET.id,
                },
            ],
        ];

        for (const group of groups) {
            const visible = group.filter(item => this.isToolbarMenuItemVisible(item));
            if (!visible.length) {
                continue;
            }
            if (menu.childElementCount) {
                const separator = document.createElement('div');
                separator.className = 'qaap-work-hub-toolbar-menu-separator';
                separator.setAttribute('role', 'separator');
                menu.append(separator);
            }
            for (const item of visible) {
                menu.append(this.createToolbarMenuItem(item));
            }
        }
    }

    protected createToolbarMenuItem(item: QaapWorkHubToolbarMenuItem): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-work-hub-toolbar-menu-item';
        button.setAttribute('role', 'menuitem');
        button.disabled = !this.isToolbarMenuItemEnabled(item);
        const icon = document.createElement('span');
        icon.className = `codicon ${item.icon}`;
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = item.label;
        button.append(icon, label);
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (button.disabled) {
                return;
            }
            this.closeToolbarMenu();
            if (item.run) {
                void Promise.resolve(item.run()).catch(() => undefined);
            } else if (item.command) {
                void this.commands.executeCommand(item.command, this).catch(() => undefined);
            }
        });
        return button;
    }

    protected isHeaderNewChatVisible(): boolean {
        return this.workHubPanel?.isHeaderNewChatVisible() ?? false;
    }

    protected isToolbarMenuItemVisible(item: QaapWorkHubToolbarMenuItem): boolean {
        if (item.isVisible) {
            return item.isVisible();
        }
        return item.command ? this.commands.isVisible(item.command, this) : true;
    }

    protected isToolbarMenuItemEnabled(item: QaapWorkHubToolbarMenuItem): boolean {
        if (item.isEnabled) {
            return item.isEnabled();
        }
        return item.command ? this.commands.isEnabled(item.command, this) : true;
    }
}

interface QaapWorkHubToolbarMenuItem {
    label: string;
    icon: string;
    command?: string;
    isVisible?: () => boolean;
    isEnabled?: () => boolean;
    run?: () => void | Promise<void>;
}
