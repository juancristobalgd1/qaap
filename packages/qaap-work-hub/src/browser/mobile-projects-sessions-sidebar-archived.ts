// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QuickInputButton, QuickPickItem } from '@theia/core/lib/common/quick-pick-service';
import {
    conversationToSummary, updateConversation, type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { qaapProjectRemovalIdentity } from '@theia/qaap-shared-core/lib/common/qaap-project-removal-identity';
import { readLocalRemovedProjects, writeLocalRemovedProjects } from '@theia/qaap-shared-core/lib/browser/mobile-projects-session-cache';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { conversationWorktreeSourceCwd } from './mobile-projects-sessions-sidebar-conversation-projects';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';

/**
 * An archived conversation together with the project card it belongs to. `project` is undefined for an orphan: its
 * project has no card any more (the project was removed, or the archived conversation was the only thing that listed
 * it). An orphan is never opened with a made-up card; opening or restoring it puts the project back first (see
 * {@link restoreOrphanArchivedConversation}), so the card it lands under is the canonical one.
 */
export interface SessionsSidebarArchivedEntry {
    readonly project: MobileProjectEntry | undefined;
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
 * Archived conversations with the project card they belong to, matched exactly like the sidebar and the
 * unified search match live ones (canonical clone identity, task worktrees). One entry per conversation.
 * Archived conversations that no card claims are listed too, as orphans (`project` undefined).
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
    for (const summary of ctx.host.conversations?.threadStore?.listAllSummaries?.() ?? []) {
        if (isRestorableOrphanSummary(summary) && !projectById.has(summary.id)) {
            summaries.push(summary);
        }
    }
    return listArchivedConversations(summaries).map(summary => ({ project: projectById.get(summary.id), summary }));
}

/** An archived agent conversation with a folder: the only kind an orphan restore can put back under a project card. */
export function isRestorableOrphanSummary(summary: QaapAgentConversationSummaryDTO): boolean {
    return !!summary.archived && !!summary.cwd && summary.source !== 'theia-chat';
}

/**
 * Forgets the "removed project" marks that keep this conversation's project (its folder, or the source repository of
 * its task worktree) off the sidebar. Returns whether anything changed.
 */
export function releaseRemovedProjectMarks(summary: Pick<QaapAgentConversationSummaryDTO, 'cwd' | 'parallelBaseCwd'>, removed: Set<string>): boolean {
    let changed = false;
    for (const cwd of [summary.cwd, conversationWorktreeSourceCwd(summary as QaapAgentConversationSummaryDTO)]) {
        const identity = qaapProjectRemovalIdentity(cwd);
        if (identity && removed.delete(identity)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * Restores an orphan archived conversation: its project is no longer marked removed, the conversation is unarchived,
 * and the sidebar merges its projects again, so the conversation's folder gets its card back through the same
 * canonical merge as any live conversation (one repository, one card). Returns that card and the restored summary,
 * or undefined when no card claims it (the caller reports it).
 */
export async function restoreOrphanArchivedConversation(
    ctx: MobileProjectsSessionsSidebarUiContext,
    summary: QaapAgentConversationSummaryDTO,
): Promise<{ project: MobileProjectEntry; summary: QaapAgentConversationSummaryDTO } | undefined> {
    const removed = readLocalRemovedProjects();
    if (releaseRemovedProjectMarks(summary, removed)) {
        writeLocalRemovedProjects(removed);
    }
    const restored = conversationToSummary(await updateConversation(summary.id, { archived: false }));
    ctx.host.conversations?.recordSnapshot(restored);
    ctx.host.projects = ctx.mergeSessionsSidebarProjects(ctx.host.projects);
    ctx.refreshWorkHubSessionsSidebarList(true);
    const project = ctx.host.projects.find(candidate =>
        ctx.host.conversationIndexUi.conversationsForProject(candidate).some(candidateSummary => candidateSummary.id === summary.id));
    return project ? { project, summary: restored } : undefined;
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
        description: entry.project
            ? ctx.host.projectsService.getProjectCwd(entry.project)?.split('/').filter(Boolean).pop()
            : nls.localize('qaap/sessionsSidebar/archived/orphanDescription', '{0} · not in Projects',
                entry.summary.cwd?.split('/').filter(Boolean).pop() ?? ''),
        detail: entry.project
            ? formatArchivedRelativeTime(entry.summary.updatedAt, now)
            : nls.localize('qaap/sessionsSidebar/archived/orphanDetail', '{0} · opening it adds its project back',
                formatArchivedRelativeTime(entry.summary.updatedAt, now)),
        buttons: [unarchiveButton],
        entry,
    }));
    const restoreOrphan = async (item: ArchivedPickItem): Promise<{ project: MobileProjectEntry; summary: QaapAgentConversationSummaryDTO } | undefined> => {
        try {
            const restored = await restoreOrphanArchivedConversation(ctx, item.entry.summary);
            if (!restored) {
                ctx.host.messageService?.warn(nls.localize('qaap/sessionsSidebar/archived/orphanNoProject',
                    'The task was restored, but its project folder could not be added back to Projects.'));
            }
            return restored;
        } catch (error) {
            ctx.host.messageService?.error(nls.localize('qaap/sessionsSidebar/archived/orphanRestoreFailed',
                'Could not restore the task: {0}', error instanceof Error ? error.message : String(error)));
            return undefined;
        }
    };
    const unarchive = async (item: ArchivedPickItem): Promise<void> => {
        if (item.entry.project) {
            await ctx.host.onArchiveConversation?.(item.entry.project, item.entry.summary);
            if (ctx.host.conversations?.threadStore.getSummary(item.entry.summary.id)?.archived) {
                return;
            }
        } else if (!await restoreOrphan(item)) {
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
        if (!selected) {
            return;
        }
        ctx.host.sessionsSidebar?.hide();
        if (selected.entry.project) {
            void ctx.host.openConversationSummary(selected.entry.project, selected.entry.summary);
            return;
        }
        void restoreOrphan(selected).then(restored => {
            if (restored) {
                void ctx.host.openConversationSummary(restored.project, restored.summary);
            }
        });
    });
    quickPick.onDidTriggerItemButton(event => { void unarchive(event.item as ArchivedPickItem); });
    quickPick.onDidHide(() => quickPick.dispose());
    quickPick.show();
}
