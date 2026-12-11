// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    QAAP_PLUGINS_API_PATH,
    QaapInstalledPluginDTO,
    QaapPluginCapabilitiesDTO,
    QaapPluginCatalogEntryDTO,
    QaapPluginCatalogTab,
    QaapPluginDetailsDTO,
    QaapPluginMarketplaceAddRequest,
    QaapPluginMarketplaceDTO,
} from '../common/qaap-plugin-types';

/**
 * Browser client of the plugin API (`QAAP_PLUGINS_API_PATH`). Same wire conventions as the user MCP client: the
 * session cookie travels with `credentials: 'include'`, JSON bodies carry `Content-Type: application/json` (the
 * backend's CSRF bar for mutations), and the browser's own `Sec-Fetch-Site` header covers the rest. A refusal throws
 * a `QaapUserFacingError` with the backend's localized message and its stable code.
 */
@injectable()
export class QaapPluginsClient {

    /**
     * `true` when the backend serves the plugin API. Only a 404 means "not available" (the flag is off, or an older
     * backend); any other answer, including 401 for a signed-out user, means the routes exist. A network failure counts
     * as unavailable.
     */
    async probeAvailable(): Promise<boolean> {
        try {
            const response = await fetch(`${QAAP_PLUGINS_API_PATH}/marketplaces`, {
                method: 'GET',
                credentials: 'include',
                headers: { Accept: 'application/json' },
            });
            return response.status !== 404;
        } catch {
            return false;
        }
    }

    async listMarketplaces(): Promise<QaapPluginMarketplaceDTO[]> {
        return (await this.send<{ marketplaces: QaapPluginMarketplaceDTO[] }>('GET', `${QAAP_PLUGINS_API_PATH}/marketplaces`)).marketplaces;
    }

    /** What this backend allows the owner to do (`localSources`: local directories). A failed probe means no. */
    async marketplaceCapabilities(): Promise<QaapPluginCapabilitiesDTO> {
        const response = await this.send<{ capabilities?: QaapPluginCapabilitiesDTO }>('GET', `${QAAP_PLUGINS_API_PATH}/marketplaces`);
        return { localSources: response.capabilities?.localSources === true };
    }

    async addMarketplace(request: QaapPluginMarketplaceAddRequest): Promise<QaapPluginMarketplaceDTO> {
        return this.send<QaapPluginMarketplaceDTO>('POST', `${QAAP_PLUGINS_API_PATH}/marketplaces`, request);
    }

    async removeMarketplace(name: string): Promise<void> {
        await this.send<{ removed: boolean }>('DELETE', this.marketplacePath(name));
    }

    async refreshMarketplace(name: string): Promise<QaapPluginMarketplaceDTO> {
        return this.send<QaapPluginMarketplaceDTO>('POST', `${this.marketplacePath(name)}/refresh`, {});
    }

    async setMarketplaceEnabled(name: string, enabled: boolean): Promise<QaapPluginMarketplaceDTO> {
        return this.send<QaapPluginMarketplaceDTO>('PUT', this.marketplacePath(name), { enabled });
    }

    /** The catalog entries of one tab (or all tabs when `tab` is omitted). */
    async catalog(tab?: QaapPluginCatalogTab): Promise<QaapPluginCatalogEntryDTO[]> {
        const query = tab ? `?tab=${encodeURIComponent(tab)}` : '';
        return (await this.send<{ entries: QaapPluginCatalogEntryDTO[] }>('GET', `${QAAP_PLUGINS_API_PATH}/catalog${query}`)).entries;
    }

    async listInstalled(): Promise<QaapInstalledPluginDTO[]> {
        return (await this.send<{ plugins: QaapInstalledPluginDTO[] }>('GET', `${QAAP_PLUGINS_API_PATH}/installed`)).plugins;
    }

    async readApp(id: string, surfaceId: string): Promise<string> {
        return (await this.send<{ html: string }>('GET', `${this.installedPath(id)}/apps/${encodeURIComponent(surfaceId)}`)).html;
    }

    details(id: string): Promise<QaapPluginDetailsDTO> {
        return this.send('GET', `${QAAP_PLUGINS_API_PATH}/catalog/${encodeURIComponent(id)}/details`);
    }

    async install(id: string): Promise<QaapInstalledPluginDTO | undefined> {
        return this.send<QaapInstalledPluginDTO | undefined>('POST', `${QAAP_PLUGINS_API_PATH}/install`, { id });
    }

    async update(id: string): Promise<QaapInstalledPluginDTO | undefined> {
        return this.send<QaapInstalledPluginDTO | undefined>('POST', `${this.installedPath(id)}/update`, {});
    }

    /**
     * What "Try plugin" does before the plugin goes to a composer: installs it when `known` (its installed state) is
     * missing, tolerating a plugin that turns out to be installed already, then turns it on. The marketplace page and the
     * composer's Plugins menu both use it.
     */
    async installAndEnable(id: string, known?: QaapInstalledPluginDTO): Promise<QaapInstalledPluginDTO | undefined> {
        let plugin = known;
        if (!plugin) {
            try {
                plugin = await this.install(id);
            } catch (error) {
                const installed = (await this.listInstalled()).find(item => item.id === id);
                if (!installed) {
                    throw error;
                }
                plugin = installed;
            }
        }
        if (!plugin?.enabled) {
            await this.setInstalledEnabled(id, true);
        }
        return plugin;
    }

    async setInstalledEnabled(id: string, enabled: boolean): Promise<QaapInstalledPluginDTO | undefined> {
        return this.send<QaapInstalledPluginDTO | undefined>('PUT', this.installedPath(id), { enabled });
    }

    async uninstall(id: string): Promise<void> {
        await this.send<{ removed: boolean }>('DELETE', this.installedPath(id));
    }

    protected marketplacePath(name: string): string {
        return `${QAAP_PLUGINS_API_PATH}/marketplaces/${encodeURIComponent(name)}`;
    }

    protected installedPath(id: string): string {
        return `${QAAP_PLUGINS_API_PATH}/installed/${encodeURIComponent(id)}`;
    }

    protected async send<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await fetch(path, {
            method,
            credentials: 'include',
            headers: body === undefined
                ? { Accept: 'application/json' }
                : { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as T;
    }
}
