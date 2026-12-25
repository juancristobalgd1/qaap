// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { QaapDevice, QaapDeviceSshHostConfig } from '../common/qaap-device-protocol';
import { QaapAndroidH264Session, QaapDeviceNativeBridge, QaapNativeFrame } from './qaap-device-native-bridge';
import { QaapDeviceFrame, QaapDeviceService } from './qaap-device-service';

function makeFakeChild(): ChildProcess & { emitExit(code: number | null): void; pushStdout(buf: Buffer): void; killedWith?: string } {
    const ee = new EventEmitter() as ChildProcess & { emitExit(code: number | null): void; pushStdout(buf: Buffer): void; killedWith?: string };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    (ee as unknown as { stdout: PassThrough }).stdout = stdout;
    (ee as unknown as { stderr: PassThrough }).stderr = stderr;
    (ee as unknown as { exitCode: number | null }).exitCode = null;
    (ee as unknown as { killed: boolean }).killed = false;
    ee.kill = ((signal?: NodeJS.Signals | number) => {
        ee.killedWith = String(signal ?? 'SIGTERM');
        (ee as unknown as { killed: boolean }).killed = true;
        if (ee.exitCode === null) {
            (ee as unknown as { exitCode: number | null }).exitCode = 0;
            ee.emit('exit', 0, signal ?? null);
        }
        return true;
    }) as ChildProcess['kill'];
    ee.emitExit = (code: number | null) => {
        if (ee.exitCode === null) {
            (ee as unknown as { exitCode: number | null }).exitCode = code;
            ee.emit('exit', code, null);
        }
    };
    ee.pushStdout = (buf: Buffer) => { stdout.write(buf); };
    return ee;
}

describe('QaapDeviceService Android H.264 streaming and SSH host routing', () => {
    it('streams Android frames via H.264 VideoToolbox without overwriting logical tap size and cleans up on unsubscribe', async () => {
        const avd: QaapDevice = {
            hostId: 'local',
            id: 'Medium_Phone_API_36.1',
            platform: 'android',
            name: 'Medium Phone API 36.1',
            booted: true,
            serial: 'emulator-5554',
            ownedByQaaq: false
        };
        const fakeProducer = makeFakeChild();
        const receivedChunks: Buffer[] = [];
        let frameListener: ((frame: QaapNativeFrame) => void) | undefined;
        let decoderClosed = false;
        const fakeDecoder: QaapAndroidH264Session = {
            writeChunk: chunk => {
                receivedChunks.push(chunk);
                frameListener?.({ data: Buffer.from([0xff, 0xd8, 0x01, 0x02]), width: 432, height: 960 });
                return true;
            },
            onFrame: listener => { frameListener = listener; },
            onExit: () => undefined,
            isAlive: () => !decoderClosed,
            stderrTail: () => '',
            close: () => { decoderClosed = true; }
        };

        const tapCoords: Array<[number, number]> = [];
        const android = {
            status: async () => ({ platform: 'android' as const, available: true }),
            list: async () => [avd],
            ensureAwake: async () => undefined,
            screenSize: async () => ({ width: 1080, height: 2400 }),
            screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 56, 0, 0, 9, 96]),
            spawnH264Stream: () => fakeProducer,
            tap: async (_serial: string, x: number, y: number) => { tapCoords.push([x, y]); }
        };
        const ios = {
            status: async () => ({ platform: 'ios' as const, available: false }),
            list: async () => []
        };
        const cli = { isAvailable: () => false, shutdownDaemonSync: () => undefined };
        const ledger = { add: async () => undefined, remove: async () => undefined, takeDeadEntries: async () => [] };
        const nativeBridge = {
            isSupported: () => true,
            openAndroidH264Session: async () => fakeDecoder,
            disposeAllSync: () => undefined
        } as unknown as QaapDeviceNativeBridge;

        const service = Object.assign(new QaapDeviceService(), { ios, android, cli, ledger, nativeBridge });
        (service as unknown as { isEnabled: () => boolean }).isEnabled = () => true;

        const caller = { kind: 'user' as const, conversationId: 'panel' };
        await service.open(caller, { deviceId: avd.id });

        const frames: QaapDeviceFrame[] = [];
        const sub = service.subscribeFrames(avd.id, frame => { frames.push(frame); });
        await new Promise(resolve => setTimeout(resolve, 30));
        fakeProducer.pushStdout(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]));
        await new Promise(resolve => setTimeout(resolve, 30));

        expect(receivedChunks.length).to.be.greaterThan(0);
        const jpegFrame = frames.find(frame => frame.mimeType === 'image/jpeg');
        expect(jpegFrame).to.not.equal(undefined);
        expect(jpegFrame?.width).to.equal(432);
        expect(jpegFrame?.height).to.equal(960);

        // Tap at (0.5, 0.5) must map to the real 1080x2400 Android display size, NOT the 432x960 H.264 size.
        await service.input({ deviceId: avd.id, kind: 'tap', x: 0.5, y: 0.5 });
        expect(tapCoords).to.deep.equal([[540, 1200]]);

        sub.dispose();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(fakeProducer.killedWith).to.equal('SIGTERM');
        expect(decoderClosed).to.equal(true);
    });

    it('lists, opens, screenshots, drives and closes devices on a remote SSH host', async () => {
        const sshConfig: QaapDeviceSshHostConfig = { id: 'mac-studio', label: 'Mac Studio', target: 'dev@mac-studio.local' };
        const remoteIos: QaapDevice = {
            hostId: 'mac-studio',
            id: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
            platform: 'ios',
            name: 'iPhone 17 Pro',
            version: 'iOS 26.2',
            booted: false,
            ownedByQaaq: false
        };
        const calls: string[] = [];
        const ssh = {
            listHosts: async () => [sshConfig],
            getHost: async (id: string) => (id === 'mac-studio' ? sshConfig : undefined),
            inventoryHost: async () => ({
                host: {
                    id: 'mac-studio',
                    label: 'Mac Studio',
                    kind: 'ssh' as const,
                    target: 'dev@mac-studio.local',
                    platforms: [{ platform: 'ios' as const, available: true }, { platform: 'android' as const, available: false }]
                },
                devices: [remoteIos]
            }),
            boot: async (_host: QaapDeviceSshHostConfig, device: QaapDevice) => {
                calls.push(`boot:${device.id}`);
                return { device: { ...device, booted: true }, alreadyRunning: false };
            },
            shutdown: async (_host: QaapDeviceSshHostConfig, device: QaapDevice) => {
                calls.push(`shutdown:${device.id}`);
                return true;
            },
            screenshot: async () => {
                calls.push('screenshot');
                return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0]), mimeType: 'image/png' as const };
            },
            input: async (_host: QaapDeviceSshHostConfig, _device: QaapDevice, req: { kind: string }) => {
                calls.push(`input:${req.kind}`);
            },
            runAgentDevice: async (_host: QaapDeviceSshHostConfig, _device: QaapDevice, args: readonly string[]) => {
                calls.push(`run:${args.join(' ')}`);
                return { exitCode: 0, stdout: 'ok', stderr: '', truncated: false };
            },
            buildCommand: () => 'ssh dev@mac-studio.local agent-device ...'
        };
        const ios = {
            status: async () => ({ platform: 'ios' as const, available: false }),
            list: async () => [],
            resize: async (data: Buffer, mimeType: 'image/png' | 'image/jpeg') => ({ data, mimeType })
        };
        const android = { status: async () => ({ platform: 'android' as const, available: false }), list: async () => [] };
        const cli = { isAvailable: () => false, shutdownDaemonSync: () => undefined, closeSession: async () => undefined };
        const ledger = { add: async () => undefined, remove: async () => undefined, takeDeadEntries: async () => [] };

        const service = Object.assign(new QaapDeviceService(), { ios, android, cli, ledger, ssh });
        (service as unknown as { isEnabled: () => boolean }).isEnabled = () => true;

        const caller = { kind: 'agent' as const, conversationId: 'conv-ssh-1' };
        const listed = await service.list(caller, {});
        expect(listed.hosts.map(h => h.id)).to.deep.equal(['local', 'mac-studio']);
        expect(listed.devices).to.have.lengthOf(1);
        expect(listed.devices[0].hostId).to.equal('mac-studio');

        const opened = await service.open(caller, { hostId: 'mac-studio', deviceId: remoteIos.id });
        expect(opened.session.hostId).to.equal('mac-studio');
        expect(opened.device.booted).to.equal(true);
        expect(opened.command).to.include('ssh dev@mac-studio.local');

        const runOut = await service.run(caller, { hostId: 'mac-studio', deviceId: remoteIos.id, args: ['snapshot', '-i'] });
        expect(runOut.exitCode).to.equal(0);

        const shot = await service.screenshot(caller, { hostId: 'mac-studio', deviceId: remoteIos.id, maxEdge: 1000 });
        expect(shot.image.mimeType).to.equal('image/png');

        await service.input({ hostId: 'mac-studio', deviceId: remoteIos.id, kind: 'home' });

        const closed = await service.close(caller, { hostId: 'mac-studio', deviceId: remoteIos.id });
        expect(closed.shutDown).to.deep.equal([remoteIos.id]);
        expect(calls).to.deep.equal([
            `boot:${remoteIos.id}`,
            'run:snapshot -i',
            'screenshot',
            'input:home',
            `shutdown:${remoteIos.id}`
        ]);
    });
});
