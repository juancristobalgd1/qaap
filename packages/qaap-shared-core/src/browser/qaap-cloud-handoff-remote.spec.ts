// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { QAAP_HANDOFF_DEVICES_PATH, type QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    QaapCloudHandoffRequestError,
    QaapCloudHandoffService,
    QAAP_REMOTE_UNKNOWN_CODE,
    type QaapDevicePresenceChange,
} from './qaap-cloud-handoff-service';
import type { QaapCloudHandoffLeaseView } from '../common/qaap-cloud-handoff-ui-model';
import { QAAP_REMOTE_CLIENT_TIMEOUT_MS, type QaapRemoteControlMarkerView } from '../common/qaap-remote-control-ui-model';

disableImportJSDOM();

const COMMAND_ID = '0b6f1c2e-7a52-4d1e-9c1a-3f2b8e7d6a51';
const ONLINE_PC = { id: 'pc-1', deviceName: 'Studio Mac', online: true, lastSeenAt: 1, remoteControl: true } as QaapHandoffDeviceSummary;
const MOVED_TO_PC = { state: 'local' as const, epoch: 3, movedToDevice: { deviceId: 'pc-1', at: 1 } };
const COMMAND_PATH = /\/remote-command$/;

/** The service with its device list set by the test, and the desktop flag switchable. */
class RemoteTestService extends QaapCloudHandoffService {
    desktop = false;

    protected override isDesktop(): boolean {
        return this.desktop;
    }

    protected override startDevicePolling(): void { }

    setDevices(devices: readonly QaapHandoffDeviceSummary[]): void {
        this.devices = devices;
        this.devicesAvailable = true;
    }

    dispose(): void {
        this.disposeRemoteControl();
    }
}

interface Sent {
    readonly url: string;
    readonly body: Record<string, unknown> | undefined;
}

type Answer = (sent: Sent, signal: AbortSignal | undefined) => Response | Promise<Response>;

/**
 * Replaces `fetch` for this test: `remote-command` requests go to `answer` and are recorded in the returned list, the device
 * list comes from `devices`. The caller restores the real `fetch` (see `afterEach`).
 */
function stubFetch(answer: Answer, devices: () => readonly QaapHandoffDeviceSummary[] = () => [ONLINE_PC]): Sent[] {
    const sent: Sent[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url === QAAP_HANDOFF_DEVICES_PATH) {
            return json(200, { devices: devices() });
        }
        const entry: Sent = { url, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined };
        sent.push(entry);
        return answer(entry, init?.signal ?? undefined);
    }) as typeof fetch;
    return sent;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function failureOf(promise: Promise<unknown>): Promise<QaapCloudHandoffRequestError> {
    try {
        await promise;
    } catch (error) {
        if (error instanceof QaapCloudHandoffRequestError) {
            return error;
        }
        throw error;
    }
    throw new Error('expected a failure');
}

describe('QaapCloudHandoffService remote control', () => {
    useSuiteJSDOM();

    const realFetch = globalThis.fetch;
    let service: RemoteTestService;
    let sent: Sent[] = [];

    beforeEach(() => {
        service = new RemoteTestService();
        sent = [];
    });

    afterEach(() => {
        service.dispose();
        globalThis.fetch = realFetch;
        delete (document as unknown as Record<string, unknown>).visibilityState;
        sinon.restore();
    });

    /** Makes `document.visibilityState` read as given. */
    function setVisibility(state: 'visible' | 'hidden'): void {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    }

    /** Fires `visibilitychange` on the document with the jsdom window's own Event class (the global one is Node's). */
    function fireVisibilityChange(): void {
        document.dispatchEvent(new document.defaultView!.Event('visibilitychange'));
    }

    describe('answers of remote-command', () => {
        /** Sends one message, with the given answer, and returns what the service resolves or throws. */
        const send = (answer: Answer): Promise<unknown> => {
            sent = stubFetch(answer);
            return service.sendRemoteMessage('conv-1', 'Count to 5', COMMAND_ID);
        };

        it('200 accepted and 200 stopped are the computer\'s verdicts', async () => {
            expect(await send(() => json(200, { outcome: 'accepted' }))).to.deep.equal({ outcome: 'accepted' });
            sent = stubFetch(() => json(200, { outcome: 'stopped' }));
            expect(await service.stopRemote('conv-1', COMMAND_ID)).to.deep.equal({ outcome: 'stopped' });
        });

        it('200 refused is a refusal with its reason, not an error', async () => {
            expect(await send(() => json(200, { outcome: 'refused', reason: 'declined' }))).to.deep.equal({ outcome: 'refused', reason: 'declined' });
        });

        it('200 refused with an unknown reason is an unknown outcome', async () => {
            expect((await failureOf(send(() => json(200, { outcome: 'refused', reason: 'bored' })))).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
        });

        it('202 is delivered with no answer yet (unconfirmed)', async () => {
            expect(await send(() => json(202, { outcome: 'unconfirmed' }))).to.deep.equal({ outcome: 'unconfirmed' });
        });

        it('409 device_offline, device_outdated and stale_epoch are errors with their code, never refusals', async () => {
            for (const code of ['device_offline', 'device_outdated', 'stale_epoch']) {
                const error = await failureOf(send(() => json(409, { error: code })));
                expect(error.code, code).to.equal(code);
                expect(error.status, code).to.equal(409);
            }
        });

        it('404 not_found and 429 busy are errors with their code', async () => {
            expect((await failureOf(send(() => json(404, { error: 'not_found' })))).code).to.equal('not_found');
            expect((await failureOf(send(() => json(429, { error: 'busy' })))).code).to.equal('busy');
        });

        it('a 5xx answer is unknown: the computer may have run it', async () => {
            expect((await failureOf(send(() => json(502, { error: 'bad_gateway' })))).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
        });

        it('a network failure is unknown, never a refusal', async () => {
            expect((await failureOf(send(() => { throw new TypeError('Failed to fetch'); }))).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
        });

        it('a 200 whose body is not an answer is unknown', async () => {
            expect((await failureOf(send(() => json(200, { ok: true })))).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
        });

        it('no answer within the client timeout is unknown', async () => {
            const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
                // The request ends only when the phone aborts it, as fetch does.
                const pending = failureOf(send((_sent, signal) => new Promise<Response>((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
                })));
                await clock.tickAsync(QAAP_REMOTE_CLIENT_TIMEOUT_MS);
                expect((await pending).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
            } finally {
                clock.restore();
            }
        });
    });

    describe('sendRemoteMessage', () => {
        it('trims the text once and sends exactly the command fields with the given id', async () => {
            sent = stubFetch(() => json(200, { outcome: 'accepted' }));
            await service.sendRemoteMessage('conv-1', '  Count to 5  \n', COMMAND_ID);
            expect(sent).to.have.length(1);
            expect(sent[0].url).to.match(COMMAND_PATH);
            expect(sent[0].body).to.deep.equal({ commandId: COMMAND_ID, kind: 'message', message: 'Count to 5' });
        });

        it('refuses an empty message without sending anything', async () => {
            sent = stubFetch(() => json(200, { outcome: 'accepted' }));
            expect((await failureOf(service.sendRemoteMessage('conv-1', '   ', COMMAND_ID))).code).to.equal('remote_message_empty');
            expect(sent).to.have.length(0);
        });

        it('refuses a message over 32,000 characters', async () => {
            sent = stubFetch(() => json(200, { outcome: 'accepted' }));
            expect((await failureOf(service.sendRemoteMessage('conv-1', 'a'.repeat(32001), COMMAND_ID))).code).to.equal('remote_message_too_large');
            expect(sent).to.have.length(0);
        });

        it('refuses a multi-byte message under 32,000 characters but over 90,000 bytes of JSON', async () => {
            sent = stubFetch(() => json(200, { outcome: 'accepted' }));
            // 31,000 characters of 3-byte text: 93,000 bytes, over the body limit.
            expect((await failureOf(service.sendRemoteMessage('conv-1', '界'.repeat(31000), COMMAND_ID))).code).to.equal('remote_message_too_large');
            expect(sent).to.have.length(0);
        });

        it('a retry after an unknown answer keeps the same id, and the service never sends again by itself', async () => {
            let calls = 0;
            sent = stubFetch(() => {
                calls++;
                if (calls === 1) {
                    throw new TypeError('Failed to fetch');
                }
                return json(200, { outcome: 'accepted' });
            });
            expect((await failureOf(service.sendRemoteMessage('conv-1', 'Count', COMMAND_ID))).code).to.equal(QAAP_REMOTE_UNKNOWN_CODE);
            expect(sent).to.have.length(1);
            expect(await service.sendRemoteMessage('conv-1', 'Count', COMMAND_ID)).to.deep.equal({ outcome: 'accepted' });
            expect(sent.map(entry => entry.body?.commandId)).to.deep.equal([COMMAND_ID, COMMAND_ID]);
        });
    });

    describe('remoteControlOf', () => {
        it('is undefined until the device list is known, then the state of the lease', () => {
            expect(service.remoteControlOf({ handoff: MOVED_TO_PC })).to.equal(undefined);
            service.setDevices([ONLINE_PC]);
            expect(service.remoteControlOf({ handoff: MOVED_TO_PC })).to.deep.equal({ mode: 'live', deviceName: 'Studio Mac' });
        });
    });

    describe('the watch', () => {
        let clock: sinon.SinonFakeTimers;
        const watchPosts = (): number => sent.filter(entry => entry.body?.kind === 'watch').length;

        beforeEach(() => {
            clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
            sent = stubFetch(() => new Response(undefined, { status: 204 }));
            setVisibility('visible');
            service.setDevices([ONLINE_PC]);
            service.attachRemoteControlSource(() => MOVED_TO_PC);
        });

        afterEach(() => {
            clock.restore();
        });

        it('posts at once when a live task is watched, then renews it every 20 s', async () => {
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(0);
            expect(watchPosts()).to.equal(1);
            await clock.tickAsync(20_000);
            expect(watchPosts()).to.equal(2);
            await clock.tickAsync(20_000);
            expect(watchPosts()).to.equal(3);
        });

        it('sends no watch for a conversation the phone does not control remotely, or for a computer without remote control', async () => {
            service.attachRemoteControlSource(() => ({ state: 'cloud', epoch: 1 }));
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(40_000);
            expect(watchPosts()).to.equal(0);
            service.setDevices([{ ...ONLINE_PC, remoteControl: false }]);
            service.attachRemoteControlSource(() => MOVED_TO_PC);
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(40_000);
            expect(watchPosts()).to.equal(0);
        });

        it('stops when the page is hidden, and starts again when it is visible', async () => {
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(0);
            setVisibility('hidden');
            fireVisibilityChange();
            const afterHidden = watchPosts();
            await clock.tickAsync(60_000);
            expect(watchPosts()).to.equal(afterHidden);
            setVisibility('visible');
            fireVisibilityChange();
            await clock.tickAsync(0);
            expect(watchPosts()).to.equal(afterHidden + 1);
            await clock.tickAsync(20_000);
            expect(watchPosts()).to.equal(afterHidden + 2);
        });

        it('stops when the computer goes offline', async () => {
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(0);
            sent = stubFetch(() => new Response(undefined, { status: 204 }), () => [{ ...ONLINE_PC, online: false }]);
            await service.refreshDevices();
            const afterOffline = watchPosts();
            await clock.tickAsync(60_000);
            expect(watchPosts()).to.equal(afterOffline);
        });

        it('stops when the conversation closes, and watches the next one when it opens', async () => {
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(0);
            service.setWatchedConversation(undefined);
            const afterClose = watchPosts();
            await clock.tickAsync(60_000);
            expect(watchPosts()).to.equal(afterClose);
            service.setWatchedConversation('conv-2');
            await clock.tickAsync(0);
            expect(sent[sent.length - 1].body?.kind).to.equal('watch');
            expect(watchPosts()).to.equal(afterClose + 1);
        });

        it('leaves no timer and no listener behind when the service goes away', async () => {
            service.setWatchedConversation('conv-1');
            await clock.tickAsync(0);
            service.dispose();
            const afterDispose = watchPosts();
            await clock.tickAsync(120_000);
            expect(watchPosts()).to.equal(afterDispose);
            setVisibility('hidden');
            fireVisibilityChange();
            setVisibility('visible');
            fireVisibilityChange();
            await clock.tickAsync(0);
            expect(watchPosts()).to.equal(afterDispose);
        });
    });

    describe('presence of a computer', () => {
        it('tells the listeners when a computer goes offline, and nothing when it stays as it was', async () => {
            const changes: QaapDevicePresenceChange[] = [];
            service.onDidChangeDevicePresence(change => changes.push(change));
            service.setDevices([ONLINE_PC]);
            sent = stubFetch(() => json(200, {}), () => [{ ...ONLINE_PC, online: false }]);
            await service.refreshDevices();
            expect(changes).to.deep.equal([{ deviceId: 'pc-1', online: false }]);
            await service.refreshDevices();
            expect(changes).to.have.length(1);
        });
    });

    describe('one toast per follow-up on the computer', () => {
        it('shows "Message from your other device" once for the same marker', () => {
            service.desktop = true;
            const show = sinon.stub(MobileSnackbar, 'show');
            const conversation: { id: string; handoff?: QaapCloudHandoffLeaseView; remoteControl?: QaapRemoteControlMarkerView } = {
                id: 'conv-1', handoff: { state: 'cloud' }, remoteControl: { requestId: 'r1', since: 1, lastMessageAt: Date.now() },
            };
            service.stateOf(conversation);
            service.stateOf(conversation);
            expect(show.callCount).to.equal(1);
            expect(show.firstCall.args[0]).to.equal('Message from your other device');
        });

        it('shows nothing for an old marker, or on the phone', () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            service.desktop = false;
            service.stateOf({ id: 'conv-1', remoteControl: { requestId: 'r1', since: 1, lastMessageAt: Date.now() } });
            service.desktop = true;
            service.stateOf({ id: 'conv-2', remoteControl: { requestId: 'r1', since: 1, lastMessageAt: Date.now() - 10 * 60_000 } });
            expect(show.callCount).to.equal(0);
        });
    });

    describe('stopRemoteAndReport', () => {
        const settle = async (): Promise<void> => {
            for (let i = 0; i < 5; i++) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        };

        it('sends one stop with one command id, and reports Stopping until the computer answers', async () => {
            let release: (() => void) | undefined;
            sent = stubFetch(() => new Promise<Response>(resolve => { release = () => resolve(json(200, { outcome: 'stopped' })); }));
            const done = service.stopRemoteAndReport('conv-1', COMMAND_ID);
            expect(service.isRemoteStopPending('conv-1')).to.equal(true);
            await settle();
            expect(sent).to.have.length(1);
            release!();
            expect(await done).to.equal(true);
            expect(service.isRemoteStopPending('conv-1')).to.equal(false);
            expect(sent).to.have.length(1);
            expect(sent[0].body).to.deep.equal({ commandId: COMMAND_ID, kind: 'stop' });
        });

        it('a confirmed stop shows nothing', async () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            sent = stubFetch(() => json(200, { outcome: 'stopped' }));
            expect(await service.stopRemoteAndReport('conv-1', COMMAND_ID)).to.equal(true);
            expect(show.callCount).to.equal(0);
        });

        it('a refusal ends Stopping, returns false and shows the reason once', async () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            sent = stubFetch(() => json(200, { outcome: 'refused', reason: 'declined' }));
            expect(await service.stopRemoteAndReport('conv-1', COMMAND_ID)).to.equal(false);
            expect(service.isRemoteStopPending('conv-1')).to.equal(false);
            expect(show.callCount).to.equal(1);
            expect(show.firstCall.args[1]).to.include({ kind: 'warning' });
            expect(show.firstCall.args[1]).to.not.have.property('actionLabel');
        });

        it('an unconfirmed stop returns false and asks the person to check the transcript', async () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            sent = stubFetch(() => json(202, { outcome: 'unconfirmed' }));
            expect(await service.stopRemoteAndReport('conv-1', COMMAND_ID)).to.equal(false);
            expect(show.callCount).to.equal(1);
            expect(show.firstCall.args[1]).to.include({ kind: 'warning' });
        });

        it('a rejected answer with an error code ends Stopping and shows no retry', async () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            sent = stubFetch(() => json(409, { error: 'device_offline', message: 'offline' }));
            expect(await service.stopRemoteAndReport('conv-1', COMMAND_ID)).to.equal(false);
            expect(service.isRemoteStopPending('conv-1')).to.equal(false);
            expect(show.callCount).to.equal(1);
            expect(show.firstCall.args[1]).to.not.have.property('actionLabel');
        });

        it('an unknown answer ends Stopping and offers "Try again", which sends the same command id again', async () => {
            const show = sinon.stub(MobileSnackbar, 'show');
            let calls = 0;
            sent = stubFetch(() => {
                calls++;
                if (calls === 1) {
                    throw new TypeError('Failed to fetch');
                }
                return json(200, { outcome: 'stopped' });
            });
            expect(await service.stopRemoteAndReport('conv-1', COMMAND_ID)).to.equal(false);
            expect(service.isRemoteStopPending('conv-1')).to.equal(false);
            expect(show.callCount).to.equal(1);
            const options = show.firstCall.args[1] as { actionLabel?: string; onAction?: () => void };
            expect(options.actionLabel).to.be.a('string');
            options.onAction!();
            await settle();
            expect(sent.map(entry => entry.body?.commandId)).to.deep.equal([COMMAND_ID, COMMAND_ID]);
            expect(sent.every(entry => entry.body?.kind === 'stop')).to.equal(true);
        });
    });
});
