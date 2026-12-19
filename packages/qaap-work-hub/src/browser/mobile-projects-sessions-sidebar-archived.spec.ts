// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    formatArchivedRelativeTime,
    isRestorableOrphanSummary,
    listArchivedConversations,
    releaseRemovedProjectMarks,
    shouldShowArchivedFilterItem,
} from './mobile-projects-sessions-sidebar-archived';
import { mergeConversationCwdProjects } from './mobile-projects-sessions-sidebar-conversation-projects';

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

    describe('orphan archived conversations (project removed or no card)', () => {

        const CLONE = '/workspace/repos/users/dev/acme/app';
        const WORKTREE = '/tmp/qaap-worktrees/dev/1a2b3c4d';
        const conversation = (id: string, cwd: string, extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
            id, cwd, agentId: 'codex', title: id, status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1, ...extra,
        } as QaapAgentConversationSummaryDTO);

        it('only archived agent conversations with a folder can be restored', () => {
            expect(isRestorableOrphanSummary(conversation('a', CLONE, { archived: true }))).to.equal(true);
            expect(isRestorableOrphanSummary(conversation('b', CLONE))).to.equal(false);
            expect(isRestorableOrphanSummary(conversation('c', '', { archived: true }))).to.equal(false);
            expect(isRestorableOrphanSummary(conversation('d', CLONE, { archived: true, source: 'theia-chat' }))).to.equal(false);
        });

        it('forgets the removal mark of the clone and of a task worktree source', () => {
            const removed = new Set(['github:acme/app', 'github:other/repo']);
            expect(releaseRemovedProjectMarks({ cwd: WORKTREE, parallelBaseCwd: CLONE }, removed)).to.equal(true);
            expect([...removed]).to.deep.equal(['github:other/repo']);
            expect(releaseRemovedProjectMarks({ cwd: '/tmp/scratch/notes' }, removed)).to.equal(false);
        });

        it('a restored conversation brings back exactly one card for its repository', () => {
            const archived = conversation('old', CLONE, { archived: true });
            const removed = new Set(['github:acme/app']);
            // Archived and removed: no card (the orphan the picker lists).
            expect(mergeConversationCwdProjects([], [archived], () => false, removed)).to.deep.equal([]);
            releaseRemovedProjectMarks(archived, removed);
            const restored = { ...archived, archived: false };
            const merged = mergeConversationCwdProjects([], [restored, conversation('new', `${CLONE}/`)], () => false, removed);
            expect(merged).to.have.length(1);
            // Merging again (every sidebar refresh does) never adds a second card.
            expect(mergeConversationCwdProjects(merged, [restored], () => false, removed)).to.have.length(1);
        });

        it('a restored conversation lands under an existing catalog card instead of a new one', () => {
            const catalog = {
                id: 'github:acme/app', name: 'app', github: { owner: 'acme', name: 'app' }, isCurrent: false,
            } as unknown as MobileProjectEntry;
            const merged = mergeConversationCwdProjects([catalog], [conversation('old', CLONE)], () => false, new Set());
            expect(merged.map(project => project.id)).to.deep.equal(['github:acme/app']);
        });
    });
});
