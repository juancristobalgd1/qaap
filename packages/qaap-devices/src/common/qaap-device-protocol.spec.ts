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
import { isQaapDevicesEnabled } from './qaap-device-protocol';

type Input = Parameters<typeof isQaapDevicesEnabled>[0];

const desktop: Input = {
    env: {},
    platform: 'darwin',
    desktopRuntime: true,
    hostedEnvironment: false,
    tenantBackend: false,
    publicMultiTenant: false
};

describe('isQaapDevicesEnabled', () => {

    it('is on for the desktop app on macOS and Linux', () => {
        expect(isQaapDevicesEnabled(desktop)).to.equal(true);
        expect(isQaapDevicesEnabled({ ...desktop, platform: 'linux' })).to.equal(true);
    });

    it('is off outside the desktop runtime, even with QAAP_DEVICES=1', () => {
        expect(isQaapDevicesEnabled({ ...desktop, desktopRuntime: false })).to.equal(false);
        expect(isQaapDevicesEnabled({ ...desktop, desktopRuntime: false, env: { QAAP_DEVICES: '1' } })).to.equal(false);
    });

    it('is off on hosted, tenant and public multi-tenant backends', () => {
        expect(isQaapDevicesEnabled({ ...desktop, hostedEnvironment: true })).to.equal(false);
        expect(isQaapDevicesEnabled({ ...desktop, tenantBackend: true })).to.equal(false);
        expect(isQaapDevicesEnabled({ ...desktop, publicMultiTenant: true })).to.equal(false);
    });

    it('is off for QAAP_DEVICES=1 combined with tenant backend mode', () => {
        expect(isQaapDevicesEnabled({ ...desktop, env: { QAAP_DEVICES: '1' }, tenantBackend: true })).to.equal(false);
    });

    it('is off on Windows in phase 1', () => {
        expect(isQaapDevicesEnabled({ ...desktop, platform: 'win32' })).to.equal(false);
    });

    it('QAAP_DEVICES=0, false or off turns it off', () => {
        for (const value of ['0', 'false', 'OFF', ' off ']) {
            expect(isQaapDevicesEnabled({ ...desktop, env: { QAAP_DEVICES: value } }), value).to.equal(false);
        }
    });
});
