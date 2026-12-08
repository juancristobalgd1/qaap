// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isQaapHandoffNoticeTraceEvent,
    resolveQaapHandoffNoticeKind,
    type QaapHandoffNoticeKind,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { MOBILE_TURN_PROVENANCE_STANDALONE_CLASS } from './mobile-turn-provenance-badge';

/** A muted "Moved to cloud · …" / "Back on this computer · …" row (`doc/qaap-cloud-handoff.md`). */
export const TRANSCRIPT_HANDOFF_NOTICE_CLASS = 'qaap-transcript-handoff-notice';
/** Small cloud badge next to the agent of a turn that ran in Qaaq cloud. */
export const TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS = 'qaap-transcript-cloud-badge';

export interface QaapTranscriptHandoffNotice {
    readonly id: string;
    readonly text: string;
    readonly kind: QaapHandoffNoticeKind | undefined;
}

/** The handoff notices a message carries (as `notice-handoff-*` trace events), in order. */
export function collectTranscriptHandoffNotices(message: Pick<QaapAgentMessageDTO, 'traceEvents'>): QaapTranscriptHandoffNotice[] {
    const notices: QaapTranscriptHandoffNotice[] = [];
    for (const event of message.traceEvents ?? []) {
        if (event.type === 'error' && isQaapHandoffNoticeTraceEvent(event) && event.message.trim()) {
            notices.push({ id: event.id, text: event.message.trim(), kind: resolveQaapHandoffNoticeKind(event) });
        }
    }
    return notices;
}

/** An agent row that holds nothing but handoff notices (the backend adds one when the last message was the user's). */
export function isTranscriptHandoffNoticeOnlyMessage(message: QaapAgentMessageDTO): boolean {
    return message.role === 'agent'
        && !message.content.trim()
        && !message.error?.trim()
        && !message.segments?.length
        && !!message.traceEvents?.length
        && message.traceEvents.every(isQaapHandoffNoticeTraceEvent);
}

export function createTranscriptHandoffNoticeRow(notice: QaapTranscriptHandoffNotice, doc: Document = document): HTMLElement {
    const row = doc.createElement('div');
    row.className = `${TRANSCRIPT_HANDOFF_NOTICE_CLASS}${notice.kind ? ` qaap-mod-${notice.kind}` : ''}`;
    row.setAttribute('role', 'note');
    row.dataset.qaapHandoffNoticeId = notice.id;
    const icon = doc.createElement('span');
    icon.className = `codicon ${notice.kind === 'back' ? 'codicon-cloud-download' : notice.kind === 'moved' ? 'codicon-cloud-upload' : 'codicon-cloud'}`;
    icon.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.className = 'qaap-transcript-handoff-notice-text';
    text.textContent = notice.text;
    row.append(icon, text);
    return row;
}

/** Appends the message's handoff notice rows at the end of its row (replacing earlier ones). */
export function appendTranscriptHandoffNotices(row: HTMLElement, message: Pick<QaapAgentMessageDTO, 'traceEvents'>): void {
    for (const existing of Array.from(row.querySelectorAll(`:scope > .${TRANSCRIPT_HANDOFF_NOTICE_CLASS}`))) {
        existing.remove();
    }
    for (const notice of collectTranscriptHandoffNotices(message)) {
        row.append(createTranscriptHandoffNoticeRow(notice, row.ownerDocument));
    }
}

/** A row for an agent message that only carries handoff notices: the notices, nothing else. */
export function createTranscriptHandoffNoticeOnlyRow(message: QaapAgentMessageDTO, doc: Document = document): HTMLElement {
    const row = doc.createElement('div');
    row.className = 'theia-mobile-agent-transcript-msg theia-mod-agent qaap-mod-handoff-notice-only';
    appendTranscriptHandoffNotices(row, message);
    return row;
}

/**
 * Marks an agent turn that ran in Qaaq cloud (`executionLocation: 'cloud'`) with a small cloud badge inline in its agent
 * header, right after the agent name (or at the start of the turn when it has no header). Removes it otherwise.
 */
export function syncTranscriptCloudExecutionBadge(row: HTMLElement, message: Pick<QaapAgentMessageDTO, 'role' | 'executionLocation'>): void {
    const existing = row.querySelector(`.${TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS}`);
    if (message.role !== 'agent' || message.executionLocation !== 'cloud') {
        existing?.remove();
        return;
    }
    if (existing) {
        return;
    }
    const doc = row.ownerDocument;
    const badge = doc.createElement('span');
    badge.className = `${TRANSCRIPT_CLOUD_EXECUTION_BADGE_CLASS} codicon codicon-cloud`;
    const label = nls.localize('qaap/handoff/ranInCloud', 'Ran in Qaaq cloud');
    badge.title = label;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', label);
    // Inline in the agent header, right after the agent name (the provenance badge is the agent identity row).
    const provenance = row.querySelector<HTMLElement>(`.${MOBILE_TURN_PROVENANCE_STANDALONE_CLASS}`);
    if (provenance) {
        const label = provenance.querySelector(':scope > .theia-qaap-agent-identity-label');
        if (label) {
            label.after(badge);
        } else {
            provenance.append(badge);
        }
        return;
    }
    const body = row.querySelector('.theia-mobile-agent-transcript-segments') ?? row;
    body.prepend(badge);
}
