// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { TRANSCRIPT_LIVE_STATUS_CLASS } from '../common/qaap-transcript-live-status';
import { TRANSCRIPT_HARNESS_SWITCH_CLASS } from './qaap-transcript-harness-switch-row';

/** Class of the row while it is in the transcript. */
export const TRANSCRIPT_AGENT_NOTICE_CLASS = 'qaap-transcript-agent-notice';

/** Why the chosen agent cannot take the next message (not installed, signed out, out of quota) and what to do about it. */
export interface TranscriptAgentNotice {
    readonly agentId: string;
    /** The agent is out of quota: its own failed turn already says so, with the same way out. */
    readonly outOfQuota: boolean;
    /** Built by the composer, which owns the agent choice and the actions. */
    readonly element: HTMLElement;
}

type NoticeConversation = Pick<QaapAgentConversationDTO, 'id' | 'messages'> & Partial<Pick<QaapAgentConversationDTO, 'agentId'>>;

/** The notice of each open conversation, kept so every transcript render can put the same node back. */
const notices = new Map<string, TranscriptAgentNotice>();

/** The row for `conversationId`, or `undefined` when its agent works or the failed turn above already explains it. */
export function resolveTranscriptAgentNoticeRow(conversationId: string, conv: NoticeConversation | undefined): HTMLElement | undefined {
    const notice = notices.get(conversationId);
    const last = conv?.messages.at(-1);
    if (notice?.outOfQuota && last?.role === 'agent' && last.error && (last.turnAgentId ?? conv?.agentId) === notice.agentId) {
        return undefined;
    }
    return notice?.element;
}

/** Sets or clears the notice of a conversation and shows it. Called on every composer mount. */
export function setTranscriptAgentNotice(
    chatHost: HTMLElement | undefined,
    conversationId: string,
    conv: NoticeConversation | undefined,
    notice: TranscriptAgentNotice | undefined,
): void {
    if (notice) {
        notice.element.classList.add(TRANSCRIPT_AGENT_NOTICE_CLASS);
        notices.set(conversationId, notice);
    } else {
        notices.delete(conversationId);
    }
    syncTranscriptAgentNoticeRow(chatHost, conversationId, conv);
}

/**
 * Keeps the notice at the end of the transcript: under the welcome of an empty chat, else after the last message and before
 * the "Handoff pending" marker and the live status. Idempotent; called after every transcript render or patch.
 */
export function syncTranscriptAgentNoticeRow(
    chatHost: HTMLElement | undefined,
    conversationId: string,
    conv: NoticeConversation | undefined,
): void {
    const scroller = chatHost?.classList.contains('theia-mobile-agent-transcript')
        ? chatHost
        : chatHost?.querySelector<HTMLElement>(':scope > .theia-mobile-agent-transcript') ?? chatHost;
    if (!scroller) {
        return;
    }
    const next = resolveTranscriptAgentNoticeRow(conversationId, conv);
    for (const stale of scroller.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_AGENT_NOTICE_CLASS}`)) {
        if (stale !== next) {
            stale.remove();
        }
    }
    if (!next) {
        return;
    }
    const parent = scroller.querySelector<HTMLElement>('.theia-mobile-agent-transcript-empty-welcome')
        ?? scroller.querySelector<HTMLElement>('.theia-transcript-virtual-footer')
        ?? scroller;
    const before = [...parent.children].find(child => child.classList.contains(TRANSCRIPT_LIVE_STATUS_CLASS)
        || child.matches(`.${TRANSCRIPT_HARNESS_SWITCH_CLASS}.theia-mod-pending`)) ?? null;
    if (next.parentElement !== parent || next.nextElementSibling !== before) {
        parent.insertBefore(next, before);
    }
}
