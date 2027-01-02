// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { isIsolatedWorktreeFork } from '@theia/qaap-shared-core/lib/common/qaap-isolated-fork-grouping';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';

type Summary = QaapAgentConversationSummaryDTO;

/**
 * What comes out of a chat, as the sidebar lists it: under that chat, in whatever project it works. Those are the threads its
 * agent opened, the parts of its plan and the copies of it the user runs at the same time. Its subagents are its own business:
 * the chat shows them, and the sidebar only the one that is open.
 */
export interface QaapSidebarThreads {
    /** True when the conversation is listed under its chat, or left to it, and so not in its own project. */
    isNested(id: string): boolean;
    /** The threads under a chat, collapsed or not. */
    under(id: string): readonly Summary[];
    /** The project a listed thread works in. */
    projectOf(id: string): MobileProjectEntry | undefined;
    /** The project a nested thread is listed in: the one of its chat. */
    listedIn(id: string): MobileProjectEntry | undefined;
}

const NONE: QaapSidebarThreads = { isNested: () => false, under: () => [], projectOf: () => undefined, listedIn: () => undefined };

/** The answer of one render, valid until the microtask ends and only while the summaries are unchanged. */
const collected = new WeakMap<object, { readonly threads: QaapSidebarThreads; readonly summaries: object | undefined }>();

/** The chat a conversation comes out of. */
const originOf = (summary: Summary): string | undefined =>
    summary.openedFromId ?? (isIsolatedWorktreeFork(summary) ? summary.forkedFromId : summary.parentConversationId);

const isSubagent = (summary: Summary): boolean => !summary.openedFromId && !!summary.parentConversationId && !summary.taskPlanSubtaskId;

const COLLAPSED_KEY = 'qaap.sidebar.collapsedThreads';
/** Chats remembered as collapsed at most, the latest ones. */
const MAX_COLLAPSED = 100;

const readCollapsed = (): string[] => {
    try {
        const stored: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? '[]');
        return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
    } catch {
        return [];
    }
};

export const isSidebarThreadsCollapsed = (chatId: string): boolean => readCollapsed().includes(chatId);

const setCollapsed = (chatId: string, collapsed: boolean): void => {
    const others = readCollapsed().filter(id => id !== chatId);
    try {
        window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify((collapsed ? [...others, chatId] : others).slice(-MAX_COLLAPSED)));
    } catch {
        /* private browsing */
    }
};

/**
 * A thread stays in its own project while a search or the clear-failed mode filters the list, when the user pinned or settled
 * it, and when its chat is not listed itself (archived, settled, deleted, its project removed): it must never disappear.
 */
export function collectSidebarThreads(ctx: MobileProjectsSessionsSidebarUiContext): QaapSidebarThreads {
    const summaries = ctx.host.conversations?.threadStore?.summaryRevision;
    const known = collected.get(ctx);
    if (known && known.summaries === summaries) {
        return known.threads;
    }
    const threads = collect(ctx);
    // One render asks once per project, and the answer goes through all of them. NONE is cached too: without
    // any chat to nest under, `collect` scanned every summary once per project.
    collected.set(ctx, { threads, summaries });
    queueMicrotask(() => collected.delete(ctx));
    return threads;
}

function collect(ctx: MobileProjectsSessionsSidebarUiContext): QaapSidebarThreads {
    const index = ctx.host.conversationIndexUi;
    const all = ctx.host.conversations?.threadStore?.listAllSummaries?.() ?? [];
    if (!index || ctx.host.query?.trim() || ctx.clearFailedModeProjectId || !all.some(originOf)) {
        return NONE;
    }
    const byId = new Map(all.map(summary => [summary.id, summary]));
    const isListed = (summary: Summary): boolean => !summary.archived && !index.resolveConversationFlags(summary).paused;
    const chatOf = (summary: Summary): Summary | undefined => {
        // A thread that opened threads of its own: they all go under the first chat.
        const seen = new Set([summary.id]);
        let chat: Summary | undefined;
        for (let next = byId.get(originOf(summary) ?? ''); next && isListed(next) && !seen.has(next.id); next = byId.get(originOf(next) ?? '')) {
            chat = next;
            seen.add(next.id);
            if (ctx.isSessionsSidebarPinnedConversation(next)) {
                break;
            }
        }
        return chat;
    };
    const candidates = new Map<Summary, Summary>();
    for (const summary of all) {
        const chat = originOf(summary) && isListed(summary) && !ctx.isSessionsSidebarPinnedConversation(summary) ? chatOf(summary) : undefined;
        if (chat) {
            candidates.set(summary, chat);
        }
    }
    if (candidates.size === 0) {
        return NONE;
    }
    const projects = new Map<string, MobileProjectEntry>();
    for (const project of ctx.host.projects) {
        for (const summary of index.conversationsForProject(project)) {
            if (!projects.has(summary.id)) {
                projects.set(summary.id, project);
            }
        }
    }
    const nested = new Map<string, MobileProjectEntry>();
    const threads = new Map<string, Summary[]>();
    for (const [summary, chat] of candidates) {
        const listedIn = projects.get(chat.id);
        if (listedIn && projects.has(summary.id)) {
            nested.set(summary.id, listedIn);
            if (!isSubagent(summary) || summary.id === ctx.host.transcriptOpenSummaryId) {
                threads.set(chat.id, [...threads.get(chat.id) ?? [], summary]);
            }
        }
    }
    threads.forEach(list => list.sort((left, right) => index.compareConversationOrder(left, right)));
    return { isNested: id => nested.has(id), under: id => threads.get(id) ?? [], projectOf: id => projects.get(id), listedIn: id => nested.get(id) };
}

/** `conversations` in the order of their rows, each followed by its threads unless the user collapsed them. */
export function expandSidebarThreads(conversations: readonly Summary[], threads: QaapSidebarThreads): Summary[] {
    return conversations.flatMap(summary => {
        const under = threads.under(summary.id);
        return under.length > 0 && !isSidebarThreadsCollapsed(summary.id) ? [summary, ...under] : [summary];
    });
}

/** What a row shows beyond a plain task: a thread its indent and its project, a chat with threads the arrow that folds them. */
export function decorateSidebarThreadRow(
    row: HTMLElement, summary: Summary, threads: QaapSidebarThreads, onToggle: () => void,
): HTMLElement {
    if (threads.isNested(summary.id)) {
        row.classList.add('theia-mod-thread');
        const project = threads.projectOf(summary.id);
        if (project && project.id !== threads.listedIn(summary.id)?.id) {
            const badge = document.createElement('span');
            badge.className = 'theia-mobile-projects-task-side-badge';
            badge.textContent = project.name;
            badge.title = nls.localize('qaap/sessionsSidebar/threadProject', 'This thread works in {0}', project.name);
            row.querySelector('.theia-mobile-projects-task-title')?.after(badge);
        }
        return row;
    }
    const count = threads.under(summary.id).length;
    if (count === 0) {
        return row;
    }
    const collapsed = isSidebarThreadsCollapsed(summary.id);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = `qaap-sidebar-threads-toggle codicon codicon-chevron-${collapsed ? 'right' : 'down'}`;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed
        ? nls.localize('qaap/sessionsSidebar/showThreads', 'Show its threads ({0})', String(count))
        : nls.localize('qaap/sessionsSidebar/hideThreads', 'Hide its threads ({0})', String(count));
    toggle.setAttribute('aria-label', toggle.title);
    toggle.addEventListener('click', event => {
        event.stopPropagation();
        setCollapsed(summary.id, !collapsed);
        onToggle();
    });
    row.classList.add('theia-mod-has-threads');
    row.prepend(toggle);
    return row;
}
