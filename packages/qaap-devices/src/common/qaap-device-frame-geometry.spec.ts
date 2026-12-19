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
import { QaapDeviceFrameGeometry } from './qaap-device-frame-geometry';

describe('QaapDeviceFrameGeometry', () => {

    describe('normalizeTap', () => {

        it('maps the corners of an aspect-matched box to 0..1', () => {
            const box = { left: 10, top: 20, width: 300, height: 600 };
            const natural = { width: 100, height: 200 };
            expect(QaapDeviceFrameGeometry.normalizeTap(10, 20, box, natural)).to.deep.equal({ x: 0, y: 0 });
            expect(QaapDeviceFrameGeometry.normalizeTap(310, 620, box, natural)).to.deep.equal({ x: 1, y: 1 });
            expect(QaapDeviceFrameGeometry.normalizeTap(160, 320, box, natural)).to.deep.equal({ x: 0.5, y: 0.5 });
        });

        it('ignores taps on the letterbox bars and accounts for the centred frame', () => {
            // 400x400 box, 100x200 frame: fitted to 200x400 at left offset 100.
            const box = { left: 0, top: 0, width: 400, height: 400 };
            const natural = { width: 100, height: 200 };
            expect(QaapDeviceFrameGeometry.normalizeTap(100, 0, box, natural)).to.deep.equal({ x: 0, y: 0 });
            expect(QaapDeviceFrameGeometry.normalizeTap(300, 200, box, natural)).to.deep.equal({ x: 1, y: 0.5 });
            expect(QaapDeviceFrameGeometry.normalizeTap(50, 200, box, natural)).to.equal(undefined);
            expect(QaapDeviceFrameGeometry.normalizeTap(350, 200, box, natural)).to.equal(undefined);
            expect(QaapDeviceFrameGeometry.normalizeTap(200, 401, box, natural)).to.equal(undefined);
        });

        it('uses the whole box when the intrinsic size is unknown', () => {
            const box = { left: 0, top: 0, width: 300, height: 100 };
            expect(QaapDeviceFrameGeometry.normalizeTap(150, 50, box, undefined)).to.deep.equal({ x: 0.5, y: 0.5 });
        });

        it('rounds to four decimals', () => {
            const box = { left: 0, top: 0, width: 300, height: 300 };
            expect(QaapDeviceFrameGeometry.normalizeTap(100, 200, box, undefined)).to.deep.equal({ x: 0.3333, y: 0.6667 });
        });

        it('returns undefined for an empty box', () => {
            const box = { left: 0, top: 0, width: 0, height: 0 };
            expect(QaapDeviceFrameGeometry.normalizeTap(0, 0, box, { width: 10, height: 10 })).to.equal(undefined);
        });
    });
});
