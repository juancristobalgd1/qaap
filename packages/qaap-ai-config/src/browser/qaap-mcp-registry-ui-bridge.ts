// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { MCPRegistryUiBridgeImpl } from '@theia/ai-registry/lib/browser/mcp/mcp-registry-ui-bridge-impl';
import { QaapRegistryFetchService } from './qaap-registry-fetch-service';

/**
 * Upstream downloads the catalog as soon as the bridge exists, which is at startup. Here it loads when a
 * caller awaits {@link ready} (install link, "From registry") or someone else has loaded it.
 * `hasServer` / `getInstallEntry` are only meaningful after `ready()`.
 */
@injectable()
export class QaapMcpRegistryUiBridge extends MCPRegistryUiBridgeImpl {

    declare protected readonly fetchService: QaapRegistryFetchService;

    protected override init(): void {
        this.fetchService.onDidChange(() => this.refreshCache());
        if (this.fetchService.isLoaded()) {
            this.refreshCache();
        }
    }

    /** Loads the catalog if needed; a failed download is retried by the next call. Never rejects. */
    override ready(): Promise<void> {
        return this.refreshCache();
    }

    override async openRegistry(serverId?: string): Promise<void> {
        if (!serverId) {
            return super.openRegistry();
        }
        if (this.fetchService.isLoaded()) {
            await this.ready();
            return super.openRegistry(serverId);
        }
        // Show the view right away and focus the server once the catalog is here.
        const query = this.searchModel.query;
        await this.viewContribution.openView({ activate: true });
        await this.ready();
        if (this.hasServer(serverId) && this.searchModel.query === query) {
            this.searchModel.query = serverId;
        }
    }
}
