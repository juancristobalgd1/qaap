// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { FileUri } from '@theia/core/lib/common/file-uri';
import type { QuickInputButton, QuickPickItem } from '@theia/core/lib/common/quick-pick-service';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
import { conversationCwdProjectId } from './mobile-projects-sessions-sidebar-conversation-projects';

/** An archived conversation together with the project card it belongs to. */
export interface SessionsSidebarArchivedEntry {
    readonly project: MobileProjectEntry;
    readonly summary: QaapAgentConversationSummaryDTO;
}

/** Archived summaries only, deduped by id (first occurrence wins), most recently updated first. */
export function listArchivedConversations<T extends { readonly id: string; readonly archived?: boolean; readonly updatedAt: number }>(
    summaries: readonly T[],
): T[] {
    const byId = new Map<string, T>();
    for (const summary of summaries) {
        if (summary.archived && !byId.has(summary.id)) {
            byId.set(summary.id, summary);
        }
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** The "Archived" filter item is offered only when there is at least one archived conversation to show. */
export function shouldShowArchivedFilterItem(archivedCount: number): boolean {
    return archivedCount > 0;
}

/** Compact relative time, reusing the Work Hub "updated" strings so translations stay shared. */
export function formatArchivedRelativeTime(updatedAt: number, now: number): string {
    const diff = Math.max(0, now - updatedAt);
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < hour) {
        return nls.localize('qaap/mobileProjects/updatedMinutes', '{0} min', String(Math.max(1, Math.round(diff / minute))));
    }
    if (diff < day) {
        return nls.localize('qaap/mobileProjects/updatedHours', '{0} h', String(Math.round(diff / hour)));
    }
    return nls.localize('qaap/mobileProjects/updatedDays', '{0} d', String(Math.round(diff / day)));
}

/**
 * Project context for an archived conversation whose repository has no sidebar card (e.g. a local workspace whose
 * only conversations are archived: the sidebar never synthesizes a card for archived history). Built like the
 * sidebar's conversation-cwd cards, but used only to open or restore the conversation, never added to the list.
 */
export function archivedConversationFallbackProject(summary: QaapAgentConversationSummaryDTO): MobileProjectEntry | undefined {
    const cwd = summary.parallelBaseCwd ?? summary.linkedWorktreeSourceCwd ?? summary.cwd;
    if (!cwd) {
        return undefined;
    }
    const uri = FileUri.create(cwd);
    return {
        id: conversationCwdProjectId(cwd), name: uri.path.base, uri,
        color: 'var(--theia-descriptionForeground)', branch: '', status: 'idle',
        task: '', progress: 0, agents: [], lastActive: '', tokens: '—', cost: '—', pinned: false, isCurrent: false,
    };
}

/**
 * Archived conversations with the project card they belong to, matched exactly like the sidebar and the
 * unified search match live ones (canonical clone identity, task worktrees). Archived history whose repository
 * has no card is still listed, with a fallback project context. One entry per conversation.
 */
export function collectArchivedSidebarEntries(ctx: MobileProjectsSessionsSidebarUiContext): SessionsSidebarArchivedEntry[] {
    const projectById = new Map<string, MobileProjectEntry>();
    const summaries: QaapAgentConversationSummaryDTO[] = [];
    for (const project of ctx.host.projects) {
        for (const summary of ctx.host.conversationIndexUi.conversationsForProjectIncludingArchived(project)) {
            if (summary.archived && !projectById.has(summary.id)) {
                projectById.set(summary.id, project);
                summaries.push(summary);
            }
        }
    }
    for (const summary of ctx.host.conversations?.threadStore.listAllSummaries() ?? []) {
        if (!summary.archived || projectById.has(summary.id)) {
            continue;
        }
        const fallback = archivedConversationFallbackProject(summary);
        if (fallback) {
            projectById.set(summary.id, fallback);
            summaries.push(summary);
        }
    }
    return listArchivedConversations(summaries).map(summary => ({ project: projectById.get(summary.id)!, summary }));
}

interface ArchivedPickItem extends QuickPickItem {
    readonly entry: SessionsSidebarArchivedEntry;
}

/**
 * Opens the archived conversations picker. Accepting an item opens it like the Unarchive-able search
 * result does; the inline "Unarchive" button reuses the kebab "Unarchive task" action and drops the item.
 */
export function openArchivedConversationsQuickPick(ctx: MobileProjectsSessionsSidebarUiContext): void {
    const quickInput = ctx.host.quickInputService;
    if (!quickInput) {
        return;
    }
    const now = Date.now();
    const unarchiveButton: QuickInputButton = {
        iconClass: 'codicon codicon-archive',
        tooltip: nls.localizeByDefault('Unarchive'),
    };
    const quickPick = quickInput.createQuickPick<ArchivedPickItem>();
    quickPick.placeholder = nls.localize('qaap/sessionsSidebar/archived/placeholder', 'Archived tasks');
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;
    // Like the pull-request search picker: a mouse click on a row must not lose focus (and close the picker)
    // before it is accepted, and an accept may arrive with only the active item set.
    quickPick.ignoreFocusOut = true;
    quickPick.items = collectArchivedSidebarEntries(ctx).map(entry => ({
        label: entry.summary.title || nls.localize('qaap/controlTower/untitledTask', 'Untitled task'),
        description: ctx.host.projectsService.getProjectCwd(entry.project)?.split('/').filter(Boolean).pop() ?? entry.project.name,
        detail: formatArchivedRelativeTime(entry.summary.updatedAt, now),
        buttons: [unarchiveButton],
        entry,
    }));
    const unarchive = async (item: ArchivedPickItem): Promise<void> => {
        await ctx.host.onArchiveConversation?.(item.entry.project, item.entry.summary);
        if (ctx.host.conversations?.threadStore.getSummary(item.entry.summary.id)?.archived) {
            return;
        }
        const remaining = quickPick.items.filter(candidate => candidate !== item);
        quickPick.items = remaining;
        if (remaining.length === 0) {
            quickPick.hide();
        }
        ctx.refreshWorkHubSessionsSidebarList(true);
    };
    quickPick.onDidAccept(() => {
        const selected = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
        quickPick.hide();
        if (selected) {
            ctx.host.sessionsSidebar?.hide();
            void ctx.host.openConversationSummary(selected.entry.project, selected.entry.summary);
        }
    });
    quickPick.onDidTriggerItemButton(event => { void unarchive(event.item as ArchivedPickItem); });
    quickPick.onDidHide(() => quickPick.dispose());
    quickPick.show();
}
