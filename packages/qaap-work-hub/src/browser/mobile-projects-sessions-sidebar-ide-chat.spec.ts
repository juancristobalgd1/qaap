// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsSessionsSidebarUi, type MobileProjectsSessionsSidebarHost } from './mobile-projects-sessions-sidebar-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

disableImportJSDOM();

describe('mobile-projects-sessions-sidebar-ide-chat', () => {
    useSuiteJSDOM();

    const currentProject: MobileProjectEntry = {
        id: 'proj-current',
        name: 'DOMINIQ',
        uri: FileUri.create('/ws/dominiq'),
        color: '#3B6FA0',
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

    const otherProject: MobileProjectEntry = {
        id: 'proj-other',
        name: 'OtherRepo',
        uri: FileUri.create('/ws/other'),
        color: '#6C8A5C',
        branch: 'main',
        status: 'idle',
        task: '',
        progress: 0,
        agents: [],
        lastActive: '1h',
        tokens: '0',
        cost: '$0',
        pinned: true,
        isCurrent: false,
    };

    function makeSummary(
        id: string,
        cwd: string,
        title: string,
        extra: Partial<QaapAgentConversationSummaryDTO> = {},
    ): QaapAgentConversationSummaryDTO {
        return {
            id,
            cwd,
            agentId: 'codex',
            title,
            status: 'idle',
            createdAt: 1000,
            updatedAt: 2000,
            messageCount: 2,
            ...extra,
        };
    }

    function buildHost(options: {
        readonly inChatViewWidget: boolean;
        readonly currentSessions?: readonly QaapAgentConversationSummaryDTO[];
        readonly otherSessions?: readonly QaapAgentConversationSummaryDTO[];
        readonly projects?: readonly MobileProjectEntry[];
        readonly currentWorkspaceProject?: MobileProjectEntry;
    }): {
        readonly ui: MobileProjectsSessionsSidebarUi;
        readonly listHost: HTMLElement;
        readonly containerRoot: HTMLElement;
    } {
        const currentSessions = options.currentSessions ?? [];
        const otherSessions = options.otherSessions ?? [];
        const projectsList = options.projects ? [...options.projects] : [currentProject, otherProject];
        const resolvedWorkspaceProject = 'currentWorkspaceProject' in options
            ? options.currentWorkspaceProject
            : currentProject;
        const containerRoot = document.createElement('div');
        if (options.inChatViewWidget) {
            containerRoot.className = 'qaap-work-hub-chat-view-widget';
            const panelEl = document.createElement('div');
            panelEl.className = 'qaap-work-hub-chat-view-panel theia-mobile-projects';
            containerRoot.appendChild(panelEl);
            document.body.appendChild(containerRoot);
        } else {
            containerRoot.className = 'theia-mobile-projects theia-mod-home';
            document.body.appendChild(containerRoot);
        }
        const sidebarPanelEl = options.inChatViewWidget
            ? containerRoot.querySelector<HTMLElement>('.qaap-work-hub-chat-view-panel')!
            : undefined;

        const host = {
            projects: projectsList,
            query: '',
            transcriptOpenSummaryId: undefined,
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            sessionsSidebarAccordionDefaultsApplied: true,
            sessionsSidebarContainer: () => sidebarPanelEl,
            root: sidebarPanelEl ?? containerRoot,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            conversationIndexUi: {
                conversationsForProject: (p: MobileProjectEntry) =>
                    p.id === currentProject.id ? [...currentSessions] : [...otherSessions],
                vpsTasksForProject: (p: MobileProjectEntry) =>
                    p.id === currentProject.id ? [...currentSessions] : [...otherSessions],
                compareConversationOrder: (a: QaapAgentConversationSummaryDTO, b: QaapAgentConversationSummaryDTO) =>
                    b.updatedAt - a.updatedAt,
                resolveConversationFlags: (s: QaapAgentConversationSummaryDTO) => ({
                    priority: Boolean((s as { priority?: boolean }).priority),
                    paused: Boolean((s as { paused?: boolean }).paused),
                }),
                countRunningTasks: () => 0,
                countFailedTasks: () => 0,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (s: QaapAgentConversationSummaryDTO) => ({
                    id: s.id,
                    title: s.title ?? s.id,
                    status: s.status,
                }),
                isConversationUnread: () => false,
            },
            projectRowsUi: {
                createTaskItem: (_proj: MobileProjectEntry, _task: unknown, _active: unknown, summary: QaapAgentConversationSummaryDTO) => {
                    const row = document.createElement('div');
                    row.className = 'theia-mobile-projects-task-row';
                    row.dataset.qaapConversationId = summary.id;
                    row.textContent = summary.title ?? summary.id;
                    return row;
                },
            },
            hubQueryUi: {
                conversationMatchesQuery: (s: QaapAgentConversationSummaryDTO, q: string) =>
                    (s.title ?? '').toLowerCase().includes(q),
                projectsForCurrentHubList: () => projectsList,
            },
            compareChatInboxProjectOrder: (a: MobileProjectEntry, b: MobileProjectEntry) => a.name.localeCompare(b.name),
            resolveHomePinnedProject: () => resolvedWorkspaceProject,
            projectsService: {
                resolveCurrentWorkspaceProject: () => resolvedWorkspaceProject,
                peekCachedProjects: () => projectsList,
            },
            conversations: {
                prefetchDocuments: () => undefined,
                threadStore: {
                    listAllSummaries: () => [...currentSessions, ...otherSessions],
                    subscribe: () => ({ dispose: () => undefined }),
                },
            },
            sessionsSidebar: {
                isVisible: () => false,
                hideForMobileOverlay: () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarHost;

        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        return { ui, listHost: document.createElement('div'), containerRoot };
    }

    beforeEach(() => {
        document.body.className = '';
        document.body.replaceChildren();
        window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
            cb(0);
            return 1;
        }) as typeof window.requestAnimationFrame;
    });

    it('renders ONLY the current project sessions with no Projects breadcrumb or Add project in Desktop IDE chat panel', () => {
        document.body.classList.add('theia-mobile-mod-desktop-ide');
        const currentSessions = [
            makeSummary('cur-pinned', '/ws/dominiq', 'Pinned current task', { priority: true, updatedAt: 3000 } as Partial<QaapAgentConversationSummaryDTO>),
            makeSummary('cur-active', '/ws/dominiq', 'Active current task', { updatedAt: 2500 }),
            makeSummary('cur-settled', '/ws/dominiq', 'Settled current task', { paused: true, updatedAt: 1500 } as Partial<QaapAgentConversationSummaryDTO>),
        ];
        const otherSessions = [
            makeSummary('other-pinned', '/ws/other', 'Other pinned task', { priority: true, updatedAt: 4000 } as Partial<QaapAgentConversationSummaryDTO>),
            makeSummary('other-running', '/ws/other', 'Other running task', { status: 'streaming', updatedAt: 5000 }),
        ];
        const { ui, listHost } = buildHost({
            inChatViewWidget: true,
            currentSessions,
            otherSessions,
        });

        ui.renderWorkHubSessionsSidebarList(listHost);

        // No sticky project section header at all in Desktop IDE chat sidebar mode.
        expect(Boolean(listHost.querySelector('.theia-mod-sessions-sidebar-projects-head'))).to.equal(false);
        expect(Boolean(listHost.querySelector('.theia-mobile-tasks-inbox-section-head'))).to.equal(false);
        expect(Boolean(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-root'))).to.equal(false);
        expect(Boolean(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-sep'))).to.equal(false);
        expect(Boolean(listHost.querySelector('.theia-mod-add-project'))).to.equal(false);

        // No cross-project Control Tower, no cross-project Pinned section, and no multi-project accordion groups.
        expect(Boolean(listHost.querySelector('.theia-mobile-work-hub-control-tower'))).to.equal(false);
        expect(Boolean(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-pinned-section'))).to.equal(false);
        expect(listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')).to.have.length(0);

        // Active rows contain ONLY the current project's non-settled sessions.
        const rows = [...listHost.querySelectorAll<HTMLElement>('.theia-mobile-projects-task-row')];
        expect(rows.map(r => r.dataset.qaapConversationId)).to.deep.equal(['cur-pinned', 'cur-active']);
        expect(listHost.querySelector('.qaap-sidebar-settled-count')?.textContent).to.equal('1');

        // Live-patch entry collection and structure fingerprint stay aligned with the single current project.
        const collectedIds = ui.collectSessionsSidebarConversationEntries().map(e => e.summary.id);
        expect(collectedIds).to.deep.equal(['cur-pinned', 'cur-active']);
        expect(ui.buildSessionsSidebarStructureFingerprint()).to.include('proj-current');
        expect(ui.buildSessionsSidebarStructureFingerprint()).to.not.include('proj-other');
    });

    it('omits the project section header in empty state in Desktop IDE chat panel', () => {
        document.body.classList.add('theia-mobile-mod-desktop-ide');

        // 1. Focused project with zero sessions
        const emptyProject = buildHost({
            inChatViewWidget: true,
            currentSessions: [],
            otherSessions: [makeSummary('other-1', '/ws/other', 'Other task')],
        });
        emptyProject.ui.renderWorkHubSessionsSidebarList(emptyProject.listHost);
        expect(Boolean(emptyProject.listHost.querySelector('.theia-mod-sessions-sidebar-projects-head'))).to.equal(false);
        expect(Boolean(emptyProject.listHost.querySelector('.theia-mobile-tasks-inbox-section-head'))).to.equal(false);
        expect(Boolean(emptyProject.listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-empty-state'))).to.equal(true);

        // 2. No projects / unresolved focused project
        const noProjects = buildHost({
            inChatViewWidget: true,
            projects: [],
            currentWorkspaceProject: undefined,
        });
        noProjects.ui.renderWorkHubSessionsSidebarList(noProjects.listHost);
        expect(Boolean(noProjects.listHost.querySelector('.theia-mod-sessions-sidebar-projects-head'))).to.equal(false);
        expect(Boolean(noProjects.listHost.querySelector('.theia-mobile-tasks-inbox-section-head'))).to.equal(false);
        expect(Boolean(noProjects.listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-empty-state'))).to.equal(true);
    });

    it('ADE fingerprint follows the focused project and its settled expansion, with an empty control tower', () => {
        // ADE, no query: the control tower fingerprint is a non-empty string even when empty. It must not
        // hide the focused project from the structure fingerprint (HEAD always computed it).
        document.body.classList.remove('theia-mobile-mod-desktop-ide');
        const { ui } = buildHost({
            inChatViewWidget: false,
            currentSessions: [makeSummary('cur-settled', '/ws/dominiq', 'Settled current task', { paused: true, updatedAt: 1500 } as Partial<QaapAgentConversationSummaryDTO>)],
            otherSessions: [],
        });
        ui.focusedProjectId = currentProject.id;
        ui.focusedProjectSettledExpanded = false;
        const collapsed = ui.buildSessionsSidebarStructureFingerprint();
        // The focused project key carries its id and settled state; it must be present, not only implied by rows.
        expect(collapsed).to.include(`${currentProject.id}:settled:0:`);

        ui.focusedProjectSettledExpanded = true;
        const settledExpanded = ui.buildSessionsSidebarStructureFingerprint();
        expect(settledExpanded).to.not.equal(collapsed);
        expect(settledExpanded).to.not.include(`${currentProject.id}:settled:0:`);

        ui.focusedProjectId = otherProject.id;
        const otherFocused = ui.buildSessionsSidebarStructureFingerprint();
        expect(otherFocused).to.include(`${otherProject.id}:settled:`);
        expect(otherFocused).to.not.include(`${currentProject.id}:settled:`);
        expect(otherFocused).to.not.equal(settledExpanded);
    });

    it('keeps all projects and ADE sidebar chrome when outside Desktop IDE chat panel', () => {
        const currentSessions = [makeSummary('cur-1', '/ws/dominiq', 'Current task')];
        const otherSessions = [makeSummary('other-1', '/ws/other', 'Other task')];

        // 1. Full-screen ADE Work Hub (no theia-mobile-mod-desktop-ide class on body)
        const ade = buildHost({
            inChatViewWidget: false,
            currentSessions,
            otherSessions,
        });
        ade.ui.renderWorkHubSessionsSidebarList(ade.listHost);
        expect(ade.listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')).to.have.length(2);
        expect(Boolean(ade.listHost.querySelector('.theia-mod-sessions-sidebar-projects-head'))).to.equal(true);
        expect(Boolean(ade.listHost.querySelector('.theia-mod-add-project'))).to.equal(true);

        // 2. Background ADE Work Hub panel while body has theia-mobile-mod-desktop-ide
        document.body.classList.add('theia-mobile-mod-desktop-ide');
        const bgHost = buildHost({
            inChatViewWidget: false,
            currentSessions,
            otherSessions,
        });
        bgHost.ui.renderWorkHubSessionsSidebarList(bgHost.listHost);
        expect(bgHost.listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')).to.have.length(2);
        expect(Boolean(bgHost.listHost.querySelector('.theia-mod-sessions-sidebar-projects-head'))).to.equal(true);
    });
});
