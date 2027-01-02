// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Disposable } from '@theia/core/lib/common/disposable';
import {
    MobileProjectsExecutionSurfaceTabsUi,
    type MobileProjectsExecutionSurfaceTabsHost,
} from './mobile-projects-execution-surface-tabs-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { clearPreferDesktopIde, markPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { clearQaapPreviewDismissedByUser, isQaapPreviewDismissedByUser } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';
import { QAAP_DISABLED_HARNESSES_PREF } from '@theia/qaap-shared-core/lib/common/qaap-harness-preferences';
import { MobileProjectsStickyComposerAgentsUi } from '@theia/qaap-composer/lib/browser/mobile-projects-sticky-composer-agents-ui';
import { QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY } from './mobile-work-hub-sessions-sidebar';
import { QaapTranscriptBrowserTabs } from './qaap-transcript-browser-tabs';
import {
    clearPendingTranscriptFilesViewMode,
    readPendingTranscriptFilesViewMode,
} from '@theia/qaap-transcript/lib/browser/qaap-transcript-files-view';

disableImportJSDOM();

describe('mobile-projects-execution-surface-tabs-ui', () => {

    let disableJSDOM: (() => void) | undefined;
    const createdUis: MobileProjectsExecutionSurfaceTabsUi[] = [];

    /** Every UI a test builds is disposed afterwards so no sidebar-open retry outlives its test. */
    function createUi(host: MobileProjectsExecutionSurfaceTabsHost): MobileProjectsExecutionSurfaceTabsUi {
        const ui = new MobileProjectsExecutionSurfaceTabsUi(host);
        createdUis.push(ui);
        return ui;
    }

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    beforeEach(() => {
        clearPreferDesktopIde();
    });

    afterEach(() => {
        clearPreferDesktopIde();
        createdUis.splice(0).forEach(ui => ui.dispose());
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createHost(overrides: Partial<MobileProjectsExecutionSurfaceTabsHost> = {}): MobileProjectsExecutionSurfaceTabsHost {
        return {
            executionSurfaceTabByProjectId: new Map(),
            transcriptTabStrip: undefined,
            transcriptSheet: undefined,
            transcriptChatHost: undefined,
            transcriptChatInputHost: undefined,
            transcriptReviewHost: undefined,
            transcriptPreviewHost: undefined,
            transcriptFilesHost: undefined,
            transcriptTerminalHost: undefined,
            transcriptTerminalToolbar: undefined,
            transcriptTerminalPinnedMode: undefined,
            transcriptWorkspaceSurfaces: {} as MobileProjectsExecutionSurfaceTabsHost['transcriptWorkspaceSurfaces'],
            transcriptHeaderSubtitle: undefined,
            transcriptOpenSummary: undefined,
            transcriptOpenProject: undefined,
            transcriptLastConv: undefined,
            headerViewModeSwitchHost: document.createElement('div'),
            projectDetailTabStrip: undefined,
            projectDetailSurfaceTargets: undefined,
            headerExecutionTabsHost: document.createElement('div'),
            headerExecutionTabsProjectId: undefined,
            agentsHubShellActive: true,
            agentsHubInlineTranscriptRoot: undefined,
            agentsHubInlineExecutionRoot: undefined,
            agentsHubInlineTabStrip: undefined,
            stickyComposerHost: document.createElement('div'),
            transcriptComposerSummary: undefined,
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptStickyComposerUi'],
            root: document.createElement('div'),
            scroll: document.createElement('div'),
            executionTabOverflowMenu: undefined,
            executionTabOverflowAnchor: undefined,
            executionTabOverflowDispose: Disposable.NULL,
            executionSurfaceSidebar: undefined,
            expandedId: undefined,
            projectDetailExpandedId: undefined,
            transcriptHeaderUi: {} as MobileProjectsExecutionSurfaceTabsHost['transcriptHeaderUi'],
            transcriptSurfacesUi: {
                suspendTranscriptPreviewIframe: () => undefined,
                updateTranscriptHeader: () => undefined,
                renderPlanTab: () => undefined,
                mountTranscriptReviewWidget: async () => undefined,
                renderPreviewTab: () => undefined,
                ensureTranscriptFilesTab: () => undefined,
                ensureTranscriptTerminalTab: async () => undefined,
                syncExecutionSurfaceChrome: () => undefined,
                syncHeaderPreviewRunButton: () => undefined,
                hideHeaderPreviewRunButton: () => undefined,
                syncHeaderFilesMoreButton: () => undefined,
                hideHeaderFilesMoreButton: () => undefined,
                syncHeaderViewModeSwitch: () => undefined,
                hideHeaderViewModeSwitch: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptSurfacesUi'],
            projectDetailUi: {} as MobileProjectsExecutionSurfaceTabsHost['projectDetailUi'],
            ensureAgentsHubExecutionShellRendered: () => undefined,
            appendTranscriptHeaderActions: () => document.createElement('button'),
            renderHeader: () => undefined,
            renderSubtitle: () => undefined,
            stickyComposerRenderUi: {
                renderStickyComposer: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['stickyComposerRenderUi'],
            stickyComposerAgentsUi: {
                ensureStickyComposerAgentsLoaded: async () => [],
                resolveStickyComposerPinnedAgentId: () => 'qaiq',
                resolveStickyComposerAgentModel: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['stickyComposerAgentsUi'],
            stickyComposerPinnedAgentId: 'qaiq',
            resolveAgentsHubShellProject: () => undefined,
            resolveAgentsHubShellSummary: () => ({
                id: 'idle',
                cwd: '/tmp/demo',
                agentId: 'task',
                title: 'Idle',
                status: 'idle',
                createdAt: 1,
                updatedAt: 1,
                messageCount: 0,
            }),
            projectNavigationUi: {} as MobileProjectsExecutionSurfaceTabsHost['projectNavigationUi'],
            hubQueryUi: {} as MobileProjectsExecutionSurfaceTabsHost['hubQueryUi'],
            isProjectDetailView: () => false,
            openDesktopIdeFromAgentsHub: async () => undefined,
            projects: [],
            closeCardMenu: () => undefined,
            cardMenuUi: {
                closeCardMenu: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['cardMenuUi'],
            ...overrides,
        };
    }

    it('rebinds connected WorkHub surface hosts before applying tab visibility', () => {
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const transcriptRoot = document.createElement('div');
        transcriptRoot.className = 'theia-mobile-agents-hub-inline-transcript';
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        transcriptRoot.append(chatHost);
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        filesHost.hidden = true;
        const terminalHost = document.createElement('div');
        terminalHost.className = 'theia-mobile-transcript-terminal-host';
        terminalHost.hidden = true;
        executionRoot.append(transcriptRoot, filesHost, terminalHost);
        document.body.append(executionRoot);
        try {
            const staleTerminalHost = document.createElement('div');
            staleTerminalHost.hidden = true;
            const host = createHost({
                agentsHubInlineExecutionRoot: executionRoot,
                transcriptTerminalHost: staleTerminalHost,
            });
            const ui = createUi(host);

            ui.showOnlyExecutionSurfaceTab('terminal');

            expect(host.transcriptTerminalHost).to.equal(terminalHost);
            expect(terminalHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(true);
            expect(transcriptRoot.hidden).to.equal(false);
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('terminal');
        } finally {
            executionRoot.remove();
        }
    });

    it('chooses the populated Files host when a stale empty host is also present', () => {
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const transcriptRoot = document.createElement('div');
        transcriptRoot.className = 'theia-mobile-agents-hub-inline-transcript';
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        const staleFilesHost = document.createElement('div');
        staleFilesHost.className = 'theia-mobile-transcript-files-host';
        staleFilesHost.hidden = true;
        const liveFilesHost = document.createElement('div');
        liveFilesHost.className = 'theia-mobile-transcript-files-host';
        liveFilesHost.hidden = true;
        liveFilesHost.append(document.createElement('div'));
        executionRoot.append(transcriptRoot, staleFilesHost, liveFilesHost);
        transcriptRoot.append(chatHost);
        document.body.append(executionRoot);
        try {
            const host = createHost({
                agentsHubInlineExecutionRoot: executionRoot,
                transcriptFilesHost: staleFilesHost,
            });
            const ui = createUi(host);

            ui.showOnlyExecutionSurfaceTab('files');

            expect(host.transcriptFilesHost).to.equal(liveFilesHost);
            expect(staleFilesHost.hidden).to.equal(true);
            expect(liveFilesHost.hidden).to.equal(false);
        } finally {
            executionRoot.remove();
        }
    });

    it('restores the Chat layout class when a conversation selection bypasses tab activation', () => {
        const root = document.createElement('div');
        const chatHost = document.createElement('div');
        const filesHost = document.createElement('div');
        root.append(chatHost, filesHost);
        document.body.append(root);
        try {
            const project = { id: 'p-layout', name: 'Layout' } as MobileProjectEntry;
            const host = createHost({
                root,
                transcriptOpenProject: project,
                transcriptChatHost: chatHost,
                transcriptFilesHost: filesHost,
            });
            const ui = createUi(host);

            // This is the path used while opening another conversation: the active surface is
            // already set in the project map and only the shared visibility sync is called.
            root.classList.add('theia-mod-project-surface-tools');
            ui.showOnlyExecutionSurfaceTab('messages');
            expect(root.classList.contains('theia-mod-project-surface-chat')).to.equal(true);
            expect(root.classList.contains('theia-mod-project-surface-tools')).to.equal(false);
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(true);

            ui.showOnlyExecutionSurfaceTab('files');
            expect(root.classList.contains('theia-mod-project-surface-chat')).to.equal(true);
            expect(root.classList.contains('theia-mod-project-surface-tools')).to.equal(false);
        } finally {
            root.remove();
        }
    });

    it('opens a project-detail execution surface over Chat when the detail flag is not set', () => {
        const project = { id: 'p-detail-drawer', name: 'Detail drawer' } as MobileProjectEntry;
        const summary = {
            id: 'conv-detail-drawer',
            cwd: '/tmp/detail-drawer',
            agentId: 'task',
            title: 'Detail drawer',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };
        const root = document.createElement('div');
        const chatHost = document.createElement('div');
        const filesHost = document.createElement('div');
        const previewHost = document.createElement('div');
        const terminalHost = document.createElement('div');
        root.append(chatHost, filesHost, previewHost, terminalHost);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                agentsHubShellActive: false,
                projectDetailSurfaceTargets: {
                    chatHost,
                    reviewHost: document.createElement('div'),
                    previewHost,
                    filesHost,
                    terminalHost,
                },
                transcriptSurfacesUi: {
                    ...createHost().transcriptSurfacesUi,
                    mountProjectDetailSurfaceTab: () => undefined,
                } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptSurfacesUi'],
            });
            const ui = createUi(host);

            ui.activateExecutionSurfaceTab('files', project, summary, 'project-detail');

            expect(host.executionSurfaceSidebar?.activeTab).to.equal('files');
            expect(host.executionSurfaceSidebar?.element.isConnected).to.equal(true);
            expect(host.executionSurfaceSidebar?.element.getAttribute('aria-label')).to.equal('Files');
            expect(host.executionSurfaceSidebar?.element.querySelector('h2')).to.equal(null);
            expect(filesHost.hidden).to.equal(false);
            expect(chatHost.hidden).to.equal(false);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('moves the Files/Changes switch into the Files drawer header', () => {
        const project = { id: 'p-files-switch', name: 'Files switch' } as MobileProjectEntry;
        const summary = {
            id: 'conv-files-switch',
            cwd: '/tmp/files-switch',
            agentId: 'task',
            title: 'Files switch',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };
        const root = document.createElement('div');
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        executionRoot.append(filesHost);
        const headerParent = document.createElement('div');
        const viewModeHost = document.createElement('div');
        viewModeHost.className = 'theia-mobile-projects-header-view-mode-switch';
        const viewModeSwitch = document.createElement('div');
        viewModeSwitch.className = 'theia-mobile-transcript-files-view-mode-switch';
        viewModeHost.append(viewModeSwitch);
        headerParent.append(viewModeHost);
        root.append(headerParent, executionRoot);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                transcriptFilesHost: filesHost,
                agentsHubInlineExecutionRoot: executionRoot,
                headerViewModeSwitchHost: viewModeHost,
            });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('files', project, summary, 'transcript');

            expect(host.executionSurfaceSidebar?.element.querySelector('.theia-mobile-transcript-files-view-mode-switch')).to.equal(viewModeSwitch);
            expect(viewModeHost.parentElement).to.equal(host.executionSurfaceSidebar?.element.querySelector('.theia-mobile-execution-surface-sidebar-header'));

            ui.dismissExecutionSurfaceSidebar();

            expect(viewModeHost.parentElement).to.equal(headerParent);
            expect(viewModeHost.hidden).to.equal(true);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('promotes the selected-file row into the Files drawer header', () => {
        const project = { id: 'p-files-preview-header', name: 'Files preview header' } as MobileProjectEntry;
        const summary = {
            id: 'conv-files-preview-header',
            cwd: '/tmp/files-preview-header',
            agentId: 'task',
            title: 'Files preview header',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };
        const root = document.createElement('div');
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        const previewPane = document.createElement('div');
        previewPane.className = 'theia-mobile-transcript-files-preview';
        const previewHeader = document.createElement('div');
        previewHeader.className = 'theia-mobile-transcript-files-preview-header';
        previewHeader.append(document.createElement('div'));
        const previewBody = document.createElement('div');
        previewBody.className = 'theia-mobile-transcript-files-preview-body';
        previewPane.append(previewHeader, previewBody);
        filesHost.append(previewPane);
        executionRoot.append(filesHost);
        root.append(executionRoot);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                transcriptFilesHost: filesHost,
                agentsHubInlineExecutionRoot: executionRoot,
            });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('files', project, summary, 'transcript');

            const sidebar = host.executionSurfaceSidebar!.element;
            const drawerHeader = sidebar.querySelector('.theia-mobile-execution-surface-sidebar-header');
            expect(drawerHeader?.querySelector('.theia-mobile-execution-surface-sidebar-icon')).to.equal(null);
            expect(drawerHeader?.querySelector('.theia-mobile-execution-surface-sidebar-title')).to.equal(null);
            expect(drawerHeader?.querySelector('.theia-mobile-transcript-files-preview-header')).to.equal(previewHeader);
            expect(previewHeader.parentElement).to.equal(drawerHeader);

            ui.dismissExecutionSurfaceSidebar();

            expect(previewHeader.parentElement).to.equal(previewPane);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('moves a Files/Changes switch into the drawer when the header renders it asynchronously', async () => {
        const project = { id: 'p-files-switch-delayed', name: 'Delayed Files switch' } as MobileProjectEntry;
        const summary = {
            id: 'conv-files-switch-delayed',
            cwd: '/tmp/files-switch-delayed',
            agentId: 'task',
            title: 'Delayed Files switch',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };
        const root = document.createElement('div');
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        executionRoot.append(filesHost);
        const headerParent = document.createElement('div');
        const viewModeHost = document.createElement('div');
        viewModeHost.className = 'theia-mobile-projects-header-view-mode-switch';
        viewModeHost.hidden = true;
        headerParent.append(viewModeHost);
        root.append(headerParent, executionRoot);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                transcriptFilesHost: filesHost,
                agentsHubInlineExecutionRoot: executionRoot,
                headerViewModeSwitchHost: viewModeHost,
            });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('files', project, summary, 'transcript');

            const viewModeSwitch = document.createElement('div');
            viewModeSwitch.className = 'theia-mobile-transcript-files-view-mode-switch';
            viewModeHost.append(viewModeSwitch);
            viewModeHost.hidden = false;
            await new Promise(resolve => window.setTimeout(resolve, 0));

            expect(viewModeHost.parentElement).to.equal(host.executionSurfaceSidebar?.element.querySelector('.theia-mobile-execution-surface-sidebar-header'));
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('promotes the Preview toolbar into the drawer header and restores it on close', () => {
        const project = { id: 'p-preview-toolbar', name: 'Preview toolbar' } as MobileProjectEntry;
        const summary = { id: 'conv-preview-toolbar' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        const toolbar = document.createElement('div');
        toolbar.className = 'qaap-agent-preview-embedded-toolbar';
        previewHost.append(toolbar);
        root.append(previewHost);
        document.body.append(root);
        try {
            const host = createHost({ root, transcriptPreviewHost: previewHost });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');

            const sidebar = host.executionSurfaceSidebar!.element;
            expect(sidebar.querySelector('h2')).to.equal(null);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-icon')).to.equal(null);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-toolbar')).to.equal(toolbar);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-close')).to.exist;

            ui.dismissExecutionSurfaceSidebar();
            expect(toolbar.parentElement).to.equal(previewHost);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('shows the toolbar of the active browser tab in the drawer header and hands the others back', async () => {
        const project = { id: 'p-preview-tabs', name: 'Preview tabs' } as MobileProjectEntry;
        const summary = { id: 'conv-preview-tabs' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        root.append(previewHost);
        document.body.append(root);
        const makeChrome = (host: HTMLElement) => {
            const chromeRoot = document.createElement('div');
            chromeRoot.className = 'qaap-agent-preview-embedded';
            const chromeToolbar = document.createElement('div');
            chromeToolbar.className = 'qaap-agent-preview-embedded-toolbar';
            chromeRoot.append(chromeToolbar, document.createElement('iframe'));
            host.replaceChildren(chromeRoot);
            return chromeRoot;
        };
        const tabs = new QaapTranscriptBrowserTabs({ storage: () => undefined });
        const primary = tabs.ensureLayout(previewHost);
        const primaryToolbar = makeChrome(primary).querySelector<HTMLElement>('.qaap-agent-preview-embedded-toolbar')!;
        let extraToolbar: HTMLElement | undefined;
        tabs.attach('conv-preview-tabs', previewHost, {
            primaryLabel: 'Preview tabs',
            createChrome: host => {
                const chromeRoot = makeChrome(host);
                extraToolbar = chromeRoot.querySelector<HTMLElement>('.qaap-agent-preview-embedded-toolbar')!;
                return {
                    root: chromeRoot,
                    frame: chromeRoot.querySelector('iframe')!,
                    getCurrentUrl: () => 'about:blank',
                    navigate: () => undefined,
                    dispose: () => host.replaceChildren(),
                };
            },
        });
        try {
            const host = createHost({ root, transcriptPreviewHost: previewHost });
            const ui = createUi(host);
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
            const header = host.executionSurfaceSidebar!.element.querySelector('.theia-mobile-execution-surface-sidebar-header')!;
            expect(header.querySelector('.qaap-agent-preview-embedded-toolbar')).to.equal(primaryToolbar);

            const extra = tabs.addTab('conv-preview-tabs')!;
            await new Promise(resolve => window.setTimeout(resolve, 0));
            expect(header.querySelectorAll('.qaap-agent-preview-embedded-toolbar')).to.have.length(1);
            expect(header.querySelector('.qaap-agent-preview-embedded-toolbar')).to.equal(extraToolbar);
            expect(primary.contains(primaryToolbar)).to.equal(true);

            tabs.activate('conv-preview-tabs', 'primary');
            await new Promise(resolve => window.setTimeout(resolve, 0));
            expect(header.querySelector('.qaap-agent-preview-embedded-toolbar')).to.equal(primaryToolbar);
            expect(extra.panel.contains(extraToolbar!)).to.equal(true);

            ui.dismissExecutionSurfaceSidebar();
            expect(primary.contains(primaryToolbar)).to.equal(true);
        } finally {
            tabs.disposeAll();
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('keeps the transcript visible when Preview is selected again while its drawer is open', () => {
        const project = { id: 'p-preview-reselect', name: 'Preview reselect' } as MobileProjectEntry;
        const summary = { id: 'conv-preview-reselect' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const transcriptRoot = document.createElement('div');
        transcriptRoot.className = 'theia-mobile-agents-hub-inline-transcript';
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        previewHost.append(document.createElement('iframe'));
        executionRoot.append(transcriptRoot, previewHost);
        root.append(executionRoot);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                agentsHubInlineExecutionRoot: executionRoot,
                transcriptPreviewHost: previewHost,
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
            });
            const ui = createUi(host);
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
            const drawer = host.executionSurfaceSidebar!.element;
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');

            // "View Preview" pill / transcript link while the drawer already shows Preview.
            ui.showOnlyExecutionSurfaceTab('preview');

            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');
            expect(transcriptRoot.hidden).to.equal(false);
            expect(host.executionSurfaceSidebar!.element).to.equal(drawer);
            expect(drawer.contains(previewHost)).to.equal(true);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('keeps the Preview toolbar when the drawer is reopened after its inline slot was re-rendered', () => {
        const project = { id: 'p-preview-reopen', name: 'Preview reopen' } as MobileProjectEntry;
        const summary = { id: 'conv-preview-reopen' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const slot = document.createElement('div');
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        const toolbar = document.createElement('div');
        toolbar.className = 'qaap-agent-preview-embedded-toolbar';
        previewHost.append(toolbar);
        slot.append(previewHost);
        root.append(slot);
        document.body.append(root);
        try {
            const host = createHost({ root, transcriptPreviewHost: previewHost });
            const ui = createUi(host);
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
            // A shell re-render drops the inline slot that held the host placeholder.
            slot.remove();

            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');

            const header = host.executionSurfaceSidebar!.element.querySelector('.theia-mobile-execution-surface-sidebar-header');
            expect(toolbar.parentElement).to.equal(header);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('remembers a user close of the Preview drawer until the user picks Preview again', () => {
        const project = { id: 'p-preview-closed', name: 'Preview closed' } as MobileProjectEntry;
        const summary = { id: 'conv-preview-closed', cwd: '/srv/fallback' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        root.append(previewHost);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                transcriptPreviewHost: previewHost,
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
                projectsService: { getProjectCwd: () => '/srv/users/ana/acme/preview-closed' },
            });
            const ui = createUi(host);
            host.executionSurfaceTabByProjectId.set(project.id, 'preview');
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');

            host.executionSurfaceSidebar!.element.querySelector<HTMLButtonElement>('.theia-mobile-execution-surface-sidebar-close')!.click();
            expect(isQaapPreviewDismissedByUser('/srv/users/ana/acme/preview-closed')).to.equal(true);
            expect(isQaapPreviewDismissedByUser('/srv/users/ana/acme/other')).to.equal(false);

            const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);
            strip.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select-option[data-tab="preview"]')!.click();
            expect(isQaapPreviewDismissedByUser('/srv/users/ana/acme/preview-closed')).to.equal(false);
        } finally {
            clearQaapPreviewDismissedByUser('/srv/users/ana/acme/preview-closed');
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    describe('restoring a remembered Preview tab on a surface switch', () => {
        const project = { id: 'p-switch', name: 'Switch' } as MobileProjectEntry;
        const summary = { id: 'conv-switch', cwd: '/srv/switch' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        let root: HTMLElement;
        let previewHost: HTMLElement;

        beforeEach(() => {
            root = document.createElement('div');
            previewHost = document.createElement('div');
            previewHost.className = 'theia-mobile-transcript-preview';
            root.append(previewHost);
            document.body.append(root);
        });

        afterEach(() => {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        });

        function createPreviewHost(): MobileProjectsExecutionSurfaceTabsHost {
            const host = createHost({
                root,
                transcriptPreviewHost: previewHost,
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
            });
            host.executionSurfaceTabByProjectId.set(project.id, 'preview');
            return host;
        }

        it('does not mount a modal Browser drawer over the classic IDE', () => {
            markPreferDesktopIde();
            const host = createPreviewHost();
            const ui = createUi(host);

            ui.restoreActiveExecutionSurface(project, summary);

            expect(document.querySelector('.theia-mobile-execution-surface-sidebar')).to.equal(null);
            expect(host.executionSurfaceSidebar).to.equal(undefined);
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('messages');
        });

        it('hands back a Browser drawer that was docked in the Work Hub right panel instead of reopening it', () => {
            markPreferDesktopIde();
            const host = createPreviewHost();
            const ui = createUi(host);
            const docked = document.createElement('section');
            docked.className = 'theia-mobile-execution-surface-sidebar qaap-mod-docked';
            host.executionSurfaceSidebar = {
                element: docked,
                backdrop: document.createElement('button'),
                content: document.createElement('div'),
                activeHost: previewHost,
                placeholder: document.createComment('placeholder'),
                activeTab: 'preview',
                project,
                summary: summary!,
                origin: 'transcript',
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['executionSurfaceSidebar'];

            ui.restoreActiveExecutionSurface(project, summary);

            expect(host.executionSurfaceSidebar).to.equal(undefined);
            expect(document.querySelector('.theia-mobile-execution-surface-sidebar')).to.equal(null);
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('messages');
        });

        it('still restores the Browser drawer in the Work Hub (not the classic IDE)', () => {
            const host = createPreviewHost();
            const ui = createUi(host);

            ui.restoreActiveExecutionSurface(project, summary);

            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('preview');
            expect(host.executionSurfaceSidebar?.activeTab).to.equal('preview');
            expect(document.querySelector('.theia-mobile-execution-surface-sidebar')).to.exist;
        });

        it('keeps a Browser drawer the user opened in the IDE chat', () => {
            markPreferDesktopIde();
            const host = createPreviewHost();
            const ui = createUi(host);
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
            expect(host.executionSurfaceSidebar?.activeTab).to.equal('preview');

            ui.restoreActiveExecutionSurface(project, summary);

            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('preview');
            expect(host.executionSurfaceSidebar?.activeTab).to.equal('preview');
        });
    });

    it('promotes the Terminal toolbar into the drawer header and restores it on close', () => {
        const project = { id: 'p-terminal-toolbar', name: 'Terminal toolbar' } as MobileProjectEntry;
        const summary = { id: 'conv-terminal-toolbar' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const terminalHost = document.createElement('div');
        terminalHost.className = 'theia-mobile-transcript-terminal-host';
        const toolbar = document.createElement('div');
        toolbar.className = 'theia-mobile-transcript-terminal-toolbar';
        terminalHost.append(toolbar);
        root.append(terminalHost);
        document.body.append(root);
        try {
            const host = createHost({ root, transcriptTerminalHost: terminalHost });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('terminal', project, summary!, 'transcript');

            const sidebar = host.executionSurfaceSidebar!.element;
            expect(sidebar.querySelector('h2')).to.equal(null);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-icon')).to.equal(null);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-toolbar')).to.equal(toolbar);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-close')).to.exist;

            ui.dismissExecutionSurfaceSidebar();
            expect(toolbar.parentElement).to.equal(terminalHost);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('keeps one Terminal toolbar in the drawer when the terminal host rerenders it', async () => {
        const project = { id: 'p-terminal-toolbar-rerender', name: 'Terminal toolbar rerender' } as MobileProjectEntry;
        const summary = { id: 'conv-terminal-toolbar-rerender' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const terminalHost = document.createElement('div');
        terminalHost.className = 'theia-mobile-transcript-terminal-host';
        const initialToolbar = document.createElement('div');
        initialToolbar.className = 'theia-mobile-transcript-terminal-toolbar';
        terminalHost.append(initialToolbar);
        root.append(terminalHost);
        document.body.append(root);
        try {
            const host = createHost({ root, transcriptTerminalHost: terminalHost });
            const ui = createUi(host);

            ui.openExecutionSurfaceSidebar('terminal', project, summary!, 'transcript');

            const replacementToolbar = document.createElement('div');
            replacementToolbar.className = 'theia-mobile-transcript-terminal-toolbar';
            terminalHost.append(replacementToolbar);
            await new Promise(resolve => window.setTimeout(resolve, 0));

            const sidebar = host.executionSurfaceSidebar!.element;
            expect(sidebar.querySelectorAll('.theia-mobile-transcript-terminal-toolbar')).to.have.length(1);
            expect(sidebar.querySelector('.theia-mobile-execution-surface-sidebar-header .theia-mobile-transcript-terminal-toolbar'))
                .to.equal(replacementToolbar);

            ui.dismissExecutionSurfaceSidebar();
            expect(replacementToolbar.parentElement).to.equal(terminalHost);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        }
    });

    it('commits Files synchronously, keeps Chat mounted, and restores Files after shell re-renders', async () => {
        const project: MobileProjectEntry = {
            id: 'p-files',
            name: 'Files project',
            color: '#8EB5DC',
            branch: 'main',
            status: 'working',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        const summary = {
            id: 'conv-files',
            cwd: '/tmp/files-project',
            agentId: 'task',
            title: 'Inspect files',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const transcriptRoot = document.createElement('div');
        transcriptRoot.className = 'theia-mobile-agents-hub-inline-transcript';
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview-host';
        const terminalHost = document.createElement('div');
        terminalHost.className = 'theia-mobile-transcript-terminal-host';
        transcriptRoot.append(chatHost);
        executionRoot.append(transcriptRoot, filesHost, previewHost, terminalHost);
        document.body.append(executionRoot);
        try {
            const host = createHost({
                projects: [project],
                agentsHubShellActive: true,
                agentsHubInlineExecutionRoot: executionRoot,
                agentsHubInlineTranscriptRoot: transcriptRoot,
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
                transcriptChatHost: chatHost,
                transcriptFilesHost: filesHost,
                transcriptPreviewHost: previewHost,
                transcriptTerminalHost: terminalHost,
            });
            const ui = createUi(host);

            // The click path must commit the map before any asynchronous Files work begins.
            ui.selectTranscriptTab('files', project, summary);
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('files');
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(false);

            // 0 ms and 500 ms are both covered, including the delayed Files mount boundary.
            await new Promise<void>(resolve => window.setTimeout(resolve, 0));
            ui.restoreActiveExecutionSurface(project, summary);
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(false);
            await new Promise<void>(resolve => window.setTimeout(resolve, 500));
            ui.restoreActiveExecutionSurface(project, summary);
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(false);
        } finally {
            executionRoot.remove();
        }
    });

    it('keeps Files active while an asynchronous Files mount completes', async () => {
        const project = { id: 'p-async', name: 'Async files' } as MobileProjectEntry;
        const summary = {
            id: 'conv-async',
            cwd: '/tmp/async-files',
            agentId: 'task',
            title: 'Async files',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        const executionRoot = document.createElement('div');
        executionRoot.className = 'theia-mobile-agents-hub-inline-execution';
        const transcriptRoot = document.createElement('div');
        transcriptRoot.className = 'theia-mobile-agents-hub-inline-transcript';
        const chatHost = document.createElement('div');
        chatHost.className = 'theia-mobile-agent-transcript-real-chat';
        const filesHost = document.createElement('div');
        filesHost.className = 'theia-mobile-transcript-files-host';
        transcriptRoot.append(chatHost);
        executionRoot.append(transcriptRoot, filesHost);
        document.body.append(executionRoot);
        let finishMount!: () => void;
        let mountRestoreScheduled = false;
        const mountFinished = new Promise<void>(resolve => { finishMount = resolve; });
        try {
            const host = createHost({
                projects: [project],
                agentsHubShellActive: true,
                agentsHubInlineExecutionRoot: executionRoot,
                agentsHubInlineTranscriptRoot: transcriptRoot,
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
                transcriptChatHost: chatHost,
                transcriptFilesHost: filesHost,
            });
            const ui = createUi(host);
            host.transcriptSurfacesUi.ensureTranscriptFilesTab = () => {
                if (!mountRestoreScheduled) {
                    mountRestoreScheduled = true;
                    void mountFinished.then(() => ui.restoreActiveExecutionSurface(project, summary));
                }
            };

            ui.selectTranscriptTab('files', project, summary);
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('files');
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(false);
            finishMount();
            await mountFinished;
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('files');
            expect(executionRoot.getAttribute('data-active-surface')).to.equal('messages');
            expect(chatHost.hidden).to.equal(false);
            expect(filesHost.hidden).to.equal(false);
        } finally {
            executionRoot.remove();
        }
    });

    it('cycles Chat, Files, Preview, and Terminal without leaking visibility', () => {
        const project = { id: 'p-cycle', name: 'Cycle' } as MobileProjectEntry;
        const summary = {
            id: 'conv-cycle',
            cwd: '/tmp/cycle',
            agentId: 'task',
            title: 'Cycle',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        const root = document.createElement('div');
        const chatHost = document.createElement('div');
        const filesHost = document.createElement('div');
        const previewHost = document.createElement('div');
        const terminalHost = document.createElement('div');
        root.append(chatHost, filesHost, previewHost, terminalHost);
        document.body.append(root);
        try {
            const host = createHost({
                root,
                transcriptStickyComposerUi: {
                    flushTranscriptComposerDraft: () => undefined,
                    syncTranscriptComposerQuickActionsVisibility: () => undefined,
                } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptStickyComposerUi'],
                transcriptOpenProject: project,
                transcriptOpenSummary: summary,
                transcriptChatHost: chatHost,
                transcriptFilesHost: filesHost,
                transcriptPreviewHost: previewHost,
                transcriptTerminalHost: terminalHost,
            });
            const ui = createUi(host);
            const expected = [
                ['messages', chatHost],
                ['files', filesHost],
                ['preview', previewHost],
                ['terminal', terminalHost],
                ['files', filesHost],
                ['messages', chatHost],
            ] as const;
            for (const [tab, visibleHost] of expected) {
                ui.selectTranscriptTab(tab, project, summary);
                expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal(tab);
                expect(visibleHost.hidden).to.equal(false);
                expect(chatHost.hidden).to.equal(false);
                for (const surfaceHost of [filesHost, previewHost, terminalHost]) {
                    if (surfaceHost !== visibleHost) {
                        expect(surfaceHost.hidden).to.equal(true);
                    }
                }
            }
        } finally {
            root.remove();
        }
    });

    it('does not reset a saved Files surface when the transcript header is rebuilt', () => {
        const project = { id: 'p-header', name: 'Header' } as MobileProjectEntry;
        const summary = {
            id: 'conv-header',
            cwd: '/tmp/header',
            agentId: 'task',
            title: 'Header',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
        };
        const host = createHost({ projects: [project] });
        host.executionSurfaceTabByProjectId.set(project.id, 'files');
        const ui = createUi(host);

        ui.mountTranscriptExecutionHeader(document.createElement('header'), project, summary, 'Header');

        expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('files');
    });

    it('keeps all execution tabs in the overflow menu while the agent is streaming', () => {
        const project: MobileProjectEntry = {
            id: 'p1',
            name: 'Demo',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        const summary = {
            id: 'conv-1',
            cwd: '/tmp/demo',
            agentId: 'qaiq',
            title: 'Build page',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
        };
        const ui = createUi(createHost({
            transcriptOpenProject: project,
            transcriptOpenSummary: summary,
            transcriptLastConv: {
                id: 'conv-1',
                cwd: '/tmp/demo',
                agentId: 'qaiq',
                title: 'Build page',
                status: 'streaming',
                createdAt: 1,
                updatedAt: 2,
                messages: [{
                    id: 'a1',
                    role: 'agent',
                    content: 'Working…',
                    createdAt: 2,
                }],
            },
            projects: [project],
        }));

        expect(ui.executionSurfaceTabSpecs().map(spec => spec.id)).to.deep.equal([
            'preview', 'review', 'files', 'terminal',
        ]);
        expect(ui.executionSurfaceTabSpecs().find(spec => spec.id === 'files')?.icon).to.equal('codicon-files');
        const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);
        expect(Array.from(strip.querySelectorAll<HTMLElement>('.theia-mobile-transcript-tab-icon-select-option[data-tab]')).map(item => item.dataset.tab)).to.deep.equal([
            'preview', 'review', 'files', 'terminal',
        ]);
    });

    it('keeps Changes (review) as its own tab, shown on the files surface', () => {
        const project: MobileProjectEntry = {
            id: 'p1',
            name: 'Demo',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        const summary = {
            id: 'conv-1',
            cwd: '/tmp/demo',
            agentId: 'task',
            title: 'Build page',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
        };
        const filesHost = document.createElement('div');
        const reviewHost = document.createElement('div');
        const host = createHost({
            transcriptOpenProject: project,
            transcriptOpenSummary: summary,
            transcriptFilesHost: filesHost,
            transcriptReviewHost: reviewHost,
            transcriptLastConv: {
                id: 'conv-1',
                cwd: '/tmp/demo',
                agentId: 'task',
                title: 'Build page',
                status: 'streaming',
                createdAt: 1,
                updatedAt: 2,
                messages: [{
                    id: 'a1',
                    role: 'agent',
                    content: 'Done.',
                    createdAt: 2,
                }],
            },
            projects: [project],
        });
        const ui = createUi(host);

        ui.selectTranscriptTab('review', project, summary);

        // Changes is its own view (stored as 'review') but it shares the files surface:
        // the files host is shown, never the legacy review host.
        expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('review');
        expect(filesHost.hidden).to.equal(false);
        expect(reviewHost.hidden).to.equal(true);
    });

    it('forces the file-tree mode when Files is selected explicitly', () => {
        let requestedMode: string | undefined;
        const host = createHost();
        (host.transcriptSurfacesUi as unknown as {
            ensureTranscriptFilesTab: (_project: MobileProjectEntry, _summary: unknown, mode?: string) => void;
        }).ensureTranscriptFilesTab = (_project, _summary, mode) => {
            requestedMode = mode;
        };
        const ui = createUi(host);
        const project = { id: 'p-files', name: 'Files' } as MobileProjectEntry;
        const summary = {
            id: 'conv-files',
            cwd: '/tmp/files',
            agentId: 'task',
            title: 'Files',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };

        ui.selectTranscriptTab('files', project, summary);

        expect(requestedMode).to.equal('files');
    });

    it('opens the Files surface in Changes mode when the composer Changes pill selects review', () => {
        clearPendingTranscriptFilesViewMode();
        const observed: { requestedMode?: string; pendingMode?: string } = {};
        const host = createHost();
        (host.transcriptSurfacesUi as unknown as {
            ensureTranscriptFilesTab: (_project: MobileProjectEntry, _summary: unknown, mode?: string) => void;
        }).ensureTranscriptFilesTab = (_project, _summary, mode) => {
            observed.requestedMode = mode;
            observed.pendingMode = readPendingTranscriptFilesViewMode();
        };
        const ui = createUi(host);
        const project = { id: 'p-pill', name: 'Pill' } as MobileProjectEntry;
        const summary = {
            id: 'conv-pill',
            cwd: '/tmp/pill',
            agentId: 'task',
            title: 'Pill',
            status: 'idle' as const,
            createdAt: 1,
            updatedAt: 1,
            messageCount: 0,
        };

        ui.selectTranscriptTab('review', project, summary);

        // Changes is stored as its own tab and mounts the files surface asking for Changes mode
        // (the pending flag stays set too, for a mount that consumes it later).
        expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('review');
        expect(observed.requestedMode).to.equal('changes');
        expect(observed.pendingMode).to.equal('changes');
        clearPendingTranscriptFilesViewMode();
    });

    it('routes IDE Changes to the native Source Control view', () => {
        markPreferDesktopIde();
        let changesOpened = 0;
        const project: MobileProjectEntry = {
            id: 'p1',
            name: 'Demo',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        const summary = {
            id: 'conv-1',
            cwd: '/tmp/demo',
            agentId: 'task',
            title: 'Build page',
            status: 'streaming' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
        };
        const host = createHost({
            openTranscriptChanges: () => {
                changesOpened += 1;
            },
        });
        const ui = createUi(host);

        ui.selectTranscriptTab('review', project, summary);

        expect(changesOpened).to.equal(1);
        expect(host.executionSurfaceTabByProjectId.has(project.id)).to.equal(false);
    });

    it('keeps Chat as the trigger and excludes it from the execution view overflow menu', () => {
        const ui = createUi(createHost());
        const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);

        const labels = Array.from(strip.querySelectorAll('.theia-mobile-transcript-tab-icon-select-option-label'))
            .map(label => label.textContent);
        expect(labels).to.deep.equal(['Browser', 'Changes', 'Files', 'Terminal']);
        expect(labels).to.not.include('Editor');

        const chatOption = strip.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-option[data-tab="messages"]');
        expect(chatOption).to.equal(null);
        const trigger = strip.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select:not(.theia-mobile-transcript-terminal-agent-tui)');
        expect(trigger?.classList.contains('theia-mobile-transcript-tab-icon-select-chat')).to.equal(true);
        expect(trigger?.querySelector('.theia-mobile-transcript-tab-icon-select-symbol')?.classList.contains('qaap-icon-message-circle')).to.equal(true);
        expect(trigger?.querySelector('.theia-mobile-transcript-tab-icon-select-chevron.codicon-chevron-down')).to.not.equal(null);
        expect(trigger?.getAttribute('aria-label')).to.equal('Chat, Change view');
        expect(trigger?.title).to.equal('Chat');
        expect(strip.querySelector('.theia-mobile-transcript-terminal-agent-tui')).to.equal(null);
    });

    it('limits the IDE execution view picker to Preview', () => {
        markPreferDesktopIde();
        try {
            const ui = createUi(createHost());
            expect(ui.executionSurfaceTabSpecs().map(spec => spec.id)).to.deep.equal(['preview']);
            const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);
            const labels = Array.from(strip.querySelectorAll('.theia-mobile-transcript-tab-icon-select-option-label'))
                .map(label => label.textContent);
            expect(labels).to.deep.equal(['Browser']);
        } finally {
            clearPreferDesktopIde();
        }
    });

    it('keeps the agent TUI selector in the terminal toolbar, outside the header strip', () => {
        const ui = createUi(createHost());
        const strip = ui.buildExecutionViewTabStrip('terminal', () => undefined);
        const tuiHost = ui.createTerminalAgentTuiSelect();
        const viewSelect = strip.querySelector('.theia-mobile-transcript-tab-icon-select-host:not(.theia-mobile-transcript-terminal-agent-tui-host)');
        expect(tuiHost).to.exist;
        expect(viewSelect).to.exist;
        expect(strip.querySelector('.theia-mobile-transcript-terminal-agent-tui')).to.equal(null);
        expect(tuiHost.querySelector('.theia-mobile-transcript-terminal-agent-tui')?.classList.contains('theia-mod-selected')).to.equal(false);
        expect(tuiHost.querySelector('.theia-mobile-transcript-terminal-agent-tui')?.getAttribute('data-tab')).to.equal(null);
    });

    it('pins the launched agent on the terminal menu without changing the composer agent', async () => {
        const launched: string[] = [];
        const host = createHost({
            transcriptOpenProject: { id: 'demo', name: 'demo', cwd: '/tmp/demo' } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenProject'],
            stickyComposerAgentsUi: {
                ensureStickyComposerAgentsLoaded: async () => [{ id: 'qaiq', label: 'QAIQ', available: true }],
                resolveStickyComposerPinnedAgentId: () => 'codex',
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['stickyComposerAgentsUi'],
            stickyComposerPinnedAgentId: 'codex',
        });
        (host.transcriptSurfacesUi as unknown as { launchAgentTuiInTranscriptTerminal: (p: unknown, s: unknown, id: string) => Promise<void> })
            .launchAgentTuiInTranscriptTerminal = async (_project, _summary, id) => { launched.push(id); };
        const ui = createUi(host);
        const tuiHost = ui.createTerminalAgentTuiSelect();
        document.body.append(tuiHost);
        try {
            tuiHost.querySelector<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui')!.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            const item = host.root.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select-option[data-agent-id="qaiq"]');
            expect(item).to.exist;
            item!.click();

            expect(launched).to.deep.equal(['qaiq']);
            expect(host.transcriptTerminalPinnedMode).to.equal('qaiq');
            expect(host.stickyComposerPinnedAgentId).to.equal('codex');
            expect(ui.resolveTerminalAgentTuiActiveAgentId()).to.equal('qaiq');
        } finally {
            ui.closeExecutionTabOverflowMenu();
            tuiHost.remove();
        }
    });

    it('keeps view-switcher chrome on the Terminal picker, not the agent TUI trigger', () => {
        const host = createHost();
        const ui = createUi(host);
        const strip = ui.buildExecutionViewTabStrip('terminal', () => undefined);
        const toolbar = document.createElement('div');
        toolbar.append(ui.createTerminalAgentTuiSelect());
        (host as unknown as { transcriptTerminalToolbar: HTMLElement }).transcriptTerminalToolbar = toolbar;
        ui.refreshExecutionSurfaceTabStripState(strip, 'terminal');
        const tui = toolbar.querySelector<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui');
        const view = strip.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select:not(.theia-mobile-transcript-terminal-agent-tui)');
        expect(tui?.dataset.tab).to.equal(undefined);
        expect(tui?.classList.contains('theia-mod-selected')).to.equal(false);
        expect(view?.dataset.tab).to.equal('terminal');
        expect(view?.classList.contains('theia-mod-selected')).to.equal(true);
        expect(tui?.dataset.agentId).to.equal('terminal');
    });

    it('lists CLI agents in the TUI menu via Agents Hub shell project', async () => {
        const project: MobileProjectEntry = {
            id: 'p-qaap',
            name: 'qaap',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        const host = createHost({
            agentsHubShellActive: true,
            transcriptOpenProject: undefined,
            expandedId: undefined,
            projectDetailExpandedId: undefined,
            resolveAgentsHubShellProject: () => project,
            stickyComposerAgentsUi: {
                ensureStickyComposerAgentsLoaded: async () => ([
                    { id: 'qaiq', label: 'QAIQ', available: true },
                    { id: 'claude', label: 'Claude Code', available: true },
                    { id: 'codex', label: 'Codex', available: true },
                    { id: 'pi', label: 'Pi', available: true },
                ]),
                resolveStickyComposerPinnedAgentId: () => 'qaiq',
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['stickyComposerAgentsUi'],
        });
        const ui = createUi(host);
        expect(ui.resolveExecutionSurfaceProject()?.id).to.equal('p-qaap');

        const tuiHost = ui.createTerminalAgentTuiSelect();
        host.root.append(tuiHost);
        const trigger = tuiHost.querySelector<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui');
        expect(trigger).to.exist;
        trigger!.click();
        await new Promise<void>(resolve => { window.setTimeout(resolve, 0); });

        const menu = host.root.querySelector('.theia-mobile-transcript-terminal-agent-tui-menu');
        expect(menu).to.exist;
        expect(menu!.textContent).to.not.include('Open a project to launch an agent.');
        const labels = Array.from(menu!.querySelectorAll('.theia-mobile-transcript-tab-icon-select-option-label'))
            .map(node => node.textContent);
        expect(labels).to.include.members(['QAIQ', 'Claude Code', 'Codex', 'Pi']);
        tuiHost.remove();
        ui.closeExecutionTabOverflowMenu();
    });

    it('places the overflow menu inside a contained portal even when the portal is displaced', () => {
        const host = createHost();
        const ui = createUi(host);
        const portal = document.createElement('section');
        portal.className = 'theia-mobile-execution-surface-sidebar theia-mod-open';
        portal.style.setProperty('contain', 'layout paint');
        // The portal sits at x=360; a fixed child is placed against it, so the menu reports the shift.
        const portalLeft = 360;
        portal.getBoundingClientRect = (): DOMRect => ({
            left: portalLeft, top: 0, right: 760, bottom: 700, width: 400, height: 700, x: portalLeft, y: 0, toJSON: () => ({}),
        } as DOMRect);
        const anchor = document.createElement('button');
        anchor.getBoundingClientRect = (): DOMRect => ({
            left: 700, top: 50, right: 760, bottom: 80, width: 60, height: 30, x: 700, y: 50, toJSON: () => ({}),
        } as DOMRect);
        const menu = document.createElement('div');
        menu.getBoundingClientRect = (): DOMRect => {
            const left = parseFloat(menu.style.left) || 0;
            const top = parseFloat(menu.style.top) || 0;
            const rectLeft = left + portalLeft;
            return { left: rectLeft, top, right: rectLeft + 188, bottom: top + 120, width: 188, height: 120, x: rectLeft, y: top, toJSON: () => ({}) } as DOMRect;
        };
        portal.append(anchor, menu);
        host.root.append(portal);

        ui.positionExecutionTabOverflowMenu(menu, anchor);

        const renderedLeft = parseFloat(menu.style.left) + portalLeft;
        const renderedRight = renderedLeft + 188;
        // Right-aligned to the trigger and clamped to the visible portal (360..760), not the viewport.
        expect(renderedRight).to.equal(752);
        expect(renderedLeft).to.be.at.least(portalLeft + 8);
        expect(renderedRight).to.be.at.most(760 - 8);
        expect(menu.style.position).to.equal('fixed');
    });

    it('lists only enabled harnesses in the agent TUI menu and re-reads Settings on each open', async () => {
        const project: MobileProjectEntry = {
            id: 'p-qaap',
            name: 'qaap',
            color: '#8EB5DC',
            branch: 'main',
            status: 'idle',
            task: '',
            progress: 0,
            agents: [],
            lastActive: 'now',
            tokens: '0',
            cost: '$0',
            pinned: false,
            isCurrent: true,
        };
        let disabledHarnesses: string[] = ['codex'];
        const stickyComposerAgentsUi = new MobileProjectsStickyComposerAgentsUi({
            stickyComposerBackendAgents: [
                { id: 'claude', label: 'Claude Code', available: true },
                { id: 'codex', label: 'Codex', available: true },
            ],
            readPreference: (key: string): unknown => key === QAAP_DISABLED_HARNESSES_PREF ? disabledHarnesses : undefined,
        } as unknown as ConstructorParameters<typeof MobileProjectsStickyComposerAgentsUi>[0]);
        const host = createHost({
            agentsHubShellActive: true,
            transcriptOpenProject: undefined,
            resolveAgentsHubShellProject: () => project,
            stickyComposerAgentsUi,
        });
        const ui = createUi(host);

        const tuiHost = ui.createTerminalAgentTuiSelect();
        host.root.append(tuiHost);
        const trigger = tuiHost.querySelector<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui')!;
        const readLabels = (): (string | null | undefined)[] => Array.from(
            host.root.querySelectorAll('.theia-mobile-transcript-terminal-agent-tui-menu .theia-mobile-transcript-tab-icon-select-option-label'),
        ).map(node => node.textContent);

        trigger.click();
        await new Promise<void>(resolve => { window.setTimeout(resolve, 0); });
        expect(readLabels()).to.include('Claude Code');
        expect(readLabels()).to.not.include('Codex');

        ui.closeExecutionTabOverflowMenu();
        disabledHarnesses = [];
        trigger.click();
        await new Promise<void>(resolve => { window.setTimeout(resolve, 0); });
        expect(readLabels()).to.include.members(['Claude Code', 'Codex']);

        tuiHost.remove();
        ui.closeExecutionTabOverflowMenu();
    });

    it('keeps the terminal agent menu above an open execution-surface drawer', () => {
        const host = createHost();
        const ui = createUi(host);
        const drawer = document.createElement('section');
        drawer.className = 'theia-mobile-execution-surface-sidebar theia-mod-open';
        const anchor = document.createElement('button');
        drawer.append(anchor);
        host.root.append(drawer);

        expect(ui.resolveExecutionTabOverflowMenuPortal(anchor)).to.equal(drawer);
    });

    it('keeps the composer mounted while a secondary view is open', () => {
        const flushed: Array<string | undefined> = [];
        const host = createHost({
            transcriptComposerSummary: { id: 'conv-42' } as MobileProjectsExecutionSurfaceTabsHost['transcriptComposerSummary'],
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: (id?: string) => { flushed.push(id); },
                syncTranscriptComposerQuickActionsVisibility: () => undefined,
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptStickyComposerUi'],
        });
        const ui = createUi(host);

        ui.showOnlyExecutionSurfaceTab('review');
        expect(flushed).to.deep.equal([]);

        // Returning to Messages should not trigger another flush (nothing is being torn down).
        ui.showOnlyExecutionSurfaceTab('messages');
        expect(flushed).to.deep.equal([]);
    });

    it('keeps quick-action chips owned by the underlying Chat surface', () => {
        const synced: Array<{ target: unknown; summaryId: string }> = [];
        const host = createHost({
            transcriptComposerSummary: { id: 'conv-7' } as MobileProjectsExecutionSurfaceTabsHost['transcriptComposerSummary'],
            transcriptStickyComposerUi: {
                flushTranscriptComposerDraft: () => undefined,
                syncTranscriptComposerQuickActionsVisibility: (target: HTMLElement, summary: { id: string }) => {
                    synced.push({ target, summaryId: summary.id });
                },
            } as unknown as MobileProjectsExecutionSurfaceTabsHost['transcriptStickyComposerUi'],
        });
        const ui = createUi(host);

        // A secondary view does not tear down the underlying composer.
        host.stickyComposerHost.classList.add('theia-mod-show-quick-actions');
        ui.showOnlyExecutionSurfaceTab('files');
        expect(host.stickyComposerHost.classList.contains('theia-mod-show-quick-actions')).to.equal(true);
        expect(synced.length).to.equal(1);

        // Returning to Messages keeps the same conversation-aware ownership.
        ui.showOnlyExecutionSurfaceTab('messages');
        expect(host.stickyComposerHost.classList.contains('theia-mod-show-quick-actions')).to.equal(true);
        expect(synced.length).to.equal(2);
        expect(synced[0].target).to.equal(host.stickyComposerHost);
        expect(synced[0].summaryId).to.equal('conv-7');
    });

    it('keeps quick-action chips when returning to Messages with no conversation yet', () => {
        const host = createHost();
        const ui = createUi(host);

        ui.showOnlyExecutionSurfaceTab('messages');
        expect(host.stickyComposerHost.classList.contains('theia-mod-show-quick-actions')).to.equal(true);
    });

    describe('openExecutionSurfaceSidebarWhenReady retry', () => {

        let timers: Map<number, () => void>;
        let originalSetTimeout: typeof window.setTimeout;
        let originalClearTimeout: typeof window.clearTimeout;

        beforeEach(() => {
            timers = new Map();
            let nextId = 1;
            originalSetTimeout = window.setTimeout;
            originalClearTimeout = window.clearTimeout;
            window.setTimeout = ((handler: () => void) => {
                const id = nextId++;
                timers.set(id, handler);
                return id;
            }) as typeof window.setTimeout;
            window.clearTimeout = ((id?: number) => {
                timers.delete(id as number);
            }) as typeof window.clearTimeout;
        });

        afterEach(() => {
            window.setTimeout = originalSetTimeout;
            window.clearTimeout = originalClearTimeout;
        });

        function retryingUi(): { ui: MobileProjectsExecutionSurfaceTabsUi; host: MobileProjectsExecutionSurfaceTabsHost; opens: () => number } {
            const host = createHost();
            const ui = createUi(host);
            let opens = 0;
            // The surface host never appears, so every attempt schedules another retry.
            ui.openExecutionSurfaceSidebar = () => {
                opens += 1;
            };
            return { ui, host, opens: () => opens };
        }

        const project = { id: 'p-retry', name: 'Retry' } as MobileProjectEntry;
        const summary = { id: 'conv-retry' } as QaapAgentConversationSummaryDTO;

        it('keeps a single pending loop per UI and lets a newer request supersede it', () => {
            const { ui, host } = retryingUi();
            host.executionSurfaceTabByProjectId.set(project.id, 'preview');

            ui.openExecutionSurfaceSidebarWhenReady('preview', project, summary, 'transcript');
            ui.openExecutionSurfaceSidebarWhenReady('files', project, summary, 'transcript');

            expect(timers.size).to.equal(1);
        });

        it('stops retrying once cancelled, dismissed or disposed', () => {
            const { ui, host, opens } = retryingUi();
            host.executionSurfaceTabByProjectId.set(project.id, 'preview');

            ui.openExecutionSurfaceSidebarWhenReady('preview', project, summary, 'transcript');
            ui.dismissExecutionSurfaceSidebar();
            expect(timers.size).to.equal(0);

            ui.openExecutionSurfaceSidebarWhenReady('preview', project, summary, 'transcript');
            ui.dispose();
            expect(timers.size).to.equal(0);
            expect(opens()).to.equal(2);
        });

        it('gives up when the user went back to Chat before the host appeared', () => {
            const { ui, host, opens } = retryingUi();
            host.executionSurfaceTabByProjectId.set(project.id, 'preview');
            ui.openExecutionSurfaceSidebarWhenReady('preview', project, summary, 'transcript');

            host.executionSurfaceTabByProjectId.set(project.id, 'messages');
            [...timers.values()].forEach(handler => handler());

            expect(opens()).to.equal(1);
            expect(ui.executionSurfaceSidebarOpenRetry).to.equal(undefined);
        });
    });

    describe('automatic drawers while the classic IDE is in front', () => {
        const project = { id: 'p-ide-auto', name: 'IdeAuto' } as MobileProjectEntry;
        const summary = { id: 'conv-ide-auto', cwd: '/srv/ide-auto' } as QaapAgentConversationSummaryDTO;
        /** Every Work Hub view that can sit in the right panel, with the tab and host class it mounts into. */
        const views: { tab: 'preview' | 'terminal' | 'files' | 'review'; hostClass: string; field: 'transcriptPreviewHost' | 'transcriptTerminalHost' | 'transcriptFilesHost' }[] = [
            { tab: 'preview', hostClass: 'theia-mobile-transcript-preview', field: 'transcriptPreviewHost' },
            { tab: 'terminal', hostClass: 'theia-mobile-transcript-terminal-host', field: 'transcriptTerminalHost' },
            { tab: 'files', hostClass: 'theia-mobile-transcript-files-host', field: 'transcriptFilesHost' },
            { tab: 'review', hostClass: 'theia-mobile-transcript-files-host', field: 'transcriptFilesHost' },
        ];
        let root: HTMLElement;

        beforeEach(() => {
            root = document.createElement('div');
            document.body.append(root);
        });

        afterEach(() => {
            clearPreferDesktopIde();
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop').forEach(element => element.remove());
        });

        function drawersOnScreen(): number {
            return document.querySelectorAll('.theia-mobile-execution-surface-sidebar').length;
        }

        for (const view of views) {
            it(`does not mount a ${view.tab} drawer when the IDE restores a remembered ${view.tab} tab`, () => {
                markPreferDesktopIde();
                const viewHost = document.createElement('div');
                viewHost.className = view.hostClass;
                viewHost.textContent = 'live surface';
                root.append(viewHost);
                const host = createHost({ root, transcriptOpenProject: project, transcriptOpenSummary: summary, [view.field]: viewHost });
                host.executionSurfaceTabByProjectId.set(project.id, view.tab);
                const ui = createUi(host);

                ui.restoreActiveExecutionSurface(project, summary);

                expect(drawersOnScreen(), 'drawers on screen').to.equal(0);
                expect(host.executionSurfaceSidebar).to.equal(undefined);
            });

            it(`does not mount a ${view.tab} drawer when its host appears after the switch to the IDE`, async () => {
                // Armed in the Work Hub: the view's host is not mounted yet, so the request waits for it.
                clearPreferDesktopIde();
                const host = createHost({ root, transcriptOpenProject: project, transcriptOpenSummary: summary });
                host.executionSurfaceTabByProjectId.set(project.id, view.tab);
                const ui = createUi(host);
                ui.openExecutionSurfaceSidebarWhenReady(view.tab, project, summary, 'transcript');

                // The user switches to the IDE, then the view's host finishes mounting (an async mount).
                markPreferDesktopIde();
                const viewHost = document.createElement('div');
                viewHost.className = view.hostClass;
                viewHost.append(document.createElement('div'));
                root.append(viewHost);
                host[view.field] = viewHost;
                await new Promise(resolve => setTimeout(resolve, 400));

                expect(drawersOnScreen(), 'drawers on screen').to.equal(0);
                expect(host.executionSurfaceSidebar).to.equal(undefined);
                expect(ui.executionSurfaceSidebarOpenRetry).to.equal(undefined);
            });
        }
    });

    describe('desktop Work Hub right panel', () => {
        let originalMatchMedia: typeof window.matchMedia | undefined;

        beforeEach(() => {
            originalMatchMedia = window.matchMedia;
            window.matchMedia = ((query: string) => ({
                matches: query === QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY,
                media: query,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
            })) as unknown as typeof window.matchMedia;
        });

        afterEach(() => {
            window.matchMedia = originalMatchMedia!;
            document.body.classList.remove('qaap-mod-work-hub-aux-panel-open', 'qaap-mod-work-hub-aux-panel-maximized');
            document.querySelectorAll('.qaap-work-hub-aux-panel, .theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop')
                .forEach(element => element.remove());
        });

        it('toggles the right panel from the chevron instead of opening the views menu', () => {
            const ui = createUi(createHost());
            const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);
            const trigger = strip.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select')!;
            expect(trigger.classList.contains('qaap-mod-aux-panel-toggle')).to.equal(true);
            expect(trigger.querySelector('.theia-mobile-transcript-tab-icon-select-double-chevron .qaap-glyph-right-panel')).to.not.equal(null);

            trigger.click();
            expect(ui.resolveWorkHubAuxPanel()?.isOpen).to.equal(true);
            expect(trigger.getAttribute('aria-expanded')).to.equal('true');
            expect(strip.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-menu')!.hidden).to.equal(true);

            trigger.click();
            expect(ui.resolveWorkHubAuxPanel()?.isOpen).to.equal(false);
        });

        it('shares one right panel between the Work Hub instances of a page', () => {
            const first = createUi(createHost());
            const second = createUi(createHost());
            const panel = first.resolveWorkHubAuxPanel();
            expect(panel).to.not.equal(undefined);
            expect(second.claimWorkHubAuxPanel()).to.equal(panel);
            first.dispose();
            expect(second.resolveWorkHubAuxPanel()).to.equal(panel);
        });

        it('keeps the views menu in the IDE chat', () => {
            markPreferDesktopIde();
            const host = createHost();
            const ui = createUi(host);
            expect(ui.resolveWorkHubAuxPanel()).to.equal(undefined);
            const strip = ui.buildExecutionViewTabStrip('messages', () => undefined);
            strip.querySelector<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select')!.click();
            expect(host.executionTabOverflowMenu?.classList.contains('theia-mod-open')).to.equal(true);
            ui.closeExecutionTabOverflowMenu();
        });

        it('docks the surface in the panel without a drawer backdrop and hands it back on dismiss', () => {
            const project = { id: 'p-docked', name: 'Docked' } as MobileProjectEntry;
            const summary = { id: 'conv-docked' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
            const root = document.createElement('div');
            const terminalHost = document.createElement('div');
            terminalHost.className = 'theia-mobile-transcript-terminal';
            root.append(terminalHost);
            document.body.append(root);
            try {
                const host = createHost({ root, transcriptTerminalHost: terminalHost });
                const ui = createUi(host);

                ui.openExecutionSurfaceSidebar('terminal', project, summary!, 'transcript');

                const sidebar = host.executionSurfaceSidebar!.element;
                expect(sidebar.classList.contains('qaap-mod-docked')).to.equal(true);
                expect(sidebar.closest('.qaap-work-hub-aux-panel')).to.not.equal(null);
                expect(sidebar.hasAttribute('aria-modal')).to.equal(false);
                expect(document.querySelector('.theia-mobile-execution-surface-sidebar-backdrop')).to.equal(null);
                expect(terminalHost.closest('.qaap-work-hub-aux-panel')).to.not.equal(null);
                expect(ui.resolveWorkHubAuxPanel()!.model.activeTab?.kind).to.equal('terminal');

                ui.dismissExecutionSurfaceSidebar();
                expect(terminalHost.parentElement).to.equal(root);
                expect(sidebar.isConnected).to.equal(false);
                expect(ui.resolveWorkHubAuxPanel()!.isOpen).to.equal(true);
            } finally {
                root.remove();
            }
        });

        it('keeps the Browser widget docked after an annotation Send lands on Messages', () => {
            const project = { id: 'p-send', name: 'Send' } as MobileProjectEntry;
            const summary = { id: 'conv-send' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
            const root = document.createElement('div');
            const previewHost = document.createElement('div');
            previewHost.className = 'theia-mobile-transcript-preview';
            root.append(previewHost);
            document.body.append(root);
            try {
                const host = createHost({ root, transcriptPreviewHost: previewHost });
                const ui = createUi(host);
                ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
                const panel = ui.resolveWorkHubAuxPanel()!;
                const sidebar = host.executionSurfaceSidebar!.element;
                expect(sidebar.closest('.qaap-work-hub-aux-panel')).to.not.equal(null);

                ui.showMessagesKeepingDock(project);

                // The Browser tab keeps its widget: no undock, no placeholder, the preview host stays visible.
                expect(host.executionSurfaceSidebar?.element).to.equal(sidebar);
                expect(sidebar.isConnected).to.equal(true);
                expect(sidebar.closest('.qaap-work-hub-aux-panel')).to.not.equal(null);
                expect(panel.model.activeTab?.kind).to.equal('preview');
                expect(previewHost.closest('.qaap-work-hub-aux-panel')).to.not.equal(null);
                expect(previewHost.hidden).to.equal(false);
                expect(panel.element.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-empty')!.hidden).to.equal(true);
            } finally {
                root.remove();
            }
        });
    });

    it('shows Messages and closes a drawer surface that is not docked in the panel', () => {
        const project = { id: 'p-drawer', name: 'Drawer' } as MobileProjectEntry;
        const summary = { id: 'conv-drawer' } as MobileProjectsExecutionSurfaceTabsHost['transcriptOpenSummary'];
        const root = document.createElement('div');
        const previewHost = document.createElement('div');
        previewHost.className = 'theia-mobile-transcript-preview';
        root.append(previewHost);
        document.body.append(root);
        try {
            const host = createHost({ root, transcriptPreviewHost: previewHost });
            const ui = createUi(host);
            ui.openExecutionSurfaceSidebar('preview', project, summary!, 'transcript');
            const sidebar = host.executionSurfaceSidebar!.element;
            expect(sidebar.classList.contains('qaap-mod-docked')).to.equal(false);

            ui.showMessagesKeepingDock(project);

            // Mobile and undocked layouts keep the drawer behaviour: Messages is selected and the drawer closes.
            expect(host.executionSurfaceTabByProjectId.get(project.id)).to.equal('messages');
            expect(host.executionSurfaceSidebar).to.equal(undefined);
            expect(sidebar.classList.contains('theia-mod-closing')).to.equal(true);
        } finally {
            root.remove();
            document.querySelectorAll('.theia-mobile-execution-surface-sidebar, .theia-mobile-execution-surface-sidebar-backdrop')
                .forEach(element => element.remove());
        }
    });
});
