// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { MobileProjectTaskView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveLeaderTaskIdFromMessages } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-tree';
import { resolveQaapAgentTaskVisualStatus } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';
import type { QaapAgentThreadState } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { createTranscriptWorkRow, openConversation } from '@theia/qaap-transcript/lib/browser/qaap-transcript-thread-report';

type Summary = QaapAgentConversationSummaryDTO;

export interface QaapChatWorkListDeps {
    summaries(): readonly Summary[];
    approvals(): readonly QaapAgentApprovalRequestDTO[];
    /** `summaryToTaskView(...).state` of a conversation. */
    taskState(summary: Summary): string;
    /** The project a thread works in, for its row. */
    projectName(summary: Summary): string | undefined;
    /** Tasks started with `qaap-task`, which have no conversation of their own. */
    childTasks(taskId: string): readonly MobileProjectTaskView[];
    openTask(taskId: string): void;
}

interface Work {
    readonly id: string;
    readonly kind: 'thread' | 'subagent';
    readonly title: string;
    readonly from: string;
    readonly state: QaapAgentThreadState;
    /** It finished, but the checks of its work are red. */
    readonly checksFail?: boolean;
    readonly added?: number;
    readonly removed?: number;
    readonly pullRequest?: string;
    readonly updatedAt: number;
    readonly open: () => void;
}

/** Rows shown at most: what needs the user and what works, then the latest. */
const MAX_ROWS = 20;
const ORDER: Readonly<Record<QaapAgentThreadState, number>> = { 'needs-you': 0, 'working': 1, 'failed': 2, 'stopped': 2, 'finished': 2, 'idle': 2 };

/**
 * What other agents do for the open chat, over its messages: the threads its agent opened and its subagents, in one place. One
 * line that says how they go, and opens into a row each. Nothing while there are none.
 */
export class QaapChatWorkList {

    /** Chats whose list the user opened. */
    protected readonly expanded = new Set<string>();

    constructor(protected readonly deps: QaapChatWorkListDeps) { }

    render(chatHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        const existing = chatHost.querySelector<HTMLElement>(':scope > .qaap-chat-work');
        // In the order of the rows, so that a change of order alone is a change too.
        const works = this.collect(conv).sort((left, right) => ORDER[left.state] - ORDER[right.state] || right.updatedAt - left.updatedAt);
        if (works.length === 0) {
            existing?.remove();
            return;
        }
        const expanded = this.expanded.has(conv.id);
        // Called on every tick of the chat: an unchanged list keeps its nodes, its focus and its hover.
        const print = JSON.stringify([conv.id, expanded, works.map(({ id, title, from, state, checksFail, added, removed, pullRequest }) => [id, title, from, state, checksFail, added, removed, pullRequest])]);
        if (existing?.dataset.print === print) {
            return;
        }
        const section = document.createElement('section');
        section.className = 'qaap-chat-work';
        section.dataset.print = print;
        section.setAttribute('aria-label', nls.localize('qaap/chatWork/label', 'Threads and subagents'));
        section.append(this.createHead(works, expanded, () => {
            if (!this.expanded.delete(conv.id)) {
                this.expanded.add(conv.id);
            }
            this.render(chatHost, conv);
            chatHost.querySelector<HTMLElement>(':scope > .qaap-chat-work > .qaap-chat-work-head')?.focus({ preventScroll: true });
        }));
        if (expanded) {
            section.append(this.createRows(works));
        }
        if (existing) {
            existing.replaceWith(section);
        } else {
            chatHost.insertBefore(section, chatHost.querySelector(':scope > .theia-mobile-agent-transcript') ?? chatHost.firstChild);
        }
    }

    protected createHead(works: readonly Work[], expanded: boolean, onToggle: () => void): HTMLElement {
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'qaap-chat-work-head';
        head.setAttribute('aria-expanded', String(expanded));
        const chevron = document.createElement('span');
        chevron.className = `codicon codicon-chevron-${expanded ? 'down' : 'right'}`;
        chevron.setAttribute('aria-hidden', 'true');
        const count = document.createElement('span');
        count.textContent = this.countLabel(works);
        head.append(chevron, count);
        const needsYou = works.filter(work => work.state === 'needs-you').length;
        const working = works.filter(work => work.state === 'working').length;
        for (const [modifier, text] of [
            ['needs-you', needsYou > 0 ? nls.localize('qaap/chatWork/needYou', '{0} waiting for you', String(needsYou)) : ''],
            ['working', working > 0 ? nls.localize('qaap/chatWork/working', '{0} working', String(working)) : ''],
        ]) {
            if (text) {
                const state = document.createElement('span');
                state.className = `qaap-chat-work-state theia-mod-${modifier}`;
                state.textContent = text;
                head.append(state);
            }
        }
        head.addEventListener('click', onToggle);
        return head;
    }

    protected countLabel(works: readonly Work[]): string {
        const threads = works.filter(work => work.kind === 'thread').length;
        const subagents = works.length - threads;
        return [
            threads === 1 ? nls.localize('qaap/chatWork/oneThread', '1 thread') : threads ? nls.localize('qaap/chatWork/threads', '{0} threads', String(threads)) : '',
            subagents === 1 ? nls.localize('qaap/chatWork/oneSubagent', '1 subagent')
                : subagents ? nls.localize('qaap/chatWork/subagents', '{0} subagents', String(subagents)) : '',
        ].filter(Boolean).join(', ');
    }

    protected createRows(works: readonly Work[]): HTMLElement {
        const list = document.createElement('div');
        list.className = 'qaap-chat-work-rows';
        for (const work of works.slice(0, MAX_ROWS)) {
            list.append(createTranscriptWorkRow({
                title: work.title, from: work.from, state: work.state, onOpen: work.open,
                added: work.added, removed: work.removed, pullRequest: work.pullRequest,
                ...(work.checksFail ? { stateText: nls.localize('qaap/mobileProjects/teamStateChecksFailing', 'Checks failing') } : {}),
                hint: work.kind === 'thread' ? nls.localize('qaap/threads/open', 'Open the thread') : nls.localize('qaap/chatWork/openSubagent', 'Open the subagent'),
            }));
        }
        if (works.length > MAX_ROWS) {
            const more = document.createElement('span');
            more.className = 'qaap-chat-work-more';
            more.textContent = nls.localize('qaap/chatWork/more', 'and {0} earlier ones', String(works.length - MAX_ROWS));
            list.append(more);
        }
        return list;
    }

    protected collect(conv: QaapAgentConversationDTO): Work[] {
        const asking = new Set(this.deps.approvals().map(approval => approval.conversationId));
        const subagentLabel = nls.localize('qaap/chatWork/subagent', 'Subagent');
        const works: Work[] = [];
        const subagents: Summary[] = [];
        for (const summary of this.deps.summaries()) {
            const isThread = summary.openedFromId === conv.id;
            // The subtasks of a plan have a card of their own.
            const isSubagent = !isThread && summary.parentConversationId === conv.id && !summary.taskPlanSubtaskId;
            if (summary.archived || !isThread && !isSubagent) {
                continue;
            }
            if (isSubagent) {
                subagents.push(summary);
            }
            works.push({
                id: summary.id, kind: isThread ? 'thread' : 'subagent', title: summary.title, updatedAt: summary.updatedAt,
                from: isThread ? this.deps.projectName(summary) ?? nls.localize('qaap/chatWork/thread', 'Thread') : subagentLabel,
                ...(asking.has(summary.id) ? { state: 'needs-you' as const } : this.stateOf(this.deps.taskState(summary), summary)),
                added: summary.linesAdded, removed: summary.linesRemoved, pullRequest: this.pullRequestLabel(summary),
                open: () => openConversation(summary.id),
            });
        }
        const leader = resolveLeaderTaskIdFromMessages(conv.messages);
        for (const task of leader ? this.deps.childTasks(leader) : []) {
            // The task behind a subagent that is listed already: it alone works in a copy, and one that only reads shares the folder.
            if (!subagents.some(subagent => subagent.cwd === task.cwd && (subagent.worktreeBranch || subagent.title === task.title))) {
                works.push({
                    id: task.id, kind: 'subagent', title: task.title, from: subagentLabel, updatedAt: task.finishedAt ?? task.createdAt,
                    ...this.stateOf(task.state), open: () => this.deps.openTask(task.id),
                });
            }
        }
        return works;
    }

    protected pullRequestLabel(summary: Summary): string | undefined {
        const number = summary.linkedPullRequest?.number ?? summary.taskPullRequest?.number;
        if (!number) {
            return undefined;
        }
        switch (summary.linkedPullRequest?.state) {
            case 'merged': return nls.localize('qaap/chatWork/pullRequestMerged', '#{0} merged', String(number));
            case 'closed': return nls.localize('qaap/chatWork/pullRequestClosed', '#{0} closed', String(number));
            default: return `#${number}`;
        }
    }

    protected stateOf(taskState: string, summary?: Summary): Pick<Work, 'state' | 'checksFail'> {
        switch (resolveQaapAgentTaskVisualStatus({ state: taskState }, summary).id) {
            // `background`: its answer is there, and its task still finishes.
            case 'running': case 'queued': case 'background': return { state: 'working' };
            case 'blocked': case 'needs-you': return { state: 'needs-you' };
            case 'failed': case 'interrupted': return { state: 'failed' };
            case 'warnings': return { state: 'failed', checksFail: true };
            case 'cancelled': return { state: 'stopped' };
            default: return { state: 'finished' };
        }
    }
}
