// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    cancelAgentSecret,
    submitAgentSecret,
    type QaapAgentApprovalRequestDTO,
    type QaapAgentQuestionAnswerDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import { QAAP_NAVIGATE_TO_CONVERSATION_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-turn-settle-notifier';
import { buildTranscriptQuestionCard } from './qaap-transcript-question-card-ui';
import { getTranscriptSecretCard, pruneTranscriptSecretCards } from './qaap-transcript-secret-card-ui';
import {
    buildTranscriptApprovalCard,
    resolveTranscriptApprovalArguments,
    TRANSCRIPT_APPROVAL_CARD_CLASS,
} from './qaap-transcript-approval-card-ui';

export const TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS = 'theia-mobile-sticky-composer-pending-approval-host';

export function removeTranscriptPendingApprovalHosts(root: ParentNode): void {
    root.querySelectorAll(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`).forEach(node => node.remove());
    root.querySelectorAll(`.${TRANSCRIPT_APPROVAL_CARD_CLASS}.theia-mod-inline`).forEach(node => node.remove());
}

export function buildTranscriptPendingApprovalBar(
    pending: QaapAgentApprovalRequestDTO,
    handlers: {
        readonly onApprove: () => void;
        readonly onReject: () => void;
        /** Shown as "Allow for this conversation" when the card (`pending.allowConversation`) can be remembered. */
        readonly onApproveConversation?: () => void;
    },
): HTMLElement {
    const onApproveConversation = handlers.onApproveConversation;
    const toolLabel = pending.toolName?.trim() || nls.localize('qaap/mobileProjects/transcriptApprovalToolFallback', 'tool');
    return buildTranscriptApprovalCard({
        surface: 'inline',
        title: nls.localize(
            'qaap/mobileProjects/transcriptApprovalWaitingTitle',
            'Agent waiting — allow {0}?',
            toolLabel,
        ),
        description: pending.summary?.trim()
            ? `${pending.summary}\n${nls.localize(
                'qaap/mobileProjects/transcriptApprovalComposerHint',
                'Use Allow here so the agent can continue this step.',
            )}`
            : nls.localize(
                'qaap/mobileProjects/transcriptApprovalComposerHint',
                'Use Allow here so the agent can continue this step.',
            ),
        detail: resolveTranscriptApprovalArguments(pending),
    }, {
        onApprove: () => { handlers.onApprove(); },
        onReject: () => { handlers.onReject(); },
        ...(pending.allowConversation && onApproveConversation
            ? { onApproveConversation: () => { onApproveConversation(); }, conversationIsThread: pending.fromThread === true }
            : {}),
    });
}

/** Bring the sticky composer approval bar into view — it sits above the floating input card. */
export function scrollTranscriptPendingApprovalIntoView(composerHost: HTMLElement | undefined): void {
    const host = composerHost?.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`);
    if (host instanceof HTMLElement && typeof host.scrollIntoView === 'function') {
        host.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
}

export function clearTranscriptPendingApprovalBar(composerHost: HTMLElement | undefined): void {
    if (!composerHost) {
        return;
    }
    removeTranscriptPendingApprovalHosts(composerHost);
}

/** True when the pending approval bar is really in the composer host: a mount can be a no-op (no column yet, or a secret card with no fields). */
export function isTranscriptPendingApprovalBarMounted(composerHost: HTMLElement | undefined): boolean {
    return composerHost?.querySelector(`.${TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS}`) instanceof HTMLElement;
}

/** Over a thread's card in the chat that opened it: which thread asks, and the way to it. */
function createThreadSource(pending: QaapAgentApprovalRequestDTO): HTMLElement {
    const source = document.createElement('button');
    source.type = 'button';
    source.className = 'qaap-transcript-thread-approval-source';
    source.title = nls.localize('qaap/threads/open', 'Open the thread');
    const text = document.createElement('span');
    text.textContent = nls.localize('qaap/threads/asks', 'Thread: {0}', pending.conversationTitle);
    const icon = document.createElement('span');
    icon.className = 'codicon codicon-chevron-right';
    icon.setAttribute('aria-hidden', 'true');
    source.append(text, icon);
    source.addEventListener('click', () => window.dispatchEvent(
        new CustomEvent(QAAP_NAVIGATE_TO_CONVERSATION_EVENT, { detail: { conversationId: pending.conversationId } })));
    return source;
}

/** Mount pending approval above the codex composer lip so it stays visible on mobile. */
export function mountTranscriptPendingApprovalBar(
    composerHost: HTMLElement | undefined,
    pending: QaapAgentApprovalRequestDTO | undefined,
    handlers: {
        readonly onApprove: () => void;
        readonly onReject: () => void;
        readonly onApproveConversation?: () => void;
        /** `question` cards: send the answers; resolves to an error to show, or undefined when accepted. */
        readonly onAnswer?: (answers: QaapAgentQuestionAnswerDTO[]) => Promise<string | undefined>;
        /** `secret` cards: called once the backend accepted the values, or the request expired or was cancelled. */
        readonly onSecretSettled?: () => void;
        /**
         * Ids of every approval still listed for this conversation (not only the one mounted). Secret cards of listed ids
         * keep their element, and so their typed values, across polls. Omitted: only `pending` counts as listed.
         */
        readonly listedApprovalIds?: ReadonlySet<string>;
        /** The conversation on screen; the card of another one, a thread of it, says so. */
        readonly openConversationId?: string;
    },
): void {
    // Keep the secret card element of a still-listed approval (typed values live in it); the rest is rebuilt below.
    if (composerHost) {
        pruneTranscriptSecretCards(composerHost, handlers.listedApprovalIds ?? new Set(pending ? [pending.id] : []));
    }
    clearTranscriptPendingApprovalBar(composerHost);
    if (!pending || !composerHost) {
        return;
    }
    const column = composerHost.querySelector(':scope .theia-mobile-projects-sticky-composer-column')
        ?? composerHost.querySelector('.theia-mobile-projects-sticky-composer-column');
    if (!(column instanceof HTMLElement)) {
        return;
    }
    const host = document.createElement('div');
    host.className = TRANSCRIPT_PENDING_APPROVAL_HOST_CLASS;
    const onAnswer = handlers.onAnswer;
    if (pending.fromThread && pending.conversationId !== handlers.openConversationId) {
        host.append(createThreadSource(pending));
    }
    if (pending.kind === 'secret') {
        // Explicit branch: a secret is provided or cancelled, never allowed or rejected. No card, no bar.
        const secretCard = getTranscriptSecretCard(composerHost, pending, {
            submit: values => submitAgentSecret(pending.id, values),
            cancel: () => cancelAgentSecret(pending.id),
            ...(handlers.onSecretSettled ? { onSettled: handlers.onSecretSettled } : {}),
        });
        if (!secretCard) {
            return;
        }
        host.append(secretCard);
    } else {
        host.append(pending.kind === 'question' && pending.questions?.length && onAnswer
            // A question is answered, never "allowed": Allow would run the tool with no answers.
            ? buildTranscriptQuestionCard(pending.questions, { onSubmit: onAnswer, onDismiss: handlers.onReject })
            : buildTranscriptPendingApprovalBar(pending, handlers));
    }
    column.insertBefore(host, column.firstChild);
}
