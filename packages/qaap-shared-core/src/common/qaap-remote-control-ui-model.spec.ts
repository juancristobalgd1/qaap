// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapRemoteLiveView } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import {
    canQaapRemoteControlSend,
    canQaapRemoteControlStop,
    newQaapRemoteCommandId,
    resolveQaapRemoteControlUiState,
    withQaapRemoteLiveState,
    type QaapRemoteControlDeviceView,
    type QaapRemoteControlHandoffView,
} from './qaap-remote-control-ui-model';

const DEVICE: QaapRemoteControlDeviceView = { id: 'pc-1', deviceName: 'Studio Mac', online: true, remoteControl: true };
const MOVED: QaapRemoteControlHandoffView = { state: 'local', epoch: 1, movedToDevice: { deviceId: 'pc-1', at: 1 } };
const LIVE: QaapRemoteLiveView = { running: true, title: 'Release', updatedAt: 10, seq: 3, at: 1_000 };

describe('resolveQaapRemoteControlUiState', () => {
    it('is live when the computer is online, accepts remote control and runs the task', () => {
        expect(resolveQaapRemoteControlUiState({ ...MOVED, live: LIVE }, [DEVICE])).to.deep.equal({
            mode: 'live', deviceName: 'Studio Mac', lastUpdateAt: 1_000,
        });
    });

    it('is live without a live state yet, and keeps the waiting flag only when the computer says so', () => {
        expect(resolveQaapRemoteControlUiState(MOVED, [DEVICE])).to.deep.equal({ mode: 'live', deviceName: 'Studio Mac' });
        expect(resolveQaapRemoteControlUiState({ ...MOVED, live: { ...LIVE, waiting: true } }, [DEVICE])).to.deep.include({ mode: 'live', waiting: true });
        expect(resolveQaapRemoteControlUiState({ ...MOVED, live: { ...LIVE, waiting: false } }, [DEVICE])).to.not.have.property('waiting');
    });

    it('is offline when the computer did not poll recently, and keeps the last update time', () => {
        expect(resolveQaapRemoteControlUiState({ ...MOVED, live: LIVE }, [{ ...DEVICE, online: false }])).to.deep.equal({
            mode: 'offline', deviceName: 'Studio Mac', lastUpdateAt: 1_000,
        });
    });

    it('is outdated when the computer runs a Qaaq without remote control, offline wins over outdated', () => {
        expect(resolveQaapRemoteControlUiState(MOVED, [{ ...DEVICE, remoteControl: false }])).to.deep.equal({ mode: 'outdated', deviceName: 'Studio Mac' });
        expect(resolveQaapRemoteControlUiState(MOVED, [{ ...DEVICE, remoteControl: undefined }])).to.deep.equal({ mode: 'outdated', deviceName: 'Studio Mac' });
        expect(resolveQaapRemoteControlUiState(MOVED, [{ ...DEVICE, online: false, remoteControl: false }])?.mode).to.equal('offline');
    });

    it('is off when the computer last said its switch is off', () => {
        expect(resolveQaapRemoteControlUiState({ ...MOVED, live: { ...LIVE, off: true } }, [DEVICE])).to.deep.equal({
            mode: 'off', deviceName: 'Studio Mac', lastUpdateAt: 1_000,
        });
    });

    it('is unlinked when the computer is no longer in the device list', () => {
        expect(resolveQaapRemoteControlUiState(MOVED, [{ ...DEVICE, id: 'pc-2' }])).to.deep.equal({ mode: 'unlinked' });
    });

    it('is undefined for a conversation the phone does not control remotely', () => {
        expect(resolveQaapRemoteControlUiState(undefined, [DEVICE])).to.equal(undefined);
        expect(resolveQaapRemoteControlUiState({ state: 'cloud', epoch: 1 }, [DEVICE])).to.equal(undefined);
        expect(resolveQaapRemoteControlUiState({ state: 'local', epoch: 1 }, [DEVICE])).to.equal(undefined);
        expect(resolveQaapRemoteControlUiState({ state: 'moving', epoch: 1, movedToDevice: { deviceId: 'pc-1', at: 1 } }, [DEVICE])).to.equal(undefined);
    });

    it('decides nothing until the device list is known', () => {
        expect(resolveQaapRemoteControlUiState(MOVED, undefined)).to.equal(undefined);
    });

    it('allows a send and a stop only in live mode', () => {
        const modes = ['live', 'offline', 'outdated', 'off', 'unlinked'] as const;
        for (const mode of modes) {
            expect(canQaapRemoteControlSend({ mode }), mode).to.equal(mode === 'live');
            expect(canQaapRemoteControlStop({ mode }), mode).to.equal(mode === 'live');
        }
        expect(canQaapRemoteControlSend(undefined)).to.equal(false);
    });
});

describe('withQaapRemoteLiveState', () => {
    it('makes a running task streaming and a task that stopped idle again', () => {
        const summary = { status: 'idle', handoff: MOVED };
        const running = withQaapRemoteLiveState(summary, LIVE);
        expect(running.status).to.equal('streaming');
        expect(running.handoff.live).to.deep.equal(LIVE);
        const stopped = withQaapRemoteLiveState(running, { ...LIVE, running: false });
        expect(stopped.status).to.equal('idle');
    });

    it('does not touch a summary without a lease, and keeps a non-remote status', () => {
        const plain = { status: 'failed' };
        expect(withQaapRemoteLiveState(plain, LIVE)).to.equal(plain);
        expect(withQaapRemoteLiveState({ status: 'settled', handoff: MOVED }, { ...LIVE, running: false }).status).to.equal('settled');
    });

    it('does not make a cloud lease streaming', () => {
        const cloud = { status: 'idle', handoff: { state: 'cloud' as const, epoch: 1 } };
        expect(withQaapRemoteLiveState(cloud, LIVE).status).to.equal('idle');
    });
});

describe('newQaapRemoteCommandId', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it('makes a version 4 UUID, different on every call', () => {
        const first = newQaapRemoteCommandId();
        const second = newQaapRemoteCommandId();
        expect(first).to.match(UUID);
        expect(second).to.match(UUID);
        expect(first).to.not.equal(second);
    });
});
