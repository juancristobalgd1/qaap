// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    applyQaapRemoteLiveStatus,
    isQaapRemoteCommand,
    isQaapRemoteCommandRequest,
    isQaapRemoteControlEnabled,
    isQaapRemoteDeviceResultsRequest,
    isQaapRemoteLiveHeader,
    isQaapRemoteLiveState,
    isQaapRemoteMessageText,
    qaapHandoffDeviceLivePath,
    qaapRemoteAuthorizePath,
    qaapRemoteCommandBodyBytes,
    qaapRemoteCommandPath,
    QAAP_HANDOFF_DEVICE_RESULTS_PATH,
    QAAP_REMOTE_MESSAGE_MAX_CHARS,
} from './qaap-remote-control-protocol';
import {
    isQaapHandoffTransferRoute,
    QAAP_HANDOFF_TRANSFER_ROUTES,
    type QaapConversationHandoffState,
} from './qaap-cloud-handoff-transfer-protocol';

const UUID = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const REVISION = 'a1b2c3d4';

const liveState = (extra: object = {}): object => ({ running: true, title: 'Count', updatedAt: 1000, ...extra });

describe('qaap-remote-control-protocol', () => {

    describe('route table', () => {

        it('accepts exactly the two new routes for a link token, on top of the transfer routes', () => {
            expect(QAAP_HANDOFF_TRANSFER_ROUTES).to.have.length(13);
            expect(isQaapHandoffTransferRoute('POST', qaapHandoffDeviceLivePath('conv-1'))).to.equal(true);
            expect(isQaapHandoffTransferRoute('POST', QAAP_HANDOFF_DEVICE_RESULTS_PATH)).to.equal(true);
            expect(isQaapHandoffTransferRoute('POST', `${QAAP_HANDOFF_DEVICE_RESULTS_PATH}?x=1`)).to.equal(true);
            expect(isQaapHandoffTransferRoute('GET', qaapHandoffDeviceLivePath('conv-1'))).to.equal(false);
            expect(isQaapHandoffTransferRoute('GET', QAAP_HANDOFF_DEVICE_RESULTS_PATH)).to.equal(false);
        });

        it('refuses remote-command and remote-authorize for a link token, also in upper case', () => {
            expect(isQaapHandoffTransferRoute('POST', qaapRemoteCommandPath('conv-1'))).to.equal(false);
            expect(isQaapHandoffTransferRoute('POST', qaapRemoteAuthorizePath('conv-1'))).to.equal(false);
            expect(isQaapHandoffTransferRoute('POST', '/qaap/api/handoff/conversations/CONV-1/REMOTE-COMMAND')).to.equal(false);
            expect(isQaapHandoffTransferRoute('POST', '/qaap/api/handoff/conversations/CONV-1/REMOTE-AUTHORIZE')).to.equal(false);
            expect(isQaapHandoffTransferRoute('POST', '/QAAP/API/HANDOFF/DEVICE-RESULTS/EXTRA')).to.equal(false);
        });

    });

    describe('path helpers', () => {

        it('builds the routes under the conversations root and encodes the id', () => {
            expect(qaapHandoffDeviceLivePath('conv-1')).to.equal('/qaap/api/handoff/conversations/conv-1/device-live');
            expect(qaapRemoteCommandPath('c 1')).to.equal('/qaap/api/handoff/conversations/c%201/remote-command');
            expect(qaapRemoteAuthorizePath('conv-1')).to.equal('/qaap/api/handoff/conversations/conv-1/remote-authorize');
            expect(QAAP_HANDOFF_DEVICE_RESULTS_PATH).to.equal('/qaap/api/handoff/device-results');
        });

    });

    describe('feature switch', () => {

        it('is on only when the handoff is on and the remote switch is not a false value', () => {
            expect(isQaapRemoteControlEnabled({})).to.equal(false);
            expect(isQaapRemoteControlEnabled({ QAAP_CLOUD_HANDOFF: '0', QAAP_REMOTE_CONTROL: '1' })).to.equal(false);
            expect(isQaapRemoteControlEnabled({ QAAP_CLOUD_HANDOFF: '1' })).to.equal(true);
            expect(isQaapRemoteControlEnabled({ QAAP_CLOUD_HANDOFF: '1', QAAP_REMOTE_CONTROL: ' yes ' })).to.equal(true);
            for (const value of ['0', 'false', 'OFF', ' no ']) {
                expect(isQaapRemoteControlEnabled({ QAAP_CLOUD_HANDOFF: '1', QAAP_REMOTE_CONTROL: value })).to.equal(false);
            }
        });

    });

    describe('message text', () => {

        it('accepts 1 to the maximum characters after trimming, and nothing else', () => {
            expect(isQaapRemoteMessageText('a')).to.equal(true);
            expect(isQaapRemoteMessageText(' a ')).to.equal(true);
            expect(isQaapRemoteMessageText('a'.repeat(QAAP_REMOTE_MESSAGE_MAX_CHARS))).to.equal(true);
            expect(isQaapRemoteMessageText(' '.repeat(3) + 'a'.repeat(QAAP_REMOTE_MESSAGE_MAX_CHARS) + ' ')).to.equal(true);
            expect(isQaapRemoteMessageText('a'.repeat(QAAP_REMOTE_MESSAGE_MAX_CHARS + 1))).to.equal(false);
            expect(isQaapRemoteMessageText('')).to.equal(false);
            expect(isQaapRemoteMessageText('   ')).to.equal(false);
            expect(isQaapRemoteMessageText(12)).to.equal(false);
            expect(isQaapRemoteMessageText(undefined)).to.equal(false);
        });

        it('counts the UTF-8 bytes of the whole JSON body', () => {
            const message = '字'.repeat(1000);
            expect(qaapRemoteCommandBodyBytes(UUID, message)).to.equal(Buffer.byteLength(JSON.stringify({ commandId: UUID, kind: 'message', message })));
            expect(qaapRemoteCommandBodyBytes(UUID, message)).to.be.greaterThan(3000);
        });

    });

    describe('command request (phone body)', () => {

        it('accepts a message with a text, and stop or watch without one', () => {
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'message', message: 'hello' })).to.equal(true);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'stop' })).to.equal(true);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'watch' })).to.equal(true);
        });

        it('refuses a bad id, an empty message, a text on stop or watch, and an unknown kind', () => {
            expect(isQaapRemoteCommandRequest({ commandId: 'not-a-uuid', kind: 'stop' })).to.equal(false);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'message', message: '  ' })).to.equal(false);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'message' })).to.equal(false);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'stop', message: 'x' })).to.equal(false);
            expect(isQaapRemoteCommandRequest({ commandId: UUID, kind: 'approve' })).to.equal(false);
            expect(isQaapRemoteCommandRequest('commandId')).to.equal(false);
        });

    });

    describe('command (computer side)', () => {

        const command = (extra: object = {}): object => ({
            id: UUID, seq: 1, conversationId: 'conv-1', epoch: 2, kind: 'message', message: 'hello', expiresInMs: 30000, ...extra,
        });

        it('accepts a message and a stop', () => {
            expect(isQaapRemoteCommand(command())).to.equal(true);
            expect(isQaapRemoteCommand(command({ kind: 'stop', message: undefined }))).to.equal(true);
        });

        it('refuses a stop with a text, an unknown kind, a bad seq or epoch, a life over the maximum and a bad conversation id', () => {
            expect(isQaapRemoteCommand(command({ kind: 'stop' }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ kind: 'approve' }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ seq: -1 }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ epoch: 1.5 }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ expiresInMs: 30001 }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ conversationId: 'conv 1' }))).to.equal(false);
            expect(isQaapRemoteCommand(command({ message: '' }))).to.equal(false);
        });

    });

    describe('live header and state (computer → cloud)', () => {

        const header = (extra: object = {}): object => ({
            epoch: 1,
            seq: 10,
            order: [['m1', REVISION], ['m2', 'ffffffff']],
            messages: [{ id: 'm2', role: 'agent', content: 'done', createdAt: 5 }],
            state: liveState(),
            ...extra,
        });

        it('accepts a well-formed header', () => {
            expect(isQaapRemoteLiveHeader(header())).to.equal(true);
            expect(isQaapRemoteLiveHeader(header({ messages: [] }))).to.equal(true);
        });

        it('refuses an uppercase or short revision and a bad order entry', () => {
            expect(isQaapRemoteLiveHeader(header({ order: [['m1', 'A1B2C3D4']] }))).to.equal(false);
            expect(isQaapRemoteLiveHeader(header({ order: [['m1', 'a1b2c3d']] }))).to.equal(false);
            expect(isQaapRemoteLiveHeader(header({ order: [['m1']] }))).to.equal(false);
        });

        it('refuses an order over the maximum and an unknown message role', () => {
            const order = Array.from({ length: 5001 }, (_, index) => [`m${index}`, REVISION]);
            expect(isQaapRemoteLiveHeader(header({ order }))).to.equal(false);
            expect(isQaapRemoteLiveHeader(header({ messages: [{ id: 'm2', role: 'system', content: 'x', createdAt: 5 }] }))).to.equal(false);
        });

        it('refuses a negative epoch and a header without a state', () => {
            expect(isQaapRemoteLiveHeader(header({ epoch: -1 }))).to.equal(false);
            expect(isQaapRemoteLiveHeader(header({ state: undefined }))).to.equal(false);
        });

        it('checks the optional state fields when present', () => {
            expect(isQaapRemoteLiveState(liveState({ waiting: true, turnStartedAt: 900, activityLabel: 'Reading', queuedCount: 2, off: false }))).to.equal(true);
            expect(isQaapRemoteLiveState(liveState({ activityLabel: 'x'.repeat(201) }))).to.equal(false);
            expect(isQaapRemoteLiveState(liveState({ off: 'yes' }))).to.equal(false);
            expect(isQaapRemoteLiveState(liveState({ queuedCount: -1 }))).to.equal(false);
            expect(isQaapRemoteLiveState(liveState({ running: 'true' }))).to.equal(false);
        });

    });

    describe('device results (computer → cloud)', () => {

        it('accepts one to twenty results with known outcomes and reasons', () => {
            expect(isQaapRemoteDeviceResultsRequest({ results: [{ id: UUID, outcome: 'accepted' }] })).to.equal(true);
            expect(isQaapRemoteDeviceResultsRequest({ results: [{ id: UUID, outcome: 'refused', reason: 'stale_epoch' }] })).to.equal(true);
            expect(isQaapRemoteDeviceResultsRequest({ results: [{ id: UUID, outcome: 'stopped' }] })).to.equal(true);
        });

        it('refuses no results, more than twenty, an unknown outcome and an unknown reason', () => {
            expect(isQaapRemoteDeviceResultsRequest({ results: [] })).to.equal(false);
            expect(isQaapRemoteDeviceResultsRequest({ results: Array.from({ length: 21 }, () => ({ id: UUID, outcome: 'accepted' })) })).to.equal(false);
            expect(isQaapRemoteDeviceResultsRequest({ results: [{ id: UUID, outcome: 'lost' }] })).to.equal(false);
            expect(isQaapRemoteDeviceResultsRequest({ results: [{ id: UUID, outcome: 'refused', reason: 'unknown' }] })).to.equal(false);
        });

    });

    describe('applyQaapRemoteLiveStatus', () => {

        const handoff = (extra: object): QaapConversationHandoffState => ({
            state: 'local', epoch: 1, sweptAt: 1, lastSyncAt: 1, returnedAt: 1, ...extra,
        } as QaapConversationHandoffState);
        const live = { running: true, title: 't', updatedAt: 1, seq: 1, at: 1 };
        const movedToDevice = { deviceId: 'dev-1', at: 1 };

        it('shows a running task that the computer runs as streaming', () => {
            const value = { status: 'idle', handoff: handoff({ movedToDevice, live }) };
            expect(applyQaapRemoteLiveStatus(value).status).to.equal('streaming');
        });

        it('keeps the status when the task is not running', () => {
            const value = { status: 'idle', handoff: handoff({ movedToDevice, live: { ...live, running: false } }) };
            expect(applyQaapRemoteLiveStatus(value)).to.equal(value);
        });

        it('keeps the status of a cloud copy or of a conversation without a movedToDevice marker', () => {
            const cloud = { status: 'idle', handoff: handoff({ state: 'cloud', movedToDevice, live }) };
            const noMarker = { status: 'idle', handoff: handoff({ live }) };
            expect(applyQaapRemoteLiveStatus(cloud)).to.equal(cloud);
            expect(applyQaapRemoteLiveStatus(noMarker)).to.equal(noMarker);
            const noHandoff = { status: 'idle' };
            expect(applyQaapRemoteLiveStatus(noHandoff)).to.equal(noHandoff);
        });

    });

});
