// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// ─── Execution Event Renderer + Terminal Output (mobile) ─────────────────────
//
// Creates the DOM elements for execution events, tool groups, tool details,
// file icons, terminal output cards, and shell command details. Also houses
// the terminal output rendering helpers shared with the timeline patcher.
// Extracted from qaap-execution-event-timeline.ts.

import { QAAP_DEVICE_OPEN_PANEL_EVENT, qaapDeviceScreenshotUrl } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { parseQaapTranscriptDeviceScreenshotId, parseQaapTranscriptDeviceToolOperation } from '../common/qaap-transcript-device-tool';
import { nls } from '@theia/core/lib/common/nls';
import { stripAnsiEscapes } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import { resolveQaapFileIconClasses } from '@theia/qaap-shared-core/lib/browser/qaap-file-theme-icon';
import { getConversationTraceEvent } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapTrimmedTextRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-text-trim';
import { TRANSCRIPT_TOOL_USE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { createTranscriptCodeView, patchTranscriptCodeView, resolveTranscriptCodeLanguage, type TranscriptCodeLanguage } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-code-view';
import {
    isTranscriptWebSearchTool,
    resolveTranscriptWebSearchPayload,
} from '../common/qaap-transcript-web-search-core';
import {
    createTranscriptWebSearchCard,
} from './qaap-transcript-web-search-ui';
import { syncActivityToolIconMotion } from './qaap-activity-tool-icon-motion';
import type {
    MobileEventKind,
    MobileExecutionTool,
    MobileExecutionEvent,
} from './mobile-execution-event-types';
import { MOBILE_TOOL_FILE_OPEN_EVENT } from './mobile-execution-event-types';
import {
    MOBILE_EVENT_ID_ATTR,
    pendingTerminalOutputFullText,
    pendingTerminalOutputResult,
    setPendingTerminalOutput,
    timelineDetailsOpenState,
    timelineGroupOpenStateKey,
    timelineTerminalOpenStateKey,
    recordTimelineDetailsOpenState,
} from './mobile-execution-timeline-state';
import {
    describeMobileToolGroupMeta,
    describeMobileToolGroupVerb,
    isMobileCommandToolGroupRow,
    mobileToolGroupStateIconClass,
    resolveMobileToolGroupState,
} from './mobile-execution-event-fingerprint';

export function renderMobileTerminalOutput(content: HTMLElement, result: string): void {
    const clean = stripAnsiEscapes(result);
    const existing = content.querySelector<HTMLElement>('.theia-mobile-terminal-output-pre, .theia-mobile-terminal-output-code-view');
    const language = resolveMobileTerminalOutputLanguage(clean);
    const placeholder = content.querySelector('.theia-mobile-terminal-output-pending');
    if (placeholder) {
        placeholder.remove();
    }
    // Streaming output grows tick by tick — patch the existing view so only
    // changed/new lines are re-tokenized, instead of rebuilding (and
    // re-highlighting) the entire output on every tick.
    if (existing && patchTranscriptCodeView(existing, clean, language)) {
        return;
    }
    const next = createMobileTerminalCodeView(clean, language);
    if (existing) {
        existing.replaceWith(next);
    } else {
        content.append(next);
    }
}

type MobileTerminalOutputLanguage = Exclude<TranscriptCodeLanguage, 'plain'>;

function resolveMobileTerminalOutputLanguage(output: string): MobileTerminalOutputLanguage {
    const inferred = resolveTranscriptCodeLanguage(undefined, output);
    if (inferred !== 'plain') {
        return inferred;
    }
    return 'log';
}

function createMobileTerminalCodeView(output: string, language: MobileTerminalOutputLanguage): HTMLElement {
    const view = createTranscriptCodeView(output, language);
    view.classList.add('theia-mobile-terminal-output-code-view');
    return view;
}

/**
 * Renders deferred terminal stdout/stderr when a card opens. Programmatic
 * `details.open = …` does not reliably fire `toggle`, so callers that flip
 * `open` themselves must invoke this (summary click handler, restore paths).
 * When no result is available for a finished card, paints an explicit empty
 * state so the expanded body is never a blank void.
 */
export function flushMobileTerminalOutputIfPending(details: HTMLDetailsElement, content: HTMLElement): void {
    const latest = pendingTerminalOutputResult.get(details);
    if (latest !== undefined && latest.trim()) {
        renderMobileTerminalOutput(content, latest);
        void loadMobileTerminalFullOutput(details, content);
        return;
    }
    // Only paint empty-state when the card is finished (complete/failed).
    // While running, keep the existing "Running…" placeholder.
    if (details.classList.contains('complete') || details.classList.contains('failed')) {
        ensureMobileTerminalEmptyOutputState(content);
    }
}

/** Full outputs already read, so a row rebuilt by the virtual list does not ask again. */
const loadedTerminalOutputs = new Map<string, Promise<string>>();
const LOADED_TERMINAL_OUTPUTS_MAX = 20;

function requestMobileTerminalFullOutput(ref: QaapTrimmedTextRef): Promise<string> {
    const key = `${ref.conversationId}|${ref.messageId}|${ref.eventId}|${ref.length}`;
    let request = loadedTerminalOutputs.get(key);
    if (!request) {
        request = getConversationTraceEvent(ref).then(event => event.type === 'tool_call' ? event.result ?? '' : '');
        loadedTerminalOutputs.set(key, request);
        request.catch(() => loadedTerminalOutputs.delete(key));
        const oldest = loadedTerminalOutputs.size > LOADED_TERMINAL_OUTPUTS_MAX ? loadedTerminalOutputs.keys().next().value : undefined;
        if (oldest !== undefined) {
            loadedTerminalOutputs.delete(oldest);
        }
    }
    return request;
}

/** Replaces the start and end of a long output, shown at once, with the whole text. */
async function loadMobileTerminalFullOutput(details: HTMLDetailsElement, content: HTMLElement): Promise<void> {
    const ref = pendingTerminalOutputFullText.get(details);
    if (!ref) {
        return;
    }
    const status = content.querySelector<HTMLElement>('.theia-mobile-terminal-output-more') ?? document.createElement('div');
    status.className = 'theia-mobile-terminal-output-more';
    status.setAttribute('role', 'status');
    status.textContent = nls.localize('qaap/mobileProjects/terminalOutputLoadingFull', 'Loading the full output…');
    content.append(status);
    try {
        const full = await requestMobileTerminalFullOutput(ref);
        if (pendingTerminalOutputFullText.get(details) !== ref) {
            // A newer result arrived meanwhile and was painted by the patcher.
            status.remove();
            return;
        }
        pendingTerminalOutputFullText.delete(details);
        pendingTerminalOutputResult.set(details, full);
        status.remove();
        renderMobileTerminalOutput(content, full);
    } catch {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'theia-mobile-terminal-output-retry';
        retry.textContent = nls.localize('qaap/mobileProjects/terminalOutputRetryFull', 'Could not load the full output. Retry');
        retry.addEventListener('click', () => void loadMobileTerminalFullOutput(details, content));
        status.replaceChildren(retry);
    }
}

/** Explicit empty body for a completed terminal card with no stdout/stderr. */
export function ensureMobileTerminalEmptyOutputState(content: HTMLElement): void {
    content.querySelector('.theia-mobile-terminal-output-pending')?.remove();
    if (content.querySelector(
        '.theia-mobile-terminal-output-code-view, .theia-mobile-terminal-output-pre, .theia-mobile-terminal-output-empty',
    )) {
        return;
    }
    const empty = document.createElement('span');
    empty.className = 'theia-mobile-terminal-output-empty';
    empty.textContent = nls.localize('qaap/mobileProjects/terminalOutputEmpty', 'No output');
    content.append(empty);
}

/**
 * Defers building terminal output until the `<details>` is first opened,
 * so collapsed terminal cards never pay the stripAnsiEscapes + DOM cost while
 * streaming. Reads whatever the latest result is from
 * {@link pendingTerminalOutputResult} at open time, not just what was known
 * when the handler was attached.
 */
export function attachMobileTerminalLazyOpenHandler(details: HTMLDetailsElement, content: HTMLElement): void {
    details.addEventListener('toggle', function onFirstOpen() {
        if (!details.open) {
            return;
        }
        details.removeEventListener('toggle', onFirstOpen);
        flushMobileTerminalOutputIfPending(details, content);
    });
}

/** Patches a single tool-detail row (terminal card or plain/error line) in place. */

// ─── Element Creation ────────────────────────────────────────────────────────

const MOBILE_NARRATIVE_CLAMP_MIN_CHARS = 200;
const MOBILE_NARRATIVE_CLAMP_MIN_LINES = 4;
const MOBILE_NARRATIVE_TOGGLE_CLASS = 'theia-mobile-execution-event-narrative-toggle';

/** What an agent says between steps is one quiet paragraph, not a document: the marks of Markdown would only show. */
export function plainNarrative(text: string): string {
    return text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1').replace(/^#{1,6}\s+/gm, '');
}

/**
 * Clamps a long agent narrative to three lines and adds a "Show more" / "Show less" disclosure
 * right after it. Short narratives get no toggle and no clamp. Idempotent: call it again after
 * the narrative text changes.
 */
export function syncMobileNarrativeToggle(narrative: HTMLElement): void {
    const text = narrative.textContent ?? '';
    const isLong = text.length > MOBILE_NARRATIVE_CLAMP_MIN_CHARS || text.split('\n').length >= MOBILE_NARRATIVE_CLAMP_MIN_LINES;
    const next = narrative.nextElementSibling;
    const existing = next instanceof HTMLElement && next.classList.contains(MOBILE_NARRATIVE_TOGGLE_CLASS) ? next : undefined;
    if (!isLong) {
        existing?.remove();
        narrative.classList.remove('theia-mod-clamped', 'theia-mod-expanded');
        return;
    }
    narrative.classList.add('theia-mod-clamped');
    if (existing) {
        return;
    }
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = MOBILE_NARRATIVE_TOGGLE_CLASS;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = nls.localize('qaap/mobileProjects/narrativeShowMore', 'Show more');
    toggle.addEventListener('click', () => {
        const expanded = !narrative.classList.contains('theia-mod-expanded');
        narrative.classList.toggle('theia-mod-expanded', expanded);
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.textContent = expanded
            ? nls.localize('qaap/mobileProjects/narrativeShowLess', 'Show less')
            : nls.localize('qaap/mobileProjects/narrativeShowMore', 'Show more');
    });
    narrative.after(toggle);
}

export function createMobileExecutionEventElement(
    event: MobileExecutionEvent,
): HTMLElement {
    const section = document.createElement('section');
    section.className = `theia-mobile-execution-event theia-mod-${event.kind}`;
    section.setAttribute(MOBILE_EVENT_ID_ATTR, event.id);
    if (event.hasError) {
        section.classList.add('theia-mod-error');
    }
    if (event.hasPending) {
        section.classList.add('theia-mod-running');
    }

    // Narrative — synthetic filler ("I'm checking the relevant files.") is
    // suppressed: the tool-group summary already conveys verb + count, so a
    // generic placeholder sentence above it is just noise. Agent-authored
    // narrative (actual reasoning text) is always kept.
    if (event.narrativeSource !== 'synthetic') {
        const narrative = document.createElement('p');
        narrative.className = 'theia-mobile-execution-event-narrative theia-mod-agent';
        narrative.textContent = plainNarrative(event.narrative);
        section.append(narrative);
        syncMobileNarrativeToggle(narrative);
    }

    // Tool group (collapsed by default)
    section.append(createMobileToolGroupElement(event));

    return section;
}

/**
 * Accessible name of a command row's summary, which has no visible verb: "Run: <command>, <state>". The full command
 * (the hover title when the visible preview is shortened) is used, with its lines joined, so the whole command is read.
 */
export function mobileToolGroupSummaryAriaLabel(event: MobileExecutionEvent): string {
    const metaDescription = describeMobileToolGroupMeta(event);
    const command = (metaDescription.title ?? metaDescription.text).split('\n').join(', ');
    return nls.localize(
        'qaap/mobileProjects/toolGroupCommandAriaLabel',
        '{0}: {1}, {2}',
        describeMobileToolGroupVerb(event),
        command,
        mobileToolGroupStateLabel(event),
    );
}

/** Localized accessible name of a tool group's state icon (completed, failed, running or denied). */
export function mobileToolGroupStateLabel(
    event: Pick<MobileExecutionEvent, 'hasError' | 'hasPending'> & Partial<Pick<MobileExecutionEvent, 'deniedCount' | 'tools'>>,
): string {
    switch (resolveMobileToolGroupState(event)) {
        case 'failed': return nls.localize('qaap/mobileProjects/toolGroupStateFailed', 'Failed');
        case 'running': return nls.localize('qaap/mobileProjects/toolGroupStateRunning', 'Running');
        case 'denied': return nls.localize('qaap/mobileProjects/toolGroupStateDenied', 'Denied');
        default: return nls.localize('qaap/mobileProjects/toolGroupStateCompleted', 'Completed');
    }
}

export function createMobileToolGroupElement(
    event: MobileExecutionEvent,
): HTMLElement {
    const webSearchOnly = event.tools.length > 0
        && event.tools.every(tool => isTranscriptWebSearchTool(tool.segment.name));
    const details = document.createElement('details');
    details.className = `theia-mobile-tool-group ${event.hasError ? 'failed' : ''} ${event.hasPending ? 'running' : 'finished'}`;
    if (webSearchOnly) {
        details.classList.add('theia-mod-web-search');
        // AIcss-style cards are the primary chrome — keep the group open.
        details.open = true;
    }
    // Collapsed by default — Codex never auto-expands tool groups.

    // Summary line: icon + verb + count + state + chevron
    const summary = document.createElement('summary');
    summary.className = 'theia-mobile-tool-group-summary';
    // Disclosure: the native <summary> toggles on Enter/Space; aria-expanded mirrors the open state.
    summary.setAttribute('role', 'button');
    summary.setAttribute('aria-expanded', 'false');
    if (webSearchOnly) {
        summary.classList.add('theia-mod-web-search-hidden');
    }

    const icon = document.createElement('span');
    icon.className = `codicon ${event.icon} theia-mobile-tool-group-icon`;
    icon.setAttribute('aria-hidden', 'true');
    syncActivityToolIconMotion(icon, event.hasPending && !event.hasError, event.kind);

    // A command row has no visible verb: "Run" moves into the summary's accessible name (set below).
    const commandRow = isMobileCommandToolGroupRow(event);
    let verb: HTMLElement | undefined;
    if (!commandRow) {
        verb = document.createElement('span');
        verb.className = `theia-mobile-tool-group-verb ${event.hasPending ? 'theia-mod-shimmer' : ''}`;
        verb.textContent = describeMobileToolGroupVerb(event);
    }

    const meta = document.createElement('span');
    const metaDescription = describeMobileToolGroupMeta(event);
    meta.className = `theia-mobile-tool-group-meta ${event.hasPending ? 'theia-mod-shimmer' : ''}${metaDescription.command ? ' theia-mod-command' : ''}`;
    meta.textContent = metaDescription.text;
    if (metaDescription.title !== undefined) {
        meta.title = metaDescription.title;
    }

    const groupState = resolveMobileToolGroupState(event);
    if (groupState === 'denied') {
        details.classList.add('denied');
    }
    const state = document.createElement('span');
    state.className = `theia-mobile-tool-group-state ${groupState}`;
    const stateLabel = mobileToolGroupStateLabel(event);
    state.setAttribute('role', 'img');
    state.setAttribute('aria-label', stateLabel);
    state.title = stateLabel;
    const stateIcon = document.createElement('span');
    stateIcon.className = `codicon ${mobileToolGroupStateIconClass(groupState)}`;
    state.append(stateIcon);

    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-down theia-mobile-tool-group-chevron';
    chevron.setAttribute('aria-hidden', 'true');

    summary.append(icon, ...(verb ? [verb] : []), meta, state, chevron);
    if (commandRow) {
        summary.setAttribute('aria-label', mobileToolGroupSummaryAriaLabel(event));
    }
    details.append(summary);

    // Details: individual tools
    const detailsContainer = document.createElement('div');
    detailsContainer.className = 'theia-mobile-tool-group-details';

    event.tools.forEach((tool, index) => {
        detailsContainer.append(createMobileToolDetailElement(event, tool, index));
    });

    details.append(detailsContainer);

    // Restore a user-opened state that survives full row rematerialization
    // (virtual-list scroll-out/scroll-back builds this element from scratch,
    // with no "existing" element around to capture/restore from) and keep
    // recording every subsequent toggle so later rematerializations stay in
    // sync.
    const groupStateKey = timelineGroupOpenStateKey(resolveTimelineGroupCreationKey(event, detailsContainer));
    if (webSearchOnly) {
        details.open = true;
    } else if (timelineDetailsOpenState.get(groupStateKey)) {
        details.open = true;
    }
    summary.setAttribute('aria-expanded', String(details.open));
    details.addEventListener('toggle', () => {
        summary.setAttribute('aria-expanded', String(details.open));
        if (webSearchOnly) {
            // Premium WebSearch cards own expand/collapse; keep the group shell open.
            details.open = true;
            return;
        }
        // Detaching an open group fires toggle(open=false) while disconnected —
        // don't poison sticky open state (that would collapse on remount).
        if (!details.isConnected && !details.open) {
            return;
        }
        recordTimelineDetailsOpenState(groupStateKey, details.open);
    });

    return details;
}

/** State icon of one tool row: error, denied (refused, never ran), done or running. */
export function mobileToolStateIconClass(tool: Pick<MobileExecutionTool, 'isError' | 'isRejected' | 'isFinished'>): string {
    return mobileToolGroupStateIconClass(tool.isError ? 'failed' : tool.isRejected ? 'denied' : tool.isFinished ? 'complete' : 'running');
}

/** Asks the Device panel (`@theia/qaap-devices`) to open; it listens on `window`. */
function openDevicePanel(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    window.dispatchEvent(new CustomEvent(QAAP_DEVICE_OPEN_PANEL_EVENT));
}

/** `device_screenshot`: the detail line, then the screenshot the agent took (kept by the Qaaq backend). */
function createMobileDeviceScreenshotElement(event: MobileExecutionEvent, tool: MobileExecutionTool): HTMLElement {
    const doc = document;
    const row = doc.createElement('div');
    row.className = `theia-mobile-tool-detail theia-mod-device-screenshot theia-mod-${event.kind}${tool.isError ? ' theia-mod-error' : ''}`;
    row.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);
    row.append(createMobileToolFileDetailSpan(tool, false));
    const screenshotId = parseQaapTranscriptDeviceScreenshotId(tool.segment.result);
    if (screenshotId) {
        const image = doc.createElement('img');
        image.className = 'theia-mobile-tool-device-screenshot';
        image.src = qaapDeviceScreenshotUrl(screenshotId);
        image.alt = nls.localize('qaap/transcript/deviceScreenshotAlt', 'Device screenshot');
        image.loading = 'lazy';
        image.dataset.screenshotId = screenshotId;
        image.addEventListener('click', openDevicePanel);
        const watch = doc.createElement('button');
        watch.type = 'button';
        watch.className = 'theia-mobile-tool-device-watch';
        const icon = doc.createElement('span');
        icon.className = 'codicon codicon-device-mobile';
        icon.setAttribute('aria-hidden', 'true');
        watch.append(icon, doc.createTextNode(nls.localize('qaap/transcript/deviceWatchLive', 'Watch live')));
        watch.addEventListener('click', openDevicePanel);
        row.append(image, watch);
    }
    return row;
}

export function createMobileToolDetailElement(
    event: MobileExecutionEvent,
    tool: MobileExecutionTool,
    index: number,
): HTMLElement {
    // Terminal tools get a collapsible output card
    if (tool.isTerminal) {
        return createMobileTerminalOutputElement(event, tool, index);
    }

    if (parseQaapTranscriptDeviceToolOperation(tool.segment.name) === 'screenshot') {
        return createMobileDeviceScreenshotElement(event, tool);
    }

    if (isTranscriptWebSearchTool(tool.segment.name)) {
        const payload = resolveTranscriptWebSearchPayload(tool.segment);
        const card = createTranscriptWebSearchCard(payload, {
            open: !tool.isFinished || payload.sites.length > 0,
        });
        card.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);
        return card;
    }

    // File-related tools (read/write/edit/delete) get a file-type icon before
    // the filename detail, per the Codex-style file display requirement.
    const fileIcon = isMobileFileDetailKind(event.kind) && tool.detail
        ? createMobileFileIconSpan(tool.detail)
        : undefined;
    const canOpenFile = isMobileFileDetailKind(event.kind) && event.kind !== 'delete' && !!tool.filePath;

    // A refused call never ran: a "denied" line, not an error and not a completed change.
    if (tool.isRejected) {
        const row = document.createElement('div');
        row.className = `theia-mobile-tool-detail theia-mod-denied theia-mod-${event.kind}`;
        row.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);
        const detail = createMobileToolFileDetailSpan(tool, false);
        const deniedIcon = document.createElement('span');
        deniedIcon.className = 'codicon codicon-circle-slash theia-mobile-tool-detail-denied-icon';
        const deniedLabel = nls.localize('qaap/mobileProjects/toolDetailDenied', 'Denied: this change was not made');
        deniedIcon.setAttribute('role', 'img');
        deniedIcon.setAttribute('aria-label', deniedLabel);
        deniedIcon.title = deniedLabel;
        if (fileIcon) {
            row.append(fileIcon, detail, deniedIcon);
        } else {
            row.append(detail, deniedIcon);
        }
        return row;
    }

    // Error tools get a simple error line
    if (tool.isError) {
        const row = document.createElement('div');
        row.className = `theia-mobile-tool-detail theia-mod-error theia-mod-${event.kind}${canOpenFile ? ' theia-mod-clickable' : ''}`;
        row.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);
        const detail = createMobileToolFileDetailSpan(tool, canOpenFile);
        const errorIcon = document.createElement('span');
        errorIcon.className = 'codicon codicon-error theia-mobile-tool-detail-error-icon';
        if (fileIcon) {
            row.append(fileIcon, detail, errorIcon);
        } else {
            row.append(detail, errorIcon);
        }
        return row;
    }

    // Everything else: plain text line, no card
    const row = document.createElement('div');
    row.className = `theia-mobile-tool-detail theia-mod-text theia-mod-${event.kind}${canOpenFile ? ' theia-mod-clickable' : ''}`;
    row.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);
    const detail = createMobileToolFileDetailSpan(tool, canOpenFile);
    if (fileIcon) {
        row.append(fileIcon, detail);
    } else {
        row.append(detail);
    }
    return row;
}

/**
 * Returns true when the event kind operates on files, so the tool detail is a
 * filename that should be shown with a file-type icon.
 */
export function isMobileFileDetailKind(kind: MobileEventKind): boolean {
    return kind === 'read' || kind === 'write' || kind === 'edit' || kind === 'delete';
}

export function createMobileToolFileDetailSpan(tool: MobileExecutionTool, canOpenFile: boolean): HTMLElement {
    const detail = document.createElement('span');
    detail.className = `theia-mobile-tool-detail-detail${canOpenFile ? ' theia-mod-file-link' : ''}`;
    detail.textContent = tool.detail;
    if (canOpenFile && tool.filePath) {
        const filePath = tool.filePath;
        detail.setAttribute('role', 'link');
        detail.tabIndex = 0;
        detail.dataset.qaapToolFilePath = filePath;
        detail.title = filePath;
        const open = (event: Event): void => {
            event.preventDefault();
            event.stopPropagation();
            const EventCtor = detail.ownerDocument.defaultView?.CustomEvent ?? CustomEvent;
            detail.dispatchEvent(new EventCtor(MOBILE_TOOL_FILE_OPEN_EVENT, {
                bubbles: true,
                composed: true,
                detail: { filePath },
            }));
        };
        detail.addEventListener('click', open);
        detail.addEventListener('keydown', event => {
            if (event instanceof KeyboardEvent && (event.key === 'Enter' || event.key === ' ')) {
                open(event);
            }
        });
    }
    return detail;
}

export function createMobileFileIconSpan(filename: string): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `${resolveQaapFileIconClasses(filename)} theia-mobile-tool-detail-file-icon`;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

export function createMobileTerminalOutputElement(
    event: MobileExecutionEvent,
    tool: MobileExecutionTool,
    index: number,
): HTMLElement {
    const details = document.createElement('details');
    details.className = `theia-mobile-terminal-output ${tool.isError ? 'failed' : tool.isRejected ? 'denied' : tool.isFinished ? 'complete' : 'running'}`;
    details.setAttribute(TRANSCRIPT_TOOL_USE_ID_ATTR, tool.segment.toolUseId);

    // Restore a user-opened state that survives full row rematerialization
    // (see the matching comment in createMobileToolGroupElement) — setting
    // `open` here (rather than after the lazy-render wiring below) lets the
    // existing `if (details.open) { ... }` branch further down render the
    // pending output eagerly, exactly as it already does for the "created
    // already open" case.
    const terminalStateKey = timelineTerminalOpenStateKey(tool.segment.toolUseId);
    if (timelineDetailsOpenState.get(terminalStateKey)) {
        details.open = true;
    }
    details.addEventListener('toggle', () => {
        // Same detach guard as tool groups — synthetic close must not wipe
        // a user-opened terminal card across rematerialization.
        if (!details.isConnected && !details.open) {
            return;
        }
        recordTimelineDetailsOpenState(terminalStateKey, details.open);
    });

    const summary = document.createElement('summary');
    summary.className = 'theia-mobile-terminal-output-summary';

    const detail = document.createElement('span');
    detail.className = 'theia-mobile-terminal-output-detail';
    renderMobileShellCommandDetail(detail, tool.detail);
    // The command is ellipsized on narrow screens; the tooltip keeps the full text reachable.
    detail.title = tool.detail;

    const state = document.createElement('span');
    state.className = `codicon ${mobileToolStateIconClass(tool)} theia-mobile-terminal-output-state`;

    summary.append(detail, state);
    details.append(summary);

    // Output content — show the tool result. Terminal cards are collapsed by
    // default (details.open starts false), so building the rendered output is
    // deferred until the card is first opened. Strip ANSI escape sequences
    // (color codes, OSC titles, etc.) before syntax highlighting.
    // Mirrors the cleaning done by cleanTranscriptDisplayText in the content
    // UI layer.
    const content = document.createElement('div');
    content.className = 'theia-mobile-terminal-output-content';
    const result = tool.segment.result;
    if (result) {
        setPendingTerminalOutput(details, tool.segment);
    }
    if (!result && !tool.isFinished) {
        const placeholder = document.createElement('span');
        placeholder.className = 'theia-mobile-terminal-output-pending';
        placeholder.textContent = nls.localize('qaap/mobileProjects/terminalOutputPending', 'Running...');
        content.append(placeholder);
    }
    if (details.open) {
        // Created already open (rare) — render eagerly as before.
        if (result) {
            flushMobileTerminalOutputIfPending(details, content);
        } else if (tool.isFinished) {
            ensureMobileTerminalEmptyOutputState(content);
        }
    } else {
        attachMobileTerminalLazyOpenHandler(details, content);
    }
    details.append(content);

    // The command detail inside <summary> uses overflow-x:auto + touch-action:pan-x
    // so long commands can scroll. Chromium/WebKit skip the native <details>
    // toggle when the click lands on that scroller — own the toggle so a tap on
    // the command always expands and reveals stdout/stderr. stopPropagation
    // also keeps nested process-accordion / tool-group parents from reacting.
    summary.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const nextOpen = !details.open;
        details.open = nextOpen;
        recordTimelineDetailsOpenState(terminalStateKey, nextOpen);
        if (nextOpen) {
            flushMobileTerminalOutputIfPending(details, content);
        }
    });

    return details;
}

export function renderMobileShellCommandDetail(host: HTMLElement, command: string): void {
    host.replaceChildren();
    const codeView = createTranscriptCodeView(command, 'shell');
    const code = codeView.querySelector<HTMLElement>('.theia-mobile-agent-code-text');
    if (!code) {
        host.textContent = command;
        return;
    }
    host.append(...[...code.childNodes].map(child => child.cloneNode(true)));
}

// Moved from qaap-execution-event-timeline.ts: used only by element creation.
function resolveTimelineGroupCreationKey(event: MobileExecutionEvent, detailsContainer: HTMLElement): string {
    const firstTool = event.tools[0];
    return firstTool?.segment.toolUseId ?? detailsContainer.dataset.qaapToolGroupKey ?? event.id;
}
