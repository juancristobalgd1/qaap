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
import { Emitter } from '@theia/core/lib/common/event';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    bindSessionsSidebarThreadStoreSubscriptionsExtracted,
    renderWorkHubSessionsSidebarListExtracted,
} from './mobile-projects-sessions-sidebar-ui-streaming';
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
        expect(name.getAttribute('aria-label')).to.equal('Open json-server');
        expect(chevron.getAttribute('aria-label')).to.equal('Open json-server');

        name.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(ui.focusedProjectId).to.equal(project.id);
        expect(expandedIds.has(project.id)).to.equal(true);

        ui.clearSessionsSidebarProjectFocus();
        expect(ui.focusedProjectId).to.equal(undefined);

        chevron.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(ui.focusedProjectId).to.equal(project.id);
        expect(expandedIds.has(project.id)).to.equal(true);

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

    it('clicking the folder row of a project drills into that project focus', () => {
        const project = { id: 'marked', name: 'marked', status: 'working' } as MobileProjectEntry;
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
        const row = ui.createSessionsSidebarProjectRowHead(project, false, () => undefined);
        const name = row.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;
        name.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(ui.focusedProjectId).to.equal(project.id);
        expect(expandedIds.has(project.id)).to.equal(true);
    });

    it('renders Projects / <name> breadcrumb with all sessions when focused on a project, and returns to all projects on Projects click', () => {
        const alpha = { id: 'p-alpha', name: 'Alpha Very Long Project Name', status: 'working' } as MobileProjectEntry;
        const beta = { id: 'p-beta', name: 'Beta', status: 'idle' } as MobileProjectEntry;
        const alphaConversations = Array.from({ length: 7 }, (_, i) => ({
            id: `alpha-conv-${i}`,
            cwd: '/workspace/alpha',
            agentId: 'codex',
            title: `Alpha task ${i}`,
            status: 'idle',
            createdAt: 1000 + i,
            updatedAt: 2000 + i,
            messageCount: 1,
        }));
        const betaConversations = [{
            id: 'beta-conv-0',
            cwd: '/workspace/beta',
            agentId: 'codex',
            title: 'Beta task 0',
            status: 'idle',
            createdAt: 1000,
            updatedAt: 2000,
            messageCount: 1,
        }];
        let refreshed = 0;
        const host = {
            projects: [alpha, beta],
            query: '',
            transcriptOpenSummaryId: undefined,
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            sessionsSidebarAccordionDefaultsApplied: true,
            agentsHubSelectedProjectId: undefined,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            conversationIndexUi: {
                conversationsForProject: (p: MobileProjectEntry) => p.id === alpha.id ? alphaConversations : betaConversations,
                compareConversationOrder: (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (s: { id: string; title: string }) => ({ id: s.id, title: s.title, status: 'idle' }),
                isConversationUnread: () => false,
                resolveConversationFlags: () => ({ priority: false, paused: false }),
                countRunningTasks: () => 0,
            },
            projectRowsUi: {
                createTaskItem: (_p: MobileProjectEntry, task: { id: string; title: string }) => {
                    const el = document.createElement('div');
                    el.className = 'theia-mobile-projects-task-row';
                    el.dataset.qaapConversationId = task.id;
                    el.textContent = task.title;
                    return el;
                },
            },
            compareChatInboxProjectOrder: (a: MobileProjectEntry, b: MobileProjectEntry) => a.name.localeCompare(b.name),
            resolveHomePinnedProject: () => undefined,
            hubQueryUi: { projectsForCurrentHubList: () => [alpha, beta] },
            sessionsSidebar: {
                refreshList: () => { refreshed += 1; },
                getScrollElement: () => document.createElement('div'),
                hideForMobileOverlay: () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;

        const listHost = document.createElement('div');
        ui.renderWorkHubSessionsSidebarList(listHost);
        // Default view lists both projects collapsed and no breadcrumb.
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-root')).to.equal(null);
        const groups = [...listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')];
        expect(groups).to.have.length(2);
        expect(groups.every(g => g.classList.contains('theia-mod-collapsed'))).to.equal(true);

        // Clicking Alpha's chevron button focuses Alpha into the breadcrumb too.
        const alphaChevron = listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-chevron-btn') as HTMLButtonElement;
        alphaChevron.click();
        expect(ui.focusedProjectId).to.equal(alpha.id);
        expect(refreshed).to.be.greaterThan(0);

        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        const breadcrumbRoot = listHost.querySelector('.qaap-sidebar-projects-breadcrumb-root') as HTMLButtonElement;
        const breadcrumbCurrent = listHost.querySelector('.qaap-sidebar-projects-breadcrumb-current') as HTMLElement;
        expect(breadcrumbRoot?.textContent).to.equal('Projects');
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-sep.codicon-chevron-right')).to.not.equal(null);
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-icon.codicon-folder')).to.not.equal(null);
        expect(breadcrumbCurrent?.textContent).to.equal('Alpha Very Long Project Name');
        expect(breadcrumbCurrent?.title).to.equal('Alpha Very Long Project Name');
        // Focused project header stays clean: only the sort/filter button, no '+' or project menu kebab.
        expect(listHost.querySelector('.theia-mod-sessions-sidebar-projects-head .theia-mod-sort')).to.not.equal(null);
        // Same icon as the Issues page Filters button (codicon-list-filter), not the old Lucide sort arrows.
        expect(listHost.querySelector('.theia-mod-sort > .codicon.codicon-list-filter')).to.not.equal(null);
        expect(listHost.querySelector('.theia-mod-sessions-sidebar-projects-head .theia-mobile-work-hub-sessions-sidebar-project-new-agent')).to.equal(null);
        expect(listHost.querySelector('.theia-mod-sessions-sidebar-projects-head .theia-mobile-projects-card-menu-btn')).to.equal(null);
        // All 7 sessions of Alpha are shown (bypassing the 5-item cap), and none of Beta's.
        const rows = [...listHost.querySelectorAll<HTMLElement>('.theia-mobile-projects-task-row')];
        expect(rows).to.have.length(7);
        expect(rows.every(r => r.dataset.qaapConversationId?.startsWith('alpha-conv-'))).to.equal(true);
        expect(listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')).to.have.length(0);

        // Switching to a conversation belonging to Beta while in single-project mode updates the focused project to Beta.
        ui.syncFocusedProjectToActiveProject(beta);
        expect(ui.focusedProjectId).to.equal(beta.id);
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-current')?.textContent).to.equal('Beta');

        // Clicking "Projects" in the breadcrumb returns to all projects cleanly collapsed.
        (listHost.querySelector('.qaap-sidebar-projects-breadcrumb-root') as HTMLButtonElement).click();
        expect(ui.focusedProjectId).to.equal(undefined);
        // While viewing all projects, syncing to an active conversation does not force single-project mode.
        ui.syncFocusedProjectToActiveProject(alpha);
        expect(ui.focusedProjectId).to.equal(undefined);
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-root')).to.equal(null);
        const restoredGroups = [...listHost.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-group')];
        expect(restoredGroups).to.have.length(2);
        expect(restoredGroups.every(g => g.classList.contains('theia-mod-collapsed'))).to.equal(true);

        // Clicking Alpha's folder/name row also drills into Alpha, and survives a catalog id refresh via URI fallback.
        const alphaWithUri = { ...alpha, uri: { toString: () => 'file:///workspace/alpha' } } as MobileProjectEntry;
        host.projects = [alphaWithUri, beta];
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        const alphaRow = listHost.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-row') as HTMLButtonElement;
        alphaRow.click();
        expect(ui.focusedProjectId).to.equal(alpha.id);
        host.projects = [{ ...alphaWithUri, id: 'github:org/alpha' }, beta];
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(ui.focusedProjectId).to.equal('github:org/alpha');
        expect(listHost.querySelector('.qaap-sidebar-projects-breadcrumb-current')?.textContent).to.equal('Alpha Very Long Project Name');
    });

    it('targets the focused single project for New task and renders collapsible paginated Settled drawer only in single-project mode', () => {
        const alpha = { id: 'p-alpha', name: 'Alpha', status: 'working', isCurrent: true } as MobileProjectEntry;
        const beta = { id: 'p-beta', name: 'Beta', status: 'idle', isCurrent: false } as MobileProjectEntry;
        const betaActive = [{
            id: 'beta-live-0',
            cwd: '/workspace/beta',
            agentId: 'codex',
            title: 'Beta live task',
            status: 'idle',
            createdAt: 5000,
            updatedAt: 5000,
            messageCount: 1,
        }];
        const betaSettled = Array.from({ length: 15 }, (_, i) => ({
            id: `beta-settled-${i}`,
            cwd: '/workspace/beta',
            agentId: 'codex',
            title: `Beta settled ${i}`,
            status: 'idle',
            paused: true,
            createdAt: 1000 + i,
            updatedAt: 2000 + i,
            messageCount: 1,
        }));
        const host = {
            projects: [alpha, beta],
            query: '',
            transcriptOpenSummaryId: undefined,
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            sessionsSidebarAccordionDefaultsApplied: true,
            agentsHubSelectedProjectId: alpha.id,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
                toggleCardMenu: () => undefined,
            },
            conversationIndexUi: {
                conversationsForProject: (p: MobileProjectEntry) => p.id === beta.id ? [...betaActive, ...betaSettled] : [],
                compareConversationOrder: (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (s: { id: string; title: string }) => ({ id: s.id, title: s.title, status: 'idle' }),
                isConversationUnread: () => false,
                resolveConversationFlags: (s: { paused?: boolean }) => ({ priority: false, paused: !!s.paused }),
                countRunningTasks: () => 0,
            },
            projectRowsUi: {
                createTaskItem: (_p: MobileProjectEntry, task: { id: string; title: string }) => {
                    const el = document.createElement('div');
                    el.className = 'theia-mobile-projects-task-row';
                    el.dataset.qaapConversationId = task.id;
                    el.textContent = task.title;
                    return el;
                },
            },
            compareChatInboxProjectOrder: (a: MobileProjectEntry, b: MobileProjectEntry) => a.name.localeCompare(b.name),
            resolveHomePinnedProject: () => alpha,
            hubQueryUi: {
                projectsForCurrentHubList: () => [alpha, beta],
                conversationMatchesQuery: () => true,
            },
            sessionsSidebar: {
                refreshList: () => undefined,
                getScrollElement: () => document.createElement('div'),
                hideForMobileOverlay: () => undefined,
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;

        const listHost = document.createElement('div');
        // All-projects view: New task resolves current/selected Alpha, and Settled drawer is NOT rendered.
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(ui.resolveWorkHubSessionsSidebarProject()?.id).to.equal(alpha.id);
        expect(listHost.querySelector('.qaap-sidebar-settled-section')).to.equal(null);

        // Focus Beta: New task now targets Beta even though Alpha is isCurrent & agentsHubSelectedProjectId.
        ui.openSessionsSidebarProjectFocus(beta);
        expect(ui.resolveWorkHubSessionsSidebarProject()?.id).to.equal(beta.id);

        // Collapsed Settled drawer shows label + 15 count, 0 settled rows rendered yet.
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        const toggle = listHost.querySelector('.qaap-sidebar-settled-toggle') as HTMLButtonElement;
        expect(toggle).to.not.equal(null);
        expect(toggle.getAttribute('aria-expanded')).to.equal('false');
        expect(listHost.querySelector('.qaap-sidebar-settled-count')?.textContent).to.equal('15');
        expect(listHost.querySelector('.qaap-sidebar-settled-list')).to.equal(null);

        // Expanding Settled shows the first 10 rows and "Show 5 more".
        toggle.click();
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelector('.qaap-sidebar-settled-toggle')?.getAttribute('aria-expanded')).to.equal('true');
        expect(listHost.querySelectorAll('.qaap-sidebar-settled-list .theia-mobile-projects-task-row')).to.have.length(10);
        const showMore = listHost.querySelector('.qaap-sidebar-settled-show-more') as HTMLButtonElement;
        expect(showMore?.textContent).to.include('Show 5 more');

        // Clicking "Show 5 more" reveals all 15 settled rows and hides the button.
        showMore.click();
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelectorAll('.qaap-sidebar-settled-list .theia-mobile-projects-task-row')).to.have.length(15);
        expect(listHost.querySelector('.qaap-sidebar-settled-show-more')).to.equal(null);

        // Switching to Alpha resets Settled drawer state and still shows the pinned Settled bar with 0 count.
        ui.openSessionsSidebarProjectFocus(alpha);
        expect(ui.focusedProjectSettledExpanded).to.equal(false);
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelector('.qaap-sidebar-settled-section')).to.not.equal(null);
        expect(listHost.querySelector('.qaap-sidebar-settled-count')?.textContent).to.equal('0');
        (listHost.querySelector('.qaap-sidebar-settled-toggle') as HTMLButtonElement).click();
        listHost.replaceChildren();
        ui.renderWorkHubSessionsSidebarList(listHost);
        expect(listHost.querySelector('.qaap-sidebar-settled-empty')?.textContent).to.equal('No settled sessions yet');
    });

    it('Avatar menu Settings dismisses Automations/Plugins/Issues/PR detail and preserves desktop sidebar', () => {
        const previousRaf = (global as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
        (global as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = (cb: FrameRequestCallback): number => {
            cb(0);
            return 0;
        };
        const calls: string[] = [];
        const anchor = document.createElement('button');
        document.body.append(anchor);
        try {
            const host = {
                commands: {
                    getCommand: () => ({ id: 'qaap.workHub.openSettings' }),
                    isEnabled: () => true,
                    executeCommand: async (id: string) => { calls.push(`cmd:${id}`); },
                },
                closeAutomationsPage: () => { calls.push('closeAutomations'); },
                closeIssuesPage: () => { calls.push('closeIssues'); },
                closePullRequestDetail: () => { calls.push('closePR'); },
                sessionsSidebar: {
                    hide: () => { calls.push('hide'); },
                    hideForMobileOverlay: () => { calls.push('hideForMobileOverlay'); },
                },
                runCatalogAction: async () => undefined,
            } as unknown as MobileProjectsSessionsSidebarHost;
            const ui = new MobileProjectsSessionsSidebarUi(host);
            ui.onSessionsSidebarAccountClick(anchor);

            const settingsItem = [...document.querySelectorAll<HTMLButtonElement>('.theia-qaap-account-menu-item')]
                .find(btn => btn.textContent?.trim() === 'Settings');
            expect(settingsItem).to.not.equal(undefined);
            settingsItem!.click();

            expect(calls).to.include('closeAutomations');
            expect(calls).to.include('closeIssues');
            expect(calls).to.include('closePR');
            expect(calls).to.include('cmd:qaap.workHub.openSettings');
            expect(calls).to.include('hideForMobileOverlay');
            expect(calls).to.not.include('hide');
        } finally {
            anchor.remove();
            if (previousRaf) {
                (global as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = previousRaf;
            } else {
                delete (global as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
            }
        }
    });

    it('sidebar search opens unified search dialog, toggles on second click, and dismisses center pages when opening a chat', async () => {
        const calls: string[] = [];
        const project = { id: 'p-1', name: 'DOMINIQ' } as MobileProjectEntry;
        const summary = {
            id: 'c-1',
            cwd: '/workspace/DOMINIQ',
            agentId: 'codex',
            title: 'Test search chat',
            status: 'idle',
            createdAt: 1,
            updatedAt: 100,
            messageCount: 1,
        };
        const host = {
            projects: [project],
            commands: { getCommand: () => undefined, isVisible: () => false, executeCommand: async () => undefined },
            conversationIndexUi: {
                conversationsForProject: () => [summary],
            },
            closeAutomationsPage: () => { calls.push('closeAutomations'); },
            closeIssuesPage: () => { calls.push('closeIssues'); },
            closePullRequestDetail: () => { calls.push('closePR'); },
            openConversationSummary: async () => { calls.push('openConversation'); },
            sessionsSidebar: {
                node: document.createElement('aside'),
                hideForMobileOverlay: () => { calls.push('hideForMobileOverlay'); },
                hide: () => { calls.push('hide'); },
            },
        } as unknown as MobileProjectsSessionsSidebarHost;
        const ui = new MobileProjectsSessionsSidebarUi(host);

        await ui.openSessionsSidebarSearch();
        expect(document.querySelector('.theia-mobile-work-hub-unified-search')).to.not.equal(null);

        // Second call toggles it closed.
        await ui.openSessionsSidebarSearch();
        expect(document.querySelector('.theia-mobile-work-hub-unified-search')).to.equal(null);

        // Opening again and picking a chat closes active center pages without collapsing desktop sidebar.
        await ui.openSessionsSidebarSearch();
        const resultBtn = document.querySelector<HTMLButtonElement>('.theia-mobile-work-hub-unified-search-result');
        expect(resultBtn).to.not.equal(null);
        resultBtn!.click();

        expect(calls).to.deep.equal(['closeAutomations', 'closeIssues', 'closePR', 'hideForMobileOverlay', 'openConversation']);
    });

    it('sidebar subscriptions do not pin documents past DOCUMENT_CACHE_LIMIT, avoid initial refresh loop, and clean up buckets on dispose', () => {
        const threadStore = new QaapThreadStore();
        const onDidChangeEmitter = new Emitter<void>();
        const project = {
            id: 'ws:file:///workspace/demo',
            name: 'demo',
            uri: { toString: () => 'file:///workspace/demo', path: { toString: () => '/workspace/demo' } },
            status: 'working',
            color: '#3B6FA0',
            isCurrent: true,
        } as unknown as MobileProjectEntry;
        const summaries: QaapAgentConversationSummaryDTO[] = [];
        for (let i = 0; i < 60; i++) {
            const entry: QaapAgentConversationSummaryDTO = {
                id: `conv-${i}`,
                cwd: '/workspace/demo',
                agentId: 'qaiq',
                title: `Task ${i}`,
                status: 'idle',
                createdAt: i + 1,
                updatedAt: i + 1,
                messageCount: 1,
                lastMessagePreview: `preview-${i}`,
                source: 'qaap-agent',
            };
            summaries.push(entry);
            threadStore.upsertSummary(entry);
        }

        let scheduledRefreshes = 0;
        let bindCalls = 0;
        const host = {
            projects: [project],
            query: '',
            transcriptOpenSummaryId: 'conv-0',
            sessionsSidebarExpandedProjectIds: new Set<string>([project.id]),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>([[project.id, 60]]),
            sessionsSidebarAccordionDefaultsApplied: true,
            conversationIndexUi: {
                conversationsForProject: () => summaries,
                compareConversationOrder: (a: QaapAgentConversationSummaryDTO, b: QaapAgentConversationSummaryDTO) => b.updatedAt - a.updatedAt,
                countRunningTasks: () => 0,
                countFailedTasks: () => 0,
                resolveConversationFlags: () => ({ priority: false, paused: false }),
                summaryToTaskView: (s: QaapAgentConversationSummaryDTO) => ({ id: s.id, title: s.title, status: s.status }),
                activeInfoForProject: () => undefined,
            },
            hubQueryUi: {
                conversationMatchesQuery: () => true,
                projectsForCurrentHubList: () => [project],
            },
            projectRowsUi: {
                createTaskItem: (_project: MobileProjectEntry, _task: unknown, _active: unknown, s: QaapAgentConversationSummaryDTO) => {
                    const row = document.createElement('div');
                    row.dataset.qaapConversationId = s.id;
                    return row;
                },
            },
            compareChatInboxProjectOrder: () => 0,
            cardMenuUi: {
                buildProjectOptionsMenu: () => document.createElement('div'),
            },
            delegate: {
                onProjectOpenInIde: undefined,
            },
            projectsService: {
                getProjectCwd: () => '/workspace/demo',
                resolveCurrentWorkspaceProject: () => project,
                peekCachedProjects: () => [project],
            },
            conversations: {
                prefetchDocuments: () => undefined,
                onDidChange: onDidChangeEmitter.event,
                threadStore,
            },
            sessionsSidebar: {
                isVisible: () => true,
                hideForMobileOverlay: () => undefined,
                scheduleRefreshList: () => { scheduledRefreshes++; },
            },
        } as unknown as MobileProjectsSessionsSidebarHost;

        const ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        const originalBind = ui.bindSessionsSidebarThreadStoreSubscriptions.bind(ui);
        ui.bindSessionsSidebarThreadStoreSubscriptions = (): void => {
            bindCalls++;
            originalBind();
        };

        const hostEl = document.createElement('div');
        renderWorkHubSessionsSidebarListExtracted(ui as unknown as MobileProjectsSessionsSidebarUiContext, hostEl);

        // Render binds subscriptions once (not twice) and triggers zero redundant initial refreshes.
        expect(bindCalls).to.equal(1);
        expect(scheduledRefreshes).to.equal(0);

        // Active transcript viewer pins conv-0; all 60 sidebar rows have summary-only subscriptions.
        const openTranscriptDispose = threadStore.subscribe(
            () => undefined,
            snapshot => snapshot.document,
            'conv-0',
        );

        for (let i = 0; i < 60; i++) {
            const doc: QaapAgentConversationDTO = {
                id: `conv-${i}`,
                cwd: '/workspace/demo',
                agentId: 'qaiq',
                title: `Task ${i}`,
                status: 'idle',
                createdAt: i + 1,
                updatedAt: i + 1,
                messages: [{ id: `m-${i}`, role: 'agent', content: `doc-${i}`, createdAt: i + 1 }],
            };
            threadStore.setDocument(doc);
        }

        const internalDocs = (threadStore as unknown as { documents: Map<string, QaapAgentConversationDTO> }).documents;
        const internalBuckets = (threadStore as unknown as { threadSubscribers: Map<string, Set<unknown>> }).threadSubscribers;
        expect(internalDocs.size).to.equal(16);
        expect(threadStore.getDocument('conv-0')).to.not.equal(undefined);
        expect(threadStore.getDocument('conv-1')).to.equal(undefined);

        // Live summary status/preview updates still refresh the sidebar.
        threadStore.upsertSummary({
            ...summaries[10],
            status: 'streaming',
            lastMessagePreview: 'working now',
            updatedAt: 999,
        });
        expect(scheduledRefreshes).to.equal(1);

        // Disposing sidebar + open transcript subscriptions leaves zero empty buckets in threadSubscribers.
        ui.sessionsSidebarThreadStoreDispose.dispose();
        openTranscriptDispose.dispose();
        expect(internalBuckets.size).to.equal(0);

        // Re-binding directly when hidden disposes cleanly and leaves zero subscriptions.
        ui.sessionsSidebarThreadStoreDispose = Disposable.NULL;
        bindSessionsSidebarThreadStoreSubscriptionsExtracted({
            ...ui,
            isWorkHubSessionsSidebarVisible: () => false,
            host,
        } as unknown as MobileProjectsSessionsSidebarUiContext);
        expect(internalBuckets.size).to.equal(0);
        onDidChangeEmitter.dispose();
    });

});
