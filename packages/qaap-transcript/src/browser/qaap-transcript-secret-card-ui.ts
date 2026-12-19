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
export const TRANSCRIPT_SECRET_HELPER_FRAME_CLASS = 'theia-mobile-agent-secret-helper-frame';
export const TRANSCRIPT_SECRET_VIA_COMMAND_CLASS = 'theia-mobile-agent-secret-via-command';

/**
 * Who raised a card, added by the backend next to `requesterTitle` (and read defensively: the contract may lag).
 * `viaCommand` marks a card requested by a `qaaq-secret` command the agent ran rather than by the MCP tool.
 */
interface SecretCardRequesterFields {
    readonly requesterAgent?: string;
    readonly requesterBranch?: string;
    readonly viaCommand?: boolean;
}

export interface TranscriptSecretCardHandlers {
    /** Sends the values (one per field name). Resolves to the backend answer. */
    readonly submit: (values: Readonly<Record<string, string>>) => Promise<QaapAgentApprovalActionResponseDTO>;
    /** Cancels the request. Resolves to the backend answer. */
    readonly cancel: () => Promise<QaapAgentApprovalActionResponseDTO>;
    /** Called once the backend accepted the values, or the request expired, so the approval list refreshes. */
    readonly onSettled?: () => void;
}

/**
 * Secret card elements by approval id, per host (the composer host the inline approval bar mounts into). The bar is
 * cleared and rebuilt on every render and poll; keeping the same element (and so the typed values) while the id stays
 * listed is what stops a poll from wiping the input. A module-global map would let one host's card leak into another.
 */
const secretCardsByHost = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
let secretInputCounter = 0;

function cardsOf(host: HTMLElement): Map<string, HTMLElement> {
    let cards = secretCardsByHost.get(host);
    if (!cards) {
        cards = new Map<string, HTMLElement>();
        secretCardsByHost.set(host, cards);
    }
    return cards;
}

/**
 * Drops the host's cached secret cards whose approval is no longer listed. Pass every approval still listed for the
 * host, not only the one being mounted: a card of a listed approval that is merely not on screen keeps its typed values.
 * Values are dropped with the element.
 */
export function pruneTranscriptSecretCards(host: HTMLElement, listedIds: ReadonlySet<string>): void {
    const cards = secretCardsByHost.get(host);
    if (!cards) {
        return;
    }
    for (const id of [...cards.keys()]) {
        if (!listedIds.has(id)) {
            cards.delete(id);
        }
    }
}

/**
 * The card for a `secret` approval on `host`: the cached element when the id was seen before on that host, otherwise a
 * new one. Returns undefined when the approval carries no fields to ask for.
 */
export function getTranscriptSecretCard(
    host: HTMLElement,
    pending: QaapAgentApprovalRequestDTO,
    handlers: TranscriptSecretCardHandlers,
): HTMLElement | undefined {
    const cards = cardsOf(host);
    const cached = cards.get(pending.id);
    if (cached) {
        return cached;
    }
    if (!pending.secret || pending.secret.fields.length === 0) {
        return undefined;
    }
    const card = buildTranscriptSecretCard(pending.secret, handlers);
    cards.set(pending.id, card);
    return card;
}

/** One value: non-empty, a single line (no CR, LF or NUL) and at most QAAP_SECRET_MAX_VALUE_BYTES UTF-8 bytes. */
function isSendableSecretValue(value: string): boolean {
    return value.length > 0 && !/[\r\n\u0000]/.test(value) && new TextEncoder().encode(value).length <= QAAP_SECRET_MAX_VALUE_BYTES;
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

    // Fixed framing above the label: a helper's card names the helper and says Qaaq never asks for a Qaaq or GitHub login.
    // Plain text only (textContent); the helper's title and worktree are agent-written.
    const requester: SecretCardRequesterFields = secret as QaapSecretCardDTO & SecretCardRequesterFields;
    const framing: HTMLElement[] = [];
    if (secret.requesterTitle || secret.fromHelper === true) {
        framing.push(element('p', TRANSCRIPT_SECRET_HELPER_FRAME_CLASS, helperFrameText(requester, secret.requesterTitle)));
    }
    if (requester.viaCommand === true) {
        framing.push(element('p', TRANSCRIPT_SECRET_VIA_COMMAND_CLASS,
            nls.localize('theia/qaap/agentSecretViaCommand', 'Requested by a command the agent ran.')));
    }

    const head =element('div', 'theia-mobile-agent-approval-card-head theia-mobile-agent-secret-head');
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
        // Checked here, before anything is sent: an invalid value stays in the inputs so the user can correct it.
        if (!entries.every(entry => isSendableSecretValue(entry.input.value))) {
            showError(nls.localize('theia/qaap/agentSecretInvalid', 'Each value must be one line of at most {0} bytes.', QAAP_SECRET_MAX_VALUE_BYTES));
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

    card.append(...framing, head, reason, fieldsWrap, notice, error, separator, actions);
    syncControls();
    return card;
}

/**
 * The fixed helper frame. Missing parts are left out of the sentence: a helper without a worktree or agent name still
 * reads as a helper, never as a blank value.
 */
function helperFrameText(requester: SecretCardRequesterFields, title: string | undefined): string {
    if (!title) {
        // The title sanitized to nothing: still a helper's card, framed without naming it.
        return nls.localize('theia/qaap/agentSecretHelperFrameNoTitle', 'A helper agent is asking. Qaaq never asks for your Qaaq or GitHub login.');
    }
    const agent = requester.requesterAgent?.trim();
    const branch = requester.requesterBranch?.trim();
    let who: string;
    if (agent && branch) {
        who = nls.localize('theia/qaap/agentSecretHelperWhoAgentBranch', 'A helper agent ({0}, worktree {1})', agent, branch);
    } else if (agent) {
        who = nls.localize('theia/qaap/agentSecretHelperWhoAgent', 'A helper agent ({0})', agent);
    } else if (branch) {
        who = nls.localize('theia/qaap/agentSecretHelperWhoBranch', 'A helper agent (worktree {0})', branch);
    } else {
        who = nls.localize('theia/qaap/agentSecretHelperWho', 'A helper agent');
    }
    return nls.localize('theia/qaap/agentSecretHelperFrame',
        '{0} is asking: "{1}". Qaaq never asks for your Qaaq or GitHub login.', who, title);
}
