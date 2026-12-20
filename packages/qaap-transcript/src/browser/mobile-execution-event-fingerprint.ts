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

/** Longest single-line detail (command, file, query) shown in a tool group's meta before it is cut. */
const MOBILE_TOOL_GROUP_DETAIL_MAX_LENGTH = 80;
/** Longest first command shown when a run group has several commands ("npm test +2 more"). */
const MOBILE_TOOL_GROUP_FIRST_COMMAND_MAX_LENGTH = 60;

/** What a tool group's meta line shows: the visible text, the full hover title and whether it is a shell command. */
export interface MobileToolGroupMeta {
    readonly text: string;
    /** Full, untruncated details one per line; undefined when the text is a plain count. */
    readonly title?: string;
    /** The text is a shell command and renders in monospace. */
    readonly command: boolean;
}

/**
 * "3 files", leaving out the calls that were refused and never ran: "1 file, 1 denied", or just "denied" when every
 * call of the group was refused.
 */
export function formatMobileEventSummary(event: MobileExecutionEvent): string {
    return describeMobileToolGroupMeta(event).text;
}

/**
 * The meta line of a tool group. Without refused calls a single tool shows its own detail ("ls -la", "math.js") and a
 * run group with several commands shows the first one plus "+N more"; anything else keeps the plain count. Groups with
 * refused calls always keep the count text.
 */
export function describeMobileToolGroupMeta(event: MobileExecutionEvent): MobileToolGroupMeta {
    const denied = event.deniedCount ?? 0;
    if (denied > 0) {
        return { text: formatMobileCountSummary(event), command: false };
    }
    if (isMobileTodoPlanGroup(event)) {
        return { text: nls.localize('qaap/mobileProjects/toolGroupUpdatePlan', 'plan'), command: false };
    }
    const isCommand = isMobileCommandGroup(event);
    if (event.tools.length === 1) {
        const detail = event.tools[0].detail.trim();
        if (detail) {
            return { text: truncateMobileText(collapseMobileWhitespace(detail), MOBILE_TOOL_GROUP_DETAIL_MAX_LENGTH), title: detail, command: isCommand };
        }
    }
    if (isCommand && event.tools.length > 1) {
        const first = event.tools[0].detail.trim();
        if (first) {
            const title = event.tools.map(tool => tool.detail.trim()).filter(detail => detail.length > 0).join('\n');
            const text = nls.localize(
                'qaap/mobileProjects/toolGroupMoreCommands',
                '{0} +{1} more',
                truncateMobileText(collapseMobileWhitespace(first), MOBILE_TOOL_GROUP_FIRST_COMMAND_MAX_LENGTH),
                event.tools.length - 1,
            );
            return { text, title, command: true };
        }
    }
    return { text: formatMobileCountSummary(event), command: false };
}

/** The verb of a tool group. A single todo/plan tool reads "Update" (the plan), not "Use". */
export function describeMobileToolGroupVerb(event: MobileExecutionEvent): string {
    return isMobileTodoPlanGroup(event) ? 'Update' : event.verb;
}

/**
 * A shell-command group (verb "Run"). Its summary shows the command preview without the visible verb label, which
 * wrapped letter by letter in narrow widths; the verb moves into the summary's accessible name instead.
 */
export function isMobileCommandToolGroupRow(event: MobileExecutionEvent): boolean {
    return event.kind === 'run';
}

function formatMobileCountSummary(event: MobileExecutionEvent): string {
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

function isMobileCommandGroup(event: MobileExecutionEvent): boolean {
    return event.kind === 'run' || event.kind === 'verification';
}

function isMobileTodoPlanGroup(event: MobileExecutionEvent): boolean {
    if (event.tools.length !== 1) {
        return false;
    }
    const name = event.tools[0].segment.name.trim().toLowerCase();
    return name === 'todowrite' || name === 'update_plan';
}

function collapseMobileWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

function truncateMobileText(value: string, maxLength: number): string {
    return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1).trimEnd()}…`;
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
