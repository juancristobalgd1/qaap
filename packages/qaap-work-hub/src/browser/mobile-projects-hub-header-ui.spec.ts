// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { MobileProjectsHubHeaderUi, type MobileProjectsHubHeaderHost } from './mobile-projects-hub-header-ui';
import { mountHeaderProjectButtonContents } from './mobile-projects-panel-chrome-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptHeaderUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-header-ui';

disableImportJSDOM();

describe('MobileProjectsHubHeaderUi', () => {

    useSuiteJSDOM();

    function project(id: string, name: string): MobileProjectEntry {
        return {
            id,
            name,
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
            isCurrent: false,
        };
    }

    function createHost(options?: {
        readonly agentsHubInlineActive?: boolean;
        readonly agentsHubShellActive?: boolean;
        readonly transcriptOpenProject?: MobileProjectEntry;
        readonly shellProject?: MobileProjectEntry;
        readonly activeTab?: 'messages' | 'terminal';
    }): MobileProjectsHubHeaderHost {
        const shellProject = options?.shellProject;
        const activeTab = options?.activeTab ?? 'messages';
        const headerProjectCluster = document.createElement('div');
        const headerProjectBtn = document.createElement('button');
        const headerConversationsBtn = document.createElement('button');
        const headerProjectLabelEl = document.createElement('span');
        mountHeaderProjectButtonContents(
            headerProjectCluster, headerProjectBtn, headerConversationsBtn, headerProjectLabelEl,
        );
        return {
            sessionsMenuBtn: document.createElement('button'),
            headerProjectCluster,
            headerProjectBtn,
            headerProjectLabelEl,
            headerConversationsBtn,
            headerNewChatBtn: document.createElement('button'),
            headerOverflowMenuBtn: document.createElement('button'),
            headerBackBtn: document.createElement('button'),
            titleBlock: document.createElement('div'),
            titleRow: document.createElement('div'),
            titleEl: document.createElement('h1'),
            titleAttentionEl: document.createElement('span'),
            accountBtn: document.createElement('button'),
            homeMode: true,
            hubView: 'tasks',
            agentsHubInlineActive: options?.agentsHubInlineActive ?? false,
            agentsHubShellActive: options?.agentsHubShellActive ?? false,
            transcriptOpenProject: options?.transcriptOpenProject,
            transcriptOpenSummary: undefined,
            projects: shellProject || options?.transcriptOpenProject
                ? [shellProject, options?.transcriptOpenProject].filter((entry): entry is MobileProjectEntry => !!entry)
                : [],
            isProjectDetailView: () => false,
            isProjectDiffView: () => false,
            shouldUseAgentsHubLanding: () => true,
            resolveAgentsHubShellProject: () => shellProject,
            resolveHomePinnedProject: () => shellProject ?? options?.transcriptOpenProject,
            composerHeaderUi: {
                resolveStickyComposerProject: (projects: MobileProjectEntry[]) => projects[0],
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'],
            conversationIndexUi: {
                conversationsForProject: () => [],
            },
            cardMenuUi: {
                buildConversationMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            hubQueryUi: {} as MobileProjectsHubHeaderHost['hubQueryUi'],
            projectNavigationUi: {} as MobileProjectsHubHeaderHost['projectNavigationUi'],
            transcriptHeaderUi: {} as MobileProjectsHubHeaderHost['transcriptHeaderUi'],
            transcriptSheetUi: {} as MobileProjectsHubHeaderHost['transcriptSheetUi'],
            executionSurfaceTabsUi: {
                executionSurfaceTabForProject: () => activeTab,
                isChatSurfaceVisible: () => activeTab === 'messages',
            } as unknown as MobileProjectsHubHeaderHost['executionSurfaceTabsUi'],
            updateTasksAttentionChrome: () => undefined,
            scroll: document.createElement('div'),
            lastTitleTap: 0,
            closeAgentsHubSession: () => undefined,
            closeProjectDiffView: () => undefined,
            closeProjectDetail: () => undefined,
            openWorkHubSessionsSidebar: () => undefined,
        };
    }

    it('shows New agent only when the chat execution surface is active', () => {
        const current = project('mockup', 'Mockup');
        const ui = new MobileProjectsHubHeaderUi(createHost({
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
            activeTab: 'messages',
        }));
        expect(ui.resolveHeaderNewChatVisible()).to.equal(true);
    });

    it('prefers shellProject over transcriptOpenProject when in idle shell without a live transcript', () => {
        const previous = project('prev', 'Previous');
        const shell = project('new-shell', 'New Shell');
        const ui = new MobileProjectsHubHeaderUi(createHost({
            agentsHubShellActive: true,
            agentsHubInlineActive: false,
            transcriptOpenProject: previous,
            shellProject: shell,
        }));
        expect(ui.resolveHeaderProject()?.id).to.equal('new-shell');
    });

    it('hides New agent when a non-chat execution surface is active', () => {
        const current = project('mockup', 'Mockup');
        const ui = new MobileProjectsHubHeaderUi(createHost({
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
            activeTab: 'terminal',
        }));
        expect(ui.resolveHeaderNewChatVisible()).to.equal(false);
    });

    it('hides New agent on agents hub landing without an execution shell', () => {
        const ui = new MobileProjectsHubHeaderUi(createHost());
        expect(ui.resolveHeaderNewChatVisible()).to.equal(false);
    });

    it('Back returns to Messages from a tool surface before closing the inline session', () => {
        const current = project('mockup', 'Mockup');
        let navBackCalls = 0;
        let sessionClosed = false;
        let sheetClosed = false;
        const host = createHost({ agentsHubInlineActive: true, transcriptOpenProject: current, activeTab: 'terminal' });
        host.projectNavigationUi = { resolveSelectedProject: () => current } as MobileProjectsHubHeaderHost['projectNavigationUi'];
        host.executionSurfaceTabsUi = {
            executionSurfaceTabForProject: () => 'terminal',
            navigateExecutionSurfaceBack: () => { navBackCalls++; return true; },
        } as unknown as MobileProjectsHubHeaderHost['executionSurfaceTabsUi'];
        host.closeAgentsHubSession = () => { sessionClosed = true; };
        host.transcriptSheetUi = { closeTranscriptSheet: () => { sheetClosed = true; } } as MobileProjectsHubHeaderHost['transcriptSheetUi'];

        new MobileProjectsHubHeaderUi(host).handleHeaderBackClick();
        expect(navBackCalls).to.equal(1);
        expect(sessionClosed).to.equal(false);
        expect(sheetClosed).to.equal(false);
    });

    it('Back closes the inline session once already on Messages', () => {
        const current = project('mockup', 'Mockup');
        let sessionClosed = false;
        const host = createHost({ agentsHubInlineActive: true, transcriptOpenProject: current, activeTab: 'messages' });
        host.projectNavigationUi = { resolveSelectedProject: () => current } as MobileProjectsHubHeaderHost['projectNavigationUi'];
        host.executionSurfaceTabsUi = {
            executionSurfaceTabForProject: () => 'messages',
            navigateExecutionSurfaceBack: () => false, // self-guards to false on Messages
        } as unknown as MobileProjectsHubHeaderHost['executionSurfaceTabsUi'];
        host.shouldUseAgentsHubLanding = () => true;
        host.closeAgentsHubSession = () => { sessionClosed = true; };

        new MobileProjectsHubHeaderUi(host).handleHeaderBackClick();
        expect(sessionClosed).to.equal(true);
    });

    describe('renderHeader — title visibility', () => {
        function createRenderableHost(options?: {
            readonly agentsHubInlineActive?: boolean;
            readonly transcriptOpenProject?: MobileProjectEntry;
            readonly transcriptOpenSummary?: MobileProjectsHubHeaderHost['transcriptOpenSummary'];
            readonly transcriptTitle?: string;
            readonly useAgentsHubLanding?: boolean;
            readonly hubView?: MobileProjectsHubHeaderHost['hubView'];
        }): MobileProjectsHubHeaderHost {
            const p = options?.transcriptOpenProject;
            const host = createHost({
                agentsHubInlineActive: options?.agentsHubInlineActive ?? false,
                transcriptOpenProject: p,
            });
            host.hubView = options?.hubView ?? 'tasks';
            host.transcriptOpenSummary = options?.transcriptOpenSummary;
            host.shouldUseAgentsHubLanding = () => options?.useAgentsHubLanding ?? true;
            host.hubQueryUi = { isSidebarSecondaryHubView: () => false } as unknown as MobileProjectsHubHeaderHost['hubQueryUi'];
            host.projectNavigationUi = { resolveSelectedProject: () => undefined } as unknown as MobileProjectsHubHeaderHost['projectNavigationUi'];
            host.transcriptHeaderUi = {
                resolveTranscriptHeaderTitle: () => options?.transcriptTitle ?? 'Mockup · Add tests',
            } as unknown as MobileProjectsHubHeaderHost['transcriptHeaderUi'];
            return host;
        }

        it('hides the transcript title visually (sr-only) when an inline agent session is open', () => {
            const p = project('mockup', 'Mockup');
            const summary = { id: 'test-id', title: 'Add tests' } as MobileProjectsHubHeaderHost['transcriptOpenSummary'];
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: summary,
                transcriptTitle: 'Mockup · Add tests',
            });

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.titleEl.classList.contains('theia-mod-sr-only')).to.equal(true,
                'title must carry theia-mod-sr-only when an inline session is open');
            expect(host.titleEl.textContent).to.equal('Mockup · Add tests',
                'textContent must be preserved for screen readers');
        });

        it('hides the Agents landing title visually while preserving accessible text', () => {
            const host = createRenderableHost({ useAgentsHubLanding: true });

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.titleEl.classList.contains('theia-mod-sr-only')).to.equal(true);
            expect(host.titleEl.textContent).to.equal('Agents');
        });

        it('unhides New agent when chat is active on Agents hub', () => {
            const p = project('mockup', 'Mockup');
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
            });
            host.headerNewChatBtn.hidden = true;

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerNewChatBtn.hidden).to.equal(false);
            expect(host.headerNewChatBtn.getAttribute('aria-hidden')).to.equal('false');
        });

        it('offers a 1-click Move to cloud / Bring back for the open conversation only when handoff is available', async () => {
            const { resolveQaapCloudHandoffUiState } = await import('@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model');
            const p = project('mockup', 'Mockup');
            const summary = { id: 'c1', title: 'Add tests', status: 'idle', cwd: '/repo', messageCount: 2 } as NonNullable<MobileProjectsHubHeaderHost['transcriptOpenSummary']>;
            let available = false;
            let lease: { state: 'local' | 'cloud'; epoch: number } | undefined;
            const host = createRenderableHost({ agentsHubInlineActive: true, transcriptOpenProject: p, transcriptOpenSummary: summary });
            const btn = document.createElement('button');
            host.headerCloudHandoffBtn = btn;
            host.cloudHandoff = {
                isAvailable: () => available,
                stateOf: (conversation: { handoff?: { state: 'local' | 'cloud' } }) => resolveQaapCloudHandoffUiState(conversation.handoff, undefined),
            } as unknown as MobileProjectsHubHeaderHost['cloudHandoff'];
            host.resolveCloudHandoffHeaderConversation = () => ({ summary, handoff: lease });
            const ui = new MobileProjectsHubHeaderUi(host);

            ui.renderHeader();
            expect(btn.hidden).to.equal(true, 'hidden while the handoff flag is off');

            available = true;
            ui.renderHeader();
            expect(btn.hidden).to.equal(false);
            expect(btn.disabled).to.equal(false);
            expect(btn.textContent).to.equal('Move to cloud');
            expect(btn.querySelector('.codicon-cloud-upload')).to.not.equal(null);

            lease = { state: 'cloud', epoch: 1 };
            ui.renderHeader();
            expect(btn.textContent).to.equal('Bring back');
            expect(btn.classList.contains('qaap-mod-in-cloud')).to.equal(true);
            expect(btn.querySelector('.codicon-cloud-download')).to.not.equal(null);

            host.resolveCloudHandoffHeaderConversation = () => undefined;
            ui.renderHeader();
            expect(btn.hidden).to.equal(true, 'hidden without an open conversation');
        });

        it('shows a folder crumb and conversation title when a session is open', () => {
            const p = project('mockup', 'Mockup');
            const summary = {
                id: 'test-id',
                title: 'Corrige aislamiento de pre',
                messageCount: 2,
                status: 'settled',
            } as MobileProjectsHubHeaderHost['transcriptOpenSummary'];
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: summary,
                transcriptTitle: 'Mockup · Corrige aislamiento de pre',
            });
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => p,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerProjectCluster.hidden).to.equal(false);
            expect(host.headerProjectLabelEl.textContent).to.equal('Mockup · Corrige aislamiento de pre');
            expect(host.headerProjectCluster.classList.contains('theia-mod-conversation-title')).to.equal(true);
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(false);
            expect(host.headerProjectCluster.querySelector('.theia-mobile-projects-header-project-separator')).to.equal(null);
            expect(host.headerProjectBtn.getAttribute('aria-label')).to.contain('Mockup');
            expect(host.headerProjectBtn.querySelector('.codicon-folder')).to.not.equal(null);
            expect(host.headerProjectBtn.querySelector('.codicon-chevron-down')).to.not.equal(null);
            expect(host.headerProjectBtn.contains(host.headerProjectLabelEl)).to.equal(false);
            expect(host.headerConversationsBtn.hidden).to.equal(false);
            expect(host.headerConversationsBtn.contains(host.headerProjectLabelEl)).to.equal(true);
            expect(host.headerConversationsBtn.querySelector('.theia-mobile-projects-header-conversations-icon')).to.not.equal(null);
            expect(host.headerConversationsBtn.getAttribute('aria-label')).to.equal('Task options');
            expect(host.headerConversationsBtn.getAttribute('aria-haspopup')).to.equal('menu');
        });

        it('does not show the workspace path for a temporary-workspace task in the header', () => {
            const p = project('mockup', 'Mockup');
            const cwd = 'C:\\Users\\Personal\\AppData\\Local\\Temp\\cloud-ws-test';
            const summary = {
                id: 'temporary-workspace-task',
                title: 'Run app',
                cwd,
                messageCount: 1,
                status: 'settled',
            } as MobileProjectsHubHeaderHost['transcriptOpenSummary'];
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: summary,
            });
            host.transcriptHeaderUi = new MobileProjectsTranscriptHeaderUi({
                transcriptComposerSendRefresh: undefined,
            });

            new MobileProjectsHubHeaderUi(host).renderHeader();

            const context = host.titleBlock.querySelector<HTMLElement>('.qaap-transcript-workspace-context');
            expect(context?.hidden).to.equal(true);
            expect(context?.textContent).not.to.contain(cwd);
            expect(context?.title).to.equal('');
            expect(context?.getAttribute('aria-label')).to.equal(null);
        });

        it('shows the active project name in the header project control on Agents landing', () => {
            const p = project('mockup', 'Mockup');
            const host = createRenderableHost({ useAgentsHubLanding: true });
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => p,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerProjectCluster.hidden).to.equal(false);
            expect(host.headerProjectLabelEl.textContent).to.equal('Mockup');
            expect(host.headerProjectCluster.classList.contains('theia-mod-conversation-title')).to.equal(false);
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
            expect(host.headerProjectBtn.contains(host.headerProjectLabelEl)).to.equal(true);
            expect(host.headerProjectBtn.querySelector('.codicon-folder')).to.not.equal(null);
            expect(host.headerProjectCluster.querySelector('.theia-mobile-projects-header-project-separator')).to.equal(null);
            expect(host.headerProjectBtn.querySelector('.codicon-chevron-down')).to.not.equal(null);
            expect(host.headerConversationsBtn.hidden).to.equal(true);
            expect(Array.from(host.headerProjectBtn.childNodes).map(node => (node as HTMLElement).className)).to.deep.equal([
                'theia-mobile-projects-header-project-folder codicon codicon-folder',
                'theia-mobile-projects-header-project-label',
                'theia-mobile-projects-header-project-icon theia-mobile-projects-header-project-switcher-icon codicon codicon-chevron-down',
            ]);
        });

        it('keeps the compact project control for an idle Agents landing conversation', () => {
            const p = project('sample-files1', 'sample-files1');
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: {
                    id: '__qaap_agents_hub_idle__',
                    title: '',
                    messageCount: 0,
                    status: 'idle',
                } as MobileProjectsHubHeaderHost['transcriptOpenSummary'],
            });
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => p,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerProjectLabelEl.textContent).to.equal('sample-files1');
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
            expect(host.headerProjectBtn.contains(host.headerProjectLabelEl)).to.equal(true);
            expect(host.headerConversationsBtn.hidden).to.equal(true);
        });

        it('keeps the compact project control for a pending new chat', () => {
            const p = project('mockup', 'Mockup');
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: {
                    id: 'pending-new-chat-mockup-1',
                    title: 'New agent',
                    messageCount: 0,
                    status: 'idle',
                } as MobileProjectsHubHeaderHost['transcriptOpenSummary'],
            });
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => p,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerProjectLabelEl.textContent).to.equal('Mockup');
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
            expect(host.headerProjectCluster.classList.contains('theia-mod-conversation-title')).to.equal(false);
            expect(host.headerConversationsBtn.hidden).to.equal(true);
        });

        it('keeps the compact project control when the open chat has no messages yet', () => {
            const p = project('mockup', 'Mockup');
            const host = createRenderableHost({
                agentsHubInlineActive: true,
                transcriptOpenProject: p,
                transcriptOpenSummary: {
                    id: 'empty-open',
                    title: 'New agent',
                    messageCount: 0,
                    status: 'idle',
                } as MobileProjectsHubHeaderHost['transcriptOpenSummary'],
            });
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => p,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            new MobileProjectsHubHeaderUi(host).renderHeader();

            expect(host.headerProjectLabelEl.textContent).to.equal('Mockup');
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
            expect(host.headerConversationsBtn.hidden).to.equal(true);
        });

        it('names the open task project in the header when its transcript sheet is open over another hub', () => {
            const pinned = project('pinned', 'Pinned');
            const open = project('open', 'Open task project');
            const host = createRenderableHost({ hubView: 'review', transcriptOpenProject: open });
            host.projects = [pinned, open];
            host.resolveHomePinnedProject = () => pinned;
            host.composerHeaderUi = {
                resolveStickyComposerProject: () => pinned,
            } as unknown as MobileProjectsHubHeaderHost['composerHeaderUi'];

            const ui = new MobileProjectsHubHeaderUi(host);
            expect(ui.resolveHeaderProject()?.id).to.equal('open');
            ui.renderHeader();

            expect(host.headerProjectCluster.hidden).to.equal(false);
            expect(host.headerProjectLabelEl.textContent).to.equal('Open task project');
            expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
            expect(host.headerConversationsBtn.hidden).to.equal(true);
            expect(host.titleEl.textContent).to.equal('Review');
        });

        it('keeps titles visible on non-Agents surfaces', () => {
            const tasksHost = createRenderableHost({ useAgentsHubLanding: false });
            tasksHost.titleEl.classList.add('theia-mod-sr-only');
            new MobileProjectsHubHeaderUi(tasksHost).renderHeader();
            expect(tasksHost.titleEl.classList.contains('theia-mod-sr-only')).to.equal(false);
            expect(tasksHost.titleEl.textContent).to.equal('Tasks');

            const reviewHost = createRenderableHost({ hubView: 'review' });
            reviewHost.titleEl.classList.add('theia-mod-sr-only');
            new MobileProjectsHubHeaderUi(reviewHost).renderHeader();
            expect(reviewHost.titleEl.classList.contains('theia-mod-sr-only')).to.equal(false);
            expect(reviewHost.titleEl.textContent).to.equal('Review');
        });
    });

    it('shows an open-sidebar control when Pull requests stays active after collapse', () => {
        const host = createHost();
        const header = document.createElement('div');
        let opened = 0;
        host.pullRequestHeaderEl = header;
        host.isPullRequestsSidebarVisible = () => true;
        host.isPullRequestsSidebarOpen = () => false;
        host.openWorkHubSessionsSidebar = () => { opened++; };

        new MobileProjectsHubHeaderUi(host).renderHeader();

        const openSidebar = header.querySelector<HTMLButtonElement>(
            '.theia-mobile-work-hub-pull-request-header-sidebar-toggle',
        );
        expect(openSidebar).to.not.equal(null);
        expect(openSidebar?.getAttribute('aria-label')).to.equal('Open pull requests sidebar');
        openSidebar?.click();
        expect(opened).to.equal(1);
    });

    it('puts the open pull request navigation row in the header top row instead of the surface title', () => {
        const host = createHost();
        const header = document.createElement('div');
        const topbar = document.createElement('div');
        topbar.className = 'qaap-pr-topbar';
        host.pullRequestHeaderEl = header;
        host.pullRequestDetail = { number: 570, state: 'open' } as MobileProjectsHubHeaderHost['pullRequestDetail'];
        host.isPullRequestsSidebarOpen = () => true;
        host.pullRequestDetailTopbar = () => topbar;

        new MobileProjectsHubHeaderUi(host).renderHeader();

        expect(header.querySelector('.qaap-pr-topbar')).to.equal(topbar);
        expect(header.querySelector('strong')).to.equal(null);
        expect(header.querySelector('.theia-mobile-work-hub-pull-request-header-status')).to.equal(null);
    });

    it('shows the header overflow menu only when the chat execution surface is active', () => {
        const current = project('mockup', 'Mockup');
        const ui = new MobileProjectsHubHeaderUi(createHost({
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
            activeTab: 'messages',
        }));
        expect(ui.resolveHeaderOverflowMenuVisible()).to.equal(true);

        const terminalUi = new MobileProjectsHubHeaderUi(createHost({
            agentsHubInlineActive: true,
            transcriptOpenProject: current,
            activeTab: 'terminal',
        }));
        expect(terminalUi.resolveHeaderOverflowMenuVisible()).to.equal(false);
    });

    it('keeps the header overflow menu visible for an empty Agents landing chat', () => {
        const current = project('qaap-review-ws-33b39ec8', 'qaap-review-ws-33b39ec8');
        const host = createHost({ shellProject: current, activeTab: 'messages' });
        host.hubQueryUi = {
            isSidebarSecondaryHubView: () => false,
        } as unknown as MobileProjectsHubHeaderHost['hubQueryUi'];

        new MobileProjectsHubHeaderUi(host).renderHeader();

        expect(host.headerProjectCluster.classList.contains('theia-mod-compact-project')).to.equal(true);
        expect(host.headerOverflowMenuBtn.hidden).to.equal(false);
        expect(host.headerOverflowMenuBtn.getAttribute('aria-hidden')).to.equal('false');
    });

    describe('header conversation task menu', () => {
        const summary = {
            id: 'conv-1',
            title: 'Find and fix a bug',
            status: 'failed',
        } as MobileProjectsHubHeaderHost['transcriptOpenSummary'];

        it('targets the open conversation when an inline session is active', () => {
            const p = project('mockup', 'Mockup');
            const host = createHost({ agentsHubInlineActive: true, transcriptOpenProject: p });
            host.transcriptOpenSummary = summary;
            host.conversationIndexUi = {
                conversationsForProject: () => [{ id: 'other' } as never],
            };
            const target = new MobileProjectsHubHeaderUi(host).resolveHeaderConversationMenuTarget();
            expect(target?.project).to.equal(p);
            expect(target?.summary).to.equal(summary);
        });

        it('targets the latest project conversation on Agents landing', () => {
            const p = project('mockup', 'Mockup');
            const host = createHost();
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.conversationIndexUi = {
                conversationsForProject: () => [summary as never],
            };
            const target = new MobileProjectsHubHeaderUi(host).resolveHeaderConversationMenuTarget();
            expect(target?.project.id).to.equal('mockup');
            expect(target?.summary.id).to.equal('conv-1');
        });

        it('does not open a menu when the project has no conversations', () => {
            const p = project('mockup', 'Mockup');
            let toggled = 0;
            const host = createHost();
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.cardMenuUi = {
                buildConversationMenu: () => document.createElement('div'),
                toggleCardMenu: () => { toggled += 1; },
            };
            new MobileProjectsHubHeaderUi(host).openHeaderConversationMenu(host.headerConversationsBtn);
            expect(toggled).to.equal(0);
        });

        it('opens the sidebar conversation menu from the header chevron', () => {
            const p = project('mockup', 'Mockup');
            const menu = document.createElement('div');
            let builtFor: { id: string } | undefined;
            let toggledAnchor: HTMLButtonElement | undefined;
            const host = createHost();
            host.projects = [p];
            host.resolveHomePinnedProject = () => p;
            host.conversationIndexUi = {
                conversationsForProject: () => [summary as never],
            };
            host.cardMenuUi = {
                buildConversationMenu: (_project, next) => {
                    builtFor = next;
                    return menu;
                },
                toggleCardMenu: (_card, _menu, menuBtn) => {
                    toggledAnchor = menuBtn;
                },
            };
            new MobileProjectsHubHeaderUi(host).openHeaderConversationMenu(host.headerConversationsBtn);
            expect(builtFor?.id).to.equal('conv-1');
            expect(toggledAnchor).to.equal(host.headerConversationsBtn);
        });
    });
});
