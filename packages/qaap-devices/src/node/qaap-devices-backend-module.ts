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

import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ContainerModule } from '@theia/core/shared/inversify';
import { QaapDeviceServiceApi } from '../common/qaap-device-protocol';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapAndroidEmulatorBackend } from './qaap-android-emulator-backend';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { QaapDeviceLedger } from './qaap-device-ledger';
import { QaapDeviceNativeBridge } from './qaap-device-native-bridge';
import { QaapDeviceService } from './qaap-device-service';
import { QaapIosSimulatorBackend } from './qaap-ios-simulator-backend';
import { QaapUserDeviceEndpoint } from './qaap-user-device-endpoint';

export default new ContainerModule(bind => {
    bind(QaapDeviceCommandRunner).toSelf().inSingletonScope();
    bind(QaapDeviceNativeBridge).toSelf().inSingletonScope();
    bind(QaapIosSimulatorBackend).toSelf().inSingletonScope();
    bind(QaapAndroidEmulatorBackend).toSelf().inSingletonScope();
    bind(QaapAgentDeviceCli).toSelf().inSingletonScope();
    bind(QaapDeviceLedger).toSelf().inSingletonScope();

    bind(QaapDeviceService).toSelf().inSingletonScope();
    bind(QaapDeviceServiceApi).toService(QaapDeviceService);
    bind(BackendApplicationContribution).toService(QaapDeviceService);

    bind(QaapUserDeviceEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapUserDeviceEndpoint);
});
