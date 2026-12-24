// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QAAP_USER_MCP_APPROVAL_PREFIX } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';

/** Tool UI approval-card root (ported from tool-ui.com). */
export const TRANSCRIPT_APPROVAL_CARD_CLASS = 'theia-mobile-agent-approval-card';
export const TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS = 'theia-mobile-agent-approval-card-allow';
export const TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS = 'theia-mobile-agent-approval-card-allow-conversation';
export const TRANSCRIPT_APPROVAL_CARD_DENY_CLASS = 'theia-mobile-agent-approval-card-deny';
export const TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS = 'theia-mobile-agent-approval-card-args';

/** Arguments at most this long (in characters and lines) start open; longer ones start folded. */
const ARGS_OPEN_MAX_CHARS = 280;
const ARGS_OPEN_MAX_LINES = 8;

export interface TranscriptApprovalCardHandlers {
    readonly onApprove: (event: Event) => void;
    readonly onReject: (event: Event) => void;
    /** Adds the "Allow for this conversation" button (cards the backend can remember an approval for). */
    readonly onApproveConversation?: (event: Event) => void;
    /** That conversation is a thread, and the card may be on screen in its chat: the button says which one it means. */
    readonly conversationIsThread?: boolean;
}

/**
 * The full arguments a card must show before the user allows the call: only for user MCP tools, whose backend
 * detail is ALL the arguments (formatted, hidden characters escaped). Other tools keep the one-line summary.
 */
export function resolveTranscriptApprovalArguments(pending: QaapAgentApprovalRequestDTO | undefined): string | undefined {
    const detail = pending?.detail?.trim();
    return detail && pending?.toolName?.startsWith(QAAP_USER_MCP_APPROVAL_PREFIX) ? detail : undefined;
}

/**
 * Arguments block: a folded `<details>` when long, with the text as a text node of a `<pre>` (never HTML, so what
 * the agent wrote cannot inject markup) and a capped, scrollable height.
 */
function buildApprovalArguments(detail: string): HTMLElement {
    const wrap = document.createElement('details');
    wrap.className = 'theia-mobile-agent-approval-card-args-wrap';
    wrap.open = detail.length <= ARGS_OPEN_MAX_CHARS && detail.split('\n').length <= ARGS_OPEN_MAX_LINES;
    const summary = document.createElement('summary');
    summary.className = 'theia-mobile-agent-approval-card-args-summary';
    summary.textContent = nls.localize('qaap/mobileProjects/transcriptApprovalArguments', 'Arguments');
    const body = document.createElement('pre');
    body.className = TRANSCRIPT_APPROVAL_CARD_ARGS_CLASS;
    body.textContent = detail;
    wrap.append(summary, body);
    return wrap;
}

/**
 * Binary approval surface — icon + title + optional description, separator, Deny / Allow actions.
 * Matches the Tool UI `approval-card` layout without Tailwind.
 */
export function buildTranscriptApprovalCard(
    options: {
        readonly title: string;
        readonly description?: string;
        /** Monospace block shown under the description (call arguments); rendered as plain text. */
        readonly detail?: string;
        readonly surface?: 'inline' | 'pill';
    },
    handlers: TranscriptApprovalCardHandlers,
): HTMLElement {
    const card = document.createElement('div');
    card.className = TRANSCRIPT_APPROVAL_CARD_CLASS;
    if (options.surface) {
        card.classList.add(`theia-mod-${options.surface}`);
    }

    const head = document.createElement('div');
    head.className = 'theia-mobile-agent-approval-card-head';
    const icon = document.createElement('span');
    icon.className = 'theia-mobile-agent-approval-card-icon codicon codicon-shield';
    icon.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('div');
    copy.className = 'theia-mobile-agent-approval-card-copy';
    const title = document.createElement('div');
    title.className = 'theia-mobile-agent-approval-card-title';
    title.textContent = options.title;
    copy.append(title);
    if (options.description?.trim()) {
        const description = document.createElement('p');
        description.className = 'theia-mobile-agent-approval-card-description';
        description.textContent = options.description;
        copy.append(description);
    }
    if (options.detail?.trim()) {
        copy.append(buildApprovalArguments(options.detail));
    }
    head.append(icon, copy);

    const separator = document.createElement('div');
    separator.className = 'theia-mobile-agent-approval-card-sep';
    separator.setAttribute('role', 'separator');

    const actions = document.createElement('div');
    actions.className = 'theia-mobile-agent-approval-card-actions';
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = TRANSCRIPT_APPROVAL_CARD_DENY_CLASS;
    deny.textContent = nls.localize('qaap/mobileProjects/transcriptApprovalDeny', 'Deny');
    deny.addEventListener('click', handlers.onReject);
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS;
    allow.textContent = nls.localize('qaap/mobileProjects/transcriptApprovalAllow', 'Allow');
    allow.addEventListener('click', handlers.onApprove);
    actions.append(deny, allow);
    if (handlers.onApproveConversation) {
        const allowConversation = document.createElement('button');
        allowConversation.type = 'button';
        allowConversation.className = TRANSCRIPT_APPROVAL_CARD_ALLOW_CONVERSATION_CLASS;
        allowConversation.textContent = handlers.conversationIsThread
            ? nls.localize('qaap/threads/allowForThread', 'Allow for this thread')
            : nls.localize('qaap/mobileProjects/transcriptApprovalAllowConversation', 'Allow for this conversation');
        allowConversation.addEventListener('click', handlers.onApproveConversation);
        actions.append(allowConversation);
    }

    card.append(head, separator, actions);
    return card;
}

/** Disable / re-enable both actions while an approve/reject request is in flight. */
export function setTranscriptApprovalCardBusy(card: HTMLElement, busy: boolean): void {
    card.querySelectorAll('button').forEach(button => {
        button.disabled = busy;
    });
    card.classList.toggle('theia-mod-busy', busy);
}
