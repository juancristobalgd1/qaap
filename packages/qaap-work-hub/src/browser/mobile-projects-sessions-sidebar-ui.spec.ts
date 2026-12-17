// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { renderWorkHubSessionsSidebarListExtracted } from './mobile-projects-sessions-sidebar-ui-streaming';
import { mergeSessionsSidebarProjectsExtracted } from './mobile-projects-sessions-sidebar-ui-render';
import { createSessionsSidebarProjectGroupExtracted, createSessionsSidebarProjectRowHeadExtracted } from './mobile-projects-sessions-sidebar-ui-timeline';

import { MobileProjectsSessionsSidebarUi, type MobileProjectsSessionsSidebarHost } from './mobile-projects-sessions-sidebar-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
import { writeLocalRemovedProjects } from '@theia/qaap-shared-core/lib/browser/mobile-projects-session-cache';

disableImportJSDOM();

describe('mobile-projects-sessions-sidebar-ui', () => {
    it('shows authenticated history before the workspace catalog has loaded', () => {
        const ctx = { host: {
            conversations: { threadStore: { listAllSummaries: () => [{ cwd: '/repo/app' }, { cwd: '/repo/app' }] } },
            projectsService: { resolveCurrentWorkspaceProject: () => undefined }
        } };
        const projects = mergeSessionsSidebarProjectsExtracted(ctx as unknown as MobileProjectsSessionsSidebarUiContext, []);
        expect(projects).to.have.lengthOf(1);
        expect(projects[0].name).to.equal('app');
        expect(projects[0].uri?.scheme).to.equal('file');
    });

    it('distinguishes loading and connection failure from an empty history', () => {
        for (const snapshotState of ['loading', 'reconnecting'] as const) {
            const host = document.createElement('div');
            renderWorkHubSessionsSidebarListExtracted({ host: { projects: [], conversations: { snapshotState } } } as unknown as MobileProjectsSessionsSidebarUiContext, host);
            expect(host.textContent).not.to.contain('No agent sessions');
            // Transient states show only a thin progress bar on the separator, no text line.
            const progress = host.querySelector('.theia-mobile-work-hub-sessions-sidebar-progress[role="progressbar"]');
            expect(progress).not.to.equal(null);
            // Only the Projects head (so a repository can be added) and skeleton rows, no empty copy.
            expect(host.textContent).to.equal('Projects');
            expect(host.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-skeleton-row').length).to.be.greaterThan(0);
            expect(host.querySelector('.theia-mod-add-project')).not.to.equal(null);
            expect(progress!.getAttribute('aria-label')).to.contain(snapshotState === 'loading' ? 'Loading' : 'Reconnecting');
        }
    });

    it('shows the progress indicator, never the legacy unavailable text, while history loads or retries', () => {
        for (const snapshotState of ['loading', 'reconnecting'] as const) {
            const host = document.createElement('div');
            renderWorkHubSessionsSidebarListExtracted({ host: { projects: [], conversations: { snapshotState } } } as unknown as MobileProjectsSessionsSidebarUiContext, host);
            expect(host.textContent).not.to.contain('Session history unavailable');
            expect(host.querySelector('[role="status"]')).to.equal(null);
            expect(host.querySelector('.q-empty')).to.equal(null);
            expect(host.getAttribute('aria-busy')).to.equal('true');
        }
    });

    it('shows a discreet Retry empty state after a persistent history failure with no projects', () => {
        const host = document.createElement('div');
        let emitted = 0;
        let primed = 0;
        const conversations = {
            snapshotState: 'error',
            emitConversationChange: (): void => { emitted++; },
            schedulePrimeFromAll: (): void => { primed++; },
        };
        renderWorkHubSessionsSidebarListExtracted({ host: { projects: [], conversations } } as unknown as MobileProjectsSessionsSidebarUiContext, host);
        expect(host.textContent).not.to.contain('Session history unavailable');
        expect(host.querySelector('[role="status"]')).to.equal(null);
        expect(host.hasAttribute('aria-busy')).to.equal(false);
        expect(host.querySelector('.q-empty')).not.to.equal(null);
        expect(host.querySelector('.theia-mod-add-project')).not.to.equal(null);
        const retry = host.querySelector<HTMLButtonElement>('.q-empty-action');
        expect(retry?.textContent).to.equal('Retry');
        retry!.click();
        expect(conversations.snapshotState).to.equal('reconnecting');
        expect(emitted).to.equal(1);
        expect(primed).to.equal(1);
    });

    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
    });

    beforeEach(() => {
        document.body.innerHTML = '';
        // Stored agent picks (per-cwd and global) must not leak from one case into the next.
        window.localStorage.clear();
        window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
            callback(0);
            return 1;
        }) as typeof window.requestAnimationFrame;
        window.cancelAnimationFrame = (() => undefined) as typeof window.cancelAnimationFrame;
    });

    it('prepareSessionsSidebarData merges the composer current workspace when loadProjects is empty', async () => {
        const ephemeral = {
            id: 'ws:file:///Users/jc/qaap',
            name: 'qaap',
            status: 'working',
            uri: { toString: () => 'file:///Users/jc/qaap' },
            isCurrent: true,
        } as MobileProjectEntry;
        const host = {
            projects: [] as MobileProjectEntry[],
            activeTasks: { start: () => undefined },
            conversations: {
                start: () => undefined,
                refreshTheiaChatSessionsForProjects: async () => undefined,
            },
            projectsService: {
                loadProjects: async () => [],
                peekCachedProjects: () => [],
                resolveCurrentWorkspaceProject: () => ephemeral,
            },
            chatServiceSummariesUi: {
                refreshChatServiceSessionSummaries: async () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        await ui.prepareSessionsSidebarData();

        expect(host.projects).to.deep.equal([ephemeral]);
    });

    // Production (juancristobalgd1, vyyq_1): a task worktree open right now must not bring back the card
    // of a worktree whose source project was removed; its removal identity is `worktree:`, not the source's.
    it('mergeSessionsSidebarProjects never re-adds the current worktree of a removed source project', () => {
        const worktree = '/tmp/qaap-worktrees/juancristobalgd1/733cf503';
        const current = {
            id: `ws:file://${worktree}`,
            name: 'vyyq_1',
            status: 'working',
            uri: { toString: () => `file://${worktree}`, path: { toString: () => worktree } },
            isCurrent: true,
        } as unknown as MobileProjectEntry;
        writeLocalRemovedProjects(new Set(['github:juancristobalgd1/vyyq']));
        const ctx = {
            host: {
                conversations: { threadStore: { listAllSummaries: () => [{
                    id: '5e9656ec', cwd: worktree, parallelBaseCwd: '/workspace/repos/users/juancristobalgd1/juancristobalgd1/vyyq',
                    worktreeOrdinal: 1, archived: true,
                }] } },
                projectsService: { resolveCurrentWorkspaceProject: () => current },
            },
        };

        const projects = mergeSessionsSidebarProjectsExtracted(ctx as unknown as MobileProjectsSessionsSidebarUiContext, []);

        expect(projects.map(project => project.id)).to.deep.equal([]);
    });

    // Live audit (Dec 2026): after merging the project's other threads, the one thread left ran in a task worktree;
    // the open workspace was the source's only card and the worktree got a second `proj_3` card.
    it('mergeSessionsSidebarProjects folds a task worktree under the current workspace when it is the source\'s only card', () => {
        const source = '/tmp/audit/proj';
        const worktree = '/tmp/audit/home/.qaap/qaap-worktrees/_dev/ca4dfff8';
        const current = {
            id: `ws:file://${source}`,
            name: 'proj',
            status: 'idle',
            uri: { toString: () => `file://${source}`, path: { toString: () => source } },
            isCurrent: true,
        } as unknown as MobileProjectEntry;
        const ctx = {
            host: {
                conversations: { threadStore: { listAllSummaries: () => [{
                    id: '0c2a1152', cwd: worktree, parallelBaseCwd: source, worktreeBranch: 'qaap/worktree/ca4dfff8', worktreeOrdinal: 3,
                }] } },
                projectsService: { resolveCurrentWorkspaceProject: () => current },
            },
        };

        const projects = mergeSessionsSidebarProjectsExtracted(ctx as unknown as MobileProjectsSessionsSidebarUiContext, []);

        expect(projects.map(project => project.name)).to.deep.equal(['proj']);
    });

    it('renders Projects section for projects that have no agent sessions yet', () => {
        const project = {
            id: 'ws:file:///Users/jc/qaap',
            name: 'qaap',
            status: 'working',
            color: '#3B6FA0',
            isCurrent: true,
        } as MobileProjectEntry;
        const host = {
            projects: [project],
            query: '',
            transcriptOpenSummaryId: undefined,
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map(),
            sessionsSidebarAccordionDefaultsApplied: false,
            conversationIndexUi: {
                conversationsForProject: () => [],
                compareConversationOrder: () => 0,
                countRunningTasks: () => 0,
                countFailedTasks: () => 0,
                resolveConversationFlags: () => ({ priority: false, paused: false }),
            },
            hubQueryUi: {
                conversationMatchesQuery: () => true,
                projectsForCurrentHubList: () => [project],
            },
            compareChatInboxProjectOrder: () => 0,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
            },
            delegate: {
                onProjectOpenInIde: undefined,
            },
            projectsService: {
                getProjectCwd: () => '/Users/jc/qaap',
                resolveCurrentWorkspaceProject: () => undefined,
            },
            conversations: {
                prefetchDocuments: () => undefined,
                threadStore: { subscribe: () => ({ dispose: () => undefined }) },
            },
            sessionsSidebar: { isVisible: () => false },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const hostEl = document.createElement('div');

        ui.renderWorkHubSessionsSidebarList(hostEl);

        expect(hostEl.querySelector('.theia-mod-sessions-sidebar-projects-head')).to.not.equal(null);
        expect(hostEl.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-group')).to.not.equal(null);
        expect(hostEl.textContent).to.include('Projects');
        expect(hostEl.textContent).to.include('qaap');
        expect(hostEl.textContent).to.not.include('No agent sessions yet');
    });

    it('seeds composer workspace before the first sidebar paint when projects are empty', () => {
        const ephemeral = {
            id: 'ws:file:///Users/jc/qaap',
            name: 'qaap',
            status: 'working',
            uri: { toString: () => 'file:///Users/jc/qaap' },
            isCurrent: true,
            color: '#3B6FA0',
        } as MobileProjectEntry;
        let showCalls = 0;
        let projectsAtShow = 0;
        const sidebarNode = document.createElement('aside');
        const host = {
            projects: [] as MobileProjectEntry[],
            sessionsSidebar: {
                node: sidebarNode,
                isVisible: () => false,
                show: () => {
                    showCalls += 1;
                    projectsAtShow = host.projects.length;
                },
                refreshList: () => undefined,
                hide: () => undefined,
            },
            sessionsSidebarContainer: () => document.body,
            activeTasks: { start: () => undefined },
            conversations: {
                start: () => undefined,
                refreshTheiaChatSessionsForProjects: async () => undefined,
            },
            projectsService: {
                loadProjects: async () => [],
                peekCachedProjects: () => [],
                resolveCurrentWorkspaceProject: () => ephemeral,
                getCurrentWorkspaceCwd: () => '/Users/jc/qaap',
            },
            chatServiceSummariesUi: {
                refreshChatServiceSessionSummaries: async () => undefined,
            },
            cardMenuUi: {
                closeCardMenu: () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        ui.openWorkHubSessionsSidebar();

        expect(showCalls).to.equal(1);
        expect(projectsAtShow).to.equal(1);
        expect(host.projects[0]?.id).to.equal(ephemeral.id);
    });

    it('compareSessionsSidebarProjectOrder prefers current then most recent activity', () => {
        const older = {
            id: 'older',
            name: 'Older',
            isCurrent: false,
            lastActiveAt: '2026-01-01T00:00:00.000Z',
        } as MobileProjectEntry;
        const newer = {
            id: 'newer',
            name: 'Newer',
            isCurrent: false,
            lastActiveAt: '2026-07-01T00:00:00.000Z',
        } as MobileProjectEntry;
        const current = {
            id: 'current',
            name: 'Current',
            isCurrent: true,
            lastActiveAt: '2026-02-01T00:00:00.000Z',
        } as MobileProjectEntry;
        const host = {
            agentsHubSelectedProjectId: undefined,
            conversationIndexUi: { countRunningTasks: () => 0 },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const ordered = [older, newer, current].sort((a, b) => ui.compareSessionsSidebarProjectOrder(a, b));
        expect(ordered.map(p => p.id)).to.deep.equal(['current', 'newer', 'older']);
    });

    it('ensureSessionsSidebarActiveProjectExpanded keeps the selected project open after defaults', () => {
        const selected = { id: 'selected', name: 'Selected', isCurrent: false } as MobileProjectEntry;
        const other = { id: 'other', name: 'Other', isCurrent: false } as MobileProjectEntry;
        const expanded = new Set<string>();
        const host = {
            agentsHubSelectedProjectId: 'selected',
            sessionsSidebarExpandedProjectIds: expanded,
            sessionsSidebarAccordionDefaultsApplied: true,
            conversationIndexUi: { countRunningTasks: () => 0 },
            resolveHomePinnedProject: () => undefined,
            projects: [selected, other],
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        ui.ensureSessionsSidebarActiveProjectExpanded([selected, other]);

        expect(expanded.has('selected')).to.equal(true);
        expect(expanded.has('other')).to.equal(false);
    });

    it('openEmptyMobileChatSheet activates the card project on Agents hub landing', async () => {
        const cardProject = { id: 'card-proj', name: 'Card Repo', status: 'idle' } as MobileProjectEntry;
        const activated: string[] = [];
        const resetFor: string[] = [];
        let composerProjectId: string | undefined;
        let composerAgentId: string | undefined;
        let surfaceProjectId: string | undefined;
        const host = {
            sessionsSidebar: { hide: () => undefined },
            shouldUseAgentsHubLanding: () => true,
            isProjectDetailView: () => false,
            agentsHubInlineActive: true,
            agentsHubSelectedProjectId: 'other-workspace',
            visible: true,
            activateAgentsHubProject: async (entry: MobileProjectEntry) => {
                activated.push(entry.id);
                host.agentsHubSelectedProjectId = entry.id;
            },
            resetAgentsHubIdleTranscriptShell: (entry: MobileProjectEntry) => {
                resetFor.push(entry.id);
            },
            projectsService: {
                getProjectCwd: () => '/tmp/card-repo',
            },
            activeTasks: { getDefaultAgent: () => 'codex' },
            transcriptStickyComposerUi: {
                resolvePinnedAgentIdForProject: (entry: MobileProjectEntry) => entry.id === cardProject.id ? 'opencode' : undefined,
                resetToProjectComposerDefaults: (entry: MobileProjectEntry, agentId: string) => {
                    composerProjectId = entry.id;
                    composerAgentId = agentId;
                },
            },
            executionSurfaceTabsUi: {
                setExecutionSurfaceTab: (entry: MobileProjectEntry) => {
                    surfaceProjectId = entry.id;
                },
            },
            renderHeader: () => undefined,
            renderSubtitle: () => undefined,
            stickyComposerRenderUi: { renderStickyComposer: () => undefined },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        await ui.openEmptyMobileChatSheet(cardProject);

        expect(activated).to.deep.equal(['card-proj']);
        expect(resetFor).to.deep.equal(['card-proj']);
        expect(host.agentsHubSelectedProjectId).to.equal('card-proj');
        expect(composerProjectId).to.equal('card-proj');
        expect(composerAgentId).to.equal('opencode');
        expect(surfaceProjectId).to.equal('card-proj');
    });

    it('onWorkHubSessionsSidebarNewChat closes Automations and Issues before showing the New task composer', async () => {
        const cardProject = { id: 'card-proj', name: 'Card Repo', status: 'idle', isCurrent: true } as MobileProjectEntry;
        const closed: string[] = [];
        let activated = false;
        const host = {
            projects: [cardProject],
            sessionsSidebar: { hide: () => undefined },
            closeAutomationsPage: () => { closed.push('automations'); },
            closeIssuesPage: () => { closed.push('issues'); },
            shouldUseAgentsHubLanding: () => true,
            isProjectDetailView: () => false,
            visible: true,
            activateAgentsHubProject: async () => { activated = true; },
            resetAgentsHubIdleTranscriptShell: () => undefined,
            projectsService: { getProjectCwd: () => '/tmp/card-repo' },
            activeTasks: { getDefaultAgent: () => 'codex' },
            transcriptStickyComposerUi: {
                resolvePinnedAgentIdForProject: () => undefined,
                resetToProjectComposerDefaults: () => undefined,
            },
            executionSurfaceTabsUi: { setExecutionSurfaceTab: () => undefined },
            renderHeader: () => undefined,
            renderSubtitle: () => undefined,
            stickyComposerRenderUi: { renderStickyComposer: () => undefined },
            resolveAgentsHubShellProject: () => cardProject,
            resolveHomePinnedProject: () => undefined,
            conversationIndexUi: { countRunningTasks: () => 0 },
            compareChatInboxProjectOrder: () => 0,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        await ui.onWorkHubSessionsSidebarNewChat();

        expect(closed).to.include('automations');
        expect(closed).to.include('issues');
        expect(activated).to.equal(true);
    });

    it('openEmptyMobileChatSheet keeps the docked desktop sidebar as it is, and closes the mobile drawer', async () => {
        const run = async (desktop: boolean): Promise<number> => {
            const previous = window.matchMedia;
            window.matchMedia = ((query: string) => ({ matches: desktop, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
            let hides = 0;
            const host = {
                sessionsSidebar: { hide: () => { hides++; } },
                shouldUseAgentsHubLanding: () => true,
                isProjectDetailView: () => false,
                visible: false,
                activateAgentsHubProject: async () => undefined,
                resetAgentsHubIdleTranscriptShell: () => undefined,
                projectsService: { getProjectCwd: () => '/tmp/repo' },
                activeTasks: { getDefaultAgent: () => 'codex' },
                transcriptStickyComposerUi: { resolvePinnedAgentIdForProject: () => undefined, resetToProjectComposerDefaults: () => undefined },
                executionSurfaceTabsUi: { setExecutionSurfaceTab: () => undefined },
                stickyComposerRenderUi: { renderStickyComposer: () => undefined },
            } as unknown as MobileProjectsSessionsSidebarHost;
            try {
                await new MobileProjectsSessionsSidebarUi(host).openEmptyMobileChatSheet({ id: 'p', name: 'P', status: 'idle' } as MobileProjectEntry);
            } finally {
                window.matchMedia = previous;
            }
            return hides;
        };
        expect(await run(true)).to.equal(0);
        expect(await run(false)).to.equal(1);
    });

    it('openEmptyMobileChatSheet scopes pending transcript sheets to the card project', async () => {
        const cardProject = { id: 'sheet-proj', name: 'Sheet Repo', status: 'idle' } as MobileProjectEntry;
        let opened: { projectId: string; summaryId: string; cwd: string; agentId: string } | undefined;
        const host = {
            sessionsSidebar: { hide: () => undefined },
            shouldUseAgentsHubLanding: () => false,
            isProjectDetailView: () => false,
            agentsHubSelectedProjectId: undefined as string | undefined,
            projectsService: {
                getProjectCwd: () => '/tmp/sheet-repo',
            },
            activeTasks: { getDefaultAgent: () => 'codex' },
            transcriptStickyComposerUi: { resolvePinnedAgentIdForProject: () => undefined },
            transcriptSheetUi: {
                openTranscriptSheet: async (entry: MobileProjectEntry, summary: { id: string; cwd: string; agentId: string }) => {
                    opened = { projectId: entry.id, summaryId: summary.id, cwd: summary.cwd, agentId: summary.agentId };
                },
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        await ui.openEmptyMobileChatSheet(cardProject);

        expect(host.agentsHubSelectedProjectId).to.equal('sheet-proj');
        expect(opened?.projectId).to.equal('sheet-proj');
        expect(opened?.cwd).to.equal('/tmp/sheet-repo');
        expect(opened?.agentId).to.equal('codex');
        expect(opened?.summaryId.startsWith('pending-new-chat-sheet-proj-')).to.equal(true);
    });

    it('shows a GitHub sign-in CTA when the sidebar is empty and the user is signed out', () => {
        const host = {
            projects: [] as MobileProjectEntry[],
            query: '',
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => false;
        const hostEl = document.createElement('div');

        ui.renderWorkHubSessionsSidebarList(hostEl);

        expect(hostEl.querySelector('.theia-mobile-work-hub-sessions-sidebar-signin')).to.not.equal(null);
        expect(hostEl.textContent).to.include('Sign in with GitHub');
        expect(hostEl.textContent).to.not.include('No agent sessions yet');
    });

    it('shows a compact GitHub sign-in banner when signed out even if a local project exists', () => {
        const project = {
            id: 'ws:file:///Users/jc/qaap',
            name: 'qaap',
            status: 'working',
            color: '#3B6FA0',
            isCurrent: true,
        } as MobileProjectEntry;
        const host = {
            projects: [project],
            query: '',
            transcriptOpenSummaryId: undefined,
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map(),
            sessionsSidebarAccordionDefaultsApplied: false,
            conversationIndexUi: {
                conversationsForProject: () => [],
                compareConversationOrder: () => 0,
                countRunningTasks: () => 0,
                countFailedTasks: () => 0,
                resolveConversationFlags: () => ({ priority: false, paused: false }),
            },
            hubQueryUi: {
                conversationMatchesQuery: () => true,
                projectsForCurrentHubList: () => [project],
            },
            compareChatInboxProjectOrder: () => 0,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
            },
            delegate: {
                onProjectOpenInIde: undefined,
            },
            projectsService: {
                getProjectCwd: () => '/Users/jc/qaap',
                resolveCurrentWorkspaceProject: () => undefined,
            },
            conversations: {
                prefetchDocuments: () => undefined,
                threadStore: { subscribe: () => ({ dispose: () => undefined }) },
            },
            sessionsSidebar: { isVisible: () => false },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => false;
        const hostEl = document.createElement('div');

        ui.renderWorkHubSessionsSidebarList(hostEl);

        const hint = hostEl.querySelector('.theia-mobile-work-hub-sessions-sidebar-signin');
        expect(hint).to.not.equal(null);
        expect(hint?.classList.contains('theia-mod-compact')).to.equal(true);
        expect(hostEl.textContent).to.include('Sign in with GitHub');
        expect(hostEl.textContent).to.include('Projects');
        expect(hostEl.textContent).to.include('qaap');
    });

    it('offers Add repository under the Projects head when a signed-in user has no project', () => {
        let addRepository = 0;
        const host = {
            projects: [] as MobileProjectEntry[],
            query: '',
            onNewClick: async () => { addRepository++; },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        const hostEl = document.createElement('div');

        ui.renderWorkHubSessionsSidebarList(hostEl);

        expect(hostEl.querySelector('.theia-mobile-work-hub-sessions-sidebar-signin')).to.equal(null);
        expect(hostEl.querySelector('.theia-mod-sessions-sidebar-projects-head .theia-mod-add-project')).to.not.equal(null);
        const empty = hostEl.querySelector('.q-empty');
        expect(empty?.textContent).to.include('No projects yet');
        expect(hostEl.textContent).to.not.include('Start one from Agents');
        empty!.querySelector<HTMLButtonElement>('.q-empty-action')!.click();
        expect(addRepository).to.equal(1);
    });

    it('keeps the Projects head and explains an empty search without an action', () => {
        const host = {
            projects: [] as MobileProjectEntry[],
            query: 'zzz',
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        const hostEl = document.createElement('div');

        ui.renderWorkHubSessionsSidebarList(hostEl);

        expect(hostEl.querySelector('.theia-mod-sessions-sidebar-projects-head')).to.not.equal(null);
        expect(hostEl.querySelector('.q-empty')?.textContent).to.include('No projects or sessions match "zzz".');
        expect(hostEl.querySelector('.q-empty-action')).to.equal(null);
    });

    it('does not render Clear failed runs in the sessions sidebar conversation list', () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        const conversations = [
            {
                id: 'ok',
                title: 'Working task',
                status: 'idle',
                createdAt: 40,
                updatedAt: 40,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
            {
                id: 'f1',
                title: 'Failed task',
                status: 'failed',
                createdAt: 10,
                updatedAt: 10,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
        ];
        const host = {
            conversationIndexUi: {
                countFailedTasks: () => 1,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (summary: { id: string; title: string }) => ({
                    id: summary.id,
                    title: summary.title,
                    command: '',
                    cwd: '/repo',
                    state: 'failed',
                    createdAt: 0,
                }),
                vpsTasksForProject: () => conversations.filter(c => c.status === 'failed'),
            },
            projectRowsUi: {
                createTaskItem: (
                    _project: MobileProjectEntry,
                    _task: { id: string },
                    _active: unknown,
                    summary: { id: string },
                ) => {
                    const el = document.createElement('div');
                    el.dataset.qaapConversationId = summary.id;
                    return el;
                },
            },
            ensureOverlayUi: () => undefined,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const listHost = document.createElement('div');
        ui.appendSessionsSidebarConversationItems(listHost, project, conversations as never, () => undefined, true);

        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed')).to.equal(null);
        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-mode-footer')).to.equal(null);
    });

    it('does not render the inline Clear failed runs control in the session list', () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        const conversations = [
            {
                id: 'f1',
                title: 'Failed',
                status: 'failed',
                createdAt: 10,
                updatedAt: 10,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
            {
                id: 'ok',
                title: 'Ok',
                status: 'idle',
                createdAt: 20,
                updatedAt: 20,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
        ];
        const host = {
            conversationIndexUi: {
                countFailedTasks: () => 1,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (summary: { id: string; title: string }) => ({
                    id: summary.id,
                    title: summary.title,
                    command: '',
                    cwd: '/repo',
                    state: 'failed',
                    createdAt: 0,
                }),
                vpsTasksForProject: () => conversations.filter(c => c.status === 'failed'),
            },
            projectRowsUi: {
                createTaskItem: (_project: MobileProjectEntry, task: { id: string }) => {
                    const el = document.createElement('div');
                    el.dataset.qaapConversationId = task.id;
                    return el;
                },
            },
            ensureOverlayUi: () => undefined,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const listHost = document.createElement('div');
        ui.appendSessionsSidebarConversationItems(listHost, project, conversations as never, () => undefined, true);
        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed')).to.equal(null);
        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-mode-footer')).to.equal(null);
    });

    it('bypasses failed-duplicate collapse while a project is in clear mode', () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        const conversations = [
            {
                id: 'old',
                title: 'Same title',
                status: 'failed',
                createdAt: 10,
                updatedAt: 10,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
            {
                id: 'new',
                title: 'Same title',
                status: 'failed',
                createdAt: 30,
                updatedAt: 30,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
            {
                id: 'ok',
                title: 'Same title',
                status: 'idle',
                createdAt: 40,
                updatedAt: 40,
                messageCount: 1,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'agent',
            },
        ];
        const createdIds: string[] = [];
        const host = {
            conversationIndexUi: {
                countFailedTasks: () => 2,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (summary: { id: string; title: string }) => ({
                    id: summary.id,
                    title: summary.title,
                    command: '',
                    cwd: '/repo',
                    state: 'failed',
                    createdAt: 0,
                }),
                vpsTasksForProject: () => conversations.filter(c => c.status === 'failed'),
            },
            projectRowsUi: {
                createTaskItem: (
                    _project: MobileProjectEntry,
                    task: { id: string },
                    _active: unknown,
                    summary: { id: string },
                    _parentIds: ReadonlySet<string>,
                    options?: { selection?: { selected: boolean } },
                ) => {
                    createdIds.push(summary.id);
                    const el = document.createElement('div');
                    el.dataset.qaapConversationId = summary.id;
                    if (options?.selection) {
                        el.classList.add('theia-mod-clear-failed-select');
                        el.dataset.selected = options.selection.selected ? '1' : '0';
                    }
                    return el;
                },
            },
            ensureOverlayUi: () => undefined,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.clearFailedModeProjectId = project.id;
        ui.selectedFailedConversationIds = new Set(['old', 'new']);

        const listHost = document.createElement('div');
        ui.appendSessionsSidebarConversationItems(listHost, project, conversations as never, () => undefined, true);

        expect(createdIds).to.include.members(['old', 'new', 'ok']);
        expect(listHost.querySelectorAll('.theia-mod-clear-failed-select')).to.have.length(2);
        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-mode-footer')).to.not.equal(null);
        expect(listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed')).to.equal(null);
    });

    it('lists for the live patch exactly the rows the renderer paints (older failed duplicates collapse)', () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        const conversation = (id: string, status: string, at: number): Record<string, unknown> => ({
            id, title: 'Same title', status, createdAt: at, updatedAt: at, messageCount: 1, agentId: 'qaiq', cwd: '/repo', source: 'agent',
        });
        const conversations = [conversation('ok', 'idle', 40), conversation('new', 'failed', 30), conversation('old', 'failed', 10)];
        const host = {
            projects: [project],
            query: '',
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            hubQueryUi: { projectsForCurrentHubList: () => [project] },
            conversationIndexUi: {
                conversationsForProject: () => conversations,
                compareConversationOrder: (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (summary: { id: string; title: string }) => ({ id: summary.id, title: summary.title }),
                resolveConversationFlags: () => ({ priority: false, paused: false }),
            },
            projectRowsUi: {
                createTaskItem: (_project: MobileProjectEntry, _task: unknown, _active: unknown, summary: { id: string }) => {
                    const el = document.createElement('div');
                    el.className = 'theia-mobile-projects-task-row';
                    el.dataset.qaapConversationId = summary.id;
                    return el;
                },
            },
            ensureOverlayUi: () => undefined,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const listHost = document.createElement('div');
        ui.appendSessionsSidebarConversationItems(listHost, project, conversations as never, () => undefined, false);
        const rendered = [...listHost.querySelectorAll<HTMLElement>('[data-qaap-conversation-id]')].map(row => row.dataset.qaapConversationId);

        const listed = ui.collectSessionsSidebarConversationEntries().map(entry => entry.summary.id);

        // A listed entry without a row made every patch bail out into a full list rebuild.
        expect(rendered).to.not.include('old');
        expect(listed).to.deep.equal(rendered);
    });

    it('clear-mode footer Cancel exits mode and Clear selected stays disabled at k=0', () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        const host = {
            conversationIndexUi: {
                vpsTasksForProject: () => [{ id: 'f1', status: 'failed' }],
            },
            sessionsSidebar: {
                refreshList: () => undefined,
            },
            onClearFailedTasks: async () => true,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.clearFailedModeProjectId = project.id;
        ui.selectedFailedConversationIds = new Set();

        const footer = ui.createSessionsSidebarClearFailedModeFooter(project);
        const cancel = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-cancel') as HTMLButtonElement;
        const clear = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-confirm') as HTMLButtonElement;
        expect(clear.disabled).to.equal(true);

        cancel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(ui.clearFailedModeProjectId).to.equal(undefined);
        expect(ui.selectedFailedConversationIds.size).to.equal(0);
    });

    it('Clear selected forwards the selected ids and exits mode after success', async () => {
        const project = { id: 'proj-1', name: 'Mockup', status: 'working' } as MobileProjectEntry;
        let receivedIds: readonly string[] | undefined;
        const host = {
            conversationIndexUi: {
                vpsTasksForProject: () => [
                    { id: 'f1', status: 'failed' },
                    { id: 'f2', status: 'failed' },
                ],
            },
            sessionsSidebar: {
                refreshList: () => undefined,
            },
            onClearFailedTasks: async (_project: MobileProjectEntry, ids?: readonly string[]) => {
                receivedIds = ids;
                return true;
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.clearFailedModeProjectId = project.id;
        ui.selectedFailedConversationIds = new Set(['f2']);

        const footer = ui.createSessionsSidebarClearFailedModeFooter(project);
        const clear = footer.querySelector('.theia-mobile-work-hub-sessions-sidebar-clear-failed-confirm') as HTMLButtonElement;
        expect(clear.disabled).to.equal(false);
        clear.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await new Promise<void>(resolve => { setTimeout(resolve, 0); });

        expect(receivedIds).to.deep.equal(['f2']);
        expect(ui.clearFailedModeProjectId).to.equal(undefined);
    });

    it('folder row and chevron share one expand/collapse control; neither opens the project', () => {
        const project = { id: 'json-server', name: 'json-server', status: 'working' } as MobileProjectEntry;
        let selected = 0;
        let hidOverlay = false;
        const expandedIds = new Set<string>();
        const host = {
            sessionsSidebarExpandedProjectIds: expandedIds,
            agentsHubSelectedProjectId: 'vitesse-lite',
            cardMenuUi: {
                buildProjectOptionsMenu: () => {
                    const menu = document.createElement('div');
                    menu.hidden = true;
                    return menu;
                },
                toggleCardMenu: () => undefined,
            },
            selectSessionsSidebarProject: async () => { selected += 1; },
            sessionsSidebar: {
                hideForMobileOverlay: () => { hidOverlay = true; },
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const row = ui.createSessionsSidebarProjectRowHead(project, false, () => {
            if (expandedIds.has(project.id)) {
                expandedIds.delete(project.id);
            } else {
                expandedIds.add(project.id);
            }
        });
        document.body.append(row);

        const chevron = row.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-chevron-btn') as HTMLButtonElement;
        const name = row.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;
        expect(chevron).to.not.equal(null);
        expect(name).to.not.equal(null);
        expect(name.getAttribute('aria-expanded')).to.equal('false');
        expect(name.getAttribute('aria-label')).to.equal('Expand json-server');

        name.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(expandedIds.has(project.id)).to.equal(true);
        expect(name.getAttribute('aria-expanded')).to.equal('true');
        expect(name.getAttribute('aria-label')).to.equal('Collapse json-server');
        expect(chevron.getAttribute('aria-expanded')).to.equal('true');

        chevron.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(expandedIds.has(project.id)).to.equal(false);
        expect(name.getAttribute('aria-expanded')).to.equal('false');
        expect(chevron.getAttribute('aria-label')).to.equal('Expand json-server');

        expect(selected).to.equal(0);
        expect(hidOverlay).to.equal(false);

        row.remove();
    });

    it('repairs the rendered group from expanded-project state on the first folder-row click', () => {
        const project = { id: 'shadcn-landing-page', name: 'shadcn-landing-page', status: 'working' } as MobileProjectEntry;
        const expandedIds = new Set<string>();
        const ctx: MobileProjectsSessionsSidebarUiContext = {
            host: {
                sessionsSidebarExpandedProjectIds: expandedIds,
                agentsHubSelectedProjectId: undefined,
                cardMenuUi: {
                    buildProjectOptionsMenu: () => document.createElement('div'),
                    toggleCardMenu: () => undefined,
                },
            },
            createSessionsSidebarProjectRowHead: (entry: MobileProjectEntry, expanded: boolean, onToggle: () => void): HTMLElement =>
                createSessionsSidebarProjectRowHeadExtracted(ctx as unknown as MobileProjectsSessionsSidebarUiContext, entry, expanded, onToggle),
            createSessionsSidebarNewAgentControl: () => document.createElement('button'),
            appendSessionsSidebarConversationItems: () => undefined,
            selectSessionsSidebarProject: async () => undefined,
        } as unknown as MobileProjectsSessionsSidebarUiContext;
        const group = createSessionsSidebarProjectGroupExtracted(ctx, project, [], () => undefined);
        document.body.append(group);

        // Streaming/default expansion may update the Set after a stale row is mounted.
        // The folder-row click toggles from the Set, so the repaired DOM must match the result.
        expandedIds.add(project.id);
        const name = group.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;
        name.click();

        expect(group.classList.contains('theia-mod-collapsed')).to.equal(true);
        expect(group.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-chevron-btn')?.getAttribute('aria-expanded')).to.equal('false');
        expect(name.getAttribute('aria-expanded')).to.equal('false');
        expect(expandedIds.has(project.id)).to.equal(false);

        const chevron = group.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-chevron-btn') as HTMLButtonElement;
        chevron.click();
        expect(group.classList.contains('theia-mod-collapsed')).to.equal(false);
        expect(chevron.getAttribute('aria-expanded')).to.equal('true');
        expect(name.getAttribute('aria-expanded')).to.equal('true');
        expect(expandedIds.has(project.id)).to.equal(true);
        chevron.click();
        expect(group.classList.contains('theia-mod-collapsed')).to.equal(true);
        expect(chevron.getAttribute('aria-expanded')).to.equal('false');
        expect(expandedIds.has(project.id)).to.equal(false);
        group.remove();
    });

    it('does not mark the selected project row as selected', () => {
        const project = { id: 'selected-project', name: 'selected-project', status: 'working' } as MobileProjectEntry;
        const host = {
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            agentsHubSelectedProjectId: project.id,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            selectSessionsSidebarProject: async () => undefined,
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const row = ui.createSessionsSidebarProjectRowHead(project, false, () => undefined);
        const name = row.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;

        expect(row.classList.contains('theia-mod-selected')).to.equal(false);
        expect(name.getAttribute('aria-current')).to.equal('true');
    });

    it('clicking the folder row of a collapsed project expands it so its conversations become visible', () => {
        const project = { id: 'marked', name: 'marked', status: 'working' } as MobileProjectEntry;
        let toggled = 0;
        const expandedIds = new Set<string>();
        const host = {
            sessionsSidebarExpandedProjectIds: expandedIds,
            agentsHubSelectedProjectId: 'vitesse-lite',
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            selectSessionsSidebarProject: async () => undefined,
            sessionsSidebar: { hideForMobileOverlay: () => undefined },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        const row = ui.createSessionsSidebarProjectRowHead(project, false, () => {
            toggled += 1;
            expandedIds.add(project.id);
        });
        const name = row.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;
        name.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(toggled).to.equal(1);
        expect(expandedIds.has(project.id)).to.equal(true);
    });

});
