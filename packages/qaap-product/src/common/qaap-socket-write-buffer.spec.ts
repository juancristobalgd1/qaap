// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapSocketWriteBuffer } from './qaap-socket-write-buffer';

describe('QaapSocketWriteBuffer', () => {

    it('buffers plugin synchronization payloads larger than the upstream 100 KiB limit', () => {
        const buffer = new QaapSocketWriteBuffer();
        expect(() => buffer.buffer(new Uint8Array(512 * 1024))).not.to.throw();
    });

    it('retains a finite upper bound for disconnected frontends', () => {
        const buffer = new QaapSocketWriteBuffer();
        buffer.buffer(new Uint8Array(QaapSocketWriteBuffer.MAX_DISCONNECTED_BUFFER_SIZE));
        expect(() => buffer.buffer(new Uint8Array(1))).to.throw('Max disconnected buffer size exceeded');
    });

    it('sends every buffered message in its own frame, once and in order', () => {
        const buffer = new QaapSocketWriteBuffer();
        const frames: number[][] = [];
        const socket = { send: (data: Uint8Array) => frames.push([...data]) } as never;
        buffer.buffer(new Uint8Array([1, 2]));
        buffer.buffer(new Uint8Array([3]));
        buffer.flush(socket);
        buffer.flush(socket);
        expect(frames).to.deep.equal([[1, 2], [3]]);
        buffer.buffer(new Uint8Array([4]));
        buffer.drain();
        buffer.buffer(new Uint8Array([5, 6]));
        buffer.flush(socket);
        expect(frames).to.deep.equal([[1, 2], [3], [5, 6]]);
    });
});
