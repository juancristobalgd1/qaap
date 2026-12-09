// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// ─── Execution Event Fingerprint & Summary (mobile) ──────────────────────────
//
// Pure helpers for summarizing and fingerprinting execution events. Used by
// the timeline renderer and patcher to detect whether a re-render can be
// skipped (signature unchanged). Extracted from qaap-execution-event-timeline.ts.

import { nls } from '@theia/core/lib/common/nls';
import type {
    MobileExecutionTool,
    MobileExecutionEvent,
    MobileToolGroupState,
} from './mobile-execution-event-types';

/**
 * "3 files", leaving out the calls that were refused and never ran: "1 file, 1 denied", or just "denied" when every
 * call of the group was refused.
 */
export function formatMobileEventSummary(event: MobileExecutionEvent): string {
    const denied = event.deniedCount ?? 0;
    const count = event.tools.length - denied;
    if (denied > 0 && count <= 0) {
        return nls.localize('qaap/mobileProjects/toolGroupAllDenied', 'denied');
    }
    const noun = pluralize(count, mobileToolNoun(event));
    return denied > 0
        ? nls.localize('qaap/mobileProjects/toolGroupSomeDenied', '{0} {1}, {2} denied', count, noun, denied)
        : `${count} ${noun}`;
}

/** Failed wins, then running; a settled group whose calls were all refused is denied, otherwise complete. */
export function resolveMobileToolGroupState(
    event: Pick<MobileExecutionEvent, 'hasError' | 'hasPending'> & Partial<Pick<MobileExecutionEvent, 'deniedCount' | 'tools'>>,
): MobileToolGroupState {
    if (event.hasError) {
        return 'failed';
    }
    if (event.hasPending) {
        return 'running';
    }
    const denied = event.deniedCount ?? 0;
    return denied > 0 && denied >= (event.tools?.length ?? 0) ? 'denied' : 'complete';
}

/** Codicon classes of a tool group's (or tool row's) state icon. */
export function mobileToolGroupStateIconClass(state: MobileToolGroupState): string {
    switch (state) {
        case 'failed': return 'codicon-error';
        case 'running': return 'codicon-loading theia-animation-spin';
        case 'denied': return 'codicon-circle-slash';
        default: return 'codicon-check';
    }
}

/**
 * Resolves the Codex-style live activity verb for the process accordion
 * label: the {@link MobileExecutionEvent.verb} of the LAST event in
 * `events` that still has pending tools (i.e. whichever tool group is
 * actively spinning right now). Returns undefined when nothing is pending
 * (e.g. between tool groups, or before the first tool has arrived), in which
 * case the caller should fall back to the generic "Processing…" label.
 */
export function resolveMobileActivityVerb(events: readonly MobileExecutionEvent[]): string | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].hasPending) {
            return events[i].verb;
        }
    }
    return undefined;
}

export function fingerprintMobileTool(tool: MobileExecutionTool): string {
    const segment = tool.segment;
    const args = segment.args;
    const result = segment.result;
    // Cheap fingerprint: these values are only ever compared for equality,
    // never displayed, so lengths (+ a short tail slice for same-length
    // paranoia) are enough to detect growth without embedding the full
    // args/result strings -- mirrors segmentToolFingerprint in
    // qaap-transcript-incremental-update.ts.
    return [
        tool.segmentIndex,
        segment.toolUseId,
        segment.name,
        tool.kind,
        tool.verb,
        tool.detail,
        tool.filePath ?? '',
        tool.isFinished ? '1' : '0',
        tool.isError ? '1' : '0',
        tool.isRejected ? '1' : '0',
        `${args?.length ?? 0}:${result?.length ?? 0}`,
        result?.slice(0, 16) ?? '',
        result?.slice(-32) ?? '',
    ].join('\u001f');
}

export function fingerprintMobileExecutionEvent(event: MobileExecutionEvent): string {
    return [
        event.id,
        event.kind,
        event.verb,
        event.icon,
        event.narrativeSource,
        event.narrative,
        event.hasPending ? '1' : '0',
        event.hasError ? '1' : '0',
        String(event.deniedCount ?? 0),
        event.tools.map(fingerprintMobileTool).join('\u001e'),
    ].join('\u001d');
}

export function fingerprintMobileExecutionEvents(events: readonly MobileExecutionEvent[]): string {
    return events.map(fingerprintMobileExecutionEvent).join('\u001c');
}

function mobileToolNoun(event: MobileExecutionEvent): string {
    switch (event.kind) {
        case 'explore': return 'search';
        case 'read': return 'file';
        case 'write': return 'file';
        case 'edit': return 'file';
        case 'delete': return 'file';
        case 'run': return 'command';
        case 'verification': return 'check';
        default: return 'step';
    }
}

function pluralize(count: number, noun: string): string {
    if (count === 1) {
        return noun;
    }
    if (noun.endsWith('ch') || noun.endsWith('sh')) {
        return `${noun}es`;
    }
    return `${noun}s`;
}
