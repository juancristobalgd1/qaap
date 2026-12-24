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
import { CHAT_WORK_PILL_CLASS, ensureStickyComposerPillRow, pruneStickyComposerPillsOnlyHost } from '@theia/qaap-composer/lib/browser/qaap-sticky-composer-step-pill';
import { createTranscriptWorkRow, openConversation } from '@theia/qaap-transcript/lib/browser/qaap-transcript-thread-report';

type Summary = QaapAgentConversationSummaryDTO;

export interface QaapChatWorkListDeps {
    /** The composers on screen. */
    composers(): readonly (HTMLElement | undefined)[];
    /** The chat on screen. */
    openChat(): QaapAgentConversationDTO | undefined;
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
    /** Says more than the state does, in its place. */
    readonly stateText?: string;
    readonly added?: number;
    readonly removed?: number;
    readonly pullRequest?: string;
    readonly updatedAt: number;
    readonly open: () => void;
}

/** Rows shown at most: what needs the user and what works, then the latest. */
const MAX_ROWS = 20;
const ORDER: Readonly<Record<QaapAgentThreadState, number>> = { 'needs-you': 0, 'working': 1, 'failed': 2, 'stopped': 2, 'finished': 2, 'idle': 2 };

interface OpenMenu {
    readonly chatId: string;
    readonly menu: HTMLElement;
    readonly close: () => void;
    readonly place: () => void;
}

/**
 * What other agents do for the open chat, as a pill over its composer: the threads its agent opened and its subagents, in one
 * place. The pill says how they go and opens a list with a row each. Nothing while there are none.
 */
export class QaapChatWorkList {

    protected open: OpenMenu | undefined;

    constructor(protected readonly deps: QaapChatWorkListDeps) { }

    /** Brings the pill of `conv` up to date; without a chat there is none. */
    render(conv: QaapAgentConversationDTO | undefined): void {
        // In the order of the rows, so that a change of order alone is a change too.
        const works = conv ? this.collect(conv).sort((left, right) => ORDER[left.state] - ORDER[right.state] || right.updatedAt - left.updatedAt) : [];
        if (this.open && (this.open.chatId !== conv?.id || works.length === 0)) {
            this.open.close();
        }
        for (const root of this.deps.composers()) {
            root?.querySelectorAll<HTMLElement>('.theia-mobile-projects-sticky-composer-inner').forEach(wrap => this.renderPill(wrap, conv, works));
        }
        if (this.open) {
            this.fillMenu(this.open.menu, works);
            this.open.place();
        }
    }

    protected renderPill(wrap: HTMLElement, conv: QaapAgentConversationDTO | undefined, works: readonly Work[]): void {
        const existing = wrap.querySelector<HTMLButtonElement>(`.${CHAT_WORK_PILL_CLASS}`);
        const card = wrap.querySelector<HTMLElement>(':scope > .theia-mobile-projects-sticky-composer-card');
        if (!conv || !card || works.length === 0) {
            if (existing) {
                existing.remove();
                pruneStickyComposerPillsOnlyHost(wrap);
            }
            return;
        }
        const row = ensureStickyComposerPillRow(wrap, card);
        if (!row) {
            return;
        }
        const pill = existing ?? document.createElement('button');
        if (!existing) {
            pill.type = 'button';
            pill.className = `theia-mobile-sticky-composer-next-action ${CHAT_WORK_PILL_CLASS}`;
            pill.setAttribute('aria-haspopup', 'menu');
            pill.setAttribute('aria-expanded', 'false');
            pill.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                this.toggleMenu(pill);
            });
        }
        pill.dataset.chat = conv.id;
        const print = JSON.stringify([this.countLabel(works), ...this.countStates(works)]);
        // Called on every tick of the chat: an unchanged pill keeps its nodes.
        if (pill.dataset.print !== print) {
            pill.dataset.print = print;
            this.fillPill(pill, works);
        }
        if (pill.parentElement !== row) {
            row.prepend(pill);
        }
    }

    protected fillPill(pill: HTMLButtonElement, works: readonly Work[]): void {
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-organization';
        icon.setAttribute('aria-hidden', 'true');
        const count = document.createElement('span');
        count.textContent = this.countLabel(works);
        pill.replaceChildren(icon, count);
        const [needsYou, working] = this.countStates(works);
        for (const [modifier, text] of [
            ['needs-you', needsYou > 0 ? nls.localize('qaap/chatWork/needYou', '{0} waiting for you', String(needsYou)) : ''],
            ['working', working > 0 ? nls.localize('qaap/chatWork/working', '{0} working', String(working)) : ''],
        ]) {
            if (text) {
                const state = document.createElement('span');
                state.className = `qaap-chat-work-state theia-mod-${modifier}`;
                state.textContent = text;
                pill.append(state);
            }
        }
        pill.title = nls.localize('qaap/chatWork/label', 'Threads and subagents');
        pill.setAttribute('aria-label', `${pill.title}: ${[...pill.children].map(child => child.textContent).filter(Boolean).join(', ')}`);
    }

    protected countStates(works: readonly Work[]): [number, number] {
        return [works.filter(work => work.state === 'needs-you').length, works.filter(work => work.state === 'working').length];
    }

    /** Over the pill, and outside its row, which scrolls sideways and would clip it. */
    protected toggleMenu(pill: HTMLButtonElement): void {
        const wasOpen = pill.getAttribute('aria-expanded') === 'true';
        this.open?.close();
        const conv = this.deps.openChat();
        if (wasOpen || !conv || conv.id !== pill.dataset.chat) {
            return;
        }
        const menu = document.createElement('div');
        menu.className = 'qaap-chat-work-menu';
        menu.setAttribute('role', 'group');
        menu.setAttribute('aria-label', nls.localize('qaap/chatWork/label', 'Threads and subagents'));
        const place = (): void => {
            const anchor = pill.getBoundingClientRect();
            const margin = 8;
            menu.style.maxHeight = `${Math.max(120, anchor.top - 2 * margin)}px`;
            menu.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - margin - menu.offsetWidth))}px`;
            menu.style.bottom = `${window.innerHeight - anchor.top + margin}px`;
        };
        const onPointerDown = (event: Event): void => {
            if (!(event.target instanceof Node) || !menu.contains(event.target) && !pill.contains(event.target)) {
                close();
            }
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                close();
                pill.focus({ preventScroll: true });
            }
        };
        const close = (): void => {
            this.open = undefined;
            menu.remove();
            pill.setAttribute('aria-expanded', 'false');
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', place);
        };
        // A row leads to its thread: the list has done its job.
        menu.addEventListener('click', event => {
            if (event.target instanceof Element && event.target.closest('button')) {
                close();
            }
        });
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', place);
        pill.setAttribute('aria-expanded', 'true');
        document.body.append(menu);
        this.open = { chatId: conv.id, menu, close, place };
        this.fillMenu(menu, this.collect(conv).sort((left, right) => ORDER[left.state] - ORDER[right.state] || right.updatedAt - left.updatedAt));
        place();
    }

    protected fillMenu(menu: HTMLElement, works: readonly Work[]): void {
        const print = JSON.stringify(works.map(({ updatedAt: _updatedAt, ...shown }) => shown));
        // An unchanged list keeps its nodes, its focus and its scroll.
        if (menu.dataset.print !== print) {
            menu.dataset.print = print;
            menu.replaceChildren(this.createRows(works));
        }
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
                ...(work.stateText ? { stateText: work.stateText } : {}),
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
                ...(asking.has(summary.id) ? { state: 'needs-you' as const } : this.stateOf(this.deps.taskState(summary), isSubagent, summary)),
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
                    ...this.stateOf(task.state, true), open: () => this.deps.openTask(task.id),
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

    protected stateOf(taskState: string, isSubagent: boolean, summary?: Summary): Pick<Work, 'state' | 'stateText'> {
        switch (resolveQaapAgentTaskVisualStatus({ state: taskState }, summary).id) {
            // `background`: its answer is there, and its task still finishes.
            case 'running': case 'queued': case 'background': return { state: 'working' };
            case 'blocked': case 'needs-you': return isSubagent
                // It asks the chat that started it, which hears of it and answers or asks the user itself.
                ? { state: 'stopped', stateText: nls.localize('qaap/mobileProjects/taskStateBlocked', 'Blocked') }
                : { state: 'needs-you' };
            case 'failed': case 'interrupted': return { state: 'failed' };
            case 'warnings': return { state: 'failed', stateText: nls.localize('qaap/mobileProjects/teamStateChecksFailing', 'Checks failing') };
            case 'cancelled': return { state: 'stopped' };
            default: return { state: 'finished' };
        }
    }
}
