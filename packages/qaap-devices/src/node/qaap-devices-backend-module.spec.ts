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
import { Container } from '@theia/core/shared/inversify';
import { QaapDevicesEnablement } from '../common/qaap-device-protocol';
import backendModule from './qaap-devices-backend-module';

describe('qaap-devices backend module', () => {

    it('binds the device enablement to on for everyone by default', async () => {
        const container = new Container();
        container.load(backendModule);
        const enablement = container.get<QaapDevicesEnablement>(QaapDevicesEnablement);
        expect(await enablement.isEnabledFor(undefined)).to.equal(true);
        expect(await enablement.isEnabledFor('some-login')).to.equal(true);
    });
});
