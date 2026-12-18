// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapAgentApprovalActionResponseDTO,
    QaapAgentApprovalRequestDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import {
    QAAP_SECRET_MAX_VALUE_BYTES,
    type QaapSecretCardDTO,
    type QaapSecretFieldSpec,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';

export const TRANSCRIPT_SECRET_CARD_CLASS = 'theia-mobile-agent-secret-card';

export interface TranscriptSecretCardHandlers {
    /** Sends the values (one per field name). Resolves to the backend answer. */
    readonly submit: (values: Readonly<Record<string, string>>) => Promise<QaapAgentApprovalActionResponseDTO>;
    /** Cancels the request. Resolves to the backend answer. */
    readonly cancel: () => Promise<QaapAgentApprovalActionResponseDTO>;
    /** Called once the backend accepted the values, or the request expired, so the approval list refreshes. */
    readonly onSettled?: () => void;
}

/**
 * Secret card elements by approval id. The inline approval bar is cleared and rebuilt on every render and poll; keeping
 * the same element (and so the typed values) while the id stays listed is what stops a poll from wiping the input.
 */
const secretCardsById = new Map<string, HTMLElement>();
let secretInputCounter = 0;

/** Drops cached secret cards whose approval is no longer listed. Values are dropped with the element. */
export function pruneTranscriptSecretCards(listedIds: ReadonlySet<string>): void {
    for (const id of [...secretCardsById.keys()]) {
        if (!listedIds.has(id)) {
            secretCardsById.delete(id);
        }
    }
}

/**
 * The card for a `secret` approval: the cached element when the id was seen before, otherwise a new one.
 * Returns undefined when the approval carries no fields to ask for.
 */
export function getTranscriptSecretCard(
    pending: QaapAgentApprovalRequestDTO,
    handlers: TranscriptSecretCardHandlers,
): HTMLElement | undefined {
    const cached = secretCardsById.get(pending.id);
    if (cached) {
        return cached;
    }
    if (!pending.secret || pending.secret.fields.length === 0) {
        return undefined;
    }
    const card = buildTranscriptSecretCard(pending.secret, handlers);
    secretCardsById.set(pending.id, card);
    return card;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
        // Agent-written text: always plain text, never markup.
        node.textContent = text;
    }
    return node;
}

interface SecretFieldEntry {
    readonly field: QaapSecretFieldSpec;
    readonly input: HTMLInputElement;
    readonly toggle?: HTMLButtonElement;
}

/**
 * Private secret request: one input per field (masked unless the field is plain text), a Provide button that waits for
 * every field, and Cancel. Not a form, so the browser never offers to save the value as a password. The values only
 * live in the inputs and in the local variable of the submit call; they are cleared as soon as the request is sent.
 */
export function buildTranscriptSecretCard(secret: QaapSecretCardDTO, handlers: TranscriptSecretCardHandlers): HTMLElement {
    const card = element('div', `${TRANSCRIPT_APPROVAL_CARD_CLASS} ${TRANSCRIPT_SECRET_CARD_CLASS} theia-mod-inline`);
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', nls.localize('theia/qaap/agentSecretAria', 'Secret requested by the agent'));

    const head = element('div', 'theia-mobile-agent-approval-card-head theia-mobile-agent-secret-head');
    const icon = element('span', 'theia-mobile-agent-approval-card-icon codicon codicon-lock');
    icon.setAttribute('aria-hidden', 'true');
    const title = element('div', 'theia-mobile-agent-approval-card-title theia-mobile-agent-secret-title', secret.label);
    head.append(icon, title);

    const reason = element('p', 'theia-mobile-agent-approval-card-description theia-mobile-agent-secret-reason', secret.reason);

    const fieldsWrap = element('div', 'theia-mobile-agent-secret-fields');
    const entries: SecretFieldEntry[] = [];
    const showLabel = nls.localizeByDefault('Show');
    const hideLabel = nls.localizeByDefault('Hide');
    for (const field of secret.fields) {
        const masked = field.secret !== false;
        secretInputCounter++;
        const inputId = `theia-mobile-agent-secret-input-${secretInputCounter}`;
        const row = element('div', 'theia-mobile-agent-secret-field');
        const label = element('label', 'theia-mobile-agent-secret-label', field.label);
        label.htmlFor = inputId;
        const inputRow = element('div', 'theia-mobile-agent-secret-input-row');
        const input = element('input', 'theia-mobile-agent-secret-input');
        input.id = inputId;
        input.type = masked ? 'password' : 'text';
        input.autocomplete = masked ? 'new-password' : 'off';
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('autocorrect', 'off');
        input.spellcheck = false;
        input.setAttribute('data-lpignore', 'true');
        input.placeholder = field.placeholder ?? '';
        input.maxLength = QAAP_SECRET_MAX_VALUE_BYTES;
        inputRow.append(input);
        let toggle: HTMLButtonElement | undefined;
        if (masked) {
            toggle = element('button', 'theia-mobile-agent-secret-show', showLabel);
            toggle.type = 'button';
            toggle.setAttribute('aria-pressed', 'false');
            const showButton = toggle;
            showButton.addEventListener('click', () => {
                const reveal = input.type === 'password';
                input.type = reveal ? 'text' : 'password';
                showButton.setAttribute('aria-pressed', String(reveal));
                showButton.textContent = reveal ? hideLabel : showLabel;
            });
            inputRow.append(toggle);
        }
        row.append(label, inputRow);
        fieldsWrap.append(row);
        entries.push({ field, input, ...(toggle ? { toggle } : {}) });
    }

    const notice = element('p', 'theia-mobile-agent-secret-notice',
        nls.localize('theia/qaap/agentSecretNotice', 'Not added to the chat. Only commands the agent runs can use it, once.'));
    const error = element('p', 'theia-mobile-agent-secret-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const separator = element('div', 'theia-mobile-agent-approval-card-sep');
    separator.setAttribute('role', 'separator');

    const actions = element('div', 'theia-mobile-agent-approval-card-actions theia-mobile-agent-secret-actions');
    const cancelButton = element('button', 'theia-mobile-agent-secret-cancel', nls.localizeByDefault('Cancel'));
    cancelButton.type = 'button';
    const provideButton = element('button', 'theia-mobile-agent-secret-provide', nls.localize('theia/qaap/agentSecretProvide', 'Provide'));
    provideButton.type = 'button';
    provideButton.disabled = true;
    actions.append(cancelButton, provideButton);

    // `busy` stays set after an accepted or expired request: the card waits to be removed by the next refresh.
    let busy = false;

    const allFilled = (): boolean => entries.every(entry => entry.input.value.length > 0);

    const syncControls = (): void => {
        provideButton.disabled = busy || !allFilled();
        cancelButton.disabled = busy;
        for (const entry of entries) {
            entry.input.disabled = busy;
            if (entry.toggle) {
                entry.toggle.disabled = busy;
            }
        }
        card.classList.toggle('theia-mod-busy', busy);
    };

    const showError = (message: string | undefined): void => {
        error.textContent = message ?? '';
        error.hidden = !message;
    };

    const clearValues = (): void => {
        for (const entry of entries) {
            entry.input.value = '';
        }
    };

    const finish = (response: QaapAgentApprovalActionResponseDTO | undefined, failure: string): void => {
        if (response?.ok) {
            // Accepted: hide the card at once instead of leaving an empty, disabled form until the next refresh.
            card.hidden = true;
            handlers.onSettled?.();
            return;
        }
        if (response?.expired) {
            showError(nls.localize('theia/qaap/agentSecretExpired', 'This request expired.'));
            handlers.onSettled?.();
            return;
        }
        busy = false;
        showError(response?.error || failure);
        syncControls();
    };

    const submit = (): void => {
        if (busy || !allFilled()) {
            return;
        }
        const values: Record<string, string> = {};
        for (const entry of entries) {
            values[entry.field.name] = entry.input.value;
        }
        busy = true;
        showError(undefined);
        syncControls();
        const request = handlers.submit(values);
        // The values were serialized by the call above; nothing keeps them after this point.
        clearValues();
        const failure = nls.localize('theia/qaap/agentSecretFailed', 'Could not send the value. Try again.');
        request.then(response => finish(response, failure), () => finish(undefined, failure));
    };

    const cancel = (): void => {
        if (busy) {
            return;
        }
        busy = true;
        clearValues();
        showError(undefined);
        syncControls();
        const failure = nls.localize('theia/qaap/agentSecretFailed', 'Could not send the value. Try again.');
        handlers.cancel().then(response => finish(response, failure), () => finish(undefined, failure));
    };

    for (const entry of entries) {
        entry.input.addEventListener('input', () => syncControls());
    }
    // Enter in the last field submits; no other key has a special meaning here (Escape does nothing).
    const last = entries[entries.length - 1];
    last.input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            submit();
        }
    });
    provideButton.addEventListener('click', () => submit());
    cancelButton.addEventListener('click', () => cancel());

    card.append(head, reason, fieldsWrap, notice, error, separator, actions);
    syncControls();
    return card;
}
