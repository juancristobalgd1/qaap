// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandRegistry } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapPluginsAvailability } from '@theia/qaap-plugins/lib/browser/qaap-plugins-availability';
import { QaapPluginsClient } from '@theia/qaap-plugins/lib/browser/qaap-plugins-client';
import { setQaapTranscriptPluginChipProvider } from '@theia/qaap-transcript/lib/browser/qaap-transcript-plugin-chips';
import { onDidChangeQaapPluginsInstalled } from '@theia/qaap-plugins/lib/browser/qaap-plugins-installed-changed';
import { createQaapPluginIcon } from '@theia/qaap-plugins/lib/browser/qaap-plugin-icon';
import { fireQaapPluginsInstalledChanged } from '@theia/qaap-plugins/lib/browser/qaap-plugins-installed-changed';
import { QaapPluginDisplayName } from '@theia/qaap-plugins/lib/common/qaap-plugin-display-name';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_PLUGINS_MARKETPLACE_COMMAND_ID,
    type QaapComposerPlugin,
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

    /** Undefined without `@theia/qaap-plugins`: the composer's Plugins item then opens the marketplace directly. */
    @inject(QaapPluginsClient) @optional()
    protected readonly client: QaapPluginsClient | undefined;

    onStart(): void {
        setQaapPluginsMarketplaceEntry({
            isEnabled: () => this.commands.isEnabled(QAAP_PLUGINS_MARKETPLACE_COMMAND_ID),
            open: view => {
                void this.commands.executeCommand(QAAP_PLUGINS_MARKETPLACE_COMMAND_ID, { view: view ?? 'browse' });
            },
            listPlugins: this.client ? () => this.listPlugins() : undefined,
            tryPlugin: this.client ? id => this.tryPlugin(id) : undefined,
            createPluginIcon: createQaapPluginIcon,
        });
        this.registerTranscriptChips();
        MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, this.isPluginsAvailable());
        this.availability?.onDidChange(available => {
            MobileWorkHubSessionsSidebar.setPluginsAvailableIn(document, available);
        });
    }

    /**
     * The catalog merged with the installed plugins: every installed plugin (bundled ones, the office viewers, included) first, then the installable rest, each
     * group in the catalog's own order. Installed plugins missing from the catalog follow the others of their group.
     */
    protected async listPlugins(): Promise<readonly QaapComposerPlugin[]> {
        const [catalog, installed] = await Promise.all([this.client!.catalog(), this.client!.listInstalled()]);
        const installedById = new Map(installed.map(plugin => [plugin.id, plugin]));
        const rows: QaapComposerPlugin[] = [];
        const seen = new Set<string>();
        for (const entry of catalog) {
            const plugin = installedById.get(entry.id);
            seen.add(entry.id);
            if (!plugin && (entry.bundled || !entry.installable)) {
                continue;
            }
            rows.push({
                id: entry.id,
                name: QaapPluginDisplayName.humanize(entry.name),
                description: plugin?.description ?? entry.description,
                iconUrl: plugin?.iconUrl ?? entry.iconUrl,
                installed: !!plugin,
                enabled: plugin?.enabled ?? false,
            });
        }
        for (const plugin of installed) {
            if (!seen.has(plugin.id)) {
                rows.push({
                    id: plugin.id,
                    name: QaapPluginDisplayName.humanize(plugin.name),
                    description: plugin.description,
                    iconUrl: plugin.iconUrl,
                    installed: true,
                    enabled: plugin.enabled,
                });
            }
        }
        // Array.prototype.sort is stable: the catalog order survives inside each group.
        return rows.sort((left, right) => Number(right.installed) - Number(left.installed));
    }

    /** The marketplace's "Try plugin" install-and-enable step (`QaapPluginsClient.installAndEnable`). */
    protected async tryPlugin(id: string): Promise<void> {
        try {
            const known = (await this.client!.listInstalled()).find(plugin => plugin.id === id);
            await this.client!.installAndEnable(id, known);
        } catch (error) {
            throw new Error(QaapUserFacingErrors.toMessage(error,
                nls.localize('qaap/plugins/tryFailed', 'The plugin could not be added to the composer.')));
        } finally {
            fireQaapPluginsInstalledChanged();
        }
    }

    /** Lets the transcript show a plugin's name and icon on the user message that carried it. */
    protected registerTranscriptChips(): void {
        const client = this.client;
        if (!client) {
            return;
        }
        const known = new Map<string, { name: string; iconUrl?: string }>();
        let loading: Promise<void> | undefined;
        const load = (): Promise<void> => loading ??= client.listInstalled().then(installed => {
            known.clear();
            for (const plugin of installed) {
                known.set(plugin.id, { name: QaapPluginDisplayName.humanize(plugin.name), iconUrl: plugin.iconUrl });
            }
        }, () => undefined);
        onDidChangeQaapPluginsInstalled(() => { loading = undefined; });
        setQaapTranscriptPluginChipProvider({
            describe: id => known.get(id),
            ready: () => load(),
            createIcon: createQaapPluginIcon,
        });
    }

    protected isPluginsAvailable(): boolean {
        return this.availability?.isAvailable() ?? false;
    }
}
