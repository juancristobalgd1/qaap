// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    archivedConversationFallbackProject,
    collectArchivedSidebarEntries,
    formatArchivedRelativeTime,
    listArchivedConversations,
    shouldShowArchivedFilterItem,
} from './mobile-projects-sessions-sidebar-archived';

interface TestSummary {
    readonly id: string;
    readonly archived?: boolean;
    readonly updatedAt: number;
}

describe('mobile-projects-sessions-sidebar-archived', () => {

    describe('listArchivedConversations', () => {

        it('keeps only archived summaries', () => {
            const result = listArchivedConversations<TestSummary>([
                { id: 'a', updatedAt: 1 },
                { id: 'b', archived: true, updatedAt: 2 },
                { id: 'c', archived: false, updatedAt: 3 },
            ]);
            expect(result.map(s => s.id)).to.deep.equal(['b']);
        });

        it('dedupes by id keeping the first occurrence', () => {
            const result = listArchivedConversations<TestSummary>([
                { id: 'x', archived: true, updatedAt: 1 },
                { id: 'x', archived: true, updatedAt: 9 },
            ]);
            expect(result).to.have.length(1);
            expect(result[0].updatedAt).to.equal(1);
        });

        it('sorts by updatedAt descending', () => {
            const result = listArchivedConversations<TestSummary>([
                { id: 'old', archived: true, updatedAt: 10 },
                { id: 'new', archived: true, updatedAt: 30 },
                { id: 'mid', archived: true, updatedAt: 20 },
            ]);
            expect(result.map(s => s.id)).to.deep.equal(['new', 'mid', 'old']);
        });

        it('returns an empty list when nothing is archived', () => {
            expect(listArchivedConversations<TestSummary>([{ id: 'a', updatedAt: 1 }])).to.deep.equal([]);
        });
    });

    describe('shouldShowArchivedFilterItem', () => {

        it('shows the item only when at least one conversation is archived', () => {
            expect(shouldShowArchivedFilterItem(0)).to.equal(false);
            expect(shouldShowArchivedFilterItem(1)).to.equal(true);
            expect(shouldShowArchivedFilterItem(7)).to.equal(true);
        });
    });

    describe('formatArchivedRelativeTime', () => {

        const now = Date.UTC(2026, 11, 18, 12, 0, 0);

        it('formats minutes, hours and days', () => {
            expect(formatArchivedRelativeTime(now - 10 * 1000, now)).to.equal('1 min');
            expect(formatArchivedRelativeTime(now - 3 * 60 * 60 * 1000, now)).to.equal('3 h');
            expect(formatArchivedRelativeTime(now - 2 * 24 * 60 * 60 * 1000, now)).to.equal('2 d');
        });

        it('clamps future timestamps to the minimum', () => {
            expect(formatArchivedRelativeTime(now + 60 * 1000, now)).to.equal('1 min');
        });
    });
    describe('collectArchivedSidebarEntries', () => {

        const summary = (id: string, cwd: string, updatedAt: number, archived = true): any => ({ id, cwd, updatedAt, createdAt: 1, title: id, status: 'idle', archived });

        it('lists archived history whose repository has no card, with a fallback project that is never a sidebar card', () => {
            const card = { id: 'card-repo', name: 'repo', uri: { path: { base: 'repo' } } };
            const ctx: any = {
                host: {
                    projects: [card],
                    conversationIndexUi: {
                        conversationsForProjectIncludingArchived: () => [summary('in-card', '/work/repo', 3), summary('live', '/work/repo', 4, false)],
                    },
                    conversations: {
                        threadStore: {
                            listAllSummaries: () => [summary('in-card', '/work/repo', 3), summary('orphan', '/tmp/scratch', 2), summary('live', '/work/repo', 4, false)],
                        },
                    },
                },
            };
            const entries = collectArchivedSidebarEntries(ctx);
            expect(entries.map(entry => entry.summary.id)).to.deep.equal(['in-card', 'orphan']);
            expect(entries[0].project).to.equal(card);
            expect(entries[1].project.name).to.equal('scratch');
            expect(ctx.host.projects).to.have.length(1);
        });

        it('builds the fallback project from the worktree source, not the removed worktree directory', () => {
            const project = archivedConversationFallbackProject({ ...summary('w', '/tmp/wt/abc', 1), parallelBaseCwd: '/work/source' });
            expect(project?.name).to.equal('source');
            expect(project?.id).to.contain('/work/source');
        });
    });
});
