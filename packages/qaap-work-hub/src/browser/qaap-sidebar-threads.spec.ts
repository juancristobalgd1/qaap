// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsSessionsSidebarUi, type MobileProjectsSessionsSidebarHost } from './mobile-projects-sessions-sidebar-ui';
import { collectSidebarThreads } from './qaap-sidebar-threads';
disableJSDOM();

type Summary = QaapAgentConversationSummaryDTO;

describe('Threads in the sidebar', () => {

    let disable: () => void;
    before(() => { disable = enableJSDOM(); });
    after(() => disable());

    const web = { id: 'web', name: 'web', status: 'idle', isCurrent: true } as MobileProjectEntry;
    const api = { id: 'api', name: 'api', status: 'idle' } as MobileProjectEntry;
    let conversations: Summary[];
    let ui: MobileProjectsSessionsSidebarUi;
    let pinned: Set<string>;
    let paused: Set<string>;
    let refreshed: number;
    let host: MobileProjectsSessionsSidebarHost;

    const add = (id: string, project: string, updatedAt: number, extra: Partial<Summary> = {}): void => {
        conversations.push({ id, title: id, cwd: `/p/${project}`, agentId: 'codex', status: 'idle', createdAt: 0, updatedAt, messageCount: 1, ...extra } as Summary);
    };

    beforeEach(() => {
        window.localStorage.clear();
        conversations = [];
        pinned = new Set();
        paused = new Set();
        refreshed = 0;
        host = {
            projects: [web, api],
            query: '',
            sessionsSidebarExpandedProjectIds: new Set<string>(),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            conversations: { prefetchDocuments: () => undefined, threadStore: { listAllSummaries: () => conversations } },
            projectsService: { getProjectCwd: () => undefined },
            cardMenuUi: { buildProjectOptionsMenu: () => document.createElement('div') },
            conversationIndexUi: {
                conversationsForProject: (project: MobileProjectEntry) => conversations.filter(summary => summary.cwd === `/p/${project.id}` && !summary.archived),
                compareConversationOrder: (left: Summary, right: Summary) => right.updatedAt - left.updatedAt,
                activeInfoForProject: () => undefined,
                summaryToTaskView: (summary: Summary) => ({ id: summary.id, title: summary.title, state: 'idle' }),
                isConversationUnread: () => false,
                resolveConversationFlags: (summary: Summary) => ({ priority: pinned.has(summary.id), paused: paused.has(summary.id) }),
                countRunningTasks: () => 0,
            },
            projectRowsUi: {
                createTaskItem: (project: MobileProjectEntry, task: { id: string; title: string }) => {
                    const row = document.createElement('div');
                    row.className = 'theia-mobile-projects-task-row';
                    row.dataset.qaapConversationId = task.id;
                    row.dataset.project = project.id;
                    row.innerHTML = '<button class="theia-mobile-projects-task-item"><span class="theia-mobile-projects-task-title"></span></button>';
                    return row;
                },
            },
            compareChatInboxProjectOrder: () => 0,
            resolveHomePinnedProject: () => undefined,
            hubQueryUi: { projectsForCurrentHubList: () => [web, api], conversationMatchesQuery: (summary: Summary, query: string) => summary.title.includes(query) },
            sessionsSidebar: { isVisible: () => false, refreshList: () => { refreshed++; }, getScrollElement: () => undefined, hideForMobileOverlay: () => undefined },
        } as unknown as MobileProjectsSessionsSidebarHost;
        ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        ui.seedSessionsSidebarProjectsForPaint = () => undefined;
        ui.isSessionsSidebarPinnedConversation = summary => pinned.has(summary.id);
        add('chat', 'web', 1);
        add('other', 'web', 9);
        add('here', 'web', 5, { openedFromId: 'chat' });
        add('there', 'api', 7, { openedFromId: 'chat' });
        add('own', 'api', 3);
    });

    /** The rows of one project's view, and that the rows drawn and the ones tracked for live updates are the same. */
    const rows = async (project: MobileProjectEntry): Promise<HTMLElement[]> => {
        await Promise.resolve();
        ui.openSessionsSidebarProjectFocus(project);
        const list = document.createElement('div');
        ui.renderWorkHubSessionsSidebarList(list);
        const drawn = [...list.querySelectorAll<HTMLElement>('.theia-mobile-projects-task-row')];
        expect(drawn.map(row => row.dataset.qaapConversationId)).to.deep.equal(ui.collectSessionsSidebarConversationEntries().map(entry => entry.summary.id));
        return drawn;
    };
    const ids = async (project: MobileProjectEntry): Promise<string[]> => (await rows(project)).map(row => row.dataset.qaapConversationId!);

    it('lists each thread once, under the chat that opened it, also when it works in another project', async () => {
        const drawn = await rows(web);
        expect(drawn.map(row => row.dataset.qaapConversationId)).to.deep.equal(['other', 'chat', 'there', 'here']);
        expect(drawn.map(row => row.classList.contains('theia-mod-thread'))).to.deep.equal([false, false, true, true]);
        // Opened in its own project, and the row says which one when it is not the chat's.
        expect(drawn[2].dataset.project).to.equal('api');
        expect(drawn.map(row => row.querySelector('.theia-mobile-projects-task-side-badge')?.textContent)).to.deep.equal([undefined, undefined, 'api', undefined]);
        expect(await ids(api)).to.deep.equal(['own']);
    });

    it('folds the threads of a chat, and remembers it', async () => {
        const toggle = (await rows(web))[1].querySelector<HTMLElement>('.qaap-sidebar-threads-toggle')!;
        expect(toggle.getAttribute('aria-expanded')).to.equal('true');
        const before = refreshed;
        toggle.click();
        expect(refreshed).to.be.greaterThan(before);
        const folded = await rows(web);
        expect(folded.map(row => row.dataset.qaapConversationId)).to.deep.equal(['other', 'chat']);
        folded[1].querySelector<HTMLElement>('.qaap-sidebar-threads-toggle')!.click();
        expect(await ids(web)).to.deep.equal(['other', 'chat', 'there', 'here']);
    });

    it('never loses a thread: it is in its own project when its chat is not in the list', async () => {
        paused.add('chat');
        expect(await ids(api)).to.deep.equal(['there', 'own']);
        paused.clear();
        conversations[0] = { ...conversations[0], archived: true };
        expect(await ids(api)).to.deep.equal(['there', 'own']);
        conversations.shift();
        expect(await ids(api)).to.deep.equal(['there', 'own']);
        add('chat', 'gone', 1);
        expect(await ids(web)).to.deep.equal(['other', 'here']);
    });

    it('leaves a thread the user pinned where pinned tasks go, and puts the threads of a thread under the first chat', async () => {
        pinned.add('there');
        expect(await ids(api)).to.deep.equal(['there', 'own']);
        pinned.clear();
        add('deeper', 'api', 8, { openedFromId: 'there' });
        expect(await ids(web)).to.deep.equal(['other', 'chat', 'deeper', 'there', 'here']);
        expect(collectSidebarThreads(ui).listedIn('deeper')).to.equal(web);
    });

    it('puts the copies of a chat and the parts of its plan under it too', async () => {
        add('copy', 'web', 6, { forkedFromId: 'chat', worktreeBranch: 'b' });
        add('part', 'web', 4, { parentConversationId: 'chat', taskPlanSubtaskId: 's' });
        add('another strategy', 'web', 2, { forkedFromId: 'chat' });
        expect(await ids(web)).to.deep.equal(['other', 'another strategy', 'chat', 'there', 'copy', 'here', 'part']);
    });

    it('leaves the subagents to their chat, except the one that is open, and never loses one', async () => {
        add('subagent', 'web', 6, { parentConversationId: 'other' });
        expect(await ids(web)).to.deep.equal(['other', 'chat', 'there', 'here']);
        host.transcriptOpenSummaryId = 'subagent';
        expect(await ids(web)).to.deep.equal(['other', 'subagent', 'chat', 'there', 'here']);
        host.transcriptOpenSummaryId = undefined;
        paused.add('other');
        expect(await ids(web)).to.deep.equal(['subagent', 'chat', 'there', 'here']);
    });

    it('finds a thread by its own name', async () => {
        host.query = 'there';
        expect(await ids(api)).to.deep.equal(['there']);
    });
});
