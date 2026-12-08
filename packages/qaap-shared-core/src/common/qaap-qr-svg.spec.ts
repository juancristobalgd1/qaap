// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { encodeQaapQrMatrix } from './qaap-qr-svg';

describe('qaap-qr-svg', () => {
    it('encodes short and deep-link URLs with valid finder patterns, timing patterns, and dark module', () => {
        const url = 'https://qaaq.dev/?qaap_conversation=123e4567-e89b-12d3-a456-426614174000';
        const matrix = encodeQaapQrMatrix(url);
        expect(matrix.version).to.be.greaterThanOrEqual(4);
        expect(matrix.size).to.equal(matrix.version * 4 + 17);
        expect(matrix.modules.length).to.equal(matrix.size * matrix.size);

        const at = (r: number, c: number): number => matrix.modules[r * matrix.size + c];
        // Top-left 7x7 finder outer border + 3x3 center.
        for (let i = 0; i < 7; i++) {
            expect(at(0, i)).to.equal(1);
            expect(at(6, i)).to.equal(1);
            expect(at(i, 0)).to.equal(1);
            expect(at(i, 6)).to.equal(1);
        }
        expect(at(3, 3)).to.equal(1);
        // Top-right and bottom-left finder centers.
        expect(at(3, matrix.size - 4)).to.equal(1);
        expect(at(matrix.size - 4, 3)).to.equal(1);
        // Timing pattern alternating bits on row 6 between finders.
        expect(at(6, 8)).to.equal(1);
        expect(at(6, 9)).to.equal(0);
        expect(at(6, 10)).to.equal(1);
        // ISO/IEC 18004 always-dark module at (4*version + 9, 8) = (size - 8, 8).
        expect(at(matrix.size - 8, 8)).to.equal(1);
    });

    it('draws the alignment patterns that sit on the timing row and column from Version 7', () => {
        // 140 bytes needs Version 8 (alignments at 6, 24, 42): the pattern centred on (6, 24) must be a
        // dark centre ringed by light modules, not the alternating timing pattern.
        const matrix = encodeQaapQrMatrix('x'.repeat(140));
        expect(matrix.version).to.equal(8);
        const at = (r: number, c: number): number => matrix.modules[r * matrix.size + c];
        expect(at(6, 24)).to.equal(1);
        expect(at(6, 23)).to.equal(0);
        expect(at(6, 25)).to.equal(0);
        expect(at(4, 24)).to.equal(1);
        expect(at(24, 6)).to.equal(1);
        expect(at(23, 6)).to.equal(0);
        expect(at(25, 6)).to.equal(0);
    });

    it('rejects payloads exceeding Version 10-M capacity', () => {
        expect(() => encodeQaapQrMatrix('x'.repeat(250))).to.throw(RangeError);
    });
});
