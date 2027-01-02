// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
const disableJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsConversationIndexUi } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui';
import { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import { findConversationsForProjectExtracted } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations-render';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsSessionsSidebarUi, type MobileProjectsSessionsSidebarHost } from './mobile-projects-sessions-sidebar-ui';
import { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import { collectSidebarThreads } from './qaap-sidebar-threads';
disableJSDOM();

type Summary = QaapAgentConversationSummaryDTO;

/** A small seeded generator, so that the generated accounts are the same on every run. */
function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

const PROJECTS: MobileProjectEntry[] = [
    project('web', 'web', 'acme'),
    project('api', 'api', 'acme'),
    // Same name, another owner and another clone: two cards, never merged.
    { ...project('api-b', 'api', 'other'), cwd: '/q/api' } as MobileProjectEntry,
    project('empty', 'empty', 'acme'),
];

function project(id: string, name: string, owner: string): MobileProjectEntry {
    return {
        id, name, status: 'idle', cwd: `/p/${id}`,
        github: { owner, name, fullName: `${owner}/${name}`, private: false },
    } as unknown as MobileProjectEntry;
}

/** Generated accounts: threads, helpers in worktrees, subagents, archived and pinned conversations, same names. */
function generate(seed: number, count: number): Summary[] {
    const next = random(seed);
    const out: Summary[] = [];
    const cwds = ['/p/web', '/p/api', '/q/api', '/tmp/wt/a', '/tmp/wt/b'];
    for (let i = 0; i < count; i++) {
        const cwd = cwds[Math.floor(next() * cwds.length)];
        const id = `c${i}`;
        const roll = next();
        out.push({
            id, title: `title ${Math.floor(next() * 5)}`, cwd, agentId: 'codex',
            status: roll < 0.1 ? 'streaming' : roll < 0.3 ? 'failed' : 'idle',
            createdAt: Math.floor(next() * 1000), updatedAt: Math.floor(next() * 1000) + 1,
            messageCount: 1 + Math.floor(next() * 4),
            archived: next() < 0.1 || undefined,
            parallelBaseCwd: cwd.startsWith('/tmp/wt') ? '/p/web' : undefined,
            parentConversationId: i > 0 && next() < 0.2 ? `c${Math.floor(next() * i)}` : undefined,
            openedFromId: i > 0 && next() < 0.15 ? `c${Math.floor(next() * i)}` : undefined,
            priority: next() < 0.1 || undefined,
        } as unknown as Summary);
    }
    return out;
}

describe('Project lookup scope of one sidebar refresh', () => {

    let disable: () => void;
    before(() => {
        disable = enableJSDOM();
        FrontendApplicationConfigProvider.set({ applicationName: 'Qaap' });
        (window as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame = cb => setTimeout(cb, 0) as unknown as number;
    });
    after(() => disable());

    let store: QaapThreadStore;
    let flags: MobileProjectsConversationFlags;
    let index: MobileProjectsConversationIndexUi;
    let builds: number;
    let indexHost: Record<string, unknown>;
    let ui: MobileProjectsSessionsSidebarUi;
    let pinned: Set<string>;

    /** Counts how many times a project's conversations are built (the work the scope is meant to do once). */
    const countBuilds = (): void => {
        const target = index as unknown as { buildConversationsForProjectIncludingArchived: (p: MobileProjectEntry) => Summary[] };
        const original = target.buildConversationsForProjectIncludingArchived.bind(index);
        target.buildConversationsForProjectIncludingArchived = (p: MobileProjectEntry) => { builds++; return original(p); };
    };

    const seed = (summaries: Summary[]): void => {
        store = new QaapThreadStore();
        const byCwd = new Map<string, Summary[]>();
        for (const summary of summaries) {
            byCwd.set(summary.cwd, [...byCwd.get(summary.cwd) ?? [], summary]);
        }
        store.applySummarySnapshot([...byCwd].map(([cwd, group]) => ({ cwd, conversations: group })) as never);
        const conversations = {
            threadStore: store,
            getConversationsForCwd: (cwd: string) => store.getSummariesForCwd(cwd),
            findConversationsForProject: (p: MobileProjectEntry) => findConversationsForProjectExtracted({ threadStore: store } as never, p),
            prefetchDocuments: () => undefined,
            onDidChange: () => ({ dispose: () => undefined }),
        };
        indexHost = {
            chatService: undefined,
            conversationFlags: flags,
            preparedCwdByProjectId: new Map<string, string>(),
            projectsService: { getProjectCwd: (p: MobileProjectEntry) => (p as unknown as { cwd: string }).cwd },
            conversations,
            activeTasks: undefined,
            chatServiceSessionSummariesByProjectId: new Map<string, Summary[]>(),
            chatServiceSummariesUi: { isChatSessionWorking: () => false, isChatSessionWaitingForInput: () => false },
        };
        index = new MobileProjectsConversationIndexUi(indexHost as never);
        builds = 0;
        countBuilds();
    };

    beforeEach(() => {
        window.localStorage.clear();
        flags = new MobileProjectsConversationFlags();
        pinned = new Set();
        seed([]);
        const host = {
            projects: PROJECTS,
            query: '',
            sessionsSidebarExpandedProjectIds: new Set(PROJECTS.map(p => p.id)),
            sessionsSidebarVisibleConversationCountByProjectId: new Map<string, number>(),
            get conversations(): { prefetchDocuments: () => void; threadStore: QaapThreadStore } { return { prefetchDocuments: () => undefined, threadStore: store }; },
            projectsService: indexHost.projectsService,
            cardMenuUi: { buildProjectOptionsMenu: () => document.createElement('div') },
            get conversationIndexUi(): MobileProjectsConversationIndexUi { return index; },
            projectRowsUi: {
                createTaskItem: (p: MobileProjectEntry, task: { id: string; title: string }) => {
                    const row = document.createElement('div');
                    row.className = 'theia-mobile-projects-task-row';
                    row.dataset.qaapConversationId = task.id;
                    row.dataset.project = p.id;
                    row.innerHTML = '<button class="theia-mobile-projects-task-item"><span class="theia-mobile-projects-task-title"></span></button>';
                    return row;
                },
            },
            compareChatInboxProjectOrder: () => 0,
            resolveHomePinnedProject: () => undefined,
            hubQueryUi: { projectsForCurrentHubList: () => PROJECTS, conversationMatchesQuery: () => true },
            sessionsSidebar: { isVisible: () => false, refreshList: () => undefined, getScrollElement: () => undefined, hideForMobileOverlay: () => undefined },
        } as unknown as MobileProjectsSessionsSidebarHost;
        ui = new MobileProjectsSessionsSidebarUi(host);
        ui.readQaapSignedIn = () => true;
        ui.seedSessionsSidebarProjectsForPaint = () => undefined;
        ui.isSessionsSidebarPinnedConversation = summary => pinned.has(summary.id);
    });

    /** Renders the whole sidebar list, as a refresh does. */
    const renderList = (): string => {
        const list = document.createElement('div');
        ui.renderWorkHubSessionsSidebarList(list);
        return list.innerHTML;
    };

    it('draws the same DOM with and without the scope, over generated accounts', () => {
        for (const accountSeed of [1, 7, 42]) {
            seed(generate(accountSeed, 80));
            const plain = renderList();
            expect(plain, `account ${accountSeed} draws rows`).to.contain('theia-mobile-projects-task-row');
            const scoped = index.runInProjectLookupScope(() => renderList());
            expect(scoped, `account ${accountSeed}`).to.equal(plain);
            // The same after a write: the scope must not keep what was read before it.
            store.upsertSummary({ ...generate(accountSeed, 80)[3], archived: true, title: 'changed' } as Summary);
            expect(index.runInProjectLookupScope(() => renderList()), `account ${accountSeed} after a write`).to.equal(renderList());
        }
    });

    it('builds each project once per scope, and once per call outside it', () => {
        seed(generate(3, 120));
        builds = 0;
        index.runInProjectLookupScope(() => renderList());
        const inside = builds;
        expect(inside).to.be.at.most(PROJECTS.length);
        builds = 0;
        renderList();
        renderList();
        expect(builds).to.be.greaterThan(inside);
    });

    it('sees nothing cached once the scope has returned, and after a microtask', async () => {
        seed(generate(5, 30));
        const web = PROJECTS[0];
        index.runInProjectLookupScope(() => index.conversationsForProject(web));
        builds = 0;
        index.conversationsForProject(web);
        expect(builds).to.equal(1);
        await Promise.resolve();
        builds = 0;
        index.conversationsForProject(web);
        expect(builds).to.equal(1);
        expect((index as unknown as { projectLookupScope?: unknown }).projectLookupScope).to.equal(undefined);
    });

    it('ends the scope when the run throws', () => {
        seed(generate(9, 20));
        expect(() => index.runInProjectLookupScope(() => { index.conversationsForProject(PROJECTS[0]); throw new Error('mid-refresh'); })).to.throw('mid-refresh');
        expect((index as unknown as { projectLookupScope?: unknown }).projectLookupScope).to.equal(undefined);
        builds = 0;
        index.conversationsForProject(PROJECTS[0]);
        expect(builds).to.equal(1);
    });

    it('shares the scope of the call around a nested one', () => {
        seed(generate(11, 20));
        builds = 0;
        index.runInProjectLookupScope(() => {
            index.conversationsForProject(PROJECTS[1]);
            index.runInProjectLookupScope(() => index.conversationsForProject(PROJECTS[1]));
            expect((index as unknown as { projectLookupScope?: unknown }).projectLookupScope).to.not.equal(undefined);
            index.conversationsForProject(PROJECTS[1]);
        });
        expect(builds).to.equal(1);
    });

    it('sees a write to the store made during the scope', () => {
        seed([{ id: 'x', title: 'x', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1 } as Summary]);
        const web = PROJECTS[0];
        index.runInProjectLookupScope(() => {
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['x']);
            store.upsertSummary({ id: 'y', title: 'y', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 2, updatedAt: 2, messageCount: 1 } as Summary);
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['y', 'x']);
            store.upsertSummary({ id: 'x', title: 'x', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1, archived: true } as Summary);
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['y']);
        });
    });

    it('sees a flag change made during the scope', () => {
        seed([
            { id: 'a', title: 'a', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 5, messageCount: 1, source: 'theia-chat' } as unknown as Summary,
            { id: 'b', title: 'b', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 9, messageCount: 1, source: 'theia-chat' } as unknown as Summary,
        ]);
        (indexHost.chatServiceSessionSummariesByProjectId as Map<string, Summary[]>).clear();
        const web = PROJECTS[0];
        index.runInProjectLookupScope(() => {
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['b', 'a']);
            flags.set('a', { priority: true });
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['a', 'b']);
        });
    });

    it('sees a new prepared cwd or chat session list set during the scope', () => {
        seed([{ id: 'x', title: 'x', cwd: '/p/api', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1 } as Summary]);
        const web = PROJECTS[0];
        index.runInProjectLookupScope(() => {
            expect(index.conversationsForProject(web)).to.deep.equal([]);
            (indexHost.preparedCwdByProjectId as Map<string, string>).set('web', '/p/api');
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['x']);
            (indexHost.chatServiceSessionSummariesByProjectId as Map<string, Summary[]>).set('web', [
                { id: 'chat', title: 'chat', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 0, updatedAt: 0, messageCount: 0 } as Summary,
            ]);
            expect(index.conversationsForProject(web).map(s => s.id)).to.deep.equal(['x', 'chat']);
        });
    });

    it('returns a copy, so a caller that sorts or splices does not change the next lookup', () => {
        seed(generate(13, 40));
        index.runInProjectLookupScope(() => {
            const first = index.conversationsForProject(PROJECTS[0]);
            const expected = [...first];
            first.reverse();
            first.splice(0, 1);
            expect(index.conversationsForProject(PROJECTS[0])).to.deep.equal(expected);
        });
    });

    it('the sidebar refresh runs its list inside the scope, once per refresh', () => {
        const calls: string[] = [];
        let inside = false;
        const delegate = {
            renderSessionList: () => { calls.push(inside ? 'render:inside' : 'render:outside'); },
            runInRefreshScope: <T>(run: () => T): T => {
                calls.push('scope:open');
                inside = true;
                try { return run(); } finally { inside = false; calls.push('scope:close'); }
            },
        };
        const sidebar = new MobileWorkHubSessionsSidebar(delegate as never);
        sidebar.refreshList({ force: true });
        expect(calls).to.deep.equal(['scope:open', 'render:inside', 'scope:close']);
    });

    it('a no-threads answer is cached for one render and dropped when a summary is written', () => {
        seed([{ id: 'plain', title: 'plain', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1 } as Summary]);
        const ctx = ui as unknown as Parameters<typeof collectSidebarThreads>[0];
        const first = collectSidebarThreads(ctx);
        expect(collectSidebarThreads(ctx)).to.equal(first);
        expect(first.isNested('plain')).to.equal(false);
        store.upsertSummary({
            id: 'thread', title: 'thread', cwd: '/p/web', agentId: 'codex', status: 'idle', createdAt: 2, updatedAt: 2, messageCount: 1, openedFromId: 'plain',
        } as Summary);
        const after = collectSidebarThreads(ctx);
        expect(after).to.not.equal(first);
        expect(after.under('plain').map(s => s.id)).to.deep.equal(['thread']);
    });
});
