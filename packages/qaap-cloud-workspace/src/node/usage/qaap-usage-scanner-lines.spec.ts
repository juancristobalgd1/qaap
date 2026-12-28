// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapUsageScanner } from './qaap-usage-scanner';

class LineScanner extends QaapUsageScanner {
    async read(file: string, start = 0, size = fs.statSync(file).size): Promise<{ lines: string[]; offset: number }> {
        const lines: string[] = [];
        const offset = await this.consumeLines(file, start, size, line => lines.push(line));
        return { lines, offset };
    }

    useReader(readRange: typeof this.access.readRange): void {
        this.access.readRange = readRange;
    }
}

describe('QaapUsageScanner.consumeLines', () => {
    const chunkSize = 256 * 1024;
    let directory: string;
    let file: string;
    let scanner: LineScanner;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-usage-lines-'));
        file = path.join(directory, 'session.jsonl');
        scanner = new LineScanner();
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('resumes a large interrupted write from the last complete byte offset', async () => {
        const prefix = 'é\r\n';
        // On resume the first read ends inside the emoji and the third ends on CR.
        const line = 'a'.repeat(chunkSize - 1) + '🙂' + 'b'.repeat(2 * chunkSize - 4);
        fs.writeFileSync(file, prefix + line + '\r');
        const partial = await scanner.read(file);
        expect(partial).to.deep.equal({ lines: ['é'], offset: Buffer.byteLength(prefix) });

        fs.appendFileSync(file, '\n\n次\r\nunfinished');
        const result = await scanner.read(file, partial.offset);
        expect(result.lines).to.deep.equal([line, '', '次']);
        expect(result.offset).to.equal(Buffer.byteLength(prefix + line + '\r\n\n次\r\n'));
    });

    it('only joins the fragments of a completed split line and releases a large chunk for a tiny tail', async () => {
        const prefix = 'p'.repeat(chunkSize - 2) + '\n';
        const line = 'x'.repeat(3 * chunkSize);
        fs.writeFileSync(file, prefix + line + '\nsmall\n' + line);
        // Snapshot each call when it happens: the implementation empties its fragment list right after joining.
        const calls: Array<{ partBufferBytes: number[]; resultLength: number }> = [];
        const original = Buffer.concat;
        Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
            const result = original.call(Buffer, list, totalLength);
            calls.push({ partBufferBytes: list.map(part => part.buffer.byteLength), resultLength: result.length });
            return result;
        }) as typeof Buffer.concat;
        try {
            const result = await scanner.read(file);
            expect(result.lines).to.deep.equal([prefix.slice(0, -1), line, 'small']);
            expect(result.offset).to.equal(prefix.length + line.length + '\nsmall\n'.length);
            expect(calls).to.have.lengthOf(1);
            expect(calls[0].resultLength).to.equal(line.length);
            expect(calls[0].partBufferBytes[0]).to.be.lessThan(chunkSize);
        } finally {
            Buffer.concat = original;
        }
    });

    it('yields between short reads and stops at early EOF without consuming partial bytes', async () => {
        const data = Buffer.from('skip\nñ\r\n\nabc\n尾');
        let yielded = true;
        scanner.useReader(async (_, start, end) => {
            expect(yielded).to.equal(true);
            yielded = false;
            setImmediate(() => yielded = true);
            return data.subarray(start, Math.min(start + 1, end));
        });
        expect(await scanner.read(file, 5, data.length + 20)).to.deep.equal({
            lines: ['ñ', '', 'abc'],
            offset: Buffer.byteLength('skip\nñ\r\n\nabc\n')
        });
    });
});
