// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type {
    QaapAgentTaskVisualStatus,
    QaapAgentTaskVisualStatusId,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';

/** Actionable triage buckets surfaced in the Work Hub Control Tower. */
export type QaapControlTowerBucketId = 'needs-you' | 'working' | 'ready' | 'unread';

/** User bucket selection: a specific bucket, explicitly collapsed (`none`), or automatic (`undefined`). */
export type QaapControlTowerBucketSelection = QaapControlTowerBucketId | 'none' | undefined;

export const QAAP_CONTROL_TOWER_BUCKET_ORDER: readonly QaapControlTowerBucketId[] = [
    'needs-you',
    'working',
    'ready',
    'unread',
];

/** Default number of rows shown before the inline "Show all" toggle expands the rest. */
export const QAAP_CONTROL_TOWER_PREVIEW_LIMIT = 4;

export interface QaapControlTowerCandidate<TProject = unknown, TSummary = unknown> {
    readonly conversationId: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly title: string;
    readonly updatedAt: number;
    readonly visualStatus: QaapAgentTaskVisualStatus;
    readonly unreadReply: boolean;
    readonly failedDuplicateCount?: number;
    readonly project: TProject;
    readonly summary: TSummary;
}

export interface QaapControlTowerItem<TProject = unknown, TSummary = unknown>
    extends QaapControlTowerCandidate<TProject, TSummary> {
    readonly bucket: QaapControlTowerBucketId;
    readonly urgencyRank: number;
}

export interface QaapControlTowerModel<TProject = unknown, TSummary = unknown> {
    readonly buckets: Readonly<Record<QaapControlTowerBucketId, readonly QaapControlTowerItem<TProject, TSummary>[]>>;
    readonly counts: Readonly<Record<QaapControlTowerBucketId, number>>;
    readonly totalCount: number;
}

const NEEDS_YOU_STATUS_RANK: Partial<Record<QaapAgentTaskVisualStatusId, number>> = {
    'needs-you': 100,
    'blocked': 95,
    'failed': 80,
    'interrupted': 75,
    'pr-conflicts': 70,
    'checks-failed': 65,
    'warnings': 60,
};

const WORKING_STATUS_RANK: Partial<Record<QaapAgentTaskVisualStatusId, number>> = {
    'running': 100,
    'queued': 80,
    'background': 60,
    'checks-pending': 40,
};

/**
 * Maps a conversation's visual status and unread state into an actionable Control Tower bucket.
 * Non-actionable terminal or historical states (`idle`, `verified`, `pr-merged`, `cancelled`, …) return `undefined`.
 */
export function classifyQaapControlTowerBucket(
    visualStatusId: QaapAgentTaskVisualStatusId,
    unreadReply: boolean,
): QaapControlTowerBucketId | undefined {
    if (NEEDS_YOU_STATUS_RANK[visualStatusId] !== undefined) {
        return 'needs-you';
    }
    if (WORKING_STATUS_RANK[visualStatusId] !== undefined) {
        return 'working';
    }
    if (visualStatusId === 'pr-ready' || unreadReply) {
        return 'ready';
    }
    return undefined;
}

function resolveUrgencyRank(
    bucket: QaapControlTowerBucketId,
    visualStatusId: QaapAgentTaskVisualStatusId,
    unreadReply: boolean,
): number {
    if (bucket === 'needs-you') {
        return NEEDS_YOU_STATUS_RANK[visualStatusId] ?? 50;
    }
    if (bucket === 'working') {
        return WORKING_STATUS_RANK[visualStatusId] ?? 50;
    }
    if (visualStatusId === 'pr-ready') {
        return unreadReply ? 100 : 90;
    }
    return 70;
}

function compareControlTowerItems<TProject, TSummary>(
    left: QaapControlTowerItem<TProject, TSummary>,
    right: QaapControlTowerItem<TProject, TSummary>,
): number {
    if (left.urgencyRank !== right.urgencyRank) {
        return right.urgencyRank - left.urgencyRank;
    }
    if (left.updatedAt !== right.updatedAt) {
        return right.updatedAt - left.updatedAt;
    }
    return left.conversationId.localeCompare(right.conversationId);
}

/**
 * Builds the cross-project Control Tower triage model from candidate conversations.
 * Duplicate conversation IDs are deduplicated keeping the first occurrence.
 */
export function buildQaapControlTowerModel<TProject, TSummary>(
    candidates: readonly QaapControlTowerCandidate<TProject, TSummary>[],
): QaapControlTowerModel<TProject, TSummary> {
    const needsYou: QaapControlTowerItem<TProject, TSummary>[] = [];
    const working: QaapControlTowerItem<TProject, TSummary>[] = [];
    const ready: QaapControlTowerItem<TProject, TSummary>[] = [];
    const unread: QaapControlTowerItem<TProject, TSummary>[] = [];
    const seenIds = new Set<string>();

    for (const candidate of candidates) {
        if (!candidate.conversationId || seenIds.has(candidate.conversationId)) {
            continue;
        }
        seenIds.add(candidate.conversationId);
        if (candidate.unreadReply) {
            unread.push({
                ...candidate,
                bucket: 'unread',
                urgencyRank: 70,
            });
        }
        const bucket = classifyQaapControlTowerBucket(candidate.visualStatus.id, candidate.unreadReply);
        if (!bucket) {
            continue;
        }
        const item: QaapControlTowerItem<TProject, TSummary> = {
            ...candidate,
            bucket,
            urgencyRank: resolveUrgencyRank(bucket, candidate.visualStatus.id, candidate.unreadReply),
        };
        if (bucket === 'needs-you') {
            needsYou.push(item);
        } else if (bucket === 'working') {
            working.push(item);
        } else {
            ready.push(item);
        }
    }

    needsYou.sort(compareControlTowerItems);
    working.sort(compareControlTowerItems);
    ready.sort(compareControlTowerItems);
    unread.sort(compareControlTowerItems);

    const counts: Record<QaapControlTowerBucketId, number> = {
        'needs-you': needsYou.length,
        'working': working.length,
        'ready': ready.length,
        'unread': unread.length,
    };

    return {
        buckets: {
            'needs-you': needsYou,
            'working': working,
            'ready': ready,
            'unread': unread,
        },
        counts,
        totalCount: needsYou.length + working.length + ready.length,
    };
}

/**
 * Resolves which Control Tower status filter bucket is currently active.
 * Opt-in only (selected via the sidebar Filter & sort menu) so the sidebar never auto-expands
 * a triage strip above Projects. Clears automatically when the chosen bucket empties.
 */
export function resolveActiveQaapControlTowerBucket<TProject, TSummary>(
    model: QaapControlTowerModel<TProject, TSummary>,
    selection: QaapControlTowerBucketSelection,
): QaapControlTowerBucketId | undefined {
    if (!selection || selection === 'none') {
        return undefined;
    }
    return model.counts[selection] > 0 ? selection : undefined;
}

/**
 * Stable structural fingerprint of the Control Tower strip + expanded tray so the sessions sidebar
 * repaints when counts, active bucket, or visible tray rows change without rebuilding on noise.
 */
export function buildQaapControlTowerFingerprint<TProject, TSummary>(
    model: QaapControlTowerModel<TProject, TSummary>,
    activeBucket: QaapControlTowerBucketId | undefined,
    expandedAll: boolean,
    currentConversationId?: string,
): string {
    if (model.totalCount === 0 && model.counts.unread === 0) {
        return 'ct:0';
    }
    const parts: string[] = [
        `ct:${model.counts['needs-you']},${model.counts.working},${model.counts.ready},${model.counts.unread}`,
        `a:${activeBucket ?? 'none'}`,
        `x:${expandedAll ? 1 : 0}`,
    ];
    if (activeBucket) {
        const items = model.buckets[activeBucket];
        const visible = expandedAll ? items : items.slice(0, QAAP_CONTROL_TOWER_PREVIEW_LIMIT);
        for (const item of visible) {
            const isCurrent = currentConversationId === item.conversationId ? 1 : 0;
            parts.push(
                `${item.conversationId}:${item.projectId}:${item.visualStatus.id}:${item.unreadReply ? 1 : 0}:${item.failedDuplicateCount ?? 0}:${isCurrent}:${item.title}`,
            );
        }
    }
    return parts.join(';');
}
