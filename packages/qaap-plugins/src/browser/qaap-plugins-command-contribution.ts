// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID, QaapPluginsOpenMarketplaceArgs } from '../common/qaap-plugins-marketplace-command';
import { QaapPluginsAvailability } from './qaap-plugins-availability';
import { QaapPluginsMarketplacePage } from './qaap-plugins-marketplace-page';
import { setQaapPluginsPageController } from './qaap-plugins-page-host';

export const QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND: Command = Command.toLocalizedCommand({
    id: QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID,
    label: 'Open Plugin Marketplace',
}, 'theia/qaap-plugins/openMarketplace');

/**
 * Registers `qaap.plugins.openMarketplace`, which shows the marketplace page in the center column (with `{ view: 'manage' }`
 * on the Manage view, or `{ pluginId }` on that plugin's details). The command is enabled only while the backend
 * serves the plugin API, so every entry point that checks `isEnabled` disappears with the flag.
 */
@injectable()
export class QaapPluginsCommandContribution implements CommandContribution {

    @inject(QaapPluginsAvailability)
    protected readonly availability: QaapPluginsAvailability;

    @inject(QaapPluginsMarketplacePage)
    protected readonly page: QaapPluginsMarketplacePage;

    registerCommands(registry: CommandRegistry): void {
        setQaapPluginsPageController(this.page);
        registry.registerCommand(QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND, {
            execute: (args?: QaapPluginsOpenMarketplaceArgs) => {
                const view = args?.view === 'manage' ? 'manage' : 'browse';
                const pluginId = typeof args?.pluginId === 'string' && args.pluginId ? args.pluginId : undefined;
                this.page.show(view, pluginId);
            },
            isEnabled: () => this.availability.isAvailable(),
            isVisible: () => this.availability.isAvailable(),
        });
    }
}
