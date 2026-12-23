// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QAAP_REMOTE_UNKNOWN_CODE, QaapCloudHandoffRequestError, type QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { newQaapRemoteCommandId, type QaapRemoteControlHandoffView } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { mergeFailedComposerDraft, showRestoredComposerDraft } from './mobile-projects-transcript-sticky-composer-helpers';
import type { QaapRemoteStatusView } from './qaap-cloud-handoff-banner';

// Remote live control, the phone's composer (`doc/qaap-remote-live-control.md` §5): a follow-up to a task on a linked
// computer. The text stays in the box until the computer answers; only `accepted` clears it.

/** The text and command id of a follow-up the computer has not confirmed: a retry of the same text keeps the id. */
interface QaapRemoteFollowUpPending {
    readonly text: string;
    readonly commandId: string;
}

const remoteFollowUpsInFlight = new Set<string>();
const remoteFollowUpsPending = new Map<string, QaapRemoteFollowUpPending>();

/**
 * The remote state of a conversation the phone shows: the computer's view, or `undefined` for an ordinary conversation.
 * Only the cloud side (the phone or the web app) controls a computer; the desktop never does.
 */
export function resolveQaapTranscriptRemoteStatus(service: QaapCloudHandoffService | undefined,
    handoff: QaapRemoteControlHandoffView | undefined): QaapRemoteStatusView | undefined {
    if (!service?.isCloudSide()) {
        return undefined;
    }
    const control = service.remoteControlOf({ handoff });
    return control ? { control, running: handoff?.live?.running === true } : undefined;
}

/**
 * True while a task that moved to a computer cannot be judged yet: the device list has not arrived. Such a task stays
 * read-only (never a writable copy of a task that may run on a computer).
 */
export function isQaapTranscriptRemotePending(service: QaapCloudHandoffService | undefined,
    handoff: QaapRemoteControlHandoffView | undefined): boolean {
    return !!service?.isCloudSide() && handoff?.state === 'local' && !!handoff.movedToDevice && !service.areDevicesAvailable();
}

/** True while a follow-up to this conversation waits for the computer's answer: Send stays disabled. */
export function isQaapRemoteFollowUpInFlight(conversationId: string): boolean {
    return remoteFollowUpsInFlight.has(conversationId);
}

/**
 * Sends the composer's text to the task on its computer. The composer has already emptied its input, so the text is put
 * back at once and stays until the answer: `accepted` clears it (unless the person typed something else meanwhile);
 * `refused` and every error keep it with one snackbar. A `remote_unknown` answer keeps the command id, so "Try again"
 * (or a second send of the same text) runs the message at most once on the computer.
 */
export function sendQaapRemoteFollowUp(ctx: MobileProjectsTranscriptStickyComposerUiContext, conversationId: string, draft: string): void {
    const service = ctx.host.cloudHandoff;
    const text = draft.trim();
    if (!service || text.length === 0) {
        return;
    }
    if (remoteFollowUpsInFlight.has(conversationId)) {
        returnTextToTranscriptComposer(ctx, draft);
        MobileSnackbar.show(nls.localize('qaap/handoff/remote/stillAnswering',
            'Your last message is still waiting for your computer. Send this one when it answers.'),
        { kind: 'warning', duration: 4000 });
        return;
    }
    const earlier = remoteFollowUpsPending.get(conversationId);
    const commandId = earlier && earlier.text === text ? earlier.commandId : newQaapRemoteCommandId();
    remoteFollowUpsPending.set(conversationId, { text, commandId });
    remoteFollowUpsInFlight.add(conversationId);
    ctx.host.transcriptComposerDraft = draft;
    showRestoredComposerDraft(ctx.host.transcriptComposerHost, draft);
    ctx.host.transcriptComposerSendRefresh?.();
    service.sendRemoteMessage(conversationId, text, commandId).then(outcome => {
        if (outcome.outcome === 'accepted') {
            remoteFollowUpsPending.delete(conversationId);
            clearQaapRemoteFollowUpDraft(ctx, text);
            return;
        }
        if (outcome.outcome === 'unconfirmed') {
            MobileSnackbar.show(nls.localize('qaap/handoff/remote/unconfirmed',
                'Your computer has not answered yet. Your message stays here: check the transcript before you send it again.'),
            { kind: 'warning', duration: 6000 });
            return;
        }
        // Refused: the computer did not run it, so the next send may use a new id.
        remoteFollowUpsPending.delete(conversationId);
        if (outcome.outcome === 'refused') {
            MobileSnackbar.show(service.describeRemoteRefusal(outcome.reason), { kind: 'warning', duration: 6000 });
        }
    }).catch((error: unknown) => {
        if (error instanceof QaapCloudHandoffRequestError && error.code === QAAP_REMOTE_UNKNOWN_CODE) {
            MobileSnackbar.show(nls.localize('qaap/handoff/remote/unknown',
                'No answer from your computer. Your message may have arrived. Try again to send it once more, safely.'),
            {
                kind: 'warning',
                duration: 8000,
                actionLabel: nls.localize('qaap/handoff/retry', 'Try again'),
                onAction: () => sendQaapRemoteFollowUp(ctx, conversationId, text),
            });
            return;
        }
        remoteFollowUpsPending.delete(conversationId);
        MobileSnackbar.show(service.describeRemoteFailure(error), { kind: 'warning', duration: 6000 });
    }).finally(() => {
        remoteFollowUpsInFlight.delete(conversationId);
        ctx.host.transcriptComposerSendRefresh?.();
    });
}

/** Puts a text that was not sent back into the composer, ahead of anything typed since. */
export function returnTextToTranscriptComposer(ctx: MobileProjectsTranscriptStickyComposerUiContext, text: string): void {
    const input = ctx.host.transcriptComposerHost?.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
    const draft = mergeFailedComposerDraft(text, input?.value ?? ctx.host.transcriptComposerDraft);
    ctx.host.transcriptComposerDraft = draft;
    if (input && input.value !== draft) {
        input.value = draft;
        input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).Event('input', { bubbles: true }));
    }
}

/** Empties the composer after `accepted`, unless the person has typed something else since the send. */
function clearQaapRemoteFollowUpDraft(ctx: MobileProjectsTranscriptStickyComposerUiContext, text: string): void {
    const input = ctx.host.transcriptComposerHost?.querySelector<HTMLTextAreaElement>('textarea.theia-mobile-projects-sticky-composer-input');
    if (input && input.value.trim() !== text) {
        return;
    }
    ctx.host.transcriptComposerDraft = '';
    if (input) {
        input.value = '';
        input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).Event('input', { bubbles: true }));
    }
}
