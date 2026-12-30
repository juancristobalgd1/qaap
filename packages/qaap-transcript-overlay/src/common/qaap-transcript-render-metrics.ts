// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Dev/bench counters for transcript hot-path renders (enable via enableTranscriptRenderMetrics). */
export type QaapTranscriptRenderMetricKind =
    | 'sse_scheduled'
    | 'sse_flushed'
    | 'sse_summary_metadata_skip'
    | 'sse_summary_fingerprint_check'
    | 'approval_sync'
    | 'approval_sync_skipped'
    | 'render_full'
    | 'render_patch_activity'
    | 'render_patch_activity_in_place'
    | 'render_patch_activity_replace'
    | 'render_patch_last_agent'
    | 'render_patch_last_agent_in_place'
    | 'render_patch_last_agent_replace'
    | 'render_patch_last_agent_replace_no_prev'
    | 'render_patch_last_agent_replace_predicates'
    | 'render_patch_last_agent_replace_applier'
    | 'render_patch_last_agent_replace_thinking'
    | 'render_patch_last_agent_append_missing_row'
    | 'render_patch_last_agent_timeline_fallback'
    | 'render_patch_append'
    | 'render_patch_none'
    | 'render_patch_none_not_streaming'
    | 'render_patch_none_conversation_switched'
    | 'render_patch_none_prior_diverged'
    | 'render_patch_none_tail_empty'
    | 'render_patch_none_tail_unchanged'
    | 'render_patch_none_count_shrunk'
    | 'render_patch_none_tail_role'
    | 'render_full_rows_reused'
    | 'render_full_rows_rebuilt'
    | 'render_skip_unchanged_tail'
    | 'render_skip_unchanged_settled'
    | 'timeline_sync'
    | 'timeline_sync_skipped'
    | 'timeline_event_patch'
    | 'timeline_event_rebuild'
    | 'timeline_event_partial_rebuild'
    | 'timeline_event_sync_skipped'
    | 'timeline_event_item_sync_skipped'
    | 'timeline_create'
    | 'timeline_upgrade'
    | 'timeline_item_sync'
    | 'timeline_item_sync_light'
    | 'timeline_item_sync_skipped'
    | 'markdown_worker_coalesced'
    | 'markdown_worker_timeout'
    | 'markdown_tail_full_reset'
    | 'markdown_tail_block_reused'
    | 'markdown_tail_code_patched'
    | 'markdown_tail_block_replaced'
    /** A long streaming list or table that kept its unchanged leading rows. */
    | 'markdown_tail_rows_patched';

export type QaapTranscriptRenderMetricsSnapshot = Readonly<Record<QaapTranscriptRenderMetricKind, number>> & {
    readonly enabled: boolean;
};

const METRICS_GLOBAL_KEY = '__QAAP_TRANSCRIPT_RENDER_METRICS__';

type MetricsStore = {
    enabled: boolean;
    counts: Record<QaapTranscriptRenderMetricKind, number>;
};

const EMPTY_COUNTS = (): Record<QaapTranscriptRenderMetricKind, number> => ({
    sse_scheduled: 0,
    sse_flushed: 0,
    sse_summary_metadata_skip: 0,
    sse_summary_fingerprint_check: 0,
    approval_sync: 0,
    approval_sync_skipped: 0,
    render_full: 0,
    render_patch_activity: 0,
    render_patch_activity_in_place: 0,
    render_patch_activity_replace: 0,
    render_patch_last_agent: 0,
    render_patch_last_agent_in_place: 0,
    render_patch_last_agent_replace: 0,
    render_patch_last_agent_replace_no_prev: 0,
    render_patch_last_agent_replace_predicates: 0,
    render_patch_last_agent_replace_applier: 0,
    render_patch_last_agent_replace_thinking: 0,
    render_patch_last_agent_append_missing_row: 0,
    render_patch_last_agent_timeline_fallback: 0,
    render_patch_append: 0,
    render_patch_none: 0,
    render_patch_none_not_streaming: 0,
    render_patch_none_conversation_switched: 0,
    render_patch_none_prior_diverged: 0,
    render_patch_none_tail_empty: 0,
    render_patch_none_tail_unchanged: 0,
    render_patch_none_count_shrunk: 0,
    render_patch_none_tail_role: 0,
    render_full_rows_reused: 0,
    render_full_rows_rebuilt: 0,
    render_skip_unchanged_tail: 0,
    render_skip_unchanged_settled: 0,
    timeline_sync: 0,
    timeline_sync_skipped: 0,
    timeline_event_patch: 0,
    timeline_event_rebuild: 0,
    timeline_event_partial_rebuild: 0,
    timeline_event_sync_skipped: 0,
    timeline_event_item_sync_skipped: 0,
    timeline_create: 0,
    timeline_upgrade: 0,
    timeline_item_sync: 0,
    timeline_item_sync_light: 0,
    timeline_item_sync_skipped: 0,
    markdown_worker_coalesced: 0,
    markdown_worker_timeout: 0,
    markdown_tail_full_reset: 0,
    markdown_tail_block_reused: 0,
    markdown_tail_code_patched: 0,
    markdown_tail_block_replaced: 0,
    markdown_tail_rows_patched: 0,
});

function resolveStore(): MetricsStore | undefined {
    if (typeof globalThis === 'undefined') {
        return undefined;
    }
    const root = globalThis as typeof globalThis & { [METRICS_GLOBAL_KEY]?: MetricsStore };
    if (!root[METRICS_GLOBAL_KEY]) {
        root[METRICS_GLOBAL_KEY] = { enabled: false, counts: EMPTY_COUNTS() };
    }
    return root[METRICS_GLOBAL_KEY];
}

export function enableTranscriptRenderMetrics(enabled = true): void {
    const store = resolveStore();
    if (!store) {
        return;
    }
    store.enabled = enabled;
    if (enabled) {
        store.counts = EMPTY_COUNTS();
    }
}

export function isTranscriptRenderMetricsEnabled(): boolean {
    return resolveStore()?.enabled === true;
}

export function resetTranscriptRenderMetrics(): void {
    const store = resolveStore();
    if (!store) {
        return;
    }
    store.counts = EMPTY_COUNTS();
}

export function recordTranscriptRenderMetric(kind: QaapTranscriptRenderMetricKind, count = 1): void {
    const store = resolveStore();
    if (!store?.enabled || count <= 0) {
        return;
    }
    store.counts[kind] += count;
}

export function getTranscriptRenderMetricsSnapshot(): QaapTranscriptRenderMetricsSnapshot {
    const store = resolveStore();
    if (!store) {
        return { enabled: false, ...EMPTY_COUNTS() };
    }
    return { enabled: store.enabled, ...store.counts };
}
