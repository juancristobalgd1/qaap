// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isQaapAgentTaskUnreadReply,
    resolveQaapAgentTaskVisualStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';
import { collapseOlderFailedDuplicateTitles } from '@theia/qaap-transcript/lib/common/qaap-failed-duplicate-collapse';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    buildQaapControlTowerFingerprint,
    buildQaapControlTowerModel,
    QAAP_CONTROL_TOWER_BUCKET_ORDER,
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

function bucketLabel(bucket: QaapControlTowerBucketId): string {
    switch (bucket) {
        case 'needs-you':
            return nls.localize('qaap/controlTower/bucketNeedsYou', 'Needs you');
        case 'working':
            return nls.localizeByDefault('Working');
        case 'ready':
            return nls.localize('qaap/controlTower/bucketReady', 'Ready');
    }
}

function createBucketPillIcon(bucket: QaapControlTowerBucketId): HTMLElement {
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    if (bucket === 'working') {
        icon.className = 'qaap-work-hub-control-tower-pulse';
        return icon;
    }
    icon.className = bucket === 'needs-you'
        ? 'codicon codicon-warning qaap-work-hub-control-tower-pill-icon'
        : 'codicon codicon-pass qaap-work-hub-control-tower-pill-icon';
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

/**
 * Renders the actionable cross-project Control Tower strip + collapsible triage tray
 * at the top of the Work Hub sessions sidebar. Returns `undefined` when nothing is actionable.
 */
export function createWorkHubControlTowerSection(
    ctx: MobileProjectsSessionsSidebarUiContext,
    model: WorkHubControlTowerModel,
    options: { readonly onActivate: () => void },
): HTMLElement | undefined {
    if (model.totalCount === 0) {
        return undefined;
    }
    const activeBucket = resolveActiveQaapControlTowerBucket(model, ctx.controlTowerSelectedBucket);

    const section = document.createElement('section');
    section.className = 'qaap-work-hub-control-tower';
    section.setAttribute('aria-label', nls.localize('qaap/controlTower/regionLabel', 'Active tasks triage'));

    const pills = document.createElement('div');
    pills.className = 'qaap-work-hub-control-tower-pills';
    pills.setAttribute('role', 'tablist');
    pills.setAttribute('aria-label', nls.localize('qaap/controlTower/bucketsLabel', 'Task status groups'));

    for (const bucket of QAAP_CONTROL_TOWER_BUCKET_ORDER) {
        const count = model.counts[bucket];
        if (count === 0) {
            continue;
        }
        const selected = activeBucket === bucket;
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.role = 'tab';
        pill.className = `qaap-work-hub-control-tower-pill theia-mod-${bucket}`;
        pill.dataset.qaapControlTowerBucket = bucket;
        pill.setAttribute('aria-selected', String(selected));
        pill.setAttribute('aria-expanded', String(selected));
        if (selected) {
            pill.classList.add('theia-mod-active');
        }
        const label = document.createElement('span');
        label.className = 'qaap-work-hub-control-tower-pill-label';
        label.textContent = bucketLabel(bucket);
        const countEl = document.createElement('span');
        countEl.className = 'qaap-work-hub-control-tower-pill-count';
        countEl.textContent = String(count);
        pill.append(createBucketPillIcon(bucket), label, countEl);
        pill.addEventListener('click', event => {
            event.stopPropagation();
            if (activeBucket === bucket) {
                ctx.controlTowerSelectedBucket = 'none';
            } else {
                ctx.controlTowerSelectedBucket = bucket;
                ctx.controlTowerExpandedAll = false;
            }
            ctx.refreshWorkHubSessionsSidebarList(true);
        });
        pills.append(pill);
    }

    section.append(pills);

    if (!activeBucket) {
        return section;
    }

    const items = model.buckets[activeBucket];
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
