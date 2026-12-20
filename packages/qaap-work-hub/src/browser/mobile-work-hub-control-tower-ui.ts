// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import {
    conversationToSummary,
    isFailedRunSummary,
    updateConversation,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isQaapAgentTaskUnreadReply,
    resolveQaapAgentTaskVisualStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';
import { collapseOlderFailedDuplicateTitles } from '@theia/qaap-transcript/lib/common/qaap-failed-duplicate-collapse';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    buildQaapControlTowerFingerprint,
    buildQaapControlTowerModel,
    QAAP_CONTROL_TOWER_PREVIEW_LIMIT,
    resolveActiveQaapControlTowerBucket,
    type QaapControlTowerBucketId,
    type QaapControlTowerCandidate,
    type QaapControlTowerItem,
    type QaapControlTowerModel,
} from '../common/qaap-work-hub-control-tower';
import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';

export type WorkHubControlTowerModel = QaapControlTowerModel<MobileProjectEntry, QaapAgentConversationSummaryDTO>;
export type WorkHubControlTowerItem = QaapControlTowerItem<MobileProjectEntry, QaapAgentConversationSummaryDTO>;

/**
 * Collects actionable conversations across every loaded project for the sidebar Control Tower.
 * Reuses the sidebar's failed-duplicate collapse per project so repeated failed retries do not flood triage.
 */
export function collectWorkHubControlTowerModel(
    ctx: MobileProjectsSessionsSidebarUiContext,
    projects: readonly MobileProjectEntry[],
): WorkHubControlTowerModel {
    const candidates: QaapControlTowerCandidate<MobileProjectEntry, QaapAgentConversationSummaryDTO>[] = [];
    const indexUi = ctx.host.conversationIndexUi;
    if (!indexUi) {
        return buildQaapControlTowerModel(candidates);
    }
    for (const project of projects) {
        const raw = [...indexUi.conversationsForProject(project)]
            .sort((a, b) => indexUi.compareConversationOrder(a, b));
        if (raw.length === 0) {
            continue;
        }
        const openId = ctx.host.transcriptOpenSummaryId;
        const collapsed = collapseOlderFailedDuplicateTitles(raw, {
            hideSupersededBySuccess: true,
            ...(openId ? { keepIds: new Set([openId]) } : {}),
        });
        for (const summary of collapsed.conversations) {
            const task = indexUi.summaryToTaskView(summary);
            const unread = typeof indexUi.isConversationUnread === 'function'
                ? indexUi.isConversationUnread(summary)
                : false;
            const unreadReply = isQaapAgentTaskUnreadReply(summary, unread);
            const visualStatus = resolveQaapAgentTaskVisualStatus(task, summary, unread);
            candidates.push({
                conversationId: summary.id,
                projectId: project.id,
                projectName: project.name,
                title: summary.title || task.title || nls.localize('qaap/controlTower/untitledTask', 'Untitled task'),
                updatedAt: summary.updatedAt ?? 0,
                visualStatus,
                unreadReply,
                failedDuplicateCount: collapsed.hiddenFailedByKeptId.get(summary.id) ?? 0,
                project,
                summary,
            });
        }
    }
    return buildQaapControlTowerModel(candidates);
}

/** Structural fingerprint for the Control Tower, included in the sessions sidebar layout fingerprint. */
export function buildSessionsSidebarControlTowerFingerprint(
    ctx: MobileProjectsSessionsSidebarUiContext,
    projects: readonly MobileProjectEntry[],
): string {
    const model = collectWorkHubControlTowerModel(ctx, projects);
    const activeBucket = resolveActiveQaapControlTowerBucket(model, ctx.controlTowerSelectedBucket);
    return buildQaapControlTowerFingerprint(
        model,
        activeBucket,
        ctx.controlTowerExpandedAll,
        ctx.host.transcriptOpenSummaryId,
    );
}

export function controlTowerBucketLabel(bucket: QaapControlTowerBucketId): string {
    switch (bucket) {
        case 'needs-you':
            return nls.localize('qaap/controlTower/bucketNeedsYou', 'Needs you');
        case 'working':
            return nls.localizeByDefault('Working');
        case 'ready':
            return nls.localize('qaap/controlTower/bucketReady', 'Ready');
        case 'unread':
            return nls.localize('qaap/controlTower/bucketUnread', 'Unread');
    }
}

export function createControlTowerBucketIcon(bucket: QaapControlTowerBucketId): HTMLElement {
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    if (bucket === 'working') {
        icon.className = 'qaap-work-hub-control-tower-pulse';
        return icon;
    }
    if (bucket === 'unread') {
        icon.className = 'qaap-work-hub-control-tower-unread-dot';
        return icon;
    }
    icon.className = bucket === 'needs-you'
        ? 'codicon codicon-warning qaap-work-hub-control-tower-pill-icon theia-mod-needs-you'
        : 'codicon codicon-pass qaap-work-hub-control-tower-pill-icon theia-mod-ready';
    return icon;
}

function createRowLeadingGlyph(item: WorkHubControlTowerItem): HTMLElement {
    const glyph = document.createElement('span');
    glyph.setAttribute('aria-hidden', 'true');
    if (item.visualStatus.id === 'running') {
        glyph.className = 'qaap-work-hub-control-tower-pulse theia-mod-row';
        return glyph;
    }
    if (item.visualStatus.iconClass) {
        glyph.className = `codicon ${item.visualStatus.iconClass} qaap-work-hub-control-tower-row-icon`;
        glyph.style.color = item.visualStatus.color;
        return glyph;
    }
    glyph.className = 'qaap-work-hub-control-tower-unread-dot';
    return glyph;
}

function rowStatusBadgeText(item: WorkHubControlTowerItem): string {
    if (item.bucket === 'ready' && item.visualStatus.id !== 'pr-ready' && item.unreadReply) {
        return nls.localize('qaap/controlTower/statusUnread', 'new reply');
    }
    return nls.localize(item.visualStatus.labelKey, item.visualStatus.label);
}

export interface WorkHubControlTowerSectionOptions {
    readonly onActivate: () => void;
    /** Optional override for unit tests to avoid opening a real DOM ConfirmDialog. */
    readonly confirmArchiveFailed?: (count: number) => Promise<boolean>;
    /** Optional override for unit tests to stub the backend archive call. */
    readonly archiveConversation?: (id: string) => Promise<QaapAgentConversationDTO | void>;
}

/**
 * Collects all failed summaries represented by `failedItems`, including older collapsed failed
 * duplicates with the same title in each project so archiving them does not resurface duplicates.
 */
function collectFailedArchiveTargets(
    ctx: MobileProjectsSessionsSidebarUiContext,
    failedItems: readonly WorkHubControlTowerItem[],
): QaapAgentConversationSummaryDTO[] {
    const byId = new Map<string, QaapAgentConversationSummaryDTO>();
    const indexUi = ctx.host.conversationIndexUi;
    const failedTitlesByProject = new Map<string, Set<string>>();
    for (const item of failedItems) {
        byId.set(item.conversationId, item.summary);
        const normalizedTitle = (item.summary.title ?? '').trim().toLowerCase();
        if (normalizedTitle) {
            let set = failedTitlesByProject.get(item.projectId);
            if (!set) {
                set = new Set<string>();
                failedTitlesByProject.set(item.projectId, set);
            }
            set.add(normalizedTitle);
        }
    }
    if (indexUi) {
        const seenProjects = new Set<string>();
        for (const item of failedItems) {
            if (seenProjects.has(item.projectId)) {
                continue;
            }
            seenProjects.add(item.projectId);
            const titles = failedTitlesByProject.get(item.projectId);
            if (!titles || titles.size === 0) {
                continue;
            }
            for (const candidate of indexUi.conversationsForProject(item.project)) {
                if (byId.has(candidate.id) || candidate.archived || !isFailedRunSummary(candidate)) {
                    continue;
                }
                if (titles.has((candidate.title ?? '').trim().toLowerCase())) {
                    byId.set(candidate.id, candidate);
                }
            }
        }
    }
    return [...byId.values()];
}

/**
 * Renders the filtered cross-project Control Tower task list when the user explicitly selected
 * a status filter (`Needs you`, `Working`, or `Ready`) from the sidebar Filter & sort menu.
 * Returns `undefined` when no status filter is active so it uses zero vertical space by default.
 */
export function createWorkHubControlTowerSection(
    ctx: MobileProjectsSessionsSidebarUiContext,
    model: WorkHubControlTowerModel,
    options: WorkHubControlTowerSectionOptions,
): HTMLElement | undefined {
    const activeBucket = resolveActiveQaapControlTowerBucket(model, ctx.controlTowerSelectedBucket);
    if (!activeBucket) {
        return undefined;
    }

    const section = document.createElement('section');
    section.className = 'qaap-work-hub-control-tower';
    section.setAttribute('aria-label', nls.localize('qaap/controlTower/regionLabel', 'Active tasks triage'));

    const items = model.buckets[activeBucket];

    const header = document.createElement('div');
    header.className = `qaap-work-hub-control-tower-active-filter theia-mod-${activeBucket}`;
    header.dataset.qaapControlTowerBucket = activeBucket;

    const label = document.createElement('span');
    label.className = 'qaap-work-hub-control-tower-pill-label';
    label.textContent = controlTowerBucketLabel(activeBucket);

    const countEl = document.createElement('span');
    countEl.className = 'qaap-work-hub-control-tower-pill-count';
    countEl.textContent = String(items.length);

    let bulkActionBtn: HTMLButtonElement | undefined;
    if (activeBucket === 'ready') {
        const unreadItems = items.filter(item => item.unreadReply);
        if (unreadItems.length > 0 && ctx.host.unreadTrackerUi) {
            bulkActionBtn = document.createElement('button');
            bulkActionBtn.type = 'button';
            bulkActionBtn.className = 'qaap-work-hub-control-tower-bulk-action';
            bulkActionBtn.dataset.qaapControlTowerBulkAction = 'mark-all-read';
            bulkActionBtn.textContent = nls.localize('qaap/controlTower/markAllRead', 'Mark read');
            const title = nls.localize(
                'qaap/controlTower/markAllReadTitle',
                'Mark all {0} unread replies as read',
                String(unreadItems.length),
            );
            bulkActionBtn.title = title;
            bulkActionBtn.setAttribute('aria-label', title);
            bulkActionBtn.addEventListener('click', event => {
                event.stopPropagation();
                ctx.host.unreadTrackerUi?.markConversationsRead(unreadItems.map(item => item.summary));
                ctx.refreshWorkHubSessionsSidebarList(true);
                ctx.host.renderList?.();
            });
        }
    } else if (activeBucket === 'needs-you') {
        const failedItems = items.filter(item => item.visualStatus.id === 'failed');
        if (failedItems.length > 0) {
            bulkActionBtn = document.createElement('button');
            bulkActionBtn.type = 'button';
            bulkActionBtn.className = 'qaap-work-hub-control-tower-bulk-action';
            bulkActionBtn.dataset.qaapControlTowerBulkAction = 'archive-failed';
            bulkActionBtn.textContent = nls.localize('qaap/controlTower/archiveFailed', 'Archive failed');
            const targets = collectFailedArchiveTargets(ctx, failedItems);
            const title = nls.localize(
                'qaap/controlTower/archiveFailedTitle',
                'Archive {0} failed runs across all projects',
                String(targets.length),
            );
            bulkActionBtn.title = title;
            bulkActionBtn.setAttribute('aria-label', title);
            bulkActionBtn.addEventListener('click', async event => {
                event.stopPropagation();
                if (!bulkActionBtn || bulkActionBtn.disabled) {
                    return;
                }
                const confirmed = options.confirmArchiveFailed
                    ? await options.confirmArchiveFailed(targets.length)
                    : Boolean(await new ConfirmDialog({
                        title: nls.localize('qaap/controlTower/archiveFailedConfirmTitle', 'Archive failed runs'),
                        msg: targets.length === 1
                            ? nls.localize(
                                'qaap/controlTower/archiveFailedConfirmOne',
                                'Archive 1 failed run? You can still inspect archived chats later.',
                            )
                            : nls.localize(
                                'qaap/controlTower/archiveFailedConfirmMany',
                                'Archive {0} failed runs across all projects? You can still inspect archived chats later.',
                                String(targets.length),
                            ),
                    }).open());
                if (!confirmed) {
                    return;
                }
                bulkActionBtn.disabled = true;
                const openId = ctx.host.transcriptOpenSummaryId;
                let closedOpen = false;
                for (const summary of targets) {
                    // Optimistically mark archived: true rather than removeSnapshot so we never leave
                    // a deletedConversationIds tombstone that ignores later unarchives.
                    ctx.host.conversations?.recordSnapshot({ ...summary, archived: true });
                    if (openId && summary.id === openId) {
                        closedOpen = true;
                    }
                }
                if (closedOpen) {
                    ctx.host.transcriptSheetUi?.closeTranscriptSheet();
                }
                ctx.refreshWorkHubSessionsSidebarList(true);
                ctx.host.renderList?.();
                const archiveFn = options.archiveConversation
                    ?? ((id: string) => updateConversation(id, { archived: true }));
                const results = await Promise.allSettled(targets.map(summary => archiveFn(summary.id)));
                let firstError: unknown;
                let needsRefresh = false;
                results.forEach((result, index) => {
                    if (result.status === 'rejected') {
                        firstError ??= result.reason;
                        ctx.host.conversations?.recordSnapshot(targets[index]);
                        needsRefresh = true;
                    } else if (result.value && typeof result.value === 'object' && 'id' in result.value) {
                        ctx.host.conversations?.recordSnapshot(conversationToSummary(result.value));
                        needsRefresh = true;
                    }
                });
                if (needsRefresh) {
                    ctx.refreshWorkHubSessionsSidebarList(true);
                    ctx.host.renderList?.();
                }
                if (firstError !== undefined) {
                    ctx.host.messageService?.error(nls.localize(
                        'qaap/controlTower/archiveFailedError',
                        'Could not archive failed runs: {0}',
                        firstError instanceof Error ? firstError.message : String(firstError),
                    ));
                }
            });
        }
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'qaap-work-hub-control-tower-clear codicon codicon-close';
    const clearLabel = nls.localize('qaap/controlTower/clearFilter', 'Clear status filter');
    clearBtn.title = clearLabel;
    clearBtn.setAttribute('aria-label', clearLabel);
    clearBtn.addEventListener('click', event => {
        event.stopPropagation();
        ctx.controlTowerSelectedBucket = 'none';
        ctx.controlTowerExpandedAll = false;
        ctx.refreshWorkHubSessionsSidebarList(true);
    });

    const headerActions = document.createElement('div');
    headerActions.className = 'qaap-work-hub-control-tower-active-actions';
    if (bulkActionBtn) {
        headerActions.append(bulkActionBtn);
    }
    headerActions.append(clearBtn);

    header.append(createControlTowerBucketIcon(activeBucket), label, countEl, headerActions);
    section.append(header);

    const visibleItems = ctx.controlTowerExpandedAll
        ? items
        : items.slice(0, QAAP_CONTROL_TOWER_PREVIEW_LIMIT);

    const list = document.createElement('div');
    list.className = `qaap-work-hub-control-tower-list theia-mod-${activeBucket}`;
    list.setAttribute('role', 'tabpanel');
    list.dataset.qaapControlTowerActiveBucket = activeBucket;

    for (const item of visibleItems) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `qaap-work-hub-control-tower-row ${item.visualStatus.className}`;
        row.dataset.qaapControlTowerConversationId = item.conversationId;
        const isCurrent = ctx.host.transcriptOpenSummaryId === item.conversationId;
        if (isCurrent) {
            row.classList.add('theia-mod-current');
            row.setAttribute('aria-current', 'true');
        }
        const title = document.createElement('span');
        title.className = 'qaap-work-hub-control-tower-row-title';
        title.textContent = item.title;
        title.title = `${item.projectName} · ${item.title}`;

        const meta = document.createElement('span');
        meta.className = 'qaap-work-hub-control-tower-row-meta';

        const projectBadge = document.createElement('span');
        projectBadge.className = 'qaap-work-hub-control-tower-project';
        projectBadge.textContent = item.projectName;

        const statusBadge = document.createElement('span');
        statusBadge.className = 'qaap-work-hub-control-tower-status';
        const dupSuffix = (item.failedDuplicateCount ?? 0) > 0 ? ` +${item.failedDuplicateCount}` : '';
        statusBadge.textContent = `${rowStatusBadgeText(item)}${dupSuffix}`;

        meta.append(projectBadge, statusBadge);
        row.append(createRowLeadingGlyph(item), title, meta);
        row.addEventListener('click', event => {
            event.stopPropagation();
            ctx.beginSessionsSidebarConversationActivation(item.conversationId);
            ctx.host.openConversationSummary(item.project, item.summary).catch(() => undefined);
            options.onActivate();
        });
        list.append(row);
    }

    if (items.length > QAAP_CONTROL_TOWER_PREVIEW_LIMIT) {
        const toggleMore = document.createElement('button');
        toggleMore.type = 'button';
        toggleMore.className = 'qaap-work-hub-control-tower-more';
        toggleMore.textContent = ctx.controlTowerExpandedAll
            ? nls.localizeByDefault('Show less')
            : nls.localize('qaap/controlTower/showAll', 'Show all ({0})', items.length);
        toggleMore.addEventListener('click', event => {
            event.stopPropagation();
            ctx.controlTowerExpandedAll = !ctx.controlTowerExpandedAll;
            ctx.refreshWorkHubSessionsSidebarList(true);
        });
        list.append(toggleMore);
    }

    section.append(list);
    return section;
}
