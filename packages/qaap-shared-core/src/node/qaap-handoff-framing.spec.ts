// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { PassThrough } from 'stream';
import { decodeQaapHandoffFrame, encodeQaapHandoffFrame, readQaapHandoffBody } from './qaap-handoff-framing';
import { QaapHandoffError } from './qaap-handoff-snapshot';

describe('qaap-handoff-framing', () => {
    it('round-trips a header and a bundle, including an empty bundle', () => {
        const frame = encodeQaapHandoffFrame({ a: 1, text: 'ñ' }, Buffer.from([0, 1, 2]));
        expect(frame.toString('ascii', 0, 4)).to.equal('QHO1');
        const decoded = decodeQaapHandoffFrame<{ a: number; text: string }>(frame);
        expect(decoded.header).to.deep.equal({ a: 1, text: 'ñ' });
        expect([...decoded.bundle]).to.deep.equal([0, 1, 2]);
        expect(decodeQaapHandoffFrame(encodeQaapHandoffFrame({ b: true })).bundle.length).to.equal(0);
    });

    it('refuses malformed and truncated frames', () => {
        const code = (body: Buffer): string | undefined => {
            try {
                decodeQaapHandoffFrame(body);
                return undefined;
            } catch (error) {
                return (error as QaapHandoffError).code;
            }
        };
        expect(code(Buffer.from('nope'))).to.equal('bundle_invalid');
        const frame = encodeQaapHandoffFrame({ a: 1 });
        expect(code(frame.subarray(0, frame.length - 2))).to.equal('bundle_invalid');
        const huge = Buffer.from(frame);
        huge.writeUInt32BE(0xffffffff, 4);
        expect(code(huge)).to.equal('bundle_too_large');
        const badJson = Buffer.concat([Buffer.from('QHO1'), Buffer.from([0, 0, 0, 2]), Buffer.from('{x')]);
        expect(code(badJson)).to.equal('bundle_invalid');
    });

    it('reads a stream up to its cap and stops past it', async () => {
        const small = new PassThrough();
        const read = readQaapHandoffBody(small, 10);
        small.end(Buffer.from('12345'));
        expect((await read).toString()).to.equal('12345');

        const big = new PassThrough();
        const tooBig = readQaapHandoffBody(big, 4);
        big.write(Buffer.from('123'));
        big.write(Buffer.from('456'));
        try {
            await tooBig;
            expect.fail('expected bundle_too_large');
        } catch (error) {
            expect((error as QaapHandoffError).code).to.equal('bundle_too_large');
        }

        const declared = Object.assign(new PassThrough(), { headers: { 'content-length': '999' } });
        try {
            await readQaapHandoffBody(declared, 10);
            expect.fail('expected bundle_too_large');
        } catch (error) {
            expect((error as QaapHandoffError).code).to.equal('bundle_too_large');
        }
    });
});
