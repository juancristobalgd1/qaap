// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    conversationToSummary, deleteConversation, updateConversation, type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { qaapProjectCloneIdentities } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type {
    MobileWorkHubArchivedThread, MobileWorkHubProjectRow, MobileWorkHubProjectsSource,
} from './mobile-work-hub-projects-section';
import { collectArchivedSidebarEntries, restoreOrphanArchivedConversation } from './mobile-projects-sessions-sidebar-archived';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';

/** What the Projects settings need from the Work Hub panel (structural, so the section does not import the panel class). */
export interface MobileWorkHubProjectsPanelContract {
    readonly sessionsSidebarUi: MobileProjectsSessionsSidebarUiContext & {
        mergeSessionsSidebarProjects(projects: readonly MobileProjectEntry[]): MobileProjectEntry[];
    };
    openProject(project: MobileProjectEntry): Promise<void>;
    /** The confirmed "remove project" flow. */
    removeTranscriptProject(project: MobileProjectEntry): Promise<void>;
}

/** The canonical identity a project is listed under: its repository, else the card id (a local folder). */
export function mobileWorkHubProjectKey(project: MobileProjectEntry): string {
    return qaapProjectCloneIdentities(project)[0] ?? project.id;
}

/**
 * One row per repository from the sessions sidebar's project list. The list is already merged by
 * `mergeSessionsSidebarProjectsExtracted` (a task worktree or a second clone path folds into its source project);
 * rows are still keyed by canonical identity so nothing can list a repository twice.
 */
export function toMobileWorkHubProjectRows(
    projects: readonly MobileProjectEntry[],
    conversationsFor: (project: MobileProjectEntry) => readonly QaapAgentConversationSummaryDTO[],
    canRemove: (project: MobileProjectEntry) => boolean,
    pathOf: (project: MobileProjectEntry) => string | undefined,
): MobileWorkHubProjectRow[] {
    const rows = new Map<string, MobileWorkHubProjectRow>();
    for (const project of projects) {
        const key = mobileWorkHubProjectKey(project);
        if (rows.has(key)) {
            continue;
        }
        const conversations = conversationsFor(project).filter(summary => summary.source !== 'theia-chat');
        rows.set(key, {
            key,
            name: project.name,
            detail: project.github?.fullName ?? pathOf(project) ?? '',
            color: project.color,
            openThreads: conversations.filter(summary => !summary.archived).length,
            archivedThreads: conversations.filter(summary => summary.archived).length,
            isCurrent: project.isCurrent,
            canRemove: canRemove(project),
        });
    }
    return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `device` when the thread runs on this computer, `cloud` once it lives in the cloud (handoff lease), else by runtime. */
export function mobileWorkHubThreadEnvironment(summary: Pick<QaapAgentConversationSummaryDTO, 'handoff'>, desktop: boolean): 'device' | 'cloud' {
    const state = summary.handoff?.state;
    if (state === 'cloud' || state === 'returning') {
        return 'cloud';
    }
    return desktop ? 'device' : 'cloud';
}

/**
 * The Projects settings source over the live Work Hub panel: the same merged project list, the same card matching
 * (`conversationsForProjectIncludingArchived`) and the same archived entries as the sessions sidebar, and the same
 * conversation endpoints (PATCH `archived`, DELETE) as its menus.
 */
export class MobileWorkHubPanelProjectsSource implements MobileWorkHubProjectsSource {

    protected readonly projectsByKey = new Map<string, MobileProjectEntry>();
    protected readonly entriesById = new Map<string, { project: MobileProjectEntry | undefined; summary: QaapAgentConversationSummaryDTO }>();

    constructor(
        protected readonly getPanel: () => MobileWorkHubProjectsPanelContract | undefined,
        protected readonly desktop: boolean,
    ) { }

    protected get panel(): MobileWorkHubProjectsPanelContract {
        const panel = this.getPanel();
        if (!panel) {
            throw new Error(nls.localize('qaap/projectsSettings/unavailable', 'The Work Hub is not ready yet.'));
        }
        return panel;
    }

    async loadProjects(): Promise<readonly MobileWorkHubProjectRow[]> {
        const ui = this.panel.sessionsSidebarUi;
        const projects = ui.mergeSessionsSidebarProjects(await ui.host.projectsService.loadProjects());
        this.projectsByKey.clear();
        for (const project of projects) {
            const key = mobileWorkHubProjectKey(project);
            if (!this.projectsByKey.has(key)) {
                this.projectsByKey.set(key, project);
            }
        }
        return toMobileWorkHubProjectRows(
            projects,
            project => ui.host.conversationIndexUi.conversationsForProjectIncludingArchived(project),
            project => ui.host.projectsService.canRemove(project),
            project => ui.host.projectsService.getProjectCwd?.(project),
        );
    }

    async loadArchivedThreads(): Promise<readonly MobileWorkHubArchivedThread[]> {
        const ui = this.panel.sessionsSidebarUi;
        this.entriesById.clear();
        const threads: MobileWorkHubArchivedThread[] = [];
        for (const entry of collectArchivedSidebarEntries(ui)) {
            if (entry.summary.source === 'theia-chat') {
                continue;
            }
            this.entriesById.set(entry.summary.id, entry);
            threads.push({
                id: entry.summary.id,
                title: entry.summary.title || nls.localizeByDefault('Untitled'),
                projectKey: entry.project ? mobileWorkHubProjectKey(entry.project) : undefined,
                projectName: entry.project?.name ?? '',
                projectColor: entry.project?.color,
                createdAt: entry.summary.createdAt,
                archivedAt: entry.summary.updatedAt,
                environment: mobileWorkHubThreadEnvironment(entry.summary, this.desktop),
            });
        }
        return threads;
    }

    async openProject(key: string): Promise<void> {
        const project = this.projectsByKey.get(key);
        if (project) {
            await this.panel.openProject(project);
        }
    }

    async removeProject(key: string): Promise<void> {
        const project = this.projectsByKey.get(key);
        if (project) {
            await this.panel.removeTranscriptProject(project);
        }
    }

    async unarchiveThread(id: string): Promise<void> {
        const entry = this.entriesById.get(id);
        const ui = this.panel.sessionsSidebarUi;
        if (!entry) {
            return;
        }
        if (!entry.project) {
            // An orphan: its project is put back first so the thread lands under the canonical card.
            await restoreOrphanArchivedConversation(ui, entry.summary);
            return;
        }
        const updated = await updateConversation(id, { archived: false });
        ui.host.conversations?.recordSnapshot(conversationToSummary(updated));
        ui.refreshWorkHubSessionsSidebarList(true);
    }

    async deleteThread(id: string): Promise<void> {
        const entry = this.entriesById.get(id);
        const ui = this.panel.sessionsSidebarUi;
        if (!entry) {
            return;
        }
        // Uncommitted work in the thread's own worktree is kept: the backend only removes a clean worktree.
        await deleteConversation(id, { keepDirtyWorktree: true });
        ui.host.conversations?.removeSnapshot(entry.summary.id, entry.summary.cwd, entry.summary.source);
        ui.refreshWorkHubSessionsSidebarList(true);
    }

    onDidChange(listener: () => void): Disposable {
        const conversations = this.getPanel()?.sessionsSidebarUi.host.conversations;
        return conversations?.onDidChange(() => listener()) ?? Disposable.NULL;
    }
}
