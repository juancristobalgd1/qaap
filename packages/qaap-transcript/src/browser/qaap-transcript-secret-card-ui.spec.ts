// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentApprovalActionResponseDTO, QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapSecretCardDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS, TRANSCRIPT_APPROVAL_CARD_DENY_CLASS } from './qaap-transcript-approval-card-ui';
import { mountTranscriptPendingApprovalBar } from './qaap-transcript-inline-approval-ui';
import {
    buildTranscriptSecretCard,
    TRANSCRIPT_SECRET_CARD_CLASS,
    TRANSCRIPT_SECRET_HELPER_FRAME_CLASS,
    TRANSCRIPT_SECRET_VIA_COMMAND_CLASS,
} from './qaap-transcript-secret-card-ui';

const SECRET: QaapSecretCardDTO = {
    label: 'Deploy token',
    reason: 'Needed to push the release <b>now</b>',
    fields: [
        { name: 'token', label: 'Token', placeholder: 'ghp_…' },
        { name: 'user', label: 'User', secret: false },
    ],
    expiresAt: Date.now() + 300_000,
};

function pendingSecret(id: string): QaapAgentApprovalRequestDTO {
    return {
        id,
        conversationId: 'conv-1',
        cwd: '/repo',
        agentId: 'claude',
        conversationTitle: 'Release',
        kind: 'secret',
        toolName: 'request_secret',
        summary: 'Deploy token',
        detail: SECRET.reason,
        secret: SECRET,
        createdAt: 0,
    };
}

function composerHostWithColumn(): HTMLElement {
    const composerHost = document.createElement('div');
    const column = document.createElement('div');
    column.className = 'theia-mobile-projects-sticky-composer-column';
    composerHost.append(column);
    return composerHost;
}

function inputsOf(card: HTMLElement): HTMLInputElement[] {
    return Array.from(card.querySelectorAll<HTMLInputElement>('input'));
}

function typeInto(input: HTMLInputElement, value: string): void {
    input.value = value;
    input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input'));
}

const OK: QaapAgentApprovalActionResponseDTO = { ok: true };

describe('qaap transcript agent secret card', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    it('renders a masked input per field, a plain input for secret:false, and shows the reason as text only', () => {
        const card = buildTranscriptSecretCard(SECRET, { submit: async () => OK, cancel: async () => OK });
        expect(card.classList.contains(TRANSCRIPT_SECRET_CARD_CLASS)).to.equal(true);
        const [token, user] = inputsOf(card);
        expect(token.type).to.equal('password');
        expect(token.autocomplete).to.equal('new-password');
        expect(token.placeholder).to.equal('ghp_…');
        expect(token.maxLength).to.equal(2048);
        expect(user.type).to.equal('text');
        expect(user.autocomplete).to.equal('off');
        expect(card.querySelectorAll('.theia-mobile-agent-secret-show').length).to.equal(1);
        expect(card.querySelector('b')).to.equal(null);
        expect(card.querySelector('.theia-mobile-agent-secret-reason')?.textContent).to.equal(SECRET.reason);
        expect(card.querySelector('form')).to.equal(null);
        expect(card.textContent).to.contain('Not added to the chat. Only commands the agent runs can use it, once.');
    });

    it('toggles a masked input between password and text with aria-pressed', () => {
        const card = buildTranscriptSecretCard(SECRET, { submit: async () => OK, cancel: async () => OK });
        const [token] = inputsOf(card);
        const show = card.querySelector('.theia-mobile-agent-secret-show') as HTMLButtonElement;
        show.click();
        expect(token.type).to.equal('text');
        expect(show.getAttribute('aria-pressed')).to.equal('true');
        show.click();
        expect(token.type).to.equal('password');
        expect(show.getAttribute('aria-pressed')).to.equal('false');
    });

    it('keeps Provide disabled until every field is filled', () => {
        const card = buildTranscriptSecretCard(SECRET, { submit: async () => OK, cancel: async () => OK });
        const [token, user] = inputsOf(card);
        const provide = card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement;
        expect(provide.disabled).to.equal(true);
        typeInto(token, 'abc');
        expect(provide.disabled).to.equal(true);
        typeInto(user, 'jc');
        expect(provide.disabled).to.equal(false);
    });

    it('submits the values once, then clears every input', async () => {
        const submitted: Record<string, string>[] = [];
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async values => {
                submitted.push({ ...values });
                return OK;
            },
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        typeInto(token, 'ghp_secret');
        typeInto(user, 'jc');
        (card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement).click();
        expect(submitted).to.deep.equal([{ token: 'ghp_secret', user: 'jc' }]);
        expect(token.value).to.equal('');
        expect(user.value).to.equal('');
        await Promise.resolve();
    });

    it('submits on Enter in the last field', () => {
        const submitted: Record<string, string>[] = [];
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async values => {
                submitted.push({ ...values });
                return OK;
            },
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        typeInto(token, 'x1');
        typeInto(user, 'jc');
        user.dispatchEvent(new user.ownerDocument.defaultView!.KeyboardEvent('keydown', { key: 'Enter' }));
        expect(submitted).to.deep.equal([{ token: 'x1', user: 'jc' }]);
    });

    it('shows the error, clears the values and re-enables the card when the backend refuses', async () => {
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async () => ({ ok: false, error: 'Values must be a single line.' }),
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        typeInto(token, 'a');
        typeInto(user, 'b');
        (card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement).click();
        expect(token.disabled).to.equal(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        const error = card.querySelector('.theia-mobile-agent-secret-error') as HTMLElement;
        expect(error.textContent).to.equal('Values must be a single line.');
        expect(error.hidden).to.equal(false);
        expect(token.disabled).to.equal(false);
        expect(token.value).to.equal('');
    });

    it('shows the expiry message when the request expired', async () => {
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async () => ({ ok: false, expired: true }),
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        typeInto(token, 'a');
        typeInto(user, 'b');
        (card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect((card.querySelector('.theia-mobile-agent-secret-error') as HTMLElement).textContent).to.equal('This request expired.');
    });

    it('calls cancel and never submits on Cancel', async () => {
        let cancelled = 0;
        let submitted = 0;
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async () => {
                submitted++;
                return OK;
            },
            cancel: async () => {
                cancelled++;
                return OK;
            },
        });
        (card.querySelector('.theia-mobile-agent-secret-cancel') as HTMLButtonElement).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(cancelled).to.equal(1);
        expect(submitted).to.equal(0);
    });

    it('mounts a secret card with no Allow or Reject buttons', () => {
        const composerHost = composerHostWithColumn();
        mountTranscriptPendingApprovalBar(composerHost, pendingSecret('conv-1:secret:a1'), {
            onApprove: () => undefined,
            onReject: () => undefined,
        });
        expect(composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`)).to.not.equal(null);
        expect(composerHost.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS}`)).to.equal(null);
        expect(composerHost.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_DENY_CLASS}`)).to.equal(null);
    });

    it('reuses the same card node across a re-render with the same id, so typed values survive a poll', () => {
        const composerHost = composerHostWithColumn();
        const pending = pendingSecret('conv-1:secret:b2');
        mountTranscriptPendingApprovalBar(composerHost, pending, { onApprove: () => undefined, onReject: () => undefined });
        const first = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        typeInto(inputsOf(first)[0], 'typed-value');

        mountTranscriptPendingApprovalBar(composerHost, { ...pending }, { onApprove: () => undefined, onReject: () => undefined });
        const second = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        expect(second).to.equal(first);
        expect(inputsOf(second)[0].value).to.equal('typed-value');
    });

    it('drops the cached card once its approval is no longer listed', () => {
        const composerHost = composerHostWithColumn();
        const pending = pendingSecret('conv-1:secret:c3');
        mountTranscriptPendingApprovalBar(composerHost, pending, { onApprove: () => undefined, onReject: () => undefined });
        const first = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        typeInto(inputsOf(first)[0], 'gone');

        mountTranscriptPendingApprovalBar(composerHost, undefined, { onApprove: () => undefined, onReject: () => undefined });
        mountTranscriptPendingApprovalBar(composerHost, pending, { onApprove: () => undefined, onReject: () => undefined });
        const again = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        expect(again).to.not.equal(first);
        expect(inputsOf(again)[0].value).to.equal('');
    });

    it('keeps the cached cards of other listed approvals on the host, pruning only what is no longer listed', () => {
        const composerHost = composerHostWithColumn();
        const shown = pendingSecret('conv-1:secret:d4');
        const hidden = pendingSecret('conv-1:secret:e5');
        const noOptions = { onApprove: () => undefined, onReject: () => undefined };
        // Both approvals are listed; only `shown` is mounted.
        mountTranscriptPendingApprovalBar(composerHost, hidden, { ...noOptions, listedApprovalIds: new Set([hidden.id, shown.id]) });
        const hiddenCard = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        typeInto(inputsOf(hiddenCard)[0], 'kept-while-listed');

        mountTranscriptPendingApprovalBar(composerHost, shown, { ...noOptions, listedApprovalIds: new Set([hidden.id, shown.id]) });
        mountTranscriptPendingApprovalBar(composerHost, hidden, { ...noOptions, listedApprovalIds: new Set([hidden.id, shown.id]) });
        const back = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        expect(back).to.equal(hiddenCard);
        expect(inputsOf(back)[0].value).to.equal('kept-while-listed');

        // `hidden` is no longer listed: its cached card goes.
        mountTranscriptPendingApprovalBar(composerHost, shown, { ...noOptions, listedApprovalIds: new Set([shown.id]) });
        mountTranscriptPendingApprovalBar(composerHost, hidden, { ...noOptions, listedApprovalIds: new Set([hidden.id]) });
        const fresh = composerHost.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        expect(fresh).to.not.equal(hiddenCard);
        expect(inputsOf(fresh)[0].value).to.equal('');
    });

    it('caches cards per host: the same approval id on two hosts gets two cards', () => {
        const first = composerHostWithColumn();
        const second = composerHostWithColumn();
        const pending = pendingSecret('conv-1:secret:f6');
        const noOptions = { onApprove: () => undefined, onReject: () => undefined };
        mountTranscriptPendingApprovalBar(first, pending, noOptions);
        mountTranscriptPendingApprovalBar(second, pending, noOptions);
        const onFirst = first.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        const onSecond = second.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`) as HTMLElement;
        expect(onSecond).to.not.equal(onFirst);
        typeInto(inputsOf(onFirst)[0], 'only-first');
        expect(inputsOf(onSecond)[0].value).to.equal('');

        // Clearing the second host does not touch the first host's card.
        mountTranscriptPendingApprovalBar(second, undefined, noOptions);
        mountTranscriptPendingApprovalBar(first, pending, noOptions);
        expect(first.querySelector(`.${TRANSCRIPT_SECRET_CARD_CLASS}`)).to.equal(onFirst);
    });

    it('refuses an over-long value on the client: a fixed error, nothing sent, the input kept', async () => {
        const submitted: Record<string, string>[] = [];
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async values => {
                submitted.push({ ...values });
                return OK;
            },
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        // 1025 two-byte characters: 2050 UTF-8 bytes, under the input's character limit but over the byte limit.
        const tooLong = 'é'.repeat(1025);
        typeInto(token, tooLong);
        typeInto(user, 'jc');
        (card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        const error = card.querySelector('.theia-mobile-agent-secret-error') as HTMLElement;
        expect(error.hidden).to.equal(false);
        expect(error.textContent).to.equal('Each value must be one line of at most 2048 bytes.');
        expect(submitted).to.deep.equal([]);
        expect(token.value).to.equal(tooLong);
        expect(token.disabled).to.equal(false);
    });

    it('refuses a value with a NUL character on the client, and sends nothing', async () => {
        const submitted: Record<string, string>[] = [];
        const card = buildTranscriptSecretCard(SECRET, {
            submit: async values => {
                submitted.push({ ...values });
                return OK;
            },
            cancel: async () => OK,
        });
        const [token, user] = inputsOf(card);
        typeInto(token, 'ab\u0000cd');
        typeInto(user, 'jc');
        (card.querySelector('.theia-mobile-agent-secret-provide') as HTMLButtonElement).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect((card.querySelector('.theia-mobile-agent-secret-error') as HTMLElement).hidden).to.equal(false);
        expect(submitted).to.deep.equal([]);
    });
});

type FramedSecret = QaapSecretCardDTO & {
    readonly requesterAgent?: string;
    readonly requesterBranch?: string;
    readonly viaCommand?: boolean;
};

describe('qaap transcript agent secret card framing', () => {
    const handlers = { submit: async () => OK, cancel: async () => OK };
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    it('shows no helper frame and no command line for the agent\'s own card', () => {
        const card = buildTranscriptSecretCard(SECRET, handlers);
        expect(card.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)).to.equal(null);
        expect(card.querySelector(`.${TRANSCRIPT_SECRET_VIA_COMMAND_CLASS}`)).to.equal(null);
    });

    it('frames a helper card above the label with the helper, its worktree and its title, as plain text', () => {
        const secret: FramedSecret = {
            ...SECRET,
            requesterTitle: 'Fix <img src=x> auth',
            requesterAgent: 'claude',
            requesterBranch: 't3/fix-auth',
        };
        const card = buildTranscriptSecretCard(secret, handlers);
        const frame = card.querySelector<HTMLElement>(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`);
        expect(frame).to.not.equal(null);
        expect(frame!.textContent).to.equal(
            'A helper agent (claude, worktree t3/fix-auth) is asking: "Fix <img src=x> auth". Qaaq never asks for your Qaaq or GitHub login.'
        );
        expect(frame!.querySelector('img')).to.equal(null);
        expect(card.firstElementChild).to.equal(frame);
        const title = card.querySelector('.theia-mobile-agent-secret-title');
        expect(title!.compareDocumentPosition(frame!) & Node.DOCUMENT_POSITION_PRECEDING).to.not.equal(0);
    });

    it('frames a helper card whose title sanitized to nothing, without naming it', () => {
        const card = buildTranscriptSecretCard({ ...SECRET, fromHelper: true } as FramedSecret, handlers);
        const frame = card.querySelector<HTMLElement>(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`);
        expect(frame).to.not.equal(null);
        expect(frame!.textContent).to.equal('A helper agent is asking. Qaaq never asks for your Qaaq or GitHub login.');
        expect(card.firstElementChild).to.equal(frame);
    });

    it('shows no helper frame for a card that neither names a helper nor says it came from one', () => {
        const card = buildTranscriptSecretCard({ ...SECRET } as FramedSecret, handlers);
        expect(card.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)).to.equal(null);
    });

    it('leaves out the missing agent or worktree instead of printing a blank', () => {
        const onlyAgent = buildTranscriptSecretCard({ ...SECRET, requesterTitle: 'Deploy', requesterAgent: 'codex' } as FramedSecret, handlers);
        expect(onlyAgent.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)!.textContent)
            .to.equal('A helper agent (codex) is asking: "Deploy". Qaaq never asks for your Qaaq or GitHub login.');
        const onlyBranch = buildTranscriptSecretCard({ ...SECRET, requesterTitle: 'Deploy', requesterBranch: 'feat' } as FramedSecret, handlers);
        expect(onlyBranch.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)!.textContent)
            .to.equal('A helper agent (worktree feat) is asking: "Deploy". Qaaq never asks for your Qaaq or GitHub login.');
        const bare = buildTranscriptSecretCard({ ...SECRET, requesterTitle: 'Deploy' }, handlers);
        expect(bare.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)!.textContent)
            .to.equal('A helper agent is asking: "Deploy". Qaaq never asks for your Qaaq or GitHub login.');
    });

    it('adds the command line when the card was raised by a command the agent ran', () => {
        const card = buildTranscriptSecretCard({ ...SECRET, viaCommand: true } as FramedSecret, handlers);
        const line = card.querySelector<HTMLElement>(`.${TRANSCRIPT_SECRET_VIA_COMMAND_CLASS}`);
        expect(line!.textContent).to.equal('Requested by a command the agent ran.');
        expect(card.firstElementChild).to.equal(line);
        expect(card.querySelector(`.${TRANSCRIPT_SECRET_HELPER_FRAME_CLASS}`)).to.equal(null);
    });

    it('stacks the helper frame above the command line, and keeps the Provide and Cancel controls', () => {
        const card = buildTranscriptSecretCard({ ...SECRET, requesterTitle: 'Deploy', viaCommand: true } as FramedSecret, handlers);
        const children = Array.from(card.children).map(child => child.className);
        expect(children[0]).to.contain(TRANSCRIPT_SECRET_HELPER_FRAME_CLASS);
        expect(children[1]).to.contain(TRANSCRIPT_SECRET_VIA_COMMAND_CLASS);
        expect(card.querySelector('.theia-mobile-agent-secret-provide')).to.not.equal(null);
        expect(card.querySelector('.theia-mobile-agent-secret-cancel')).to.not.equal(null);
    });
});
