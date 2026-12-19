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

import '../../src/browser/style/qaap-devices.css';

import { ContainerModule } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution, WidgetFactory } from '@theia/core/lib/browser';
import { CommandContribution } from '@theia/core/lib/common/command';
import { QaapDeviceClient } from './qaap-device-client';
import { QaapDevicePanelWidget } from './qaap-device-panel-widget';
import { QaapDevicesFrontendContribution } from './qaap-devices-frontend-contribution';

export default new ContainerModule(bind => {
    bind(QaapDeviceClient).toSelf().inSingletonScope();

    bind(QaapDevicePanelWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: QaapDevicePanelWidget.ID,
        createWidget: () => ctx.container.get(QaapDevicePanelWidget),
    })).inSingletonScope();

    bind(QaapDevicesFrontendContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(QaapDevicesFrontendContribution);
    bind(FrontendApplicationContribution).toService(QaapDevicesFrontendContribution);
});
