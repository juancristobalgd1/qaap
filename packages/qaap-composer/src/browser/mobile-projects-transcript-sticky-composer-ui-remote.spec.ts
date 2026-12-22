// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QAAP_REMOTE_UNKNOWN_CODE, QaapCloudHandoffRequestError } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { isQaapRemoteFollowUpInFlight, sendQaapRemoteFollowUp } from './mobile-projects-transcript-sticky-composer-ui-remote';

/**
 * The phone's follow-up to a task on a computer (`doc/qaap-remote-live-control.md` §5): the text stays in the box until the
 * computer answers `accepted`; a refusal or an error keeps it with one snackbar; an unknown answer keeps the command id so
 * a retry runs the message at most once.
 */
describe('mobile-projects-transcript-sticky-composer-ui-remote follow-ups to a computer', () => {

    useSuiteJSDOM();

    const text = 'Also add a test';
    let conversationSeq = 0;
    let host: HTMLElement;
    let input: HTMLTextAreaElement;
    let refresh: sinon.SinonSpy;
    let send: sinon.SinonStub;
    let ctx: MobileProjectsTranscriptStickyComposerUiContext;
    let snackbar: sinon.SinonStub;

    /** Lets the promise chain of the send run to its end (accepted, refused, error and finally). */
    async function settle(): Promise<void> {
        for (let i = 0; i < 5; i++) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    /** Mounts the composer input, as the sticky composer does, and empties it the way a submit does before the send. */
    function submit(draft: string, conversationId = `conv-${++conversationSeq}`): string {
        input.value = '';
        sendQaapRemoteFollowUp(ctx, conversationId, draft);
        return conversationId;
    }

    beforeEach(() => {
        host = document.createElement('div');
        host.className = 'theia-mobile-projects-sticky-composer';
        input = document.createElement('textarea');
        input.className = 'theia-mobile-projects-sticky-composer-input';
        host.append(input);
        document.body.append(host);
        refresh = sinon.spy();
        send = sinon.stub();
        snackbar = sinon.stub(MobileSnackbar, 'show');
        ctx = {
            host: {
                cloudHandoff: {
                    sendRemoteMessage: send,
                    describeRemoteRefusal: () => 'REFUSED',
                    describeRemoteFailure: () => 'FAILED',
                },
                transcriptComposerHost: host,
                transcriptComposerSendRefresh: refresh,
                transcriptComposerDraft: '',
                transcriptComposerContext: [],
            },
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
    });

    afterEach(() => {
        sinon.restore();
        host.remove();
    });

    describe('answers', () => {
        it('accepted clears the draft in the box and in the host', async () => {
            send.resolves({ outcome: 'accepted' });
            submit(text);
            await settle();
            expect(input.value).to.equal('');
            expect((ctx.host as { transcriptComposerDraft: string }).transcriptComposerDraft).to.equal('');
            expect(snackbar.callCount).to.equal(0);
            expect(isQaapRemoteFollowUpInFlight('conv-1')).to.equal(false);
        });

        it('accepted does not clear text the person typed after the send', async () => {
            let answer: (value: unknown) => void = () => undefined;
            send.returns(new Promise(resolve => { answer = resolve; }));
            submit(text);
            input.value = 'a new thought';
            answer({ outcome: 'accepted' });
            await settle();
            expect(input.value).to.equal('a new thought');
        });

        it('refused keeps the text and shows the reason once', async () => {
            send.resolves({ outcome: 'refused', reason: 'declined' });
            submit(text);
            await settle();
            expect(input.value).to.equal(text);
            expect(snackbar.callCount).to.equal(1);
            expect(snackbar.firstCall.args[0]).to.equal('REFUSED');
            expect(snackbar.firstCall.args[1]).to.include({ kind: 'warning' });
        });

        it('unconfirmed keeps the text and asks the person to check the transcript', async () => {
            send.resolves({ outcome: 'unconfirmed' });
            submit(text);
            await settle();
            expect(input.value).to.equal(text);
            expect(snackbar.callCount).to.equal(1);
            expect(snackbar.firstCall.args[1]).to.include({ kind: 'warning' });
        });

        for (const code of ['device_offline', 'device_outdated', 'stale_epoch', 'not_found', 'busy', 'remote_message_too_large']) {
            it(`an error answer "${code}" keeps the text and shows one snackbar`, async () => {
                send.rejects(new QaapCloudHandoffRequestError(code, 'boom', 409));
                submit(text);
                await settle();
                expect(input.value).to.equal(text);
                expect(snackbar.callCount).to.equal(1);
                expect(snackbar.firstCall.args[0]).to.equal('FAILED');
                expect(snackbar.firstCall.args[1]).to.not.have.property('actionLabel');
            });
        }

        it('an unknown answer keeps the text and offers "Try again"', async () => {
            send.rejects(new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, 'unknown', 0));
            submit(text);
            await settle();
            expect(input.value).to.equal(text);
            expect(snackbar.callCount).to.equal(1);
            expect(snackbar.firstCall.args[1]).to.include({ kind: 'warning' });
            expect(snackbar.firstCall.args[1]).to.have.property('actionLabel');
        });

        it('a text that is only spaces is not sent at all', async () => {
            submit('   ');
            await settle();
            expect(send.callCount).to.equal(0);
        });
    });

    describe('retry and command ids', () => {
        it('"Try again" after an unknown answer sends the same text with the same command id', async () => {
            send.onFirstCall().rejects(new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, 'unknown', 0));
            send.onSecondCall().resolves({ outcome: 'accepted' });
            submit(text);
            await settle();
            const retry = snackbar.firstCall.args[1] as { onAction: () => void };
            retry.onAction();
            await settle();
            expect(send.callCount).to.equal(2);
            expect(send.secondCall.args).to.deep.equal(send.firstCall.args);
            expect(input.value).to.equal('');
        });

        it('sending the same text again after an unknown answer reuses the command id', async () => {
            send.onFirstCall().rejects(new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, 'unknown', 0));
            send.onSecondCall().resolves({ outcome: 'accepted' });
            const conversationId = submit(text);
            await settle();
            submit(text, conversationId);
            await settle();
            expect(send.callCount).to.equal(2);
            expect(send.secondCall.args[2]).to.equal(send.firstCall.args[2]);
        });

        it('sending after a refusal uses a new command id, because the computer did not run the first one', async () => {
            send.onFirstCall().resolves({ outcome: 'refused', reason: 'declined' });
            send.onSecondCall().resolves({ outcome: 'accepted' });
            const conversationId = submit(text);
            await settle();
            submit(text, conversationId);
            await settle();
            expect(send.callCount).to.equal(2);
            expect(send.secondCall.args[2]).to.not.equal(send.firstCall.args[2]);
        });

        it('a different text after an unknown answer uses a new command id', async () => {
            send.onFirstCall().rejects(new QaapCloudHandoffRequestError(QAAP_REMOTE_UNKNOWN_CODE, 'unknown', 0));
            send.onSecondCall().resolves({ outcome: 'accepted' });
            const conversationId = submit(text);
            await settle();
            submit('something else', conversationId);
            await settle();
            expect(send.secondCall.args[2]).to.not.equal(send.firstCall.args[2]);
        });

        it('a second send while the first waits for the answer is ignored, so the message runs once', async () => {
            let answer: (value: unknown) => void = () => undefined;
            send.returns(new Promise(resolve => { answer = resolve; }));
            const conversationId = submit(text);
            expect(isQaapRemoteFollowUpInFlight(conversationId)).to.equal(true);
            submit(text, conversationId);
            expect(send.callCount).to.equal(1);
            answer({ outcome: 'accepted' });
            await settle();
            expect(isQaapRemoteFollowUpInFlight(conversationId)).to.equal(false);
        });
    });
});
