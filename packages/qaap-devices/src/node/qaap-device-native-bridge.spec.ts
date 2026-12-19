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
import { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { QaapDeviceNativeBridge, QaapIosNativeSession, QaapNativeFrame, QaapNativeFrameDecoder } from './qaap-device-native-bridge';

function encodePacket(payload: Buffer, width: number, height: number): Buffer {
    const header = Buffer.alloc(16);
    header.write('QAFR', 0, 'ascii');
    header.writeUInt32BE(payload.length, 4);
    header.writeUInt32BE(width, 8);
    header.writeUInt32BE(height, 12);
    return Buffer.concat([header, payload]);
}

describe('QaapNativeFrameDecoder', () => {

    it('decodes complete and fragmented QAFR packets across arbitrary chunk boundaries', () => {
        const decoder = new QaapNativeFrameDecoder();
        const received: (QaapNativeFrame | undefined)[] = [];
        const p1 = encodePacket(Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]), 1206, 2622);
        const p2 = encodePacket(Buffer.from([0xaa, 0xbb, 0xcc]), 1080, 2400);
        const stream = Buffer.concat([p1, p2]);

        for (let i = 0; i < stream.length; i += 5) {
            decoder.push(stream.subarray(i, i + 5), packet => received.push(packet));
        }

        expect(received).to.have.lengthOf(2);
        expect(received[0]).to.deep.equal({
            data: Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]),
            width: 1206,
            height: 2622
        });
        expect(received[1]).to.deep.equal({
            data: Buffer.from([0xaa, 0xbb, 0xcc]),
            width: 1080,
            height: 2400
        });
    });

    it('resyncs after unexpected leading bytes and emits undefined for zero-length packets', () => {
        const decoder = new QaapNativeFrameDecoder();
        const received: (QaapNativeFrame | undefined)[] = [];
        const stream = Buffer.concat([
            Buffer.from('NOISE'),
            encodePacket(Buffer.alloc(0), 0, 0),
            encodePacket(Buffer.from('JPEG'), 400, 800)
        ]);
        decoder.push(stream, packet => received.push(packet));
        expect(received).to.have.lengthOf(2);
        expect(received[0]).to.equal(undefined);
        expect(received[1]).to.deep.equal({ data: Buffer.from('JPEG'), width: 400, height: 800 });
    });
});

describe('QaapDeviceNativeBridge', () => {

    it('is supported only on macOS (darwin)', () => {
        const darwinBridge = new QaapDeviceNativeBridge();
        Object.assign(darwinBridge, { platform: () => 'darwin' });
        expect(darwinBridge.isSupported()).to.equal(true);

        const linuxBridge = new QaapDeviceNativeBridge();
        Object.assign(linuxBridge, { platform: () => 'linux' });
        expect(linuxBridge.isSupported()).to.equal(false);
    });

    it('keeps the tail of the iOS helper stderr for diagnostics', () => {
        const bridge = new QaapDeviceNativeBridge();
        const child = Object.assign(new EventEmitter(), {
            stdin: undefined,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            killed: false,
            exitCode: null,
            kill: (): boolean => true
        });
        const session = (bridge as unknown as { wrapIosChild(c: ChildProcess): QaapIosNativeSession })
            .wrapIosChild(child as unknown as ChildProcess);
        child.stderr.emit('data', Buffer.from('Main display descriptor not found\n'));
        expect(session.stderrTail()).to.equal('Main display descriptor not found');
        child.stderr.emit('data', Buffer.alloc(5000, 'x'));
        expect(session.stderrTail().length).to.be.at.most(2000);
        expect(session.isAlive()).to.equal(true);
    });

    it('compiles cleanly on macOS and transcodes raw RGBA Android screencap frames to JPEG', async function (): Promise<void> {
        if (process.platform !== 'darwin') {
            this.skip();
            return;
        }
        this.timeout(30_000);
        const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-bridge-spec-'));
        const bridge = new QaapDeviceNativeBridge();
        Object.assign(bridge, {
            runner: new QaapDeviceCommandRunner(),
            binDirectory: () => tmpBin
        });
        try {
            const bin = await bridge.ensureBinary();
            expect(bin).to.be.a('string');
            const transcoder = await bridge.openAndroidTranscoder({ maxEdge: 128, quality: 75 });
            expect(transcoder).to.not.equal(undefined);
            // Build a synthetic 64x64 RGBA_8888 screencap buffer (16-byte header + 64*64*4 bytes)
            const w = 64;
            const h = 64;
            const raw = Buffer.alloc(16 + w * h * 4);
            raw.writeUInt32LE(w, 0);
            raw.writeUInt32LE(h, 4);
            raw.writeUInt32LE(1, 8); // PIXEL_FORMAT_RGBA_8888
            raw.writeUInt32LE(0, 12);
            raw.fill(0x7f, 16);
            const encoded = await transcoder!.transcode(raw);
            transcoder!.close();
            expect(encoded).to.not.equal(undefined);
            expect(encoded!.width).to.equal(w);
            expect(encoded!.height).to.equal(h);
            // JPEG SOI magic 0xFF 0xD8
            expect(encoded!.data[0]).to.equal(0xff);
            expect(encoded!.data[1]).to.equal(0xd8);
        } finally {
            bridge.disposeAllSync();
            fs.rmSync(tmpBin, { recursive: true, force: true });
        }
    });
});
