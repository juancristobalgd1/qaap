// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapDevicesEnablement } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { QAAP_BUILTIN_DEVICES_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-builtin-plugins';
import { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';

/**
 * The device plugin switch per account: the built-in `qaaq-devices@qaaq-builtin` record, on by default. Without a
 * plugin reader (test containers) devices stay on, as the qaap-devices default binding says.
 */
@injectable()
export class QaapDevicesPluginEnablement implements QaapDevicesEnablement {

    @inject(QaapInstalledPluginsReader) @optional()
    protected readonly plugins: QaapInstalledPluginsReader | undefined;

    async isEnabledFor(owner: string | undefined): Promise<boolean> {
        return this.plugins ? this.plugins.isPluginEnabled(owner, QAAP_BUILTIN_DEVICES_PLUGIN_ID, true) : true;
    }
}
