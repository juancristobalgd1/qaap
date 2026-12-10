// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapPluginsClient } from '@theia/qaap-plugins/lib/browser/qaap-plugins-client';
import { onDidChangeQaapPluginsInstalled } from '@theia/qaap-plugins/lib/browser/qaap-plugins-installed-changed';
import { getQaapPluginsMarketplaceEntry } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';
import type { QaapWorkHubAuxPluginsHost } from './qaap-work-hub-aux-plugin-view';

export class QaapWorkHubPluginsBridge implements QaapWorkHubAuxPluginsHost {
    protected readonly client = new QaapPluginsClient();

    readonly onDidChangeInstalled = onDidChangeQaapPluginsInstalled;

    listInstalled(): ReturnType<QaapWorkHubAuxPluginsHost['listInstalled']> {
        return this.client.listInstalled();
    }

    readApp(pluginId: string, appId: string): Promise<string> {
        return this.client.readApp(pluginId, appId);
    }

    openMarketplace(): void {
        getQaapPluginsMarketplaceEntry()?.open('browse');
    }
}
