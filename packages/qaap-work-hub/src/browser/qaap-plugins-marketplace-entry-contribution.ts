// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandRegistry } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapPluginsAvailability } from '@theia/qaap-plugins/lib/browser/qaap-plugins-availability';
import {
    QAAP_PLUGINS_MARKETPLACE_COMMAND_ID,
    setQaapPluginsMarketplaceEntry,
} from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';
import { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';

/**
 * Hands the composer and the Work Hub views the plugin marketplace through the command registry. The command is
 * registered by `@theia/qaap-plugins`; without that package the entry reports disabled and every plugin entry point
 * stays hidden. It also keeps the sidebar's Plugins entry in step with the plugin API.
 */
@injectable()
export class QaapPluginsMarketplaceEntryContribution implements FrontendApplicationContribution {

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    /** Undefined when `@theia/qaap-plugins` is not in the entry (for example the mobile entry): plugins count as unavailable. */
    @inject(QaapPluginsAvailability) @optional()
    protected readonly availability: QaapPluginsAvailability | undefined;

    onStart(): void {
        setQaapPluginsMarketplaceEntry({
            isEnabled: () => this.commands.isEnabled(QAAP_PLUGINS_MARKETPLACE_COMMAND_ID),
            open: view => {
                void this.commands.executeCommand(QAAP_PLUGINS_MARKETPLACE_COMMAND_ID, { view: view ?? 'browse' });
            },
        });
        MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, this.isPluginsAvailable());
        this.availability?.onDidChange(available => {
            MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, available);
        });
    }

    protected isPluginsAvailable(): boolean {
        return this.availability?.isAvailable() ?? false;
    }
}
