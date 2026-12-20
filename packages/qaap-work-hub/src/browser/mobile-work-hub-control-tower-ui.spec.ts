// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
import {
    collectWorkHubControlTowerModel,
    createWorkHubControlTowerSection,
} from './mobile-work-hub-control-tower-ui';

disableImportJSDOM();

function makeProject(id: string, name: string): MobileProjectEntry {
    return {
        id,
        name,
        status: 'idle',
    } as MobileProjectEntry;
}

function makeSummary(
    id: string,
    title: string,
    overrides?: Partial<QaapAgentConversationSummaryDTO>,
): QaapAgentConversationSummaryDTO {
    return {
        id,
        title,
        cwd: `/repo/${id}`,
        status: 'idle',
        updatedAt: 1000,
        createdAt: 1000,
        messageCount: 2,
        lastMessageRole: 'agent',
        ...overrides,
    } as QaapAgentConversationSummaryDTO;
}

describe('mobile-work-hub-control-tower-ui', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    function buildContext(options: {
        projects: MobileProjectEntry[];
        byProject: Record<string, QaapAgentConversationSummaryDTO[]>;
        stateById?: Record<string, string>;
        unreadIds?: ReadonlySet<string>;
        transcriptOpenSummaryId?: string;
    }): {
        ctx: MobileProjectsSessionsSidebarUiContext;
        opened: Array<{ projectId: string; conversationId: string }>;
        refreshes: number;
    } {
        const opened: Array<{ projectId: string; conversationId: string }> = [];
        let refreshes = 0;
        const ctx = {
            controlTowerSelectedBucket: undefined,
            controlTowerExpandedAll: false,
            beginSessionsSidebarConversationActivation: (): void => undefined,
            refreshWorkHubSessionsSidebarList: (): void => { refreshes++; },
            host: {
                transcriptOpenSummaryId: options.transcriptOpenSummaryId,
                openConversationSummary: async (project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void> => {
                    opened.push({ projectId: project.id, conversationId: summary.id });
                },
                conversationIndexUi: {
                    conversationsForProject: (project: MobileProjectEntry) => options.byProject[project.id] ?? [],
                    compareConversationOrder: (a: QaapAgentConversationSummaryDTO, b: QaapAgentConversationSummaryDTO) =>
                        (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
                    summaryToTaskView: (summary: QaapAgentConversationSummaryDTO) => ({
                        id: summary.id,
                        title: summary.title,
                        state: options.stateById?.[summary.id] ?? (summary.status === 'streaming' ? 'running' : 'idle'),
                    }),
                    isConversationUnread: (summary: QaapAgentConversationSummaryDTO) => options.unreadIds?.has(summary.id) ?? false,
                },
            },
        } as unknown as MobileProjectsSessionsSidebarUiContext;
        return {
            ctx,
            opened,
            get refreshes(): number { return refreshes; },
        };
    }

    it('renders nothing when no conversations are actionable across projects', () => {
        const p1 = makeProject('p1', 'DOMINIQ');
        const { ctx } = buildContext({
            projects: [p1],
            byProject: { p1: [makeSummary('c1', 'Done task')] },
        });
        const model = collectWorkHubControlTowerModel(ctx, [p1]);
        expect(model.totalCount).to.equal(0);
        expect(createWorkHubControlTowerSection(ctx, model, { onActivate: () => undefined })).to.equal(undefined);
    });

    it('renders nothing by default to preserve vertical sidebar space, and renders the filtered list once a bucket is selected', () => {
        const p1 = makeProject('p1', 'DOMINIQ');
        const p2 = makeProject('p2', 'Khalea');
        const harness = buildContext({
            projects: [p1, p2],
            byProject: {
                p1: [
                    makeSummary('c-block', 'Approve migration', { updatedAt: 2000 }),
                    makeSummary('c-unread', 'Finished audit', { updatedAt: 3000 }),
                ],
                p2: [
                    makeSummary('c-run', 'Refactor feed', { status: 'streaming', updatedAt: 4000 }),
                ],
            },
            stateById: {
                'c-block': 'needs-input',
                'c-run': 'running',
            },
            unreadIds: new Set(['c-unread']),
        });

        const model = collectWorkHubControlTowerModel(harness.ctx, [p1, p2]);
        expect(model.counts).to.deep.equal({ 'needs-you': 1, working: 1, ready: 1, unread: 1 });

        // Default (no filter selected): renders nothing so sidebar vertical space is preserved.
        expect(createWorkHubControlTowerSection(harness.ctx, model, { onActivate: () => undefined })).to.equal(undefined);

        // Selecting a filter bucket renders the active filter bar + matching cross-project rows.
        harness.ctx.controlTowerSelectedBucket = 'needs-you';
        let activated = 0;
        const section = createWorkHubControlTowerSection(harness.ctx, model, {
            onActivate: () => { activated++; },
        });
        expect(section).to.not.equal(undefined);
        document.body.append(section!);

        const activeHeader = section!.querySelector<HTMLElement>('.qaap-work-hub-control-tower-active-filter');
        expect(activeHeader?.dataset.qaapControlTowerBucket).to.equal('needs-you');

        // Clicking the row opens the exact project + conversation and triggers onActivate.
        const row = section!.querySelector<HTMLButtonElement>('.qaap-work-hub-control-tower-row');
        expect(row?.dataset.qaapControlTowerConversationId).to.equal('c-block');
        expect(row?.textContent).to.contain('DOMINIQ');
        row!.click();
        expect(harness.opened).to.deep.equal([{ projectId: 'p1', conversationId: 'c-block' }]);
        expect(activated).to.equal(1);

        // Clicking the Clear button resets the filter to 'none' and refreshes the sidebar.
        const clearBtn = section!.querySelector<HTMLButtonElement>('.qaap-work-hub-control-tower-clear');
        expect(clearBtn).to.not.equal(undefined);
        clearBtn!.click();
        expect(harness.ctx.controlTowerSelectedBucket).to.equal('none');
        expect(harness.refreshes).to.equal(1);
    });

    it('caps visible rows at 4 with a Show all toggle when a bucket has more items', () => {
        const p1 = makeProject('p1', 'qaap');
        const summaries = Array.from({ length: 6 }, (_, i) =>
            makeSummary(`run-${i}`, `Parallel task ${i}`, { status: 'streaming', updatedAt: 1000 + i }),
        );
        const harness = buildContext({
            projects: [p1],
            byProject: { p1: summaries },
        });
        harness.ctx.controlTowerSelectedBucket = 'working';
        const model = collectWorkHubControlTowerModel(harness.ctx, [p1]);
        const section = createWorkHubControlTowerSection(harness.ctx, model, { onActivate: () => undefined })!;
        expect(section.querySelectorAll('.qaap-work-hub-control-tower-row')).to.have.lengthOf(4);
        const moreBtn = section.querySelector<HTMLButtonElement>('.qaap-work-hub-control-tower-more');
        expect(moreBtn?.textContent).to.equal('Show all (6)');
        moreBtn!.click();
        expect(harness.ctx.controlTowerExpandedAll).to.equal(true);
        const expandedSection = createWorkHubControlTowerSection(harness.ctx, model, { onActivate: () => undefined })!;
        expect(expandedSection.querySelectorAll('.qaap-work-hub-control-tower-row')).to.have.lengthOf(6);
        expect(expandedSection.querySelector('.qaap-work-hub-control-tower-more')?.textContent).to.equal('Show less');
    });

    it('marks all unread replies in the Ready bucket as read in one click without affecting PR-only items', () => {
        const p1 = makeProject('p1', 'DOMINIQ');
        const unreadIds = new Set(['c-u1', 'c-u2']);
        const markedRead: string[] = [];
        let listRenders = 0;
        const harness = buildContext({
            projects: [p1],
            byProject: {
                p1: [
                    makeSummary('c-u1', 'Reply one', { updatedAt: 2000 }),
                    makeSummary('c-u2', 'Reply two', { updatedAt: 3000 }),
                    makeSummary('c-pr', 'Open PR', {
                        updatedAt: 4000,
                        taskPullRequest: {
                            owner: 'org',
                            repo: 'repo',
                            number: 12,
                            url: 'https://github.com/org/repo/pull/12',
                            branch: 'feat/pr',
                            state: 'open',
                            updatedAt: 4000,
                        },
                    }),
                ],
            },
            unreadIds,
        });
        (harness.ctx.host as unknown as Record<string, unknown>).unreadTrackerUi = {
            markConversationsRead: (summaries: readonly QaapAgentConversationSummaryDTO[]) => {
                for (const summary of summaries) {
                    markedRead.push(summary.id);
                    unreadIds.delete(summary.id);
                }
            },
        };
        (harness.ctx.host as unknown as Record<string, unknown>).renderList = () => { listRenders++; };

        const model = collectWorkHubControlTowerModel(harness.ctx, [p1]);
        harness.ctx.controlTowerSelectedBucket = 'ready';
        const section = createWorkHubControlTowerSection(harness.ctx, model, { onActivate: () => undefined });
        const markReadBtn = section!.querySelector<HTMLButtonElement>('[data-qaap-control-tower-bulk-action="mark-all-read"]');
        expect(markReadBtn).to.not.equal(undefined);
        markReadBtn!.click();

        expect(markedRead.sort()).to.deep.equal(['c-u1', 'c-u2']);
        expect(harness.refreshes).to.equal(1);
        expect(listRenders).to.equal(1);
    });

    it('archives failed runs across projects (including collapsed Stopped: idle duplicates) via recordSnapshot without deletion tombstones, rolling back on failure', async () => {
        const p1 = makeProject('p1', 'DOMINIQ');
        const p2 = makeProject('p2', 'Khalea');
        const recorded: QaapAgentConversationSummaryDTO[] = [];
        const removed: string[] = [];
        const archived: string[] = [];
        const errors: string[] = [];
        const harness = buildContext({
            projects: [p1, p2],
            byProject: {
                p1: [
                    makeSummary('c-f1', 'Deploy failed', { status: 'failed', updatedAt: 3000 }),
                    makeSummary('c-f1-dup', 'Deploy failed', { status: 'idle', lastMessageRole: 'agent', lastMessagePreview: 'Stopped: timed out', updatedAt: 2000 }),
                ],
                p2: [
                    makeSummary('c-f2', 'Test failed', { status: 'failed', updatedAt: 2500 }),
                ],
            },
            stateById: {
                'c-f1': 'failed',
                'c-f1-dup': 'failed',
                'c-f2': 'failed',
            },
        });
        (harness.ctx.host as unknown as Record<string, unknown>).conversations = {
            recordSnapshot: (summary: QaapAgentConversationSummaryDTO) => { recorded.push(summary); },
            removeSnapshot: (id: string) => { removed.push(id); },
        };
        (harness.ctx.host as unknown as Record<string, unknown>).messageService = {
            error: (msg: string) => { errors.push(msg); },
        };

        const model = collectWorkHubControlTowerModel(harness.ctx, [p1, p2]);
        harness.ctx.controlTowerSelectedBucket = 'needs-you';

        // Cancel confirmation: nothing is recorded or archived.
        const cancelSection = createWorkHubControlTowerSection(harness.ctx, model, {
            onActivate: () => undefined,
            confirmArchiveFailed: async () => false,
            archiveConversation: async id => { archived.push(id); },
        });
        cancelSection!.querySelector<HTMLButtonElement>('[data-qaap-control-tower-bulk-action="archive-failed"]')!.click();
        await Promise.resolve();
        expect(recorded).to.deep.equal([]);
        expect(archived).to.deep.equal([]);

        // Confirm: records archived: true for all 3 failed runs (including collapsed Stopped: idle duplicate),
        // never uses removeSnapshot, and rolls back only the failed one.
        let confirmedCount = 0;
        const confirmSection = createWorkHubControlTowerSection(harness.ctx, model, {
            onActivate: () => undefined,
            confirmArchiveFailed: async count => {
                confirmedCount = count;
                return true;
            },
            archiveConversation: async id => {
                archived.push(id);
                if (id === 'c-f2') {
                    throw new Error('network error');
                }
            },
        });
        confirmSection!.querySelector<HTMLButtonElement>('[data-qaap-control-tower-bulk-action="archive-failed"]')!.click();
        for (let i = 0; i < 6; i++) {
            await Promise.resolve();
        }
        expect(confirmedCount).to.equal(3);
        expect(removed).to.deep.equal([]);
        expect(archived.sort()).to.deep.equal(['c-f1', 'c-f1-dup', 'c-f2']);
        expect(recorded.slice(0, 3).map(s => ({ id: s.id, archived: s.archived })).sort((a, b) => a.id.localeCompare(b.id))).to.deep.equal([
            { id: 'c-f1', archived: true },
            { id: 'c-f1-dup', archived: true },
            { id: 'c-f2', archived: true },
        ]);
        const rollback = recorded.slice(3);
        expect(rollback).to.have.lengthOf(1);
        expect(rollback[0].id).to.equal('c-f2');
        expect(rollback[0].archived).to.equal(undefined);
        expect(errors).to.have.length(1);
    });
});
